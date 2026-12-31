//! Branch-only native write experiment. Not a production API or paid grant.
use super::{
    CredentialProof, FIXTURE_SOURCE_PIN, StagingTransport, fixture_name, key_part,
    panel_user, read_private_json, MAX_CERT_BYTES, MAX_PROVIDER_RESPONSE_BYTES, DEADLINE,
};
use crate::{
    hosting_provider::{DomainRead, HestiaReadTransport, ReadError, TransportFailure, read_native},
    site_release::SiteStore,
    workspace_access::hosting_publication::{PublicationSelection, selected_publication},
};
use reqwest::{Url, redirect::Policy};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::Read,
    net::SocketAddr,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    thread,
    time::{SystemTime, UNIX_EPOCH},
};

const ADD: &str = "v-add-web-domain";
const SWITCH: &str = "v-change-web-domain-docroot";

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct WriteKey {
    access_key: String,
    secret_key: String,
    native_commands: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Proof {
    source_revision: String,
    native_uid: u32,
    member_id: String,
    account_namespace: String,
    business: String,
    project: String,
    site: String,
    read: CredentialProof,
    write: WriteKey,
}

impl Proof {
    fn valid(&self) -> bool {
        self.source_revision == FIXTURE_SOURCE_PIN
            && self.read.valid()
            && self.native_uid > 0
            && self.write.native_commands == [ADD, SWITCH]
            && key_part(&self.write.access_key)
            && key_part(&self.write.secret_key)
            && self.write.access_key != self.read.access_key
            && self.write.secret_key != self.read.secret_key
            && panel_user(&self.read.native_owner)
            && fixture_name(&self.read.hostname)
    }
}

#[derive(Clone, Copy)]
enum Operation {
    Inspect,
    Provision,
    Deploy,
    Lost,
    Partial,
}
impl Operation {
    fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "inspect" => Self::Inspect,
            "provision" => Self::Provision,
            "deploy" => Self::Deploy,
            "deploy-lost-receipt" => Self::Lost,
            "deploy-partial" => Self::Partial,
            _ => return None,
        })
    }
    fn label(self) -> &'static str {
        match self {
            Self::Inspect => "inspect",
            Self::Provision => "provision",
            Self::Deploy => "deploy",
            Self::Lost => "deploy-lost-receipt",
            Self::Partial => "deploy-partial",
        }
    }
    fn is_deploy(self) -> bool {
        matches!(self, Self::Deploy | Self::Lost | Self::Partial)
    }
}

struct Bound<'a> {
    proof: &'a Proof,
    policy: &'a Path,
    selections: &'a Path,
    store: &'a SiteStore,
    expected_revision: &'a str,
}

impl Bound<'_> {
    fn resolve(&self) -> Result<PublicationSelection, ReadError> {
        let now = SystemTime::now().duration_since(UNIX_EPOCH)
            .map_err(|_| ReadError::Forbidden)?.as_secs();
        let scope = selected_publication(
            Some(self.policy), Some(self.selections), &self.proof.member_id,
            &self.proof.business, &self.proof.project, &self.proof.site, now,
        ).map_err(|_| ReadError::Forbidden)?.ok_or(ReadError::Forbidden)?;
        let grant = scope.site_grant();
        if grant.account != self.proof.account_namespace
            || grant.business != self.proof.business
            || grant.project != self.proof.project
            || grant.slug != self.proof.site
            || self.store.confirmed_revision(&grant).map_err(|_| ReadError::PublicationUnavailable)?
                != self.expected_revision
        {
            return Err(ReadError::Forbidden);
        }
        Ok(scope)
    }
}

#[derive(Deserialize)]
struct ObservedPaths {
    #[serde(rename = "CUSTOM_DOCROOT")]
    custom_docroot: String,
    #[serde(rename = "DOCUMENT_ROOT")]
    document_root: String,
    #[serde(rename = "ALIAS")]
    aliases: String,
}

struct Observed {
    paths: ObservedPaths,
    ssl: bool,
}

fn observe(transport: &StagingTransport) -> Result<Option<Observed>, ReadError> {
    let response = transport.read_domain(DomainRead {
        user: &transport.proof.native_owner,
        hostname: &transport.proof.hostname,
    }).map_err(|_| ReadError::ProviderTransportFailed)?;
    if response.http_status == 400 && response.hestia_exit_code.as_deref() == Some("3") {
        return Ok(None);
    }
    let mut paths: BTreeMap<String, ObservedPaths> =
        serde_json::from_slice(&response.body).map_err(|_| ReadError::ProviderResponseInvalid)?;
    let status = read_native(response, &transport.proof.hostname)?;
    let paths = paths.remove(&transport.proof.hostname)
        .ok_or(ReadError::ProviderResponseInvalid)?;
    if status.suspended.yes() || !paths.aliases.is_empty() {
        return Err(ReadError::ProviderResponseInvalid);
    }
    Ok(Some(Observed { paths, ssl: status.ssl.yes() }))
}

// Use exactly the same loopback/private CA/owner proof as the read transport.
// The caller cannot supply a command string, arbitrary path or native account.
async fn native_write(
    transport: &StagingTransport,
    key: &WriteKey,
    operation: Operation,
    release_name: &str,
) -> Result<(), TransportFailure> {
    let endpoint = Url::parse(&format!(
        "https://{}:{}/api/", transport.tls_name, transport.address.port()
    )).map_err(|_| TransportFailure)?;
    let client = reqwest::Client::builder()
        .https_only(true).no_proxy().redirect(Policy::none())
        .resolve(&transport.tls_name, transport.address)
        .tls_built_in_root_certs(false).add_root_certificate(transport.ca.clone())
        .connect_timeout(DEADLINE).timeout(DEADLINE).build()
        .map_err(|_| TransportFailure)?;
    let owner = transport.proof.native_owner.as_str();
    let host = transport.proof.hostname.as_str();
    let mut form = vec![
        ("access_key", key.access_key.as_str()),
        ("secret_key", key.secret_key.as_str()),
        ("returncode", "no"),
        ("arg1", owner), ("arg2", host),
    ];
    match operation {
        Operation::Provision => form.extend([
            ("cmd", ADD), ("arg3", ""), ("arg4", "no"), ("arg5", "none"),
        ]),
        Operation::Deploy | Operation::Lost | Operation::Partial => form.extend([
            ("cmd", SWITCH), ("arg3", host), ("arg4", release_name),
            ("arg5", ""), ("arg6", "reload"),
        ]),
        Operation::Inspect => return Err(TransportFailure),
    }
    let mut response = client.post(endpoint).form(&form).send().await
        .map_err(|_| TransportFailure)?;
    let status = response.status().as_u16();
    let exit_headers = response.headers().get_all("Hestia-Exit-Code");
    let mut values = exit_headers.iter();
    let success = values.next().and_then(|v| v.to_str().ok()) == Some("0")
        && values.next().is_none() && matches!(status, 200 | 204);
    if response.content_length().is_some_and(|v| v > MAX_PROVIDER_RESPONSE_BYTES as u64) {
        return Err(TransportFailure);
    }
    let mut count = 0usize;
    while let Some(chunk) = response.chunk().await.map_err(|_| TransportFailure)? {
        if chunk.len() > MAX_PROVIDER_RESPONSE_BYTES.saturating_sub(count) {
            return Err(TransportFailure);
        }
        count += chunk.len();
    }
    if success { Ok(()) } else { Err(TransportFailure) }
}

fn one_write(
    transport: &StagingTransport, key: &WriteKey, operation: Operation, release_name: &str,
) -> Result<(), TransportFailure> {
    thread::scope(|scope| scope.spawn(|| {
        tokio::runtime::Builder::new_current_thread().enable_all().build()
            .map_err(|_| TransportFailure)?
            .block_on(native_write(transport, key, operation, release_name))
    }).join().unwrap_or(Err(TransportFailure)))
}

fn checked_target(
    store: &SiteStore, proof: &Proof, release_name: &str,
) -> Result<PathBuf, ReadError> {
    let target = PathBuf::from(format!(
        "/home/{}/web/{}/public_html/{}", proof.read.native_owner, proof.read.hostname, release_name
    ));
    let valid = || -> std::io::Result<bool> {
        if target.canonicalize()? != target {
            return Ok(false);
        }
        let directory = target.symlink_metadata()?;
        if !directory.is_dir() || directory.uid() != proof.native_uid {
            return Ok(false);
        }
        let index = OpenOptions::new().read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(target.join("index.html"))?;
        let meta = index.metadata()?;
        if !meta.is_file() || meta.uid() != proof.native_uid || meta.nlink() != 1 {
            return Ok(false);
        }
        let asset = store.resolve(&format!("{}.app.bapx.in", proof.site), "/")?;
        const LIMIT: u64 = 32 * 1024 * 1024;
        if asset.length > LIMIT || meta.len() != asset.length {
            return Ok(false);
        }
        let mut left = Vec::new();
        let mut right = Vec::new();
        asset.file.take(LIMIT + 1).read_to_end(&mut left)?;
        index.take(LIMIT + 1).read_to_end(&mut right)?;
        Ok(left.len() as u64 == asset.length && left == right)
    };
    if !valid().unwrap_or(false) {
        return Err(ReadError::PublicationUnavailable);
    }
    Ok(target)
}

fn matches_target(observed: &Observed, target: &Path) -> bool {
    // Read-back must select the exact prevalidated path, not an arbitrary
    // canonicalization of a provider-supplied path.
    let Some(expected) = target.to_str() else { return false };
    observed.ssl
        && observed.paths.custom_docroot.trim_end_matches('/') == expected
        && observed.paths.document_root.trim_end_matches('/') == expected
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteFixtureReceipt {
    status: &'static str,
    reason: &'static str,
    operation: &'static str,
    native_writes: u8,
    reconciled: bool,
    selected_revision: String,
    https_verified: bool,
}

fn receipt(operation: Operation, revision: &str, writes: u8, ok: bool, why: &'static str, reconciled: bool) -> WriteFixtureReceipt {
    WriteFixtureReceipt {
        status: if ok { "native_verified" } else { "blocked" },
        reason: why, operation: operation.label(), native_writes: writes,
        reconciled, selected_revision: revision.into(),
        // Panel fixture separately verifies exact HTTPS certificate/site bytes.
        https_verified: false,
    }
}

// Operator-only feature-gated test. The protected membership/selection
// policy is reused, but this does not assert a paid or authenticated member
// session. The operator supplies a fictional UUID for this fixture only.
pub fn run_write_fixture(
    address: SocketAddr, tls_name: &str, ca_path: &Path, proof_path: &Path,
    policy: &Path, selections: &Path, releases: &Path,
    operation: &str, site: &str, hostname: &str, revision: &str,
) -> Result<WriteFixtureReceipt, ReadError> {
    if std::env::var("BAPX_DISPOSABLE_HOSTING_WRITE_TEST").as_deref() != Ok("1")
        || !Path::new("/.dockerenv").is_file()
        || std::env::var("BAPX_FIXTURE_SOURCE_SHA").as_deref() != Ok(FIXTURE_SOURCE_PIN)
    {
        return Err(ReadError::Forbidden);
    }
    let operation = Operation::parse(operation).ok_or(ReadError::Forbidden)?;
    let proof: Proof = read_private_json(proof_path)?;
    if !proof.valid() || site != proof.site || hostname != proof.read.hostname
        || revision.len() != 32 || !revision.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return Err(ReadError::Forbidden);
    }
    let metadata = fs::symlink_metadata(ca_path).map_err(|_| ReadError::ProviderUnverified)?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_CERT_BYTES {
        return Err(ReadError::ProviderUnverified);
    }
    let mut ca = Vec::new();
    File::open(ca_path).map_err(|_| ReadError::ProviderUnverified)?
        .take(MAX_CERT_BYTES + 1).read_to_end(&mut ca).map_err(|_| ReadError::ProviderUnverified)?;
    let store = SiteStore::open(releases).map_err(|_| ReadError::PublicationUnavailable)?;
    let bound = Bound { proof: &proof, policy, selections, store: &store, expected_revision: revision };
    let scope = bound.resolve()?;
    let read = CredentialProof {
        source_revision: proof.read.source_revision.clone(),
        native_owner: proof.read.native_owner.clone(),
        native_root_user: proof.read.native_root_user.clone(),
        native_commands: proof.read.native_commands.clone(),
        access_key: proof.read.access_key.clone(),
        secret_key: proof.read.secret_key.clone(),
        hostname: proof.read.hostname.clone(),
    };
    let transport = StagingTransport::new(read, address, tls_name, &ca)?;
    // The alternate fixture source cannot pass the production verifier.
    if super::super::verified_provider(&transport.evidence()) {
        return Err(ReadError::ProviderUnverified);
    }
    let release_name = format!("bapx-release-{revision}");
    let before = observe(&transport)?;
    let target = if operation.is_deploy() {
        Some(checked_target(&store, &proof, &release_name)?)
    } else { None };
    if bound.resolve()? != scope {
        return Err(ReadError::Forbidden);
    }
    if matches!(operation, Operation::Inspect) {
        return Ok(receipt(operation, revision, 0, before.is_some(), "read_only", false));
    }
    if matches!(operation, Operation::Provision) && before.is_some() {
        return Ok(receipt(operation, revision, 0, true, "already_provisioned", true));
    }
    if operation.is_deploy() {
        let Some(prior) = before.as_ref() else {
            return Err(ReadError::PublicationUnavailable);
        };
        if !prior.ssl {
            return Err(ReadError::Forbidden);
        }
        if matches_target(prior, target.as_deref().unwrap()) {
            return Ok(receipt(operation, revision, 0, true, "already_selected", true));
        }
    }
    // At most one write attempt. Even ambiguous or failed responses go to a
    // fresh read, not another native mutation.
    let response = one_write(&transport, &proof.write, operation, &release_name);
    if matches!(operation, Operation::Partial) {
        // A deliberate fixture-only verifier interruption after the actual call.
        return Ok(receipt(operation, revision, 1, false, "verification_interrupted", false));
    }
    // Drop the actual response in the lost-receipt mode, as though the
    // transport ended after submission but before receiving its outcome.
    let response = if matches!(operation, Operation::Lost) {
        drop(response);
        Err(TransportFailure)
    } else { response };
    let lost = response.is_err();
    let after = match observe(&transport) {
        Ok(Some(value)) => value,
        _ => return Ok(receipt(operation, revision, 1, false, "native_readback_failed", false)),
    };
    if bound.resolve().map_or(true, |now| now != scope) {
        return Ok(receipt(operation, revision, 1, false, "scope_changed", false));
    }
    if let Some(target) = target {
        if !matches_target(&after, &target) || checked_target(&store, &proof, &release_name).is_err() {
            return Ok(receipt(operation, revision, 1, false, "native_selection_unverified", false));
        }
    }
    Ok(receipt(operation, revision, 1, true, "native_readback", lost))
}

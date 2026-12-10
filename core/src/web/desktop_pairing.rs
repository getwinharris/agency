//! First-party enrollment for a preassigned, dedicated private Core.
use super::{APEX, Site, admin_store, desktop_exchange, host};
use crate::workspace_access::{self, PrivateWorkspace};
use axum::{
    Json,
    extract::{Query, State, rejection::JsonRejection},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use desktop_exchange::{
    DesktopExchange, ExchangeFailure, Member, exchange_secret, random_secret, sha256,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::{self, Read},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

const COOKIE: &str = "__Host-bapx-desktop";
const COOKIE_ATTRIBUTES: &str = "Path=/; Secure; HttpOnly; SameSite=Strict";
const GRANT_LIFETIME_SECONDS: u64 = 8 * 60 * 60;
const MAX_GRANTS: usize = 128;
const MAX_LEDGER_BYTES: u64 = 64 * 1024;
const TOKEN_PREFIX: &str = "bapx-device-v1.";

pub(super) struct DesktopPairing {
    pub(super) exchange: DesktopExchange,
    policy: PathBuf,
    ledger_dir: PathBuf,
    writer: Mutex<()>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Binding {
    core_id: String,
    workspace_id: String,
    account_id: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Grant {
    issued_at: u64,
    expires_at: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Registry {
    version: u8,
    binding: Binding,
    grants: BTreeMap<String, Grant>,
}

impl DesktopPairing {
    pub(super) fn open(policy: PathBuf, ledger_dir: PathBuf) -> io::Result<Self> {
        workspace_access::check_policy(&policy)?;
        check_directory(&ledger_dir)?;
        Ok(Self {
            exchange: DesktopExchange::default(),
            policy,
            ledger_dir,
            writer: Mutex::new(()),
        })
    }

    pub(super) fn approved_workspace(&self, member: &str) -> io::Result<Option<PrivateWorkspace>> {
        workspace_access::single_workspace_for_member(Some(&self.policy), member)
    }

    fn issue(&self, member: &Member) -> io::Result<Value> {
        let _lock = self
            .writer
            .lock()
            .map_err(|_| io::Error::other("Device issuer lock unavailable"))?;
        let workspace = self
            .approved_workspace(&member.id)?
            .ok_or_else(|| io::Error::from(io::ErrorKind::PermissionDenied))?;
        check_directory(&self.ledger_dir)?;
        let path = self.ledger_dir.join(format!("{}.json", workspace.core_id));
        let mut registry = read_registry(&path)?;
        if registry.binding.core_id != workspace.core_id
            || registry.binding.workspace_id != workspace.workspace_id
            || registry.binding.account_id != member.id
        {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(io::Error::other)?
            .as_secs();
        registry.grants.retain(|_, grant| grant.expires_at > now);
        if registry.grants.len() >= MAX_GRANTS {
            return Err(io::Error::other("Device grant capacity reached"));
        }
        let secret =
            random_secret().map_err(|_| io::Error::other("Device credential unavailable"))?;
        let token = format!("{TOKEN_PREFIX}{secret}");
        registry.grants.insert(
            sha256(&token),
            Grant {
                issued_at: now,
                expires_at: now + GRANT_LIFETIME_SECONDS,
            },
        );
        admin_store::write_json(&path, &registry)?;
        Ok(json!({
            "account": {"id": &member.id, "email": &member.email},
            "connection": {"url": workspace.core_origin, "token": token},
        }))
    }
}

fn service_uid() -> u32 {
    // SAFETY: geteuid takes no arguments and does not change state.
    unsafe { libc::geteuid() }
}

fn check_directory(path: &Path) -> io::Result<()> {
    let service_uid = service_uid();
    if !path.is_absolute() || path.canonicalize()? != path {
        return Err(io::Error::other(
            "Device ledgers require a canonical private directory",
        ));
    }
    for (depth, directory) in path.ancestors().enumerate() {
        let metadata = fs::symlink_metadata(directory)?;
        if !metadata.is_dir()
            || metadata.mode() & 0o022 != 0
            || metadata.uid() != service_uid && (depth == 0 || metadata.uid() != 0)
            || depth == 0 && metadata.mode() & 0o077 != 0
        {
            return Err(io::Error::other(
                "Device ledger ancestors must be protected",
            ));
        }
    }
    Ok(())
}

fn read_registry(path: &Path) -> io::Result<Registry> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file()
        || metadata.uid() != service_uid()
        || metadata.mode() & 0o177 != 0
        || metadata.len() > MAX_LEDGER_BYTES
    {
        return Err(io::Error::other(
            "Device ledger must be a bounded owner-only file",
        ));
    }
    let mut bytes = Vec::new();
    file.take(MAX_LEDGER_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_LEDGER_BYTES {
        return Err(io::Error::other("Device ledger exceeds size limit"));
    }
    let registry: Registry = serde_json::from_slice(&bytes)?;
    if registry.version != 1
        || registry.grants.len() > MAX_GRANTS
        || registry.grants.iter().any(|(digest, grant)| {
            !exchange_secret(digest)
                || !matches!(
                    grant.expires_at.checked_sub(grant.issued_at),
                    Some(1..=GRANT_LIFETIME_SECONDS)
                )
        })
    {
        return Err(io::Error::other("Invalid device ledger"));
    }
    Ok(registry)
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum LoginHint {
    Github,
    Google,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct DesktopRequest {
    callback: String,
    state: String,
    challenge: String,
    #[serde(rename = "provider")]
    _provider: Option<LoginHint>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RedeemRequest {
    code: String,
    verifier: String,
}

pub(super) fn handle(headers: &HeaderMap) -> Option<&str> {
    let mut matches = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|raw| raw.to_str().ok())
        .flat_map(|cookie| cookie.split(';'))
        .filter_map(|cookie| {
            let (name, token) = cookie.trim().split_once('=')?;
            (name == COOKIE).then_some(token)
        });
    let token = matches.next()?;
    (matches.next().is_none() && exchange_secret(token)).then_some(token)
}

pub(super) fn confirmation_id(handle: &str, session: &str) -> String {
    sha256(&format!("{handle}:{session}"))
}

pub(super) fn cookie(token: &str, max_age: u64) -> String {
    format!("{COOKIE}={token}; Max-Age={max_age}; {COOKIE_ATTRIBUTES}")
}

fn canonical_host(headers: &HeaderMap) -> bool {
    headers.get_all(header::HOST).iter().count() == 1 && host(headers).as_deref() == Some(APEX)
}

fn failure(status: StatusCode, error: &'static str) -> Response {
    protected((status, Json(json!({"error": error}))).into_response())
}

fn protected(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    response
        .headers_mut()
        .insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    response
}

pub(super) async fn begin(
    State(site): State<Arc<Site>>,
    headers: HeaderMap,
    query: Result<Query<DesktopRequest>, axum::extract::rejection::QueryRejection>,
) -> Response {
    let Some(pairing) = site
        .desktop_pairing
        .as_ref()
        .filter(|_| canonical_host(&headers))
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(Query(query)) = query else {
        return failure(
            StatusCode::BAD_REQUEST,
            "Start device pairing from the bapX app.",
        );
    };
    match pairing
        .exchange
        .start(query.callback, query.state, query.challenge)
    {
        Ok(token) => protected(
            (
                StatusCode::SEE_OTHER,
                [
                    (header::LOCATION, "/account/".to_owned()),
                    (header::SET_COOKIE, cookie(&token, 300)),
                ],
            )
                .into_response(),
        ),
        Err(ExchangeFailure::Invalid) => failure(
            StatusCode::BAD_REQUEST,
            "Start device pairing from the bapX app.",
        ),
        Err(ExchangeFailure::Full) => failure(
            StatusCode::TOO_MANY_REQUESTS,
            "Try pairing again in a few minutes.",
        ),
        Err(ExchangeFailure::Unavailable) => failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "Device pairing is temporarily unavailable.",
        ),
    }
}

pub(super) async fn redeem(
    State(site): State<Arc<Site>>,
    headers: HeaderMap,
    request: Result<Json<RedeemRequest>, JsonRejection>,
) -> Response {
    let Some(pairing) = site
        .desktop_pairing
        .as_ref()
        .filter(|_| canonical_host(&headers))
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(Json(request)) = request else {
        return failure(StatusCode::BAD_REQUEST, "Invalid desktop exchange.");
    };
    let member = match pairing.exchange.redeem(&request.code, &request.verifier) {
        Ok(member) => member,
        Err(_) => return failure(StatusCode::UNAUTHORIZED, "Start device pairing again."),
    };
    let issued = tokio::task::spawn_blocking(move || {
        site.desktop_pairing
            .as_ref()
            .expect("enabled issuer")
            .issue(&member)
    })
    .await;
    match issued {
        Ok(Ok(connection)) => protected(Json(connection).into_response()),
        Ok(Err(error)) if error.kind() == io::ErrorKind::PermissionDenied => failure(
            StatusCode::FORBIDDEN,
            "This account has no approved workspace for device pairing.",
        ),
        _ => failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "Device pairing is temporarily unavailable.",
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::DirBuilderExt;

    struct Fixture(PathBuf);

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn grants_are_written_only_for_a_current_member_and_matching_private_core() {
        let path = PathBuf::from(std::env::var_os("HOME").unwrap())
            .canonicalize()
            .unwrap()
            .join(format!(".bapx-issuer-test-{}", random_secret().unwrap()));
        fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
        let fixture = Fixture(path);
        let directory = fixture.0.join("ledgers");
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&directory)
            .unwrap();
        let policy = fixture.0.join("policy.json");
        let ledger = directory.join("core-a.json");
        let member = Member {
            id: "d3c8f071-0a62-446a-8a77-b227bd91712a".into(),
            email: "member@example.test".into(),
        };
        let outsider = Member {
            id: "5f1397db-891d-47c7-8a6e-fa9b2402e03f".into(),
            email: "outside@example.test".into(),
        };
        let write_policy = |members: &[&str]| {
            admin_store::write_json(
                &policy,
                &json!({
                    "version":1,
                    "projects":[{
                        "business_id":"business",
                        "project_id":"project",
                        "core_id":"core-a",
                        "core_origin":"https://core-a.example.test",
                        "workspace_id":"workspace-a",
                        "members":members
                    }]
                }),
            )
            .unwrap()
        };
        let write_ledger =
            |workspace: &str| {
                admin_store::write_json(&ledger, &json!({
            "version":1,
            "binding":{"core_id":"core-a","workspace_id":workspace,"account_id":member.id},
            "grants":{}
        })).unwrap()
            };

        write_policy(&[&member.id]);
        write_ledger("wrong-workspace");
        let issuer = DesktopPairing::open(policy.clone(), directory).unwrap();
        assert_eq!(
            issuer.issue(&member).unwrap_err().kind(),
            io::ErrorKind::PermissionDenied
        );
        assert_eq!(
            issuer.issue(&outsider).unwrap_err().kind(),
            io::ErrorKind::PermissionDenied
        );
        assert!(read_registry(&ledger).unwrap().grants.is_empty());

        write_ledger("workspace-a");
        let handoff = issuer.issue(&member).unwrap();
        assert_eq!(handoff["account"]["id"], member.id);
        assert_eq!(handoff["connection"]["url"], "https://core-a.example.test");
        let token = handoff["connection"]["token"].as_str().unwrap();
        assert!(
            token
                .strip_prefix(TOKEN_PREFIX)
                .is_some_and(exchange_secret)
        );
        let saved = read_registry(&ledger).unwrap();
        assert_eq!(saved.grants.len(), 1);
        let grant = saved.grants.get(&sha256(token)).unwrap();
        assert_eq!(grant.expires_at - grant.issued_at, GRANT_LIFETIME_SECONDS);
        assert!(!fs::read_to_string(&ledger).unwrap().contains(token));

        write_policy(&[]);
        assert_eq!(
            issuer.issue(&member).unwrap_err().kind(),
            io::ErrorKind::PermissionDenied
        );
        assert_eq!(read_registry(&ledger).unwrap().grants.len(), 1);
    }
}

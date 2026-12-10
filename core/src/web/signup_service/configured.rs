//! Explicit operator configuration for the ordinary public-web process.
use super::{Setup, Signup, Site, smtp};
use crate::web::private_config;
use serde::Deserialize;
use std::{io, net::SocketAddr, path::Path, sync::Arc};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MailConfig {
    relay: SocketAddr,
    tls_name: String,
    sender: String,
    recipient_policy: RecipientPolicy,
    username: String,
    password: String,
    ca_pem: String,
    proof_key_hex: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum RecipientPolicy {
    PublicAccounts,
}

fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidInput,
        "Invalid transactional account mail configuration",
    )
}

pub(in super::super) fn open_configured(site: Arc<Site>, path: &Path) -> io::Result<Arc<Signup>> {
    let bytes = private_config::read(path, &site.root, 96 * 1024)?;
    let config: MailConfig = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    let MailConfig {
        relay,
        tls_name,
        sender,
        recipient_policy: RecipientPolicy::PublicAccounts,
        username,
        password,
        ca_pem,
        proof_key_hex,
    } = config;
    if tls_name != smtp::RELAY_NAME
        || sender != smtp::FROM
        || proof_key_hex.len() != 64
        || !proof_key_hex.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(invalid());
    }
    let mut key = [0u8; 32];
    let (pairs, _) = proof_key_hex.as_bytes().as_chunks::<2>();
    for (byte, pair) in key.iter_mut().zip(pairs) {
        let hex = std::str::from_utf8(pair).map_err(|_| invalid())?;
        *byte = u8::from_str_radix(hex, 16).map_err(|_| invalid())?;
    }
    let sender =
        smtp::SignupSmtpSender::for_public_accounts(relay, ca_pem.as_bytes(), username, password)
            .map_err(|_| invalid())?;
    Signup::open(
        site,
        Setup::Enabled {
            key,
            sender: Arc::new(sender),
        },
    )?
    .ok_or_else(invalid)
}

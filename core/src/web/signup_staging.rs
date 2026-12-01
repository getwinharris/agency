//! Local disposable server; the production entry point never calls this module.

use super::{Site, accounts, router_with_accounts};
use std::{
    fs::{DirBuilder, File},
    io::{self, Read},
    net::SocketAddr,
    os::unix::fs::DirBuilderExt,
    path::Path,
    sync::Arc,
};

const MAX_CA_BYTES: u64 = 64 * 1024;

/// Runs the existing apex signup router with fixture-only SMTP. Neither bind
/// address can resolve a name or reach anything outside the host.
pub async fn serve(
    root: &Path,
    data: &Path,
    http_listen: SocketAddr,
    smtp_relay: SocketAddr,
    ca_path: &Path,
) -> io::Result<()> {
    if !http_listen.ip().is_loopback() || !smtp_relay.ip().is_loopback() || smtp_relay.port() == 0 {
        return Err(io::Error::other(
            "Signup staging requires literal loopback HTTP and SMTP addresses",
        ));
    }
    let metadata = ca_path.symlink_metadata()?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_CA_BYTES {
        return Err(io::Error::other("Invalid staging CA certificate"));
    }
    let mut ca_pem = Vec::new();
    File::open(ca_path)?
        .take(MAX_CA_BYTES + 1)
        .read_to_end(&mut ca_pem)?;
    if ca_pem.is_empty() || ca_pem.len() as u64 > MAX_CA_BYTES {
        return Err(io::Error::other("Invalid staging CA certificate"));
    }

    let root = root.canonicalize()?;
    let parent = data
        .parent()
        .filter(|parent| parent.is_absolute())
        .ok_or_else(|| io::Error::other("An absolute, unused staging data path is required"))?
        .canonicalize()?;
    let name = data
        .file_name()
        .ok_or_else(|| io::Error::other("An unused staging data path is required"))?;
    let data = parent.join(name);
    if data.starts_with(&root) || root.starts_with(&data) {
        return Err(io::Error::other(
            "Signup staging data and web root must be separate",
        ));
    }
    // Deliberately create without recursive/exist-ok semantics. Never reuse
    // an existing account database or consult production configuration.
    DirBuilder::new().mode(0o700).create(&data)?;
    let mut site = Site::open(&root, &data)?;
    site.accounts = Some(accounts::Accounts::open(&data)?);
    let site = Arc::new(site);
    let accounts = accounts::staging_routes(Arc::clone(&site), smtp_relay, &ca_pem)?;
    let listener = tokio::net::TcpListener::bind(http_listen).await?;
    eprintln!(
        "isolated signup staging listening on {}",
        listener.local_addr()?
    );
    axum::serve(listener, router_with_accounts(site, accounts)).await
}

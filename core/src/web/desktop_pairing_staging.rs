//! Disposable desktop issuer. The production entry point never configures it.

use super::{Site, accounts, admin, desktop_pairing::DesktopPairing, router};
use std::{fs::DirBuilder, io, net::SocketAddr, os::unix::fs::DirBuilderExt, path::Path};

pub async fn serve(
    root: &Path,
    data: &Path,
    listen: SocketAddr,
    password_file: &Path,
    policy: &Path,
    ledgers: &Path,
) -> io::Result<()> {
    if !listen.ip().is_loopback() {
        return Err(io::Error::other(
            "Desktop pairing staging requires a loopback listener",
        ));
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
            "Desktop pairing data and web root must be separate",
        ));
    }
    let operator = admin::Admin::from_password_file("qa-operator".into(), password_file)?;
    let pairing = DesktopPairing::open(policy.to_path_buf(), ledgers.to_path_buf())?;
    // Never reuse an existing tenant database.
    DirBuilder::new().mode(0o700).create(&data)?;
    let mut site = Site::open(&root, &data)?;
    site.accounts = Some(accounts::Accounts::open(&data)?);
    site.admin = Some(operator);
    site.desktop_pairing = Some(pairing);
    let listener = tokio::net::TcpListener::bind(listen).await?;
    eprintln!(
        "isolated desktop pairing listening on {}",
        listener.local_addr()?
    );
    axum::serve(listener, router(site)).await
}

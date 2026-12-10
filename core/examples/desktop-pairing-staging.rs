#[cfg(target_os = "linux")]
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    use std::{env, io, path::Path};
    let args: Vec<_> = env::args_os().skip(1).collect();
    let [root, data, listen, password, policy, ledgers] = args.as_slice() else {
        return Err(io::Error::other("Usage: desktop-pairing-staging WEB_ROOT UNUSED_DATA LOOPBACK PASSWORD_FILE POLICY_JSON LEDGER_DIR").into());
    };
    let listen = listen
        .to_str()
        .ok_or_else(|| io::Error::other("Invalid loopback address"))?
        .parse()?;
    cloudroom::web::desktop_pairing_staging::serve(
        Path::new(root),
        Path::new(data),
        listen,
        Path::new(password),
        Path::new(policy),
        Path::new(ledgers),
    )
    .await?;
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    Err(std::io::Error::other("Desktop pairing staging requires Linux").into())
}

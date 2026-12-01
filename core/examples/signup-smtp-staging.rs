//! Isolated opt-in command for the synthetic signup SMTP catcher.

#[cfg(unix)]
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    use std::{env, net::SocketAddr, path::Path};

    const USAGE: &str =
        "Usage: signup-smtp-staging WEB_ROOT UNUSED_DATA_PATH HTTP_LOOPBACK SMTP_LOOPBACK CA_PEM";
    let args: Vec<_> = env::args_os().skip(1).collect();
    let [root, data, http, smtp, ca] = args.as_slice() else {
        return Err(USAGE.into());
    };
    let address = |s: &std::ffi::OsStr| -> Result<SocketAddr, Box<dyn std::error::Error>> {
        Ok(s.to_str().ok_or(USAGE)?.parse()?)
    };
    cloudroom::web::signup_staging::serve(
        Path::new(root),
        Path::new(data),
        address(http)?,
        address(smtp)?,
        Path::new(ca),
    )
    .await?;
    Ok(())
}

#[cfg(not(unix))]
fn main() {
    eprintln!("The isolated signup SMTP staging example requires Unix.");
    std::process::exit(1);
}

//! Disposable-only typed native Hestia write fixture, not a customer CLI.
#[cfg(target_os = "linux")]
fn main() {
    use std::{env, net::SocketAddr, path::Path};
    let args: Vec<_> = env::args_os().skip(1).collect();
    let [address, tls_name, ca, proof, policy, selections, releases, operation, site, hostname, revision] =
        args.as_slice() else {
        eprintln!("Usage: hosting-write-staging LOOPBACK TLS_NAME CA PROOF POLICY SELECTIONS RELEASES OP SITE HOST REVISION");
        std::process::exit(2);
    };
    let Some(address) = address.to_str().and_then(|value| value.parse::<SocketAddr>().ok()) else {
        std::process::exit(2);
    };
    let (Some(tls_name), Some(operation), Some(site), Some(hostname), Some(revision)) = (
        tls_name.to_str(), operation.to_str(), site.to_str(), hostname.to_str(), revision.to_str(),
    ) else { std::process::exit(2) };
    match cloudroom::hosting_provider::staging::run_write_fixture(
        address, tls_name, Path::new(ca), Path::new(proof), Path::new(policy),
        Path::new(selections), Path::new(releases), operation, site, hostname, revision,
    ) {
        Ok(receipt) => {
            let value = serde_json::to_value(receipt).unwrap_or_else(|_| serde_json::json!({"status":"blocked"}));
            println!("{}", value);
            if value["status"] != "native_verified" { std::process::exit(2) }
        }
        Err(error) => {
            println!("{}", serde_json::json!({"status":"blocked","reason":error,"nativeWrites":0,"httpsVerified":false}));
            std::process::exit(2);
        }
    }
}
#[cfg(not(target_os = "linux"))]
fn main() { std::process::exit(2); }

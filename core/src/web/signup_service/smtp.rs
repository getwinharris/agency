//! Authenticated STARTTLS submission of bapX account messages.
#[cfg(any(test, feature = "signup-smtp-staging"))]
use super::RelayAccount;
use super::{DeliveryFailed, MailPurpose, Sender, hex_char, normalize_email};
use lettre::{
    Address, Message,
    message::Mailbox,
    transport::smtp::{
        authentication::{Credentials, Mechanism},
        client::{AsyncSmtpConnection, Certificate, CertificateStore, TlsParameters},
        extension::ClientId,
    },
};
use std::{cell::Cell, net::SocketAddr, time::Duration};
use tokio::{runtime::Handle, time::timeout};

#[cfg(any(test, feature = "signup-smtp-staging"))]
const RECIPIENT: &str = "member@example.test";
pub(super) const RELAY_NAME: &str = "mail.bapx.in";
pub(super) const FROM: &str = "noreply@bapx.in";
const SUBJECT: &str = "Your bapX signup verification code";
const MAX_DEADLINE: Duration = Duration::from_secs(15);

// Deliberately not Debug: the transport, body, auth and relay replies must
// never turn into diagnostics. Only a fixed outcome leaves this boundary.
pub(super) struct SignupSmtpSender {
    relay: SocketAddr,
    tls: TlsParameters,
    credentials: Credentials,
    recipients: Recipients,
    deadline: Duration,
}

enum Recipients {
    #[cfg(any(test, feature = "signup-smtp-staging"))]
    Controlled(Address),
    PublicAccounts,
}

impl SignupSmtpSender {
    #[cfg(any(test, feature = "signup-smtp-staging"))]
    pub(super) fn for_catcher(relay: SocketAddr, ca_pem: &[u8]) -> Result<Self, DeliveryFailed> {
        if !relay.ip().is_loopback() {
            return Err(DeliveryFailed::Rejected);
        }
        let root = Certificate::from_pem(ca_pem).map_err(|_| DeliveryFailed::Rejected)?;
        Self::new(
            relay,
            &relay.ip().to_string(),
            Some(root),
            RelayAccount {
                recipient: RECIPIENT.to_owned(),
                username: "fixture-user".to_owned(),
                password: "fixture-pass".to_owned(),
            },
            Duration::from_secs(5),
        )
    }

    #[cfg(any(test, feature = "signup-smtp-staging"))]
    pub(super) fn for_vps_relay(
        relay: SocketAddr,
        ca_pem: &[u8],
        account: RelayAccount,
    ) -> Result<Self, DeliveryFailed> {
        let root = Certificate::from_pem(ca_pem).map_err(|_| DeliveryFailed::Rejected)?;
        Self::new(relay, RELAY_NAME, Some(root), account, MAX_DEADLINE)
    }

    #[cfg(any(test, feature = "signup-smtp-staging"))]
    fn new(
        relay: SocketAddr,
        tls_name: &str,
        root: Option<Certificate>,
        account: RelayAccount,
        deadline: Duration,
    ) -> Result<Self, DeliveryFailed> {
        let RelayAccount {
            recipient,
            username,
            password,
        } = account;
        if normalize_email(&recipient).as_deref() != Some(recipient.as_str()) {
            return Err(DeliveryFailed::Rejected);
        }
        let recipient = recipient.parse().map_err(|_| DeliveryFailed::Rejected)?;
        Self::build(
            relay,
            tls_name,
            root,
            Self::credentials(username, password)?,
            Recipients::Controlled(recipient),
            deadline,
        )
    }

    pub(super) fn for_public_accounts(
        relay: SocketAddr,
        ca_pem: &[u8],
        username: String,
        password: String,
    ) -> Result<Self, DeliveryFailed> {
        use rustls_pki_types::{CertificateDer, pem::PemObject};

        let mut certificates = CertificateDer::pem_slice_iter(ca_pem);
        let (Some(Ok(der)), None) = (certificates.next(), certificates.next()) else {
            return Err(DeliveryFailed::Rejected);
        };
        let ca = Certificate::from_der(der.to_vec()).map_err(|_| DeliveryFailed::Rejected)?;
        Self::build(
            relay,
            RELAY_NAME,
            Some(ca),
            Self::credentials(username, password)?,
            Recipients::PublicAccounts,
            MAX_DEADLINE,
        )
    }

    fn credentials(username: String, password: String) -> Result<Credentials, DeliveryFailed> {
        if username.is_empty()
            || username.len() > 1024
            || username.contains('\0')
            || password.is_empty()
            || password.len() > 1024
            || password.contains('\0')
        {
            return Err(DeliveryFailed::Rejected);
        }
        Ok(Credentials::new(username, password))
    }

    fn build(
        relay: SocketAddr,
        tls_name: &str,
        root: Option<Certificate>,
        credentials: Credentials,
        recipients: Recipients,
        deadline: Duration,
    ) -> Result<Self, DeliveryFailed> {
        if relay.port() == 0
            || relay.ip().is_unspecified()
            || relay.ip().is_multicast()
            || deadline.is_zero()
            || deadline > MAX_DEADLINE
        {
            return Err(DeliveryFailed::Rejected);
        }
        let mut tls =
            TlsParameters::builder(tls_name.to_owned()).certificate_store(CertificateStore::None);
        if let Some(root) = root {
            tls = tls.add_root_certificate(root);
        }
        let tls = tls.build_rustls().map_err(|_| DeliveryFailed::Rejected)?;
        Ok(Self {
            relay,
            tls,
            credentials,
            recipients,
            deadline,
        })
    }

    async fn send(&self, message: Message) -> Result<(), DeliveryFailed> {
        let submission_started = Cell::new(false);
        let result = timeout(self.deadline, async {
            let ehlo = ClientId::Domain("bapx.in".to_owned());
            let mut smtp = AsyncSmtpConnection::connect_tokio1(
                self.relay,
                Some(self.deadline),
                &ehlo,
                None,
                None,
            )
            .await
            .map_err(|_| DeliveryFailed::Rejected)?;
            // No opportunistic or implicit fallback and no auth before
            // the peer certificate and matching TLS name are verified.
            smtp.starttls(self.tls.clone(), &ehlo)
                .await
                .map_err(|_| DeliveryFailed::Rejected)?;
            if !smtp.is_encrypted() {
                return Err(DeliveryFailed::Rejected);
            }
            let auth = smtp
                .auth(&[Mechanism::Plain], &self.credentials)
                .await
                .map_err(|_| DeliveryFailed::Rejected)?;
            if !auth.has_code(235) {
                return Err(DeliveryFailed::Rejected);
            }

            submission_started.set(true);
            match smtp.send(message.envelope(), &message.formatted()).await {
                Ok(response) if response.has_code(250) => Ok(()),
                Err(error) if error.is_permanent() || error.is_transient() => {
                    Err(DeliveryFailed::Rejected)
                }
                _ => Err(DeliveryFailed::Indeterminate),
            }
            // Dropping the one-shot connection cannot undo a final 250. Do not
            // turn a missing QUIT acknowledgement into a second submission.
        })
        .await;
        result.unwrap_or_else(|_| {
            Err(if submission_started.get() {
                DeliveryFailed::Indeterminate
            } else {
                DeliveryFailed::Rejected
            })
        })
    }
}

impl Sender for SignupSmtpSender {
    fn deliver(
        &self,
        purpose: MailPurpose,
        address: &str,
        _flow: &str,
        attempt_id: &str,
        code: &str,
    ) -> Result<(), DeliveryFailed> {
        let recipient: Address = match &self.recipients {
            #[cfg(any(test, feature = "signup-smtp-staging"))]
            Recipients::Controlled(allowed) if address == AsRef::<str>::as_ref(allowed) => {
                allowed.clone()
            }
            Recipients::PublicAccounts if normalize_email(address).as_deref() == Some(address) => {
                address.parse().map_err(|_| DeliveryFailed::Rejected)?
            }
            _ => return Err(DeliveryFailed::Rejected),
        };
        if code.len() != 6
            || !code.bytes().all(|byte| byte.is_ascii_digit())
            || attempt_id.len() != 32
            || !attempt_id.bytes().all(hex_char)
        {
            return Err(DeliveryFailed::Rejected);
        }
        let from: Address = FROM.parse().map_err(|_| DeliveryFailed::Rejected)?;
        let (kind, subject, text) = match purpose {
            MailPurpose::Signup => (
                "signup",
                SUBJECT,
                format!("Your bapX signup verification code is {code}. Use it before it expires."),
            ),
            MailPurpose::Password => (
                "password",
                "Your bapX password reset code",
                format!(
                    "Your bapX password reset code is {code}. Enter it in the browser where you requested it within 10 minutes."
                ),
            ),
            MailPurpose::Identifier => (
                "identifier",
                "Your bapX sign-in identifier",
                format!(
                    "Your bapX sign-in identifier is {address}. Sign in at https://bapx.in/sign-in/."
                ),
            ),
        };
        let message = Message::builder()
            .from(Mailbox::new(Some("bapX Accounts".into()), from))
            .to(Mailbox::new(None, recipient))
            .subject(subject)
            .message_id(Some(format!("<{kind}-{attempt_id}@bapx.in>")))
            .body(format!(
                "{text}\r\n\r\nIf you did not request it, ignore this message.\r\n"
            ))
            .map_err(|_| DeliveryFailed::Rejected)?;
        Handle::try_current()
            .map_err(|_| DeliveryFailed::Rejected)?
            .block_on(self.send(message))
    }
}

#[cfg(test)]
mod tests {
    use super::super::{hex, random_bytes};
    use super::*;
    use std::{fs, os::unix::fs::DirBuilderExt, path::PathBuf, process::Command, sync::Arc};
    use tokio::{
        io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
        net::TcpListener,
        sync::oneshot,
        time::timeout,
    };
    use tokio_rustls::{
        TlsAcceptor,
        rustls::{
            ServerConfig,
            pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer},
        },
    };

    const ATTEMPT: &str = "bc532bb2c2465b40f7fffc4708011223";
    const CODE: &str = "123901";
    const READ_CAP: usize = 4096;

    const VPS_RECIPIENT: &str = "vps-recipient@example.test";
    const VPS_USER: &str = "vps-fixture-user";
    const VPS_PASSWORD: &str = "vps-fixture-pass";

    fn fixture_account() -> RelayAccount {
        RelayAccount {
            recipient: VPS_RECIPIENT.to_owned(),
            username: VPS_USER.to_owned(),
            password: VPS_PASSWORD.to_owned(),
        }
    }

    struct CertFixture(PathBuf);

    impl CertFixture {
        fn create() -> Self {
            Self::with_san("IP:127.0.0.1")
        }

        fn with_san(subject_alt_name: &str) -> Self {
            let d = Self(std::env::temp_dir().join(format!(
                "smtp-cert-fixture-{}",
                hex(&random_bytes::<16>().unwrap()),
            )));
            fs::DirBuilder::new().mode(0o700).create(&d.0).unwrap();
            fs::write(
                d.0.join("leaf.ext"),
                format!("basicConstraints=critical,CA:FALSE\nsubjectAltName={subject_alt_name}\nextendedKeyUsage=serverAuth\n"),
            ).unwrap();
            d.openssl(&[
                "req",
                "-x509",
                "-new",
                "-newkey",
                "ec",
                "-pkeyopt",
                "ec_paramgen_curve:prime256v1",
                "-nodes",
                "-days",
                "1",
                "-subj",
                "/CN=Disposable bapX SMTP CA",
                "-addext",
                "basicConstraints=critical,CA:TRUE",
                "-keyout",
                "ca.key",
                "-out",
                "ca.pem",
            ]);
            d.openssl(&[
                "req",
                "-new",
                "-newkey",
                "ec",
                "-pkeyopt",
                "ec_paramgen_curve:prime256v1",
                "-nodes",
                "-subj",
                "/CN=127.0.0.1",
                "-keyout",
                "leaf.key",
                "-out",
                "leaf.csr",
            ]);
            d.openssl(&[
                "x509",
                "-req",
                "-in",
                "leaf.csr",
                "-CA",
                "ca.pem",
                "-CAkey",
                "ca.key",
                "-set_serial",
                "1",
                "-days",
                "1",
                "-extfile",
                "leaf.ext",
                "-outform",
                "DER",
                "-out",
                "leaf.der",
            ]);
            d.openssl(&[
                "pkcs8",
                "-topk8",
                "-nocrypt",
                "-in",
                "leaf.key",
                "-outform",
                "DER",
                "-out",
                "leaf-key.der",
            ]);
            d
        }

        fn openssl(&self, args: &[&str]) {
            let output = Command::new("openssl")
                .args(args)
                .current_dir(&self.0)
                .output()
                .expect("OpenSSL is required for disposable SMTP TLS tests");
            assert!(output.status.success(), "certificate generation failed");
        }

        fn acceptor(&self) -> TlsAcceptor {
            let cert = CertificateDer::from(fs::read(self.0.join("leaf.der")).unwrap());
            let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(
                fs::read(self.0.join("leaf-key.der")).unwrap(),
            ));
            let provider = Arc::new(tokio_rustls::rustls::crypto::ring::default_provider());
            let config = ServerConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_no_client_auth()
                .with_single_cert(vec![cert], key)
                .unwrap();
            TlsAcceptor::from(Arc::new(config))
        }

        fn client_ca(&self, trusted: bool) -> Option<Certificate> {
            trusted
                .then(|| Certificate::from_pem(&fs::read(self.0.join("ca.pem")).unwrap()).unwrap())
        }
    }

    impl Drop for CertFixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[derive(Clone, Copy)]
    enum Mode {
        Accept,
        NoStartTls,
        TlsRefused,
        AuthRefused,
        DataRefused,
        LostDataAck,
    }

    #[derive(Debug, Default, PartialEq, Eq)]
    struct Observed {
        authenticated: bool,
        data: bool,
    }

    async fn read_line(stream: &mut (impl AsyncRead + Unpin)) -> Vec<u8> {
        let mut line = Vec::new();
        while line.len() < READ_CAP {
            line.push(stream.read_u8().await.expect("SMTP fixture read"));
            if line.ends_with(b"\r\n") {
                return line;
            }
        }
        panic!("SMTP fixture line exceeded its bound");
    }

    async fn say(stream: &mut (impl AsyncWrite + Unpin), response: &[u8]) {
        stream.write_all(response).await.unwrap();
        stream.flush().await.unwrap();
    }

    async fn fixture(
        listener: TcpListener,
        acceptor: TlsAcceptor,
        mode: Mode,
        observed: oneshot::Sender<Observed>,
        capture: Option<oneshot::Sender<String>>,
        vps: bool,
    ) {
        let (mut tcp, address) = listener.accept().await.unwrap();
        assert!(address.ip().is_loopback());
        say(&mut tcp, b"220 fixture.invalid ESMTP\r\n").await;
        assert!(read_line(&mut tcp).await.starts_with(b"EHLO "));
        if matches!(mode, Mode::NoStartTls) {
            // Even though AUTH is offered, the client must send nothing further.
            say(&mut tcp, b"250-fixture.invalid\r\n250 AUTH PLAIN\r\n").await;
            assert_eq!(tcp.read(&mut [0]).await.unwrap(), 0);
            observed.send(Observed::default()).unwrap();
            return;
        }
        say(&mut tcp, b"250-fixture.invalid\r\n250 STARTTLS\r\n").await;
        assert!(read_line(&mut tcp).await == b"STARTTLS\r\n");
        say(&mut tcp, b"220 Begin TLS\r\n").await;
        let handshake = acceptor.accept(tcp).await;
        if matches!(mode, Mode::TlsRefused) {
            assert!(handshake.is_err());
            observed.send(Observed::default()).unwrap();
            return;
        }
        let mut tls = handshake.expect("synthetic TLS handshake");
        assert!(read_line(&mut tls).await.starts_with(b"EHLO "));
        say(&mut tls, b"250-fixture.invalid\r\n250 AUTH PLAIN\r\n").await;
        let expected_auth: &[u8] = if vps {
            b"AUTH PLAIN AHZwcy1maXh0dXJlLXVzZXIAdnBzLWZpeHR1cmUtcGFzcw==\r\n"
        } else {
            b"AUTH PLAIN AGZpeHR1cmUtdXNlcgBmaXh0dXJlLXBhc3M=\r\n"
        };
        assert!(read_line(&mut tls).await == expected_auth);
        let recipient = if vps { VPS_RECIPIENT } else { RECIPIENT };
        if matches!(mode, Mode::AuthRefused) {
            say(&mut tls, b"535 Authentication refused\r\n").await;
            let final_read = tls.read(&mut [0]).await;
            assert!(final_read.is_err() || final_read.unwrap() == 0);
            observed.send(Observed::default()).unwrap();
            return;
        }
        say(&mut tls, b"235 Authentication accepted\r\n").await;
        assert!(read_line(&mut tls).await == b"MAIL FROM:<noreply@bapx.in>\r\n");
        say(&mut tls, b"250 Sender accepted\r\n").await;
        assert!(read_line(&mut tls).await == format!("RCPT TO:<{recipient}>\r\n").as_bytes());
        say(&mut tls, b"250 Recipient accepted\r\n").await;
        assert!(read_line(&mut tls).await == b"DATA\r\n");
        say(&mut tls, b"354 End with dot\r\n").await;
        let mut body = Vec::new();
        loop {
            let line = read_line(&mut tls).await;
            if line == b".\r\n" {
                break;
            }
            body.extend(line);
            assert!(body.len() <= READ_CAP);
        }
        let body = std::str::from_utf8(&body).unwrap();
        assert!(body.contains("Subject: Your bapX signup verification code"));
        // Header serialization can quote the display name. Verify the
        // parsed mailbox identity rather than that irrelevant wire spelling.
        let mailbox = |name| {
            body.lines()
                .find_map(|line| line.strip_prefix(name))
                .expect("fixture mailbox header")
                .parse::<Mailbox>()
                .expect("fixture mailbox syntax")
        };
        let from = mailbox("From: ");
        assert!(AsRef::<str>::as_ref(&from.email) == FROM);
        assert!(from.name.as_deref() == Some("bapX Accounts"));
        assert!(AsRef::<str>::as_ref(&mailbox("To: ").email) == recipient);
        if let Some(capture) = capture {
            let code = body
                .lines()
                .find_map(|line| line.strip_prefix("Your bapX signup verification code is "))
                .and_then(|line| line.split_once('.').map(|(code, _)| code))
                .expect("fixture code line");
            assert_eq!(code.len(), 6);
            assert!(code.bytes().all(|byte| byte.is_ascii_digit()));
            let attempt = body
                .lines()
                .find_map(|line| line.strip_prefix("Message-ID: <signup-"))
                .and_then(|line| line.strip_suffix("@bapx.in>"))
                .expect("fixture message id");
            assert_eq!(attempt.len(), 32);
            assert!(attempt.bytes().all(hex_char));
            capture.send(code.to_owned()).unwrap();
        } else {
            assert!(body.contains(CODE));
            assert!(body.contains(&format!("Message-ID: <signup-{ATTEMPT}@bapx.in>")));
        }
        assert!(!body.contains("fixture-pass"));
        observed
            .send(Observed {
                authenticated: true,
                data: true,
            })
            .unwrap();
        match mode {
            Mode::Accept => say(&mut tls, b"250 Queued\r\n").await,
            Mode::DataRefused => {
                say(&mut tls, b"550 Refused\r\n").await;
                assert!(read_line(&mut tls).await == b"QUIT\r\n");
                say(&mut tls, b"221 Closing\r\n").await;
            }
            Mode::LostDataAck => std::future::pending::<()>().await,
            _ => unreachable!(),
        }
    }

    async fn exercise(
        mode: Mode,
        host: &str,
        trusted: bool,
        expected: Result<(), DeliveryFailed>,
    ) -> Observed {
        let cert = CertFixture::create();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (observed, receipt) = oneshot::channel();
        let server = tokio::spawn(fixture(
            listener,
            cert.acceptor(),
            mode,
            observed,
            None,
            true,
        ));
        let sender = SignupSmtpSender::new(
            address,
            host,
            cert.client_ca(trusted),
            fixture_account(),
            Duration::from_secs(1),
        )
        .unwrap();
        let result = tokio::task::spawn_blocking(move || {
            sender.deliver(MailPurpose::Signup, VPS_RECIPIENT, "", ATTEMPT, CODE)
        })
        .await
        .unwrap();
        assert_eq!(result, expected);
        let observation = timeout(Duration::from_secs(2), receipt)
            .await
            .unwrap()
            .unwrap();
        if matches!(mode, Mode::LostDataAck) {
            server.abort();
            assert!(server.await.unwrap_err().is_cancelled());
        } else {
            timeout(Duration::from_secs(2), server)
                .await
                .unwrap()
                .unwrap();
        }
        observation
    }

    #[tokio::test]
    async fn starttls_auth_and_explicit_data_acceptance_deliver_a_synthetic_code() {
        let observed = exercise(Mode::Accept, "127.0.0.1", true, Ok(())).await;
        assert_eq!(
            observed,
            Observed {
                authenticated: true,
                data: true
            }
        );
    }

    #[tokio::test]
    async fn cannot_authenticate_without_starttls_and_a_verified_server() {
        use DeliveryFailed::Rejected;
        assert_eq!(
            exercise(Mode::NoStartTls, "127.0.0.1", true, Err(Rejected)).await,
            Observed::default()
        );
        assert_eq!(
            exercise(Mode::TlsRefused, "127.0.0.1", false, Err(Rejected)).await,
            Observed::default()
        );
        assert_eq!(
            exercise(Mode::TlsRefused, "wrong.invalid", true, Err(Rejected)).await,
            Observed::default()
        );
    }

    #[tokio::test]
    async fn refused_auth_and_explicit_data_rejection_are_not_delivered() {
        use DeliveryFailed::Rejected;
        assert_eq!(
            exercise(Mode::AuthRefused, "127.0.0.1", true, Err(Rejected)).await,
            Observed::default()
        );
        assert!(
            exercise(Mode::DataRefused, "127.0.0.1", true, Err(Rejected))
                .await
                .data
        );
    }

    #[tokio::test]
    async fn lost_data_ack_is_indeterminate_under_the_total_deadline() {
        let observed = exercise(
            Mode::LostDataAck,
            "127.0.0.1",
            true,
            Err(DeliveryFailed::Indeterminate),
        )
        .await;
        assert!(observed.data);
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum TestTransport {
        Catcher,
        ControlledRelay,
        PublicAccounts,
    }

    async fn exercise_signup_over_smtp(mode: Mode, accepted: bool, transport: TestTransport) {
        use crate::web::{APEX, APEX_ORIGIN, Site, accounts::Accounts, router_with_accounts};
        use axum::http::{StatusCode, header};
        use serde_json::{Value, json};

        const PASSWORD: &str = "fixture-only disposable member password";
        let cert = if transport != TestTransport::Catcher {
            CertFixture::with_san("DNS:mail.bapx.in")
        } else {
            CertFixture::create()
        };
        let root = cert.0.join("site");
        let data = cert.0.join("data");
        for page in [
            "index.html",
            "privacy/index.html",
            "mediahub/index.html",
            "docs/index.html",
        ] {
            let path = root.join(page);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "disposable signup fixture").unwrap();
        }
        let mut site = Site::open(&root, &data).unwrap();
        site.accounts = Some(Accounts::open(&data).unwrap());
        let site = Arc::new(site);

        let relay = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let relay_address = relay.local_addr().unwrap();
        let (observed, receipt) = oneshot::channel();
        let (capture, code) = oneshot::channel();
        let recipient = if transport != TestTransport::Catcher {
            VPS_RECIPIENT
        } else {
            RECIPIENT
        };
        let smtp = tokio::spawn(fixture(
            relay,
            cert.acceptor(),
            mode,
            observed,
            Some(capture),
            transport != TestTransport::Catcher,
        ));
        let config_path = cert.0.join("private-mail.json");
        let ca_pem = fs::read(cert.0.join("ca.pem")).unwrap();
        let signup = if transport == TestTransport::PublicAccounts {
            use std::os::unix::fs::PermissionsExt;
            let account = fixture_account();
            let config = json!({
                "relay": relay_address, "tls_name": RELAY_NAME, "sender": FROM,
                "recipient_policy": "public_accounts", "username": account.username,
                "password": account.password, "ca_pem": std::str::from_utf8(&ca_pem).unwrap(),
                "proof_key_hex": "63".repeat(32)
            });
            fs::write(&config_path, serde_json::to_vec(&config).unwrap()).unwrap();
            fs::set_permissions(&config_path, fs::Permissions::from_mode(0o600)).unwrap();
            super::super::open_configured(Arc::clone(&site), &config_path).unwrap()
        } else {
            let account = (transport == TestTransport::ControlledRelay).then(fixture_account);
            super::super::open_staging(Arc::clone(&site), relay_address, &ca_pem, account).unwrap()
        };
        let routes = super::super::super::signup_routes(Some(Arc::clone(&signup)));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server_site = Arc::clone(&site);
        let server = tokio::spawn(async move {
            axum::serve(listener, router_with_accounts(server_site, routes))
                .await
                .unwrap();
        });

        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap();
        let post = |path: &str| {
            client
                .post(format!("{base}/api/auth/{path}"))
                .header(header::HOST, APEX)
                .header(header::ORIGIN, APEX_ORIGIN)
        };
        let begin = post("signup/code/request")
            .json(&json!({"email": recipient}))
            .send()
            .await
            .unwrap();
        assert_eq!(begin.status(), StatusCode::ACCEPTED);
        assert_eq!(begin.headers()[header::CACHE_CONTROL], "no-store");
        let cookie = begin.headers()[header::SET_COOKIE]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_owned();
        let begin: Value = begin.json().await.unwrap();
        let flow = begin["flow"].as_str().unwrap();
        assert_eq!(begin, json!({"flow": flow}));
        let code = timeout(Duration::from_secs(3), code)
            .await
            .unwrap()
            .unwrap();
        assert!(
            timeout(Duration::from_secs(2), receipt)
                .await
                .unwrap()
                .unwrap()
                .data
        );
        // The code is in the catcher even if the TCP session did not observe
        // the relay's final acknowledgement. Wait for the real sender outcome
        // to reach the proof store, not just for the mailbox bytes.
        drop(
            timeout(Duration::from_secs(8), signup.requests.acquire_many(2))
                .await
                .unwrap()
                .unwrap(),
        );
        let finish = || {
            post("signup/code/finish")
                .header(header::COOKIE, &cookie)
                .json(&json!({
                    "email": recipient, "flow": flow, "code": code, "password": PASSWORD
                }))
        };
        let finished = finish().send().await.unwrap();
        if accepted {
            assert_eq!(finished.status(), StatusCode::CREATED);
            let member: Value = finished.json().await.unwrap();
            assert_eq!(
                member,
                json!({"id": member["id"], "identifier": recipient, "role": "member"})
            );
        } else {
            assert_eq!(finished.status(), StatusCode::BAD_REQUEST);
        }
        assert_eq!(
            finish().send().await.unwrap().status(),
            StatusCode::BAD_REQUEST
        );
        let login = post("sign-in")
            .json(&json!({"identifier": recipient, "password": PASSWORD}))
            .send()
            .await
            .unwrap();
        if accepted {
            assert_eq!(login.status(), StatusCode::OK);
            assert_eq!(login.json::<Value>().await.unwrap()["role"], "member");
        } else {
            assert_eq!(login.status(), StatusCode::UNAUTHORIZED);
        }

        if transport == TestTransport::PublicAccounts {
            use crate::web::accounts::configured_routes;
            assert!(configured_routes(Arc::clone(&site), Some(&config_path)).is_ok());
            let mut config: Value =
                serde_json::from_slice(&fs::read(&config_path).unwrap()).unwrap();
            let valid = config.clone();
            for (field, value) in [
                ("proof_key_hex", "64".repeat(32)),
                ("proof_key_hex", "00".repeat(32)),
                ("proof_key_hex", "invalid".to_owned()),
                ("tls_name", "wrong.example".to_owned()),
                ("sender", "other@example.test".to_owned()),
                ("recipient_policy", "controlled".to_owned()),
                ("username", String::new()),
                ("password", String::new()),
                ("ca_pem", "malformed".to_owned()),
            ] {
                config[field] = json!(value);
                fs::write(&config_path, serde_json::to_vec(&config).unwrap()).unwrap();
                assert!(
                    configured_routes(Arc::clone(&site), Some(&config_path)).is_err(),
                    "accepted {field}"
                );
                config = valid.clone();
            }
            fs::write(&config_path, serde_json::to_vec(&valid).unwrap()).unwrap();
            assert!(configured_routes(Arc::clone(&site), Some(&config_path)).is_ok());
        }

        server.abort();
        assert!(server.await.unwrap_err().is_cancelled());
        if matches!(mode, Mode::LostDataAck) {
            smtp.abort();
            assert!(smtp.await.unwrap_err().is_cancelled());
        } else {
            timeout(Duration::from_secs(2), smtp)
                .await
                .unwrap()
                .unwrap();
        }
    }

    #[tokio::test]
    async fn an_accepted_smtp_code_creates_one_disposable_member_via_http() {
        exercise_signup_over_smtp(Mode::Accept, true, TestTransport::Catcher).await;
    }

    #[tokio::test]
    async fn vps_relay_mode_authenticates_the_bapx_mail_name_and_creates_only_a_member() {
        exercise_signup_over_smtp(Mode::Accept, true, TestTransport::ControlledRelay).await;
    }

    #[tokio::test]
    async fn caught_smtp_bytes_without_acceptance_are_not_registration_proof() {
        exercise_signup_over_smtp(Mode::DataRefused, false, TestTransport::Catcher).await;
        exercise_signup_over_smtp(Mode::LostDataAck, false, TestTransport::Catcher).await;
    }

    #[tokio::test]
    async fn configured_account_mail_uses_tls_and_reopens_with_the_same_key() {
        exercise_signup_over_smtp(Mode::Accept, true, TestTransport::PublicAccounts).await;
    }

    #[test]
    fn the_fixture_cannot_be_configured_for_external_smtp() {
        let cert = CertFixture::create();
        let external: SocketAddr = "192.0.2.1:587".parse().unwrap();
        assert!(
            SignupSmtpSender::for_catcher(external, &fs::read(cert.0.join("ca.pem")).unwrap(),)
                .is_err()
        );
    }

    #[tokio::test]
    async fn vps_relay_mode_rejects_any_mailbox_outside_the_controlled_inbox() {
        let cert = CertFixture::create();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let sender = SignupSmtpSender::for_vps_relay(
            listener.local_addr().unwrap(),
            &fs::read(cert.0.join("ca.pem")).unwrap(),
            fixture_account(),
        )
        .unwrap();
        let send = tokio::task::spawn_blocking(move || {
            sender.deliver(MailPurpose::Signup, "other@example.test", "", ATTEMPT, CODE)
        });
        let connected = async {
            timeout(Duration::from_millis(250), listener.accept())
                .await
                .is_ok()
        };
        let (result, connected) = tokio::join!(send, connected);
        assert_eq!(result.unwrap(), Err(DeliveryFailed::Rejected));
        assert!(!connected);
    }
}

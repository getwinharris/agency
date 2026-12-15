//! Member recovery through a previously verified mailbox. Mounted only with the mail service.
use super::*;
use std::fs::OpenOptions;

const COOKIE_NAME: &str = "__Host-bapx-recovery";
const RESET_INVALID: Failure = Failure(
    StatusCode::BAD_REQUEST,
    "This password reset code is invalid or expired.",
);

pub(super) fn routes() -> Router<Arc<Site>> {
    Router::new()
        .route("/recovery/password/request", post(request_password))
        .route("/recovery/password/finish", post(finish_password))
        .route("/recovery/username/request", post(request_username))
}

// Keep proof of ownership outside accounts.json: older readers reject unknown
// member fields. The marker name binds the canonical address to its unique ID;
// a removed/recreated account cannot inherit the previous member's attestation.
fn marker(accounts: &Accounts, address: &str, member_id: &str) -> PathBuf {
    accounts.file.with_file_name(format!(
        "verified-mail-{}",
        token_digest(&format!("{member_id}\0{address}"))
    ))
}

pub(super) fn verified(accounts: &Accounts, address: &str, id: &str) -> io::Result<bool> {
    match marker(accounts, address, id).symlink_metadata() {
        Ok(meta) if meta.is_file() && meta.len() == 0 && meta.permissions().mode() & 0o077 == 0 => {
            Ok(true)
        }
        Ok(_) => Err(io::Error::other("Invalid private mailbox attestation")),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err),
    }
}

pub(super) fn mark_verified(accounts: &Accounts, principal: &Principal) -> io::Result<()> {
    let path = marker(accounts, &principal.identifier, &principal.id);
    let file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&path)?;
    file.sync_all()?;
    File::open(path.parent().ok_or_else(invalid_store)?)?.sync_all()
}

async fn request_password(
    Extension(service): Extension<Arc<Signup>>,
    State(site): State<Arc<Site>>,
    headers: HeaderMap,
    uri: Uri,
    input: Result<Json<RequestCode>, JsonRejection>,
) -> Result<Response, Failure> {
    request(service, site, headers, uri, input, MailPurpose::Password)
}

async fn request_username(
    Extension(service): Extension<Arc<Signup>>,
    State(site): State<Arc<Site>>,
    headers: HeaderMap,
    uri: Uri,
    input: Result<Json<RequestCode>, JsonRejection>,
) -> Result<Response, Failure> {
    request(service, site, headers, uri, input, MailPurpose::Identifier)
}

fn request(
    service: Arc<Signup>,
    site: Arc<Site>,
    headers: HeaderMap,
    uri: Uri,
    input: Result<Json<RequestCode>, JsonRejection>,
    purpose: MailPurpose,
) -> Result<Response, Failure> {
    if !service.is_for_site(&site) {
        return Err(MISSING);
    }
    if uri.query().is_some() {
        return Err(INVALID);
    }
    let now = unix_seconds()?;
    let browser = named_cookie(&headers, COOKIE_NAME)
        .and_then(|token| service.parse_browser(&token, now))
        .map(Ok)
        .unwrap_or_else(|| service.fresh_browser(now))?;
    let flow = service.begin_for(&browser, &body(input)?.email, purpose)?;
    Ok((
        StatusCode::ACCEPTED,
        [(
            header::SET_COOKIE,
            format!(
                "{COOKIE_NAME}={}; Max-Age={}; {COOKIE_ATTRIBUTES}",
                browser.token,
                browser.expires - now
            ),
        )],
        Json(Receipt { flow }),
    )
        .into_response())
}

async fn finish_password(
    Extension(service): Extension<Arc<Signup>>,
    State(site): State<Arc<Site>>,
    headers: HeaderMap,
    uri: Uri,
    input: Result<Json<FinishCode>, JsonRejection>,
) -> Result<Response, Failure> {
    if !service.is_for_site(&site) {
        return Err(MISSING);
    }
    if uri.query().is_some() {
        return Err(INVALID);
    }
    let FinishCode {
        email,
        flow,
        code,
        password,
    } = body(input)?;
    let email = normalize_email(&email).ok_or(INVALID)?;
    if !valid_registration_password(&password) {
        return Err(INVALID);
    }
    let now = unix_seconds()?;
    let browser = named_cookie(&headers, COOKIE_NAME)
        .and_then(|token| service.parse_browser(&token, now))
        .ok_or(RESET_INVALID)?;
    if code.len() != 6
        || !code.bytes().all(|b| b.is_ascii_digit())
        || service.flow(&browser, &MailPurpose::Password.flow_scope(&email)) != flow
    {
        return Err(RESET_INVALID);
    }
    let permit = Arc::clone(&service.confirmations)
        .try_acquire_owned()
        .map_err(|_| LIMITED)?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let accounts = site.accounts.as_ref().ok_or(UNAVAILABLE)?;
        let op = site.admin.as_ref().map(|admin| admin.operator_username());
        let records = accounts.read().map_err(|_| UNAVAILABLE)?;
        let member = records.members.get(&email).ok_or(RESET_INVALID)?;
        let scope = MailPurpose::Password.member_scope(&email, &member.id);
        if browser.expires <= unix_seconds()?
            || reserved(&email, op)
            || !verified(accounts, &email, &member.id).map_err(|_| UNAVAILABLE)?
            || !service
                .ledger
                .consume(&scope, &flow, &code)
                .map_err(|_| UNAVAILABLE)?
        {
            return Err(RESET_INVALID);
        }
        let password = PasswordHash::derive(&password)?;
        accounts.update(|current| {
            let dst = current
                .members
                .get_mut(&email)
                .filter(|dst| dst.id == member.id)
                .ok_or(RESET_INVALID)?;
            dst.password = password;
            // Keep the account writer until the new hash is durable. Sign-in
            // rechecks the hash under that same writer before issuing a session.
            accounts
                .sessions
                .lock()
                .map_err(|_| UNAVAILABLE)?
                .retain(|_, s| s.principal.id != dst.id);
            Ok(())
        })
    })
    .await
    .map_err(|_| UNAVAILABLE)??;
    Ok((
        StatusCode::NO_CONTENT,
        [(
            header::SET_COOKIE,
            format!("{COOKIE_NAME}=; Max-Age=0; {COOKIE_ATTRIBUTES}"),
        )],
    )
        .into_response())
}

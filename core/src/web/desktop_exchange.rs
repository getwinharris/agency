//! Short-lived first-party desktop handoffs using Cloudroom's shipped protocol.
use axum::http::Uri;
use ring::{
    digest,
    rand::{SecureRandom, SystemRandom},
};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

const TTL: Duration = Duration::from_secs(5 * 60);
const LIMIT: usize = 128;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Member {
    pub id: String,
    pub email: String,
}

struct Request {
    callback: String,
    state: String,
    challenge: String,
    expires: Instant,
}

struct Confirmed {
    member: Member,
    challenge: String,
    expires: Instant,
}

#[derive(Default)]
struct Attempts {
    browser: HashMap<String, Request>,
    confirmed: HashMap<String, Confirmed>,
}

impl Attempts {
    fn expire(&mut self, now: Instant) {
        self.browser.retain(|_, request| request.expires > now);
        self.confirmed.retain(|_, request| request.expires > now);
    }
}

#[derive(Default)]
pub(super) struct DesktopExchange {
    attempts: Mutex<Attempts>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ExchangeFailure {
    Invalid,
    Full,
    Unavailable,
}

impl DesktopExchange {
    pub(super) fn start(
        &self,
        callback: String,
        state: String,
        challenge: String,
    ) -> Result<String, ExchangeFailure> {
        if !loopback_callback(&callback) || !exchange_secret(&state) || !exchange_secret(&challenge)
        {
            return Err(ExchangeFailure::Invalid);
        }
        let handle = random_secret()?;
        let now = Instant::now();
        let mut attempts = self
            .attempts
            .lock()
            .map_err(|_| ExchangeFailure::Unavailable)?;
        attempts.expire(now);
        if attempts.browser.len() + attempts.confirmed.len() >= LIMIT {
            return Err(ExchangeFailure::Full);
        }
        attempts.browser.insert(
            sha256(&handle),
            Request {
                callback,
                state,
                challenge,
                expires: now + TTL,
            },
        );
        Ok(handle)
    }

    pub(super) fn pending(&self, handle: &str) -> Result<bool, ExchangeFailure> {
        if !exchange_secret(handle) {
            return Ok(false);
        }
        let mut attempts = self
            .attempts
            .lock()
            .map_err(|_| ExchangeFailure::Unavailable)?;
        attempts.expire(Instant::now());
        Ok(attempts.browser.contains_key(&sha256(handle)))
    }

    pub(super) fn confirm(&self, handle: &str, member: Member) -> Result<String, ExchangeFailure> {
        if !exchange_secret(handle) {
            return Err(ExchangeFailure::Invalid);
        }
        let code = random_secret()?;
        let mut attempts = self
            .attempts
            .lock()
            .map_err(|_| ExchangeFailure::Unavailable)?;
        attempts.expire(Instant::now());
        let request = attempts
            .browser
            .remove(&sha256(handle))
            .ok_or(ExchangeFailure::Invalid)?;
        attempts.confirmed.insert(
            sha256(&code),
            Confirmed {
                member,
                challenge: request.challenge,
                expires: request.expires,
            },
        );
        Ok(format!(
            "{}?state={}&code={code}",
            request.callback, request.state
        ))
    }

    pub(super) fn redeem(&self, code: &str, verifier: &str) -> Result<Member, ExchangeFailure> {
        if !exchange_secret(code) || !exchange_secret(verifier) {
            return Err(ExchangeFailure::Invalid);
        }
        let key = sha256(code);
        let verifier = sha256(verifier);
        let mut attempts = self
            .attempts
            .lock()
            .map_err(|_| ExchangeFailure::Unavailable)?;
        attempts.expire(Instant::now());
        let accepted = attempts
            .confirmed
            .get(&key)
            .is_some_and(|confirmed| crate::api::same_token(&verifier, &confirmed.challenge));
        if !accepted {
            return Err(ExchangeFailure::Invalid);
        }
        attempts
            .confirmed
            .remove(&key)
            .map(|confirmed| confirmed.member)
            .ok_or(ExchangeFailure::Invalid)
    }
}

fn loopback_callback(value: &str) -> bool {
    if value.len() > 96 {
        return false;
    }
    let Ok(uri) = value.parse::<Uri>() else {
        return false;
    };
    let Some(port) = uri.port_u16().filter(|port| *port > 0 && *port != 80) else {
        return false;
    };
    value == format!("http://127.0.0.1:{port}/cloudroom/return")
}

pub(super) fn exchange_secret(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

pub(super) fn random_secret() -> Result<String, ExchangeFailure> {
    let mut bytes = [0; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| ExchangeFailure::Unavailable)?;
    Ok(hexadecimal(&bytes))
}

pub(super) fn sha256(value: &str) -> String {
    hexadecimal(digest::digest(&digest::SHA256, value.as_bytes()).as_ref())
}

fn hexadecimal(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const CALLBACK: &str = "http://127.0.0.1:39881/cloudroom/return";

    #[test]
    fn exact_loopback_only() {
        assert!(loopback_callback(CALLBACK));
        for callback in [
            "https://127.0.0.1:39881/cloudroom/return",
            "http://localhost:39881/cloudroom/return",
            "http://127.0.0.1@bapx.in:39881/cloudroom/return",
            "http://127.0.0.1:39881/cloudroom/return?k=value",
            "http://127.0.0.1:39881/cloudroom/return#fragment",
            "http://127.0.0.1:0/cloudroom/return",
            "http://127.0.0.1:80/cloudroom/return",
            "http://127.0.0.1:39881/other",
        ] {
            assert!(!loopback_callback(callback), "{callback}");
        }
    }

    #[test]
    fn one_confirm_and_one_redeem_with_the_pinned_verifier() {
        let exchange = DesktopExchange::default();
        let verifier = random_secret().unwrap();
        let state = random_secret().unwrap();
        let handle = exchange
            .start(CALLBACK.into(), state.clone(), sha256(&verifier))
            .unwrap();
        let member = Member {
            id: "d3c8f071-0a62-446a-8a77-b227bd91712a".into(),
            email: "member@example.test".into(),
        };
        assert!(exchange.pending(&handle).unwrap());
        let callback = exchange.confirm(&handle, member.clone()).unwrap();
        assert!(!exchange.pending(&handle).unwrap());
        assert_eq!(
            exchange.confirm(&handle, member.clone()),
            Err(ExchangeFailure::Invalid)
        );
        let expected = format!("{CALLBACK}?state={state}&code=");
        let code = callback.strip_prefix(&expected).unwrap();
        assert_eq!(
            exchange.redeem(code, &random_secret().unwrap()),
            Err(ExchangeFailure::Invalid)
        );
        assert_eq!(exchange.redeem(code, &verifier), Ok(member));
        assert_eq!(
            exchange.redeem(code, &verifier),
            Err(ExchangeFailure::Invalid)
        );
    }

    #[test]
    fn expired_browser_handoff_is_removed() {
        let exchange = DesktopExchange::default();
        let handle = exchange
            .start(
                CALLBACK.into(),
                random_secret().unwrap(),
                random_secret().unwrap(),
            )
            .unwrap();
        exchange
            .attempts
            .lock()
            .unwrap()
            .browser
            .get_mut(&sha256(&handle))
            .unwrap()
            .expires = Instant::now() - Duration::from_millis(1);
        assert!(!exchange.pending(&handle).unwrap());
        assert!(exchange.attempts.lock().unwrap().browser.is_empty());
    }
}

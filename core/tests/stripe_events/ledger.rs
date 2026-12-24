//! Test-mode subscription reconciliation, deliberately outside serve-web.
use ring::hmac;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    io::{self, Write},
    os::unix::fs::OpenOptionsExt,
    path::Path,
};

#[derive(Debug, PartialEq)]
pub enum Reject {
    Signature,
    Payload,
    Binding,
    Retry,
}

impl From<io::Error> for Reject {
    fn from(_: io::Error) -> Self {
        Self::Retry
    }
}

fn authenticate(key: &hmac::Key, header: &str, body: &[u8], now: u64) -> bool {
    if body.len() > 256 * 1024 || header.len() > 4096 {
        return false;
    }
    let mut parts = header
        .split(',')
        .filter_map(|field| field.trim().strip_prefix("t="));
    let Some(timestamp) = parts.next() else {
        return false;
    };
    if parts.next().is_some()
        || !timestamp.bytes().all(|c| c.is_ascii_digit())
        || !timestamp
            .parse::<u64>()
            .is_ok_and(|time| time.abs_diff(now) <= 300)
    {
        return false;
    }
    let signed = [timestamp.as_bytes(), b".", body].concat();
    header
        .split(',')
        .filter_map(|field| field.trim().strip_prefix("v1="))
        .any(|hex| {
            if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                return false;
            }
            let mut bytes = [0; 32];
            for (pos, byte) in bytes.iter_mut().enumerate() {
                let Ok(value) = u8::from_str_radix(&hex[2 * pos..2 * pos + 2], 16) else {
                    return false;
                };
                *byte = value;
            }
            hmac::verify(key, &signed, &bytes).is_ok()
        })
}

#[derive(Default, Deserialize, Serialize)]
pub struct State {
    pub access: BTreeMap<String, String>,
    pub events: BTreeSet<String>,
}

#[derive(Debug, PartialEq)]
pub enum Outcome {
    Applied,
    Duplicate,
    Ignored,
}

pub struct Ledger<'a> {
    pub dir: &'a Path,
    pub key: &'a hmac::Key,
    // Pre-provisioned by the server. A webhook never supplies a workspace.
    pub bindings: &'a [(&'a str, &'a str, &'a str)],
    pub plans: &'a [(&'a str, &'a str)],
}

impl Ledger<'_> {
    pub fn read(&self) -> Result<State, Reject> {
        match File::open(self.dir.join("ledger.json")) {
            Ok(file) => serde_json::from_reader(file).map_err(|_| Reject::Retry),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(State::default()),
            Err(e) => Err(e.into()),
        }
    }

    pub fn deliver(
        &self,
        header: &str,
        raw: &[u8],
        now: u64,
        // Read a fresh Test subscription under the lock, never trust event order.
        current: impl FnOnce(&str) -> Option<Value>,
    ) -> Result<Outcome, Reject> {
        if !authenticate(self.key, header, raw, now) {
            return Err(Reject::Signature);
        }
        let event: Value = serde_json::from_slice(raw).map_err(|_| Reject::Payload)?;
        if event["object"] != "event"
            || event["livemode"] != false
            || !event["account"].is_null()
            || !event["context"].is_null()
        {
            return Err(Reject::Payload);
        }
        let id = event["id"]
            .as_str()
            .filter(|v| v.starts_with("evt_") && v.len() > 4)
            .ok_or(Reject::Payload)?;
        let object = &event["data"]["object"];
        let sub = match event["type"].as_str() {
            Some(
                "customer.subscription.created"
                | "customer.subscription.updated"
                | "customer.subscription.deleted",
            ) if object["object"] == "subscription" => &object["id"],
            Some("invoice.paid" | "invoice.payment_failed") if object["object"] == "invoice" => {
                let parent = &object["parent"]["subscription_details"]["subscription"];
                if parent.is_null() {
                    &object["subscription"]
                } else {
                    parent
                }
            }
            _ => return Ok(Outcome::Ignored),
        };
        let mut matches = self.bindings.iter().filter(|(_, customer, subscription)| {
            object["customer"] == *customer && sub == *subscription
        });
        let &(workspace, customer, subscription) = matches.next().ok_or(Reject::Binding)?;
        if matches.next().is_some()
            || self
                .bindings
                .iter()
                .filter(|(name, _, _)| *name == workspace)
                .count()
                != 1
        {
            return Err(Reject::Binding);
        }

        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .mode(0o600)
            .open(self.dir.join("lock"))?;
        lock.lock()?;
        let mut state = self.read()?;
        if !state.events.insert(id.into()) {
            return Ok(Outcome::Duplicate);
        }
        let snapshot = current(subscription).ok_or(Reject::Retry)?;
        if snapshot["object"] != "subscription"
            || snapshot["livemode"] != false
            || snapshot["id"] != subscription
            || snapshot["customer"] != customer
        {
            return Err(Reject::Binding);
        }
        state.access.remove(workspace);
        let items = &snapshot["items"];
        let item = &items["data"][0];
        // A positive grant requires the current, paid, single-item subscription.
        if snapshot["status"] == "active"
            && snapshot["latest_invoice"]["status"] == "paid"
            && snapshot["pause_collection"].is_null()
            && items["has_more"] == false
            && items["data"].as_array().is_some_and(|a| a.len() == 1)
            && item["quantity"] == 1
            && item["current_period_end"]
                .as_u64()
                .is_some_and(|end| end > now)
            && item["price"]["livemode"] == false
            && let Some((_, plan)) = self.plans.iter().find(|(id, _)| item["price"]["id"] == *id)
        {
            state.access.insert(workspace.into(), (*plan).into());
        }
        let tmp = self.dir.join("pending");
        let mut file = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(&serde_json::to_vec(&state).map_err(|_| Reject::Retry)?)?;
        file.sync_all()?;
        fs::rename(tmp, self.dir.join("ledger.json"))?;
        File::open(self.dir)?.sync_all()?;
        Ok(Outcome::Applied)
    }
}

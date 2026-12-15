//! Disposable Stripe Test webhook rehearsal. No production route or real customer.
#![cfg(unix)]

#[path = "stripe_events/ledger.rs"]
mod ledger;
use axum::{
    Router,
    body::Bytes,
    http::{HeaderMap, StatusCode},
    routing::post,
};
use ledger::{Ledger, Outcome, Reject};
use ring::{
    hmac,
    rand::{SecureRandom, SystemRandom},
};
use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::DirBuilderExt,
    path::PathBuf,
    sync::{Arc, Mutex},
};

const NOW: u64 = 1_800_000_000;
const BINDINGS: &[(&str, &str, &str)] = &[("studio", "cus_a", "sub_a"), ("shop", "cus_b", "sub_b")];
const PLANS: &[(&str, &str)] = &[("price_a", "Smart"), ("price_b", "Pro"), ("price_c", "Max")];

struct Fixture {
    dir: PathBuf,
    key: hmac::Key,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.dir).unwrap();
    }
}
impl Fixture {
    fn new() -> Self {
        let rng = SystemRandom::new();
        let mut nonce = [0; 16];
        rng.fill(&mut nonce).unwrap();
        let dir =
            std::env::temp_dir().join(format!("stripe-test-{:x}", u128::from_le_bytes(nonce)));
        fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
        Self {
            dir,
            key: hmac::Key::generate(hmac::HMAC_SHA256, &rng).unwrap(),
        }
    }
    fn ledger(&self) -> Ledger<'_> {
        Ledger {
            dir: &self.dir,
            key: &self.key,
            bindings: BINDINGS,
            plans: PLANS,
        }
    }
    fn sign(&self, raw: &[u8], time: u64) -> String {
        let tag = hmac::sign(&self.key, &[format!("{time}.").as_bytes(), raw].concat());
        let hex = tag
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        format!("t={time},v1={hex}")
    }
}

fn event(id: &str, kind: &str) -> Value {
    let object = if kind.starts_with("invoice.") {
        json!({"object":"invoice","customer":"cus_a","parent":{"subscription_details":{"subscription":"sub_a"}}})
    } else {
        json!({"object":"subscription","customer":"cus_a","id":"sub_a","metadata":{"workspace":"shop"}})
    };
    json!({"object":"event","livemode":false,"id":id,"type":kind,"data":{"object":object}})
}
fn paid() -> Value {
    json!({"object":"subscription","id":"sub_a","customer":"cus_a","livemode":false,
        "status":"active","latest_invoice":{"status":"paid"},"items":{"has_more":false,
        "data":[{"quantity":1,"current_period_end":NOW+3600,"price":{"id":"price_a","livemode":false}}]}})
}

#[test]
fn rejects_unsigned_stale_other_merchant_and_cross_workspace_events() {
    let f = Fixture::new();
    let ledger = f.ledger();
    let initial = event("evt_a", "customer.subscription.created");
    let body = initial.to_string();
    let raw = body.as_bytes();
    let valid = f.sign(raw, NOW);
    for bad in [
        "".to_owned(),
        valid.replace("v1=", "v0="),
        f.sign(raw, NOW - 301),
        f.sign(raw, NOW + 301),
        format!("{valid},t={NOW}"),
        f.sign(format!(" {body}").as_bytes(), NOW),
        Fixture::new().sign(raw, NOW),
    ] {
        assert_eq!(
            ledger.deliver(&bad, raw, NOW, |_| panic!()),
            Err(Reject::Signature)
        );
    }
    for (path, value) in [
        ("account", json!("acct_other")),
        ("context", json!("context")),
        ("livemode", json!(true)),
    ] {
        let mut other = initial.clone();
        other[path] = value;
        let raw = serde_json::to_vec(&other).unwrap();
        assert_eq!(
            ledger.deliver(&f.sign(&raw, NOW), &raw, NOW, |_| panic!()),
            Err(Reject::Payload)
        );
    }
    let mut other = initial.clone();
    other["data"]["object"]["customer"] = json!("cus_b");
    let raw2 = serde_json::to_vec(&other).unwrap();
    assert_eq!(
        ledger.deliver(&f.sign(&raw2, NOW), &raw2, NOW, |_| panic!()),
        Err(Reject::Binding)
    );
    let mut wrong = paid();
    wrong["id"] = json!("sub_b");
    assert_eq!(
        ledger.deliver(&valid, raw, NOW, |_| Some(wrong)),
        Err(Reject::Binding)
    );
    assert!(ledger.read().unwrap().events.is_empty());
    assert_eq!(
        ledger.deliver(&format!("v1=bad,{valid}"), raw, NOW, |_| Some(paid())),
        Ok(Outcome::Applied)
    );
}

#[test]
fn concurrent_delivery_has_one_commit_and_reopens_without_reapplying() {
    let f = Fixture::new();
    let raw = serde_json::to_vec(&event("evt_concurrent", "invoice.paid")).unwrap();
    let sig = f.sign(&raw, NOW);
    std::thread::scope(|scope| {
        let workers: Vec<_> = (0..5)
            .map(|_| {
                scope.spawn(|| {
                    f.ledger()
                        .deliver(&sig, &raw, NOW, |_| Some(paid()))
                        .unwrap()
                })
            })
            .collect();
        assert_eq!(
            workers
                .into_iter()
                .map(|w| w.join().unwrap())
                .filter(|o| *o == Outcome::Applied)
                .count(),
            1
        );
    });
    assert_eq!(
        f.ledger().deliver(&sig, &raw, NOW, |_| panic!()),
        Ok(Outcome::Duplicate)
    );
    assert_eq!(f.ledger().read().unwrap().events.len(), 1);
}

#[tokio::test]
async fn loopback_reconciles_current_test_subscription_instead_of_event_order() {
    let f = Arc::new(Fixture::new());
    // A real grant for another workspace must survive every transition.
    let mut shop = event("evt_shop", "customer.subscription.created");
    shop["data"]["object"]["customer"] = json!("cus_b");
    shop["data"]["object"]["id"] = json!("sub_b");
    let raw = serde_json::to_vec(&shop).unwrap();
    let mut max = paid();
    max["id"] = json!("sub_b");
    max["customer"] = json!("cus_b");
    max["items"]["data"][0]["price"]["id"] = json!("price_c");
    f.ledger()
        .deliver(&f.sign(&raw, NOW), &raw, NOW, |_| Some(max))
        .unwrap();
    let current = Arc::new(Mutex::new(None::<Value>));
    let fixture = f.clone();
    let source = current.clone();
    let app = Router::new().route(
        "/events",
        post(move |headers: HeaderMap, body: Bytes| async move {
            let signature = headers
                .get("stripe-signature")
                .and_then(|h| h.to_str().ok())
                .unwrap_or_default();
            match fixture.ledger().deliver(signature, &body, NOW, |id| {
                assert_eq!(id, "sub_a");
                source.lock().unwrap().clone()
            }) {
                Ok(Outcome::Applied) => StatusCode::OK,
                Ok(_) => StatusCode::NO_CONTENT,
                Err(Reject::Retry) => StatusCode::SERVICE_UNAVAILABLE,
                Err(_) => StatusCode::BAD_REQUEST,
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/events", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let mut pro = paid();
    pro["items"]["data"][0]["price"]["id"] = json!("price_b");
    let mut overdue = pro.clone();
    overdue["status"] = json!("past_due");
    overdue["latest_invoice"]["status"] = json!("open");
    let mut canceled = pro.clone();
    canceled["status"] = json!("canceled");
    let mut unknown = paid();
    unknown["items"]["data"][0]["price"]["id"] = json!("price_unknown");
    let mut expired = paid();
    expired["items"]["data"][0]["current_period_end"] = json!(NOW);
    let mut open = paid();
    open["latest_invoice"]["status"] = json!("open");
    for (id, kind, snapshot, expected, access) in [
        ("evt_start", "invoice.paid", None, 503, None),
        (
            "evt_start",
            "invoice.paid",
            Some(paid()),
            200,
            Some("Smart"),
        ),
        (
            "evt_change",
            "customer.subscription.updated",
            Some(pro.clone()),
            200,
            Some("Pro"),
        ),
        (
            "evt_failure",
            "invoice.payment_failed",
            Some(overdue.clone()),
            200,
            None,
        ),
        ("evt_older", "invoice.paid", Some(overdue), 200, None),
        (
            "evt_recovered",
            "invoice.paid",
            Some(pro.clone()),
            200,
            Some("Pro"),
        ),
        (
            "evt_unknown",
            "customer.subscription.updated",
            Some(unknown),
            200,
            None,
        ),
        ("evt_open", "invoice.payment_failed", Some(open), 200, None),
        (
            "evt_expired",
            "customer.subscription.updated",
            Some(expired),
            200,
            None,
        ),
        ("evt_renew", "invoice.paid", Some(pro), 200, Some("Pro")),
        (
            "evt_cancel",
            "customer.subscription.deleted",
            Some(canceled.clone()),
            200,
            None,
        ),
        (
            "evt_early",
            "customer.subscription.created",
            Some(canceled),
            200,
            None,
        ),
        ("evt_start", "invoice.paid", Some(paid()), 204, None),
        (
            "evt_checkout",
            "checkout.session.completed",
            Some(paid()),
            204,
            None,
        ),
    ] {
        *current.lock().unwrap() = snapshot;
        let body = serde_json::to_vec(&event(id, kind)).unwrap();
        let response = client
            .post(&url)
            .header("Stripe-Signature", f.sign(&body, NOW))
            .body(body)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), expected, "{id}");
        let state = f.ledger().read().unwrap();
        assert_eq!(
            state.access.get("studio").map(String::as_str),
            access,
            "{id}"
        );
        assert_eq!(state.access.get("shop").map(String::as_str), Some("Max"));
    }
    assert_eq!(f.ledger().read().unwrap().events.len(), 12);
    server.abort();
}

use super::*;

fn cookie(response: &reqwest::Response) -> String {
    response.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned()
}

#[tokio::test]
async fn recovery_proofs_require_verified_members_and_revoke_existing_sessions() {
    let fixture = Fixture::new();
    let site = fixture.site();
    let accounts = site.accounts.as_ref().unwrap();
    let mailbox = Arc::new(Mailbox::default());
    let service = fixture.signup(Arc::clone(&site), Arc::clone(&mailbox));
    let browser = service.fresh_browser(unix_seconds().unwrap()).unwrap();
    let flow = service.begin(&browser, EMAIL).unwrap();
    let signup_code = delivered(&service, &mailbox, &flow).await;
    let principal = service
        .finish(&browser, EMAIL.into(), flow, signup_code, PASS.into())
        .await
        .unwrap();
    assert!(recovery::verified(accounts, EMAIL, &principal.id).unwrap());

    let legacy = "legacy@example.test";
    let invite = accounts.invite(legacy.into()).unwrap();
    accounts
        .accept_invite(
            &token_digest(&invite),
            PasswordHash::derive(PASS).unwrap(),
            Some(OPERATOR),
        )
        .unwrap();
    let (base, server) = start_router(Arc::clone(&site), Some(Arc::clone(&service))).await;
    let client = test_client();
    let post = |path: &str, values: serde_json::Value| {
        client
            .post(format!("{base}/api/auth/{path}"))
            .header(header::HOST, APEX)
            .header(header::ORIGIN, APEX_ORIGIN)
            .json(&values)
    };

    let sign_in = || post("sign-in", json!({"identifier":EMAIL,"password":PASS}));
    let prior = cookie(&sign_in().send().await.unwrap());
    for address in [legacy, OPERATOR, "absent@example.test"] {
        for kind in ["username", "password"] {
            let receipt = post(
                &format!("recovery/{kind}/request"),
                json!({"email":address}),
            )
            .send()
            .await
            .unwrap();
            assert_eq!(receipt.status(), StatusCode::ACCEPTED);
            assert!(cookie(&receipt).starts_with("__Host-bapx-recovery="));
            assert_eq!(
                receipt.json::<serde_json::Value>().await.unwrap()["flow"]
                    .as_str()
                    .unwrap()
                    .len(),
                32
            );
            idle(&service).await;
            assert!(mailbox.items.lock().unwrap().is_empty());
        }
    }
    let receipt = post("recovery/password/request", json!({"email":EMAIL}))
        .send()
        .await
        .unwrap();
    assert_eq!(receipt.status(), StatusCode::ACCEPTED);
    let browser_cookie = cookie(&receipt);
    let flow = receipt.json::<serde_json::Value>().await.unwrap()["flow"]
        .as_str()
        .unwrap()
        .to_owned();
    let code = delivered(&service, &mailbox, &flow).await;
    let ask_again = post("recovery/password/request", json!({"email":EMAIL}))
        .header(header::COOKIE, &browser_cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(ask_again.status(), StatusCode::ACCEPTED);
    idle(&service).await;
    assert!(mailbox.items.lock().unwrap().is_empty());

    let reminder = post("recovery/username/request", json!({"email":EMAIL}))
        .header(header::COOKIE, &browser_cookie)
        .send()
        .await
        .unwrap();
    let reminder_flow = reminder.json::<serde_json::Value>().await.unwrap()["flow"]
        .as_str()
        .unwrap()
        .to_owned();
    let reminder_code = delivered(&service, &mailbox, &reminder_flow).await;
    assert_ne!(reminder_flow, flow);
    const NEW: &str = "a different long reset password";
    let finish = |flow: &str, code: &str| {
        post(
            "recovery/password/finish",
            json!({"email":EMAIL,"flow":flow,"code":code,"password":NEW}),
        )
    };
    assert_eq!(
        finish(&flow, &code).send().await.unwrap().status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        finish(&reminder_flow, &reminder_code)
            .header(header::COOKIE, &browser_cookie)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    // Advance the private fixture ledger to just after this proof's lifetime.
    // A separate browser can now request a replacement, but the old proof stays unusable.
    let scope = MailPurpose::Password.member_scope(EMAIL, &principal.id);
    service
        .ledger
        .transaction(|state, now| {
            let row = state
                .recipients
                .get_mut(&service.ledger.recipient(&scope))
                .unwrap();
            row.proof.as_mut().unwrap().expires = now;
            *row.sent.last_mut().unwrap() = now - LIFETIME;
            Ok(((), true))
        })
        .unwrap();
    let next = post("recovery/password/request", json!({"email":EMAIL}))
        .send()
        .await
        .unwrap();
    let second_cookie = cookie(&next);
    let second_flow = next.json::<serde_json::Value>().await.unwrap()["flow"]
        .as_str()
        .unwrap()
        .to_owned();
    let second_code = delivered(&service, &mailbox, &second_flow).await;
    assert_eq!(
        finish(&flow, &code)
            .header(header::COOKIE, &browser_cookie)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    let (flow, code, browser_cookie) = (second_flow, second_code, second_cookie);
    assert_eq!(
        finish(&flow, &code)
            .header(header::COOKIE, &browser_cookie)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        finish(&flow, &code)
            .header(header::COOKIE, &browser_cookie)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        client
            .get(format!("{base}/api/auth/session"))
            .header(header::HOST, APEX)
            .header(header::COOKIE, prior)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        sign_in().send().await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        post("sign-in", json!({"identifier":EMAIL,"password":NEW}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    server.abort();
}

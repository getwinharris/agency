use super::*;

/// These descriptive fields are personal onboarding data. Only the authenticated
/// member identity determines the storage key. Memberships and grants live elsewhere.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Profile {
    organization_name: String,
    business_details: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Input {
    account_id: String,
    organization_name: String,
    business_details: String,
}

impl Profile {
    fn validated(name: &str, details: &str) -> Result<Self, Failure> {
        let name = name.trim();
        let details = details.trim();
        if name.is_empty()
            || name.chars().count() > 100
            || name.chars().any(char::is_control)
            || details.is_empty()
            || details.chars().count() > 240
            || details.chars().any(|c| c.is_control() && c != '\n')
        {
            return Err(Failure(
                StatusCode::BAD_REQUEST,
                "Enter an organization name (up to 100 characters) and business description (up to 240 characters).",
            ));
        }
        Ok(Self {
            organization_name: name.into(),
            business_details: details.into(),
        })
    }
}

fn member(site: &Site, headers: &HeaderMap) -> Result<Principal, Failure> {
    let accounts = site.accounts.as_ref().ok_or(UNAVAILABLE)?;
    let principal = accounts.principal(headers).ok_or(SIGN_IN)?;
    if principal.role != Role::Member {
        return Err(FORBIDDEN);
    }
    Ok(principal)
}

fn path(accounts: &Accounts, principal: &Principal) -> PathBuf {
    accounts.file.with_file_name(format!(
        "business-profile-{}.json",
        token_digest(&principal.id)
    ))
}

pub(super) async fn get(
    State(site): State<Arc<Site>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, Failure> {
    let principal = member(&site, &headers)?;
    work(site, move |_, accounts| {
        let profile: Option<Profile> = match admin_store::read_json(&path(accounts, &principal)) {
            Ok(profile) => Some(profile),
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            Err(_) => return Err(UNAVAILABLE),
        };
        Ok(Json(json!({"accountId": principal.id, "profile": profile})))
    })
    .await
}

pub(super) async fn save(
    State(site): State<Arc<Site>>,
    headers: HeaderMap,
    input: Result<Json<Input>, JsonRejection>,
) -> Result<Json<Profile>, Failure> {
    let principal = member(&site, &headers)?;
    let input = body(input)?;
    // A previous tab can still show the account that was signed out.
    if input.account_id != principal.id {
        return Err(Failure(
            StatusCode::CONFLICT,
            "Your signed-in account changed. Refresh this page before saving.",
        ));
    }
    let profile = Profile::validated(&input.organization_name, &input.business_details)?;
    work(site, move |_, accounts| {
        admin_store::write_json(&path(accounts, &principal), &profile).map_err(|_| UNAVAILABLE)?;
        Ok(Json(profile))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn bounded_fields_keep_plain_text_and_reject_invalid_values() {
        assert!(Profile::validated(&"é".repeat(100), &"工".repeat(240)).is_ok());
        for (name, detail) in [
            (" ", "Design"),
            ("Studio", "\n"),
            ("Line\nbreak", "Design"),
            ("Studio", "invalid\0control"),
            (&"名".repeat(101), "Design"),
            ("Studio", &"a".repeat(241)),
        ] {
            assert!(Profile::validated(name, detail).is_err());
        }
        let clean = Profile::validated("  Local & Co. ", " Designs\nand prints  ").unwrap();
        assert_eq!(clean.organization_name, "Local & Co.");
        assert_eq!(clean.business_details, "Designs\nand prints");
    }

    #[test]
    fn private_profiles_survive_account_reopen_without_changing_the_registry() {
        let dir = std::env::temp_dir().join(format!("bapx-profile-{}", member_id().unwrap()));
        let accounts = Accounts::open(&dir).unwrap();
        let principal = |id: String| Principal {
            id,
            identifier: "synthetic@example.test".into(),
            role: Role::Member,
        };
        let alice = principal(member_id().unwrap());
        let bob = principal(member_id().unwrap());
        let profile = Profile::validated("Studio", "Design").unwrap();
        admin_store::write_json(&path(&accounts, &alice), &profile).unwrap();
        drop(accounts);
        let reopened = Accounts::open(&dir).unwrap();
        let saved = path(&reopened, &alice);
        let stored: Profile = admin_store::read_json(&saved).unwrap();
        assert_eq!(stored.business_details, "Design");
        assert_eq!(
            saved.metadata().unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(!path(&reopened, &bob).exists());
        assert!(!reopened.file.exists());
        fs::remove_dir_all(dir).unwrap();
    }
}

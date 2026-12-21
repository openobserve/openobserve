// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

//! What the caller's own SSO session proves, for the staff checks enterprise makes.

use axum::http::HeaderMap;
use common::utils::jwt::{DexSubject, TokenPurpose, dex_subject, verify_dex_token};
use db::sso_binding::BindingState;
use o2_enterprise::enterprise::support_session::{
    REQUEST_PREFIXES, SUPPORT_SESSION_PREFIX, SessionFacts, register_session_facts,
};
use openobserve_core::{auth::cookie_session_id, session::NATIVE_SESSION_PREFIX};
use serde_json::Value;

pub fn register() {
    register_session_facts(|headers| Box::pin(session_facts(headers)));
}

/// Facts only from the cookie's live session row holding a Dex token that still verifies.
pub async fn session_facts(headers: HeaderMap) -> Option<SessionFacts> {
    let session_id = cookie_session_id(&headers)?;
    // The table, not the session cache: an ended session must prove nothing.
    let token = db::session::get_record(&session_id)
        .await
        .ok()??
        .access_token;
    if holds_no_dex_token(&token) {
        return None;
    }
    let exchange_connector = &o2_dex::config::get_config().token_exchange_connector_id;
    let purpose = TokenPurpose::Request { exchange_connector };
    let (res, decoded) = verify_dex_token(&token, purpose, true).await.ok()?;
    if !res.is_valid {
        return None;
    }
    let claims = decoded?.claims;
    let subject = dex_subject(claims.get("sub")?.as_str()?)?;
    Some(SessionFacts {
        binding_bound: binding_bound(&subject, &res.user_email),
        connector_id: subject.connector,
        email_verified: claims.get("email_verified") == Some(&Value::Bool(true)),
        email: res.user_email,
    })
}

/// Whether the node's binding cache holds `email` bound to exactly this connector and subject.
pub(crate) fn binding_bound(subject: &DexSubject, email: &str) -> bool {
    let entry = o2_dex::config::connector_policy()
        .get(&subject.connector)
        .cloned();
    let (identity, _) = super::sso_binding::identity_for(subject, entry.as_ref(), email);
    db::sso_binding::cached(email).is_some_and(|held| {
        held.find(&identity)
            .is_some_and(|binding| binding.state == BindingState::Bound)
    })
}

fn holds_no_dex_token(token: &str) -> bool {
    [
        NATIVE_SESSION_PREFIX,
        "Basic ",
        "Bearer ",
        SUPPORT_SESSION_PREFIX,
    ]
    .into_iter()
    .chain(REQUEST_PREFIXES)
    .any(|prefix| token.starts_with(prefix))
}

#[cfg(test)]
mod tests {
    use common::utils::jwt_test_keys;
    use config::utils::{base64, time::now_micros};
    use o2_dex::{config::JWKS, meta::auth::CachedJwks};

    use super::*;

    async fn seed_jwks() {
        let dex = o2_dex::config::get_config();
        JWKS.write().await.insert(
            format!("{}{}", dex.dex_url, dex.dex_keys_ep_suffix),
            CachedJwks {
                content: jwt_test_keys::jwks(),
                fetched_at: chrono::Utc::now(),
                max_age: std::time::Duration::from_secs(86_400),
                ..Default::default()
            },
        );
    }

    /// A Dex `sub` for `user_id` through the `local` connector.
    fn local_sub(user_id: &str) -> String {
        let mut proto = vec![0x0a, user_id.len() as u8];
        proto.extend(user_id.bytes());
        proto.extend([0x12, 5]);
        proto.extend(b"local");
        ::base64::Engine::encode(&::base64::engine::general_purpose::URL_SAFE_NO_PAD, proto)
    }

    /// A signed O2 sign-in token for `email` with `changes` applied; `null` removes a claim.
    fn dex_token(email: &str, changes: Value) -> String {
        let now = chrono::Utc::now().timestamp();
        let mut claims = serde_json::json!({
            "sub": local_sub(email),
            "aud": o2_dex::config::get_config().client_id,
            "email": email,
            "email_verified": true,
            "iat": now - 60,
            "exp": now + 3600,
        });
        let map = claims.as_object_mut().unwrap();
        for (name, value) in changes.as_object().unwrap() {
            match value {
                Value::Null => map.remove(name),
                _ => map.insert(name.clone(), value.clone()),
            };
        }
        jwt_test_keys::mint(&claims)
    }

    /// The headers of a browser whose cookie names a fresh session row holding `token`.
    async fn session_holding(token: &str) -> HeaderMap {
        let _ = infra::db::create_table().await;
        let session_id = format!("facts-{}", now_micros());
        let expires_at = now_micros() + 3_600_000_000;
        infra::table::sessions::set_with_expiry(&session_id, token, 0, expires_at)
            .await
            .unwrap();
        cookie_for(&session_id)
    }

    fn cookie_for(session_id: &str) -> HeaderMap {
        let tokens = format!(r#"{{"access_token":"session {session_id}","refresh_token":""}}"#);
        let mut headers = HeaderMap::new();
        let cookie = format!("auth_tokens={}", base64::encode(&tokens));
        headers.insert(axum::http::header::COOKIE, cookie.parse().unwrap());
        headers
    }

    async fn bind(email: &str) {
        let _ = infra::db::get_orm_client_rw().await;
        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        let _ = infra::table::users::add(infra::table::users::UserRecord {
            email: email.to_string(),
            first_name: String::new(),
            last_name: String::new(),
            password: String::new(),
            salt: String::new(),
            is_root: false,
            password_ext: None,
            user_type: config::meta::user::UserType::External,
            created_at: 0,
            updated_at: 0,
            must_reset_password: false,
            password_reset_reason: None,
            flagged_at: None,
            password_updated_at: None,
        })
        .await;
        let subject = dex_subject(&local_sub(email)).unwrap();
        let (identity, subject_kind) =
            super::super::sso_binding::identity_for(&subject, None, email);
        let now = now_micros();
        let binding = db::sso_binding::Binding {
            identity,
            email: email.to_string(),
            state: BindingState::Bound,
            subject_kind,
            bind_method: db::sso_binding::BindMethod::Sighting,
            remap_from: None,
            sign_up_token: None,
            account_key: None,
            row_region: None,
            rows: Default::default(),
            first: false,
            moved_to: None,
            retired_at: None,
            account_id: infra::table::users::get_id_by_email(email).await.unwrap(),
            created_at: now,
            updated_at: now,
        };
        db::sso_binding::commit(&binding, None, db::sso_binding::EmailGuard::Latest)
            .await
            .unwrap();
        db::sso_binding::cache().await.unwrap();
    }

    #[tokio::test]
    async fn lookup_gives_no_facts_for_an_unproven_session() {
        seed_jwks().await;
        let email = format!("unproven-{}@staff.test", now_micros());
        bind(&email).await;
        let hour_ago = chrono::Utc::now().timestamp() - 3600;
        let valid = dex_token(&email, serde_json::json!({}));
        let (head, _) = valid.rsplit_once('.').unwrap();
        let other = dex_token("other@staff.test", serde_json::json!({}));
        let (_, other_signature) = other.rsplit_once('.').unwrap();
        let unknown_kid = {
            let header = ::base64::Engine::encode(
                &::base64::engine::general_purpose::URL_SAFE_NO_PAD,
                r#"{"alg":"RS256","typ":"JWT","kid":"gone"}"#,
            );
            let (_, rest) = valid.split_once('.').unwrap();
            format!("{header}.{rest}")
        };
        let cases = [
            (
                "expired",
                dex_token(
                    &email,
                    serde_json::json!({"iat": hour_ago - 60, "exp": hour_ago}),
                ),
            ),
            (
                "wrong audience",
                dex_token(&email, serde_json::json!({"aud": "another-client"})),
            ),
            (
                "wrong authorized party",
                dex_token(&email, serde_json::json!({"azp": "another-client"})),
            ),
            ("unknown key", unknown_kid),
            ("bad signature", format!("{head}.{other_signature}")),
            ("native row", format!("{NATIVE_SESSION_PREFIX}{email}")),
            ("request row", format!("{}{{}}", REQUEST_PREFIXES[2])),
        ];
        for (name, token) in cases {
            seed_jwks().await;
            assert_eq!(
                session_facts(session_holding(&token).await).await,
                None,
                "{name}"
            );
        }
        assert_eq!(session_facts(HeaderMap::new()).await, None, "no cookie");
        assert_eq!(
            session_facts(cookie_for("no-such-session")).await,
            None,
            "no row"
        );
    }

    #[tokio::test]
    async fn lookup_gives_the_four_facts_for_a_valid_session() {
        seed_jwks().await;
        let run = now_micros();
        let (bound, unbound) = (
            format!("bound-{run}@staff.test"),
            format!("unbound-{run}@staff.test"),
        );
        bind(&bound).await;
        let facts = |email: &str, verified: bool, binding_bound: bool| SessionFacts {
            connector_id: "local".to_string(),
            email: email.to_string(),
            email_verified: verified,
            binding_bound,
        };
        for (email, changes, want) in [
            (&bound, serde_json::json!({}), facts(&bound, true, true)),
            (
                &bound,
                serde_json::json!({"email_verified": "true"}),
                facts(&bound, false, true),
            ),
            (
                &bound,
                serde_json::json!({"email_verified": null}),
                facts(&bound, false, true),
            ),
            (
                &unbound,
                serde_json::json!({}),
                facts(&unbound, true, false),
            ),
        ] {
            let headers = session_holding(&dex_token(email, changes.clone())).await;
            assert_eq!(
                session_facts(headers).await,
                Some(want),
                "{email} {changes}"
            );
        }
    }
}

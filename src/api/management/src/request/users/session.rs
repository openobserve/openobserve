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

//! Server sessions for password sign-ins: the browser cookie names a session, never a password.

use std::{collections::HashMap, sync::LazyLock};

use axum::http::HeaderMap;
use axum_extra::extract::cookie::{Cookie, SameSite};
use config::{
    get_config,
    utils::{base64, json, time::now_micros},
};
use openobserve_api_common::auth::validator::credential_holder;
use openobserve_core::{
    auth::{cookie_session_id, get_user_details, legacy_basic_cookie},
    session::{SessionKind, create_login_session, get_session, remove_session},
};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;

use crate::common::meta::user::AuthTokens;

/// A burst of requests carrying one legacy cookie must share one session, not mint one each.
const LEGACY_SWAP_REUSE_MICROS: i64 = 5 * 60 * 1_000_000;

// Keyed by a digest, so the plaintext credential of a legacy cookie never stays in memory.
static LEGACY_SWAPS: LazyLock<Mutex<HashMap<String, (String, i64)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// What a sign-in proved, so the session can be dropped if that proof stops holding.
pub enum Credential<'a> {
    Password(&'a str),
    /// A presigned link's derived credential, its `request_time` and its lifetime in seconds.
    Link(&'a str, &'a str, i64),
}

impl Credential<'_> {
    /// The secret and, for a link, its `request_time` and lifetime, as the recheck takes them.
    fn parts(&self) -> (&str, Option<(&str, i64)>) {
        match self {
            Credential::Password(secret) => (secret, None),
            Credential::Link(secret, request_time, expires_in) => {
                (secret, Some((request_time, *expires_in)))
            }
        }
    }
}

/// Mints a native session for a proven sign-in and returns the cookie naming it.
pub async fn sign_in(
    headers: &HeaderMap,
    email: &str,
    credential: Credential<'_>,
    login_at: i64,
    expires_at: time::OffsetDateTime,
) -> Option<Cookie<'static>> {
    // A sign-in replaces the session the browser brought, so a planted id cannot ride along.
    if let Some(previous) = cookie_session_id(headers)
        && let Err(e) = remove_session(&previous).await
    {
        log::error!("[SESSION] sign-in could not end the browser's previous session: {e}");
        return None;
    }
    let session_id = mint(email, &credential, login_at, expires_at).await?;
    Some(session_cookie(&session_id, expires_at))
}

/// The session cookie that replaces a still-valid pre-session `Basic` cookie, minted once per
/// burst.
pub async fn swap_legacy_cookie(headers: &HeaderMap) -> Option<Cookie<'static>> {
    let basic = legacy_basic_cookie(headers)?;
    let decoded = base64::decode(basic.strip_prefix("Basic ")?.trim()).ok()?;
    let (email, password) = get_user_details(decoded)?;
    let key = format!("{:x}", Sha256::digest(basic.as_bytes()));
    let now = now_micros();
    let expires_at = cookie_expiry().await;

    let mut swaps = LEGACY_SWAPS.lock().await;
    swaps.retain(|_, (_, minted_at)| now - *minted_at < LEGACY_SWAP_REUSE_MICROS);
    if let Some((session_id, _)) = swaps.get(&key)
        && get_session(session_id).await.is_some()
    {
        return Some(session_cookie(session_id, expires_at));
    }
    let stored_email = db::user::get_user_record(&email).await.ok()?.email;
    // A login time of 0 marks the session as never having seen a fresh sign-in.
    let session_id = mint(
        &stored_email,
        &Credential::Password(&password),
        0,
        expires_at,
    )
    .await?;
    swaps.insert(key, (session_id.clone(), now));
    Some(session_cookie(&session_id, expires_at))
}

/// When a session minted now should end, matching the sign-in cookie's lifetime.
pub async fn cookie_expiry() -> time::OffsetDateTime {
    time::OffsetDateTime::now_utc()
        + time::Duration::seconds(db::password_policy::cookie_max_age_secs().await)
}

/// When a login link's session ends: with a timed link, `expires_in` seconds after its
/// `request_time`, however long the browser keeps the cookie; else `expires_in` from now.
pub fn link_session_expiry(
    request_time_secs: i64,
    expires_in: i64,
) -> Option<time::OffsetDateTime> {
    if request_time_secs == 0 {
        time::OffsetDateTime::now_utc().checked_add(time::Duration::seconds(expires_in))
    } else {
        time::OffsetDateTime::from_unix_timestamp(request_time_secs.saturating_add(expires_in)).ok()
    }
}

fn session_cookie(session_id: &str, expires_at: time::OffsetDateTime) -> Cookie<'static> {
    let cfg = get_config();
    let tokens = json::to_string(&AuthTokens {
        access_token: format!("session {session_id}"),
        refresh_token: String::new(),
        login_id: None,
    })
    .unwrap_or_default();
    let mut cookie = Cookie::new("auth_tokens", base64::encode(&tokens));
    cookie.set_expires(expires_at);
    cookie.set_http_only(true);
    cookie.set_secure(cfg.auth.cookie_secure_only);
    cookie.set_path("/");
    if cfg.auth.cookie_same_site_lax {
        cookie.set_same_site(SameSite::Lax);
    } else {
        cookie.set_same_site(SameSite::None);
    }
    cookie
}

/// Mints a native session for the account `credential` proves now, and keeps it only while the
/// same account, not a recreation of its email, still holds that credential once the row exists.
async fn mint(
    email: &str,
    credential: &Credential<'_>,
    login_at: i64,
    expires_at: time::OffsetDateTime,
) -> Option<String> {
    let (secret, link) = credential.parts();
    // Only the account's password or link counts: a token keeps the narrower legacy check.
    let holder = credential_holder(email, secret, link).await?;
    mint_for(email, &holder, credential, login_at, expires_at).await
}

/// [`mint`] for the account `holder` proved before; a password change, removal or recreation that
/// landed after that proof but before the row, and so revoked nothing of ours, drops the session.
async fn mint_for(
    email: &str,
    holder: &str,
    credential: &Credential<'_>,
    login_at: i64,
    expires_at: time::OffsetDateTime,
) -> Option<String> {
    let expires_micros = expires_at.unix_timestamp().saturating_mul(1_000_000);
    let session_id =
        create_login_session(SessionKind::Native, email, None, login_at, expires_micros)
            .await
            .inspect_err(|e| log::error!("Failed to store the session of {email}: {e}"))
            .ok()?;
    let (secret, link) = credential.parts();
    if credential_holder(email, secret, link).await.as_deref() == Some(holder) {
        Some(session_id)
    } else {
        log::warn!("[SESSION] the account or credential of {email} changed during sign-in");
        // The id was never handed out, so a row left by a failed delete names nothing usable.
        if let Err(e) = remove_session(&session_id).await {
            log::error!("[SESSION] could not end the refused session of {email}: {e}");
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use config::meta::user::DBUser;
    use openobserve_core::{
        auth::{generate_presigned_url, get_hash},
        session::login_at,
    };

    use super::*;

    const PASSWORD: &str = "Complexpass#123";

    async fn seed_user(email: &str) {
        crate::request::security::tests::meta_store().await;
        let salt = "session-test-salt";
        db::user::add(&DBUser {
            email: email.to_string(),
            password: get_hash(PASSWORD, salt),
            salt: salt.to_string(),
            first_name: "native".to_string(),
            last_name: String::new(),
            is_external: false,
            organizations: vec![],
            password_ext: Some(get_hash(PASSWORD, &config::get_ext_auth_salt())),
        })
        .await
        .unwrap();
    }

    fn cookie_headers(access_token: &str) -> HeaderMap {
        let tokens = format!(r#"{{"access_token":"{access_token}","refresh_token":""}}"#);
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::COOKIE,
            format!("auth_tokens={}", base64::encode(&tokens))
                .parse()
                .unwrap(),
        );
        headers
    }

    fn session_of(cookie: &Cookie<'_>) -> String {
        let tokens: AuthTokens = json::from_str(&base64::decode(cookie.value()).unwrap()).unwrap();
        tokens
            .access_token
            .strip_prefix("session ")
            .unwrap()
            .to_string()
    }

    #[tokio::test]
    async fn sign_in_names_a_session_and_ends_the_browsers_previous_one() {
        let email = "session-sign-in@example.com";
        seed_user(email).await;
        let expiry = cookie_expiry().await;
        let previous = create_login_session(SessionKind::Native, email, None, 1, i64::MAX)
            .await
            .unwrap();

        let headers = cookie_headers(&format!("session {previous}"));
        let cookie = sign_in(&headers, email, Credential::Password(PASSWORD), 7, expiry)
            .await
            .unwrap();
        let session_id = session_of(&cookie);
        assert_eq!(
            get_session(&session_id).await,
            Some(format!("Native {email}"))
        );
        assert_eq!(login_at(&session_id).await, Some(7));
        assert_eq!(cookie.http_only(), Some(true));
        assert!(get_session(&previous).await.is_none(), "session fixation");

        // A credential the stored row no longer matches, as after a racing change, mints nothing.
        let stale = sign_in(
            &headers,
            email,
            Credential::Password("Oldpass#123"),
            7,
            expiry,
        )
        .await;
        assert!(stale.is_none());

        // The account was removed and recreated with the same password after the sign-in proved
        // it: the session it mints belongs to no one and is dropped.
        let holder = credential_holder(email, PASSWORD, None).await.unwrap();
        db::user::delete(email).await.unwrap();
        seed_user(email).await;
        let password = Credential::Password(PASSWORD);
        assert!(
            mint_for(email, &holder, &password, 7, expiry)
                .await
                .is_none()
        );
        let native = format!("Native {email}");
        let rows = infra::table::sessions::list().await.unwrap();
        assert!(!rows.iter().any(|row| row.access_token == native));
    }

    #[tokio::test]
    async fn legacy_basic_cookie_is_swapped_once() {
        let email = "session-legacy@example.com";
        seed_user(email).await;
        let legacy = |password: &str| {
            cookie_headers(&format!(
                "Basic {}",
                base64::encode(&format!("{email}:{password}"))
            ))
        };

        let first = swap_legacy_cookie(&legacy(PASSWORD)).await.unwrap();
        let second = swap_legacy_cookie(&legacy(PASSWORD)).await.unwrap();
        let session_id = session_of(&first);
        assert_eq!(session_id, session_of(&second), "a burst mints one session");
        assert_eq!(
            get_session(&session_id).await,
            Some(format!("Native {email}"))
        );
        assert_eq!(login_at(&session_id).await, Some(0));

        assert!(swap_legacy_cookie(&legacy("Wrongpass#123")).await.is_none());
        let swapped = cookie_headers(&format!("session {session_id}"));
        assert!(swap_legacy_cookie(&swapped).await.is_none());
    }

    #[tokio::test]
    async fn presigned_login_session_expires_with_the_link() {
        let email = "session-link@example.com";
        seed_user(email).await;
        let salt = config::get_ext_auth_salt();
        let now = time::OffsetDateTime::now_utc().unix_timestamp();
        let expires_in = 300;
        // (seconds since the link was made, whether its session is still live)
        for (age, live) in [(240, true), (301, false)] {
            let request_time = now - age;
            let url = generate_presigned_url(
                email,
                PASSWORD,
                &salt,
                "http://o2",
                expires_in,
                request_time,
            );
            let auth = url.split("auth=").nth(1).unwrap();
            let (_, credential) = get_user_details(base64::decode(auth).unwrap()).unwrap();
            let link_end = link_session_expiry(request_time, expires_in).unwrap();
            let request_time = request_time.to_string();
            let link = Credential::Link(&credential, &request_time, expires_in);
            let cookie = sign_in(&HeaderMap::new(), email, link, now_micros(), link_end)
                .await
                .unwrap();
            assert_eq!(cookie.expires_datetime(), Some(link_end), "{age}");
            let session_id = session_of(&cookie);
            assert_eq!(get_session(&session_id).await.is_some(), live, "{age}");
            if live {
                let row = db::session::get_record(&session_id).await.unwrap().unwrap();
                assert_eq!(row.expires_at, link_end.unix_timestamp() * 1_000_000);
            }
        }
    }
}

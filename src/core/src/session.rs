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

use ::db::session::{FAMILY_LEN, FAMILY_SESSION_ID_LEN, family_of};
pub use ::db::session::{NATIVE_SESSION_PREFIX, Standing, native_session_token};
use sha2::{Digest, Sha256};

use super::db;

// An SSO session id is its sign-in's family, a part each refresh draws anew and a digest of the
// refresh token it was minted with; all lowercase alphanumerics, 36 characters.
const REFRESH_BINDING_LEN: usize = 8;
const ID_ALPHABET: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
// 26 bytes encode to 35 characters: within the 36-character column, never a family id's length.
const NATIVE_ID_BYTES: usize = 26;

/// How the browser signed in, which decides what the session row holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionKind {
    /// A password sign-in; the row names the account and holds no credential.
    Native,
    /// An SSO sign-in; the row holds the IdP access token.
    Dex,
}

pub async fn get_session(session_id: &str) -> Option<String> {
    db::session::get(session_id).await.ok()
}

/// Mints a session and returns its id; `login_at` and `expires_at` are microseconds.
pub async fn create_login_session(
    kind: SessionKind,
    email: &str,
    token: Option<&str>,
    login_at: i64,
    expires_at: i64,
) -> anyhow::Result<String> {
    let value = match kind {
        SessionKind::Native => native_session_token(email),
        SessionKind::Dex => token
            .filter(|token| !token.is_empty())
            .ok_or_else(|| anyhow::anyhow!("an SSO session needs its access token"))?
            .to_string(),
    };
    let session_id = native_session_id();
    db::session::set_with_expiry(&session_id, &value, login_at, expires_at).await?;
    Ok(session_id)
}

/// Mints an SSO session that only the refresh token it was issued with can renew.
pub async fn create_dex_session(
    access_token: &str,
    refresh_token: &str,
    login_at: i64,
    expires_at: i64,
) -> anyhow::Result<String> {
    if access_token.is_empty() {
        anyhow::bail!("an SSO session needs its access token");
    }
    let session_id = bound_session_id(&random_id_part(FAMILY_LEN), refresh_token);
    db::session::set_with_expiry(&session_id, access_token, login_at, expires_at).await?;
    Ok(session_id)
}

/// Replaces the SSO session, while it still holds `old_token`, by one of the same family for the
/// refreshed tokens; else returns what became of it, as when another refresh won.
pub async fn renew_dex_session(
    old_session: &str,
    old_token: &str,
    access_token: &str,
    refresh_token: &str,
    expires_at: i64,
) -> anyhow::Result<Result<String, Standing>> {
    let Some(family) = family_of(old_session) else {
        anyhow::bail!("session {old_session} has no sign-in family to renew");
    };
    let session_id = bound_session_id(family, refresh_token);
    Ok(db::session::renew(
        old_session,
        old_token,
        &session_id,
        access_token,
        expires_at,
    )
    .await?
    .map(|()| session_id))
}

/// What became of a session a refresh presented, read from the store.
pub async fn session_standing(session_id: &str) -> anyhow::Result<Standing> {
    db::session::standing(session_id).await
}

/// A fresh session id in sign-in family `family` that commits to `refresh_token`.
pub fn bound_session_id(family: &str, refresh_token: &str) -> String {
    let fresh = FAMILY_SESSION_ID_LEN - FAMILY_LEN - REFRESH_BINDING_LEN;
    format!(
        "{family}{}{}",
        random_id_part(fresh),
        refresh_binding(refresh_token)
    )
}

/// Whether `refresh_token` is the one the session was minted with.
pub fn renews(session_id: &str, refresh_token: &str) -> bool {
    !refresh_token.is_empty()
        && family_of(session_id).is_some()
        && session_id.ends_with(&refresh_binding(refresh_token))
}

/// When the session's sign-in happened, in microseconds; 0 for a swapped legacy cookie.
pub async fn login_at(session_id: &str) -> Option<i64> {
    match db::session::get_record(session_id).await {
        Ok(record) => record.map(|session| session.created_at),
        Err(e) => {
            log::error!("Failed to read session {session_id}: {e}");
            None
        }
    }
}

/// Ends every native session of the account in this region and returns how many ended.
pub async fn revoke_user_sessions(email: &str) -> anyhow::Result<usize> {
    db::user::revoke_sessions(email).await
}

/// Ends a session and whatever a refresh replaced it with; `Ok(false)` when it was already gone,
/// as after a sign-out or a revoke.
pub async fn remove_session(session_id: &str) -> anyhow::Result<bool> {
    // A cookie may name a pending staff request; only its own routes may delete that row.
    #[cfg(feature = "enterprise")]
    if o2_enterprise::enterprise::support_session::keeps_row(session_id).await {
        return Ok(false);
    }
    db::session::end(session_id).await
}

fn refresh_binding(refresh_token: &str) -> String {
    let mut digest: String = Sha256::digest(format!("o2-dex-refresh-v1:{refresh_token}"))
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    digest.truncate(REFRESH_BINDING_LEN);
    digest
}

fn native_session_id() -> String {
    use base64::Engine;

    let bytes = config::utils::rand::random_bytes(NATIVE_ID_BYTES);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// `len` uniformly random characters of [`ID_ALPHABET`]; a session id is a bearer secret.
fn random_id_part(len: usize) -> String {
    let limit = u8::MAX - u8::MAX % ID_ALPHABET.len() as u8;
    std::iter::repeat_with(rand::random::<u8>)
        .filter(|byte| *byte < limit)
        .take(len)
        .map(|byte| ID_ALPHABET[byte as usize % ID_ALPHABET.len()] as char)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_minting_refresh_token_renews_a_session() {
        let session_id = bound_session_id(&random_id_part(FAMILY_LEN), "refresh-1");
        assert_eq!(session_id.len(), 36, "fills the session_id column");
        let unbound = config::ider::ksuid();
        let cases = [
            (session_id.as_str(), "refresh-1", true),
            (session_id.as_str(), "refresh-2", false),
            (session_id.as_str(), "", false),
            (unbound.as_str(), "refresh-1", false),
        ];
        for (session_id, refresh_token, renewable) in cases {
            assert_eq!(
                renews(session_id, refresh_token),
                renewable,
                "{session_id} {refresh_token}"
            );
        }
    }

    #[tokio::test]
    async fn a_sign_out_with_any_cookie_of_a_sign_in_ends_every_refresh_of_it() {
        infra::db::create_table().await.unwrap();
        infra::table::sessions::create_table().await.unwrap();
        let live = config::utils::time::now_micros() + 3_600_000_000;
        let token = |name: &str| format!("eyJ{name}.jwt.sig");
        let renew = |old: String, from: &'static str, to: &'static str| async move {
            renew_dex_session(&old, &token(from), &token(to), to, live)
                .await
                .unwrap()
        };
        let rows_of = |family: String| async move {
            infra::table::sessions::list()
                .await
                .unwrap()
                .into_iter()
                .filter(|session| session.session_id.starts_with(&family))
                .count()
        };

        // After two refreshes the replaced cookies lost to a live session; a sign-out with the
        // first ends the family and nothing else.
        let other = create_dex_session(&token("x"), "x", 1, live).await.unwrap();
        let native = create_login_session(SessionKind::Native, "n@example.com", None, 1, live)
            .await
            .unwrap();
        let old = create_dex_session(&token("a"), "a", 1, live).await.unwrap();
        let renewed = renew(old.clone(), "a", "a2").await.unwrap();
        let renewed_again = renew(renewed.clone(), "a2", "a3").await.unwrap();
        assert_eq!(family_of(&renewed_again), family_of(&old));
        assert!(
            get_session(&old).await.is_none(),
            "a replaced cookie signs nothing in"
        );
        assert!(get_session(&renewed).await.is_none());
        assert_eq!(session_standing(&old).await.unwrap(), Standing::Superseded);
        assert_eq!(
            session_standing(&renewed).await.unwrap(),
            Standing::Superseded
        );
        assert!(remove_session(&old).await.unwrap());
        assert!(get_session(&renewed_again).await.is_none());
        assert_eq!(rows_of(family_of(&old).unwrap().to_string()).await, 0);
        assert_eq!(session_standing(&old).await.unwrap(), Standing::Ended);
        assert_eq!(get_session(&other).await, Some(token("x")));
        assert!(get_session(&native).await.is_some());

        // A sign-out before the refresh lands leaves the refresh nothing to renew.
        let old = create_dex_session(&token("b"), "b", 1, live).await.unwrap();
        assert!(remove_session(&old).await.unwrap());
        assert_eq!(renew(old.clone(), "b", "b2").await, Err(Standing::Ended));
        assert_eq!(rows_of(family_of(&old).unwrap().to_string()).await, 0);

        // Of two refreshes that both read the session live, one renews and the other lost.
        let old = create_dex_session(&token("c"), "c", 1, live).await.unwrap();
        let first = renew(old.clone(), "c", "c2").await.unwrap();
        assert_eq!(
            renew(old.clone(), "c", "c3").await,
            Err(Standing::Superseded)
        );
        assert_eq!(get_session(&first).await, Some(token("c2")));
        assert_eq!(rows_of(family_of(&old).unwrap().to_string()).await, 1);

        // Once the live session has expired, a replaced cookie has nothing left to lose to.
        infra::table::sessions::set_with_expiry(&first, &token("c2"), 1, 0)
            .await
            .unwrap();
        assert_eq!(session_standing(&old).await.unwrap(), Standing::Ended);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn sign_out_does_not_delete_a_request_row() {
        use o2_enterprise::enterprise::support_session::REQUEST_PREFIXES;

        infra::db::create_table().await.unwrap();
        infra::table::sessions::create_table().await.unwrap();
        let live = config::utils::time::now_micros() + 3_600_000_000;
        for (n, prefix) in REQUEST_PREFIXES.into_iter().enumerate() {
            let id = format!("sr-{n:0>24}");
            let text = format!(r#"{prefix}{{"email":"e@x.io","org":"o","reason":"r"}}"#);
            infra::table::sessions::set_with_expiry(&id, &text, 0, live)
                .await
                .unwrap();
            assert!(!remove_session(&id).await.unwrap(), "{prefix}");
            let row = infra::table::sessions::get(&id).await.unwrap();
            assert_eq!(row.map(|row| row.access_token), Some(text), "{prefix}");
            infra::table::sessions::delete(&id).await.unwrap();
        }
    }
}

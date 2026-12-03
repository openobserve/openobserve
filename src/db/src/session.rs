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

use std::{
    future::Future,
    sync::{
        Arc, LazyLock,
        atomic::{AtomicI64, Ordering},
    },
    time::Duration,
};

use bytes::Bytes;
use common::infra::config::{USER_SESSIONS, USER_SESSIONS_EXPIRY};
use config::{RwHashMap, utils::time::now_micros};
use infra::db::{delete_from_db_coordinator, put_into_db_coordinator};
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::common::config::get_config as get_o2_config;

// Key prefix for session events in coordinator
pub const USER_SESSION_KEY: &str = "/user_sessions/";
/// A password sign-in's session row holds this prefix and the account's email, never a secret.
pub const NATIVE_SESSION_PREFIX: &str = "Native ";
/// How long a node trusts a cached session before reading its row again, so a lost eviction
/// event cannot keep a deleted session alive.
pub const CACHE_REVALIDATE_MICROS: i64 = 60 * 1_000_000;
/// A family session id is this many characters of the sign-in's family, then the per-refresh part.
pub const FAMILY_LEN: usize = 14;
/// Every family session id has this length, the `session_id` column's.
pub const FAMILY_SESSION_ID_LEN: usize = 36;
// Each failed eviction event is sent again this many times before the delete reports it.
const EVICTION_RESENDS: u32 = 2;

// When each cached session's row was read.
static CACHE_READ_AT: LazyLock<RwHashMap<String, i64>> = LazyLock::new(Default::default);
// Sessions this node saw deleted within the revalidation window; a read that raced the delete
// must not cache them, and an older read is re-checked by the window anyway.
static RECENTLY_DELETED: LazyLock<RwHashMap<String, i64>> = LazyLock::new(Default::default);
static RECENTLY_DELETED_PRUNED_AT: AtomicI64 = AtomicI64::new(0);

/// What became of a session a refresh presented, read from its row and its sign-in's family.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Standing {
    /// The row is live and holds this token.
    Live(String),
    /// Another refresh moved it to a live session of the same sign-in.
    Superseded,
    /// Signed out, revoked or expired.
    Ended,
}

pub async fn get(session_id: &str) -> Result<String, anyhow::Error> {
    match cached(session_id) {
        Some(Ok(token)) => return Ok(token),
        Some(Err(expires_at)) => return expire(session_id, expires_at).await,
        None => {}
    }
    log::debug!("Cache miss for user session, reading from db: {session_id}");
    let read_at = now_micros();
    match infra::table::sessions::get(session_id).await? {
        Some(session) if is_expired(session.expires_at) => {
            expire(session_id, session.expires_at).await
        }
        // Refused when a delete landed after the read: the row it read is gone.
        Some(session)
            if cache_session(
                session_id,
                &session.access_token,
                session.expires_at,
                read_at,
            ) =>
        {
            Ok(session.access_token)
        }
        _ => {
            evict(session_id);
            Err(anyhow::anyhow!("Session not found: {}", session_id))
        }
    }
}

/// What became of the session, read on the writer: a refresh moves the row, so a missing row with
/// a live one left in its family lost the race to that refresh.
pub async fn standing(session_id: &str) -> Result<Standing, anyhow::Error> {
    match infra::table::sessions::get(session_id).await? {
        Some(session) if !is_expired(session.expires_at) => {
            return Ok(Standing::Live(session.access_token));
        }
        _ => {}
    }
    let Some(family) = family_of(session_id) else {
        return Ok(Standing::Ended);
    };
    let (first, last) = family_range(family);
    let rows = infra::table::sessions::list_id_range(&first, &last).await?;
    let successor = rows
        .iter()
        .any(|row| row.session_id != session_id && !is_expired(row.expires_at));
    Ok(if successor {
        Standing::Superseded
    } else {
        Standing::Ended
    })
}

/// The session row itself, unlike `get`, which answers only the token.
pub async fn get_record(
    session_id: &str,
) -> Result<Option<infra::table::entity::sessions::Model>, anyhow::Error> {
    Ok(infra::table::sessions::get(session_id)
        .await?
        .filter(|session| !is_expired(session.expires_at)))
}

/// Creates or updates a session; `login_at` and `expires_at` are microseconds.
pub async fn set_with_expiry(
    session_id: &str,
    val: &str,
    login_at: i64,
    expires_at: i64,
) -> Result<(), anyhow::Error> {
    let written_at = now_micros();
    infra::table::sessions::set_with_expiry(session_id, val, login_at, expires_at).await?;
    let key = format!("{USER_SESSION_KEY}{session_id}");
    if let Err(e) = put_into_db_coordinator(&key, Bytes::new(), true, None).await {
        log::error!("[SESSION] Failed to sync session to coordinator: {key} - {e}");
    }

    #[cfg(feature = "enterprise")]
    if get_o2_config().super_cluster.enabled {
        let _ =
            o2_enterprise::enterprise::super_cluster::queue::put(&key, Bytes::new(), true, None)
                .await
                .inspect_err(|e| {
                    log::error!("[SESSION] put to super cluster failed: {key} - {e}");
                });
    }

    cache_session(session_id, val, expires_at, written_at);
    Ok(())
}

/// Deletes a session from the store and every node's cache; `Ok(false)` when no row held it.
pub async fn delete(session_id: &str) -> Result<bool, anyhow::Error> {
    let deleted = infra::table::sessions::delete(session_id).await?;
    let evicted = forget_everywhere(&[session_id.to_string()]).await;
    super_cluster_delete(session_id).await;
    evicted?;
    Ok(deleted)
}

/// Deletes a session and, for a family id, every session of its sign-in in one statement;
/// `Ok(false)` when none of them had a row. Any cookie the sign-in ever had ends them all.
pub async fn end(session_id: &str) -> Result<bool, anyhow::Error> {
    let (first, last) = match family_of(session_id) {
        Some(family) => family_range(family),
        None => (session_id.to_string(), session_id.to_string()),
    };
    let ended = infra::table::sessions::delete_id_range(&first, &last).await?;
    let evicted = forget_everywhere(&ended).await;
    for id in &ended {
        super_cluster_delete(id).await;
    }
    evicted?;
    Ok(!ended.is_empty())
}

/// Moves `session_id`, while it still holds `old_token`, to `new_session` with the refreshed
/// token; else returns what became of it. Of concurrent refreshes of one session exactly one wins.
pub async fn renew(
    session_id: &str,
    old_token: &str,
    new_session: &str,
    new_token: &str,
    expires_at: i64,
) -> Result<Result<(), Standing>, anyhow::Error> {
    let written_at = now_micros();
    if !infra::table::sessions::renew(session_id, old_token, new_session, new_token, expires_at)
        .await?
    {
        return Ok(Err(standing(session_id).await?));
    }
    // The renewal stands either way; a node that misses this re-reads the row within the window.
    if let Err(e) = forget_everywhere(&[session_id.to_string()]).await {
        log::error!("[SESSION] renewed {session_id}, but other nodes keep it cached: {e}");
    }
    cache_session(new_session, new_token, expires_at, written_at);
    Ok(Ok(()))
}

/// Deletes every session holding exactly `access_token` and evicts each from this cluster's caches.
pub async fn delete_by_access_token(access_token: &str) -> Result<usize, anyhow::Error> {
    let ids = infra::table::sessions::delete_by_access_token(access_token).await?;
    forget_everywhere(&ids).await?;
    Ok(ids.len())
}

/// Drops deleted sessions from this node and every other node's cache, sending each failed
/// eviction again before giving up; a node that never hears re-reads the row within the window.
pub async fn forget_everywhere(session_ids: &[String]) -> Result<(), anyhow::Error> {
    for session_id in session_ids {
        forget(session_id);
    }
    let keys = session_ids
        .iter()
        .map(|session_id| format!("{USER_SESSION_KEY}{session_id}"))
        .collect();
    send_until_delivered(keys, EVICTION_RESENDS, |key| async move {
        evict_on_other_nodes(&key).await
    })
    .await
}

/// Signs a native user out everywhere in this cluster; other regions revoke from the user event.
pub async fn revoke_native_sessions(email: &str) -> Result<usize, anyhow::Error> {
    delete_by_access_token(&native_session_token(email)).await
}

pub fn native_session_token(email: &str) -> String {
    format!("{NATIVE_SESSION_PREFIX}{email}")
}

/// The sign-in family of a family session id: lowercase alphanumerics only, so the range a
/// sign-out deletes orders the same under every database collation.
pub fn family_of(session_id: &str) -> Option<&str> {
    (session_id.len() == FAMILY_SESSION_ID_LEN
        && session_id
            .bytes()
            .all(|b| b.is_ascii_digit() || b.is_ascii_lowercase()))
    .then(|| &session_id[..FAMILY_LEN])
}

/// Caches a row read at `read_at` (µs) and says whether it is usable: not when this node saw the
/// session deleted since, nor when it is no session at all.
pub fn cache_session(session_id: &str, token: &str, expires_at: i64, read_at: i64) -> bool {
    if token.is_empty() || RECENTLY_DELETED.contains_key(session_id) {
        return false;
    }
    USER_SESSIONS_EXPIRY.insert(session_id.to_string(), expires_at);
    CACHE_READ_AT.insert(session_id.to_string(), read_at);
    USER_SESSIONS.insert(session_id.to_string(), token.to_string());
    // A delete between the check and the inserts evicted before them, so ours must go too.
    if RECENTLY_DELETED.contains_key(session_id) {
        evict(session_id);
        return false;
    }
    true
}

pub async fn watch() -> Result<(), anyhow::Error> {
    let key = USER_SESSION_KEY;
    let cluster_coordinator = infra::db::get_coordinator().await;
    let mut events = cluster_coordinator.watch(key).await?;
    let events = Arc::get_mut(&mut events).unwrap();
    log::info!("Start watching user sessions");
    loop {
        let ev = match events.recv().await {
            Some(ev) => ev,
            None => {
                log::error!("watch_sessions: event channel closed");
                return Ok(());
            }
        };
        match ev {
            infra::db::Event::Put(ev) => {
                let session_id = ev.key.strip_prefix(key).unwrap();
                let read_at = now_micros();
                match infra::table::sessions::get(session_id).await {
                    Ok(Some(session)) => {
                        cache_session(
                            session_id,
                            &session.access_token,
                            session.expires_at,
                            read_at,
                        );
                        log::debug!("Session added to cache: {}", session_id);
                    }
                    Ok(None) => {
                        log::warn!(
                            "Got coordinator message, but session id not found in DB: {}",
                            session_id
                        );
                    }
                    Err(e) => {
                        log::error!(
                            "Error fetching session after coordinator message {}: {}",
                            session_id,
                            e
                        );
                    }
                }
            }
            infra::db::Event::Delete(ev) => {
                let session_id = ev.key.strip_prefix(key).unwrap();
                forget(session_id);
                log::debug!("Session removed from cache: {}", session_id);
            }
            infra::db::Event::Empty => {}
        }
    }
}

pub async fn cache() -> Result<(), anyhow::Error> {
    // Clean up expired sessions first
    match cleanup_expired().await {
        Ok(count) if count > 0 => {
            log::info!(
                "Cleaned up {} expired sessions during cache initialization",
                count
            );
        }
        Err(e) => {
            log::error!(
                "Failed to cleanup expired sessions during initialization: {}",
                e
            );
        }
        _ => {}
    }

    let read_at = now_micros();
    let sessions_list = infra::table::sessions::list().await?;

    for session in sessions_list {
        cache_session(
            &session.session_id,
            &session.access_token,
            session.expires_at,
            read_at,
        );
    }

    log::info!(
        "User Sessions Cached: {} sessions loaded",
        USER_SESSIONS.len()
    );
    Ok(())
}

/// Cleans up all expired sessions from database and cache
/// This is called periodically or on-demand to remove expired sessions in bulk
pub async fn cleanup_expired() -> Result<u64, anyhow::Error> {
    // Delete from database
    let deleted_count = infra::table::sessions::delete_expired().await?;

    if deleted_count > 0 {
        log::info!(
            "Cleaned up {} expired sessions from database",
            deleted_count
        );

        // Clean up cache - check all cached sessions for expiry
        let mut expired_sessions = Vec::new();

        // Collect expired session IDs
        for entry in USER_SESSIONS_EXPIRY.iter() {
            let session_id = entry.key();
            let expires_at = *entry.value();
            if is_expired(expires_at) {
                expired_sessions.push(session_id.clone());
            }
        }

        for session_id in &expired_sessions {
            evict(session_id);
        }

        if !expired_sessions.is_empty() {
            log::info!(
                "Removed {} expired sessions from cache",
                expired_sessions.len()
            );
        }
    }

    Ok(deleted_count)
}

/// The cached token, `Err` with its expiry once expired, or `None` when the row must be read.
fn cached(session_id: &str) -> Option<Result<String, i64>> {
    let token = USER_SESSIONS.get(session_id)?.value().clone();
    let expires_at = *USER_SESSIONS_EXPIRY.get(session_id)?;
    if is_expired(expires_at) {
        return Some(Err(expires_at));
    }
    let read_at = *CACHE_READ_AT.get(session_id)?;
    (now_micros() - read_at <= CACHE_REVALIDATE_MICROS).then_some(Ok(token))
}

async fn expire(session_id: &str, expires_at: i64) -> Result<String, anyhow::Error> {
    log::warn!("Session expired: {session_id} (expired at {expires_at})");
    if let Err(e) = delete(session_id).await {
        log::error!("Failed to delete expired session {session_id}: {e}");
    }
    Err(anyhow::anyhow!("Session expired"))
}

fn evict(session_id: &str) {
    USER_SESSIONS.remove(session_id);
    USER_SESSIONS_EXPIRY.remove(session_id);
    CACHE_READ_AT.remove(session_id);
}

fn forget(session_id: &str) {
    let now = now_micros();
    RECENTLY_DELETED.insert(session_id.to_string(), now);
    evict(session_id);
    let pruned_at = RECENTLY_DELETED_PRUNED_AT.load(Ordering::Relaxed);
    if now - pruned_at > CACHE_REVALIDATE_MICROS
        && RECENTLY_DELETED_PRUNED_AT
            .compare_exchange(pruned_at, now, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
    {
        RECENTLY_DELETED.retain(|_, deleted_at| now - *deleted_at <= CACHE_REVALIDATE_MICROS);
    }
}

async fn evict_on_other_nodes(key: &str) -> Result<(), anyhow::Error> {
    delete_from_db_coordinator(key, false, true, None)
        .await
        .map_err(|e| {
            log::error!("[SESSION] Failed to evict session on other nodes: {key} - {e}");
            anyhow::anyhow!("session eviction event failed: {e}")
        })
}

fn is_expired(expires_at_micros: i64) -> bool {
    now_micros() > expires_at_micros
}

/// The first and last id a session of sign-in family `family` can have.
fn family_range(family: &str) -> (String, String) {
    (
        family.to_string(),
        format!("{family}{}", "z".repeat(FAMILY_SESSION_ID_LEN - FAMILY_LEN)),
    )
}

#[cfg(feature = "enterprise")]
async fn super_cluster_delete(session_id: &str) {
    if get_o2_config().super_cluster.enabled {
        let key = format!("{USER_SESSION_KEY}{session_id}");
        let _ = o2_enterprise::enterprise::super_cluster::queue::delete(&key, false, true, None)
            .await
            .inspect_err(|e| {
                log::error!("[SESSION] delete to super cluster failed: {key} - {e}");
            });
    }
}

#[cfg(not(feature = "enterprise"))]
async fn super_cluster_delete(_session_id: &str) {}

/// Sends each key, then sends the failed ones again up to `resends` times, backing off between
/// rounds; the error names how many never went out.
async fn send_until_delivered<F, Fut>(
    mut pending: Vec<String>,
    resends: u32,
    send: F,
) -> Result<(), anyhow::Error>
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = Result<(), anyhow::Error>>,
{
    let mut last_error = None;
    for round in 0..=resends {
        if round > 0 {
            tokio::time::sleep(Duration::from_millis(50 << round)).await;
        }
        let mut failed = Vec::new();
        for key in pending {
            if let Err(e) = send(key.clone()).await {
                last_error = Some(e);
                failed.push(key);
            }
        }
        pending = failed;
        if pending.is_empty() {
            return Ok(());
        }
    }
    Err(anyhow::anyhow!(
        "{} session eviction event(s) failed: {}",
        pending.len(),
        last_error.map(|e| e.to_string()).unwrap_or_default()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_expired_uses_microseconds() {
        let now = config::utils::time::now_micros();
        assert!(is_expired(now - 1_000_000));
        assert!(!is_expired(now + 3_600_000_000));
    }

    #[test]
    fn test_user_session_key_format() {
        assert_eq!(USER_SESSION_KEY, "/user_sessions/");
        let session_id = "test_session_123";
        let key = format!("{}{}", USER_SESSION_KEY, session_id);
        assert_eq!(key, "/user_sessions/test_session_123");
    }

    #[test]
    fn test_user_session_key_prefix() {
        // Verify the key format is correct for coordinator operations
        let session_id = "abc-def-123";
        let key = format!("{}{}", USER_SESSION_KEY, session_id);
        assert!(key.starts_with("/user_sessions/"));
        assert!(key.ends_with("abc-def-123"));
    }

    #[test]
    fn test_user_session_key_multiple_formats() {
        let test_cases = vec![
            "simple_id",
            "uuid-with-dashes",
            "id_with_underscores",
            "123456789",
        ];

        for session_id in test_cases {
            let key = format!("{}{}", USER_SESSION_KEY, session_id);
            assert_eq!(key, format!("/user_sessions/{}", session_id));
            assert!(key.starts_with(USER_SESSION_KEY));
        }
    }

    #[tokio::test]
    async fn a_deleted_session_never_returns_to_a_cache() {
        infra::db::create_table().await.unwrap();
        infra::table::sessions::create_table().await.unwrap();
        let token = "Native cache-race@example.com";
        let live = now_micros() + 3_600_000_000;
        let cached = |id: &str| USER_SESSIONS.contains_key(id);

        set_with_expiry("cache-race", token, 1, live).await.unwrap();
        let read_before_delete = now_micros();
        assert!(delete("cache-race").await.unwrap());
        assert!(!delete("cache-race").await.unwrap(), "no row is left");
        // A cache miss, a startup listing or a paused write that read the row before the delete.
        assert!(!cache_session(
            "cache-race",
            token,
            live,
            read_before_delete
        ));
        assert!(!cached("cache-race"));
        assert!(get("cache-race").await.is_err());

        // An entry older than the window is checked against its row, so a lost eviction heals.
        let stale = now_micros() - CACHE_REVALIDATE_MICROS - 1;
        cache_session("cache-lost-eviction", token, live, stale);
        assert!(get("cache-lost-eviction").await.is_err());
        assert!(!cached("cache-lost-eviction"));
        set_with_expiry("cache-kept", token, 1, live).await.unwrap();
        cache_session("cache-kept", token, live, stale);
        assert_eq!(get("cache-kept").await.unwrap(), token);
        assert!(*CACHE_READ_AT.get("cache-kept").unwrap() > stale);
    }

    #[tokio::test]
    async fn a_failed_eviction_event_is_sent_again() {
        let sent = std::sync::Mutex::new(Vec::new());
        let keys = || vec!["a".to_string(), "b".to_string()];
        // (failures of "b" before it goes out, delivered)
        for (failures, delivered) in [(0, true), (EVICTION_RESENDS, true), (u32::MAX, false)] {
            sent.lock().unwrap().clear();
            let tries = AtomicI64::new(0);
            let result = send_until_delivered(keys(), EVICTION_RESENDS, |key| {
                let fail = key == "b" && tries.fetch_add(1, Ordering::SeqCst) < failures as i64;
                if !fail {
                    sent.lock().unwrap().push(key);
                }
                async move { if fail { anyhow::bail!("down") } else { Ok(()) } }
            })
            .await;
            assert_eq!(result.is_ok(), delivered, "{failures}");
            let expected = if delivered {
                keys()
            } else {
                vec!["a".to_string()]
            };
            assert_eq!(*sent.lock().unwrap(), expected, "{failures}");
        }
    }
}

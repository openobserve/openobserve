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

use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use bytes::Bytes;
use config::utils::json;
use hashbrown::HashMap;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::{
    DAY_MICROS, GRANT_PREFIX, POLICY_PREFIX, cache, policy::OrgPolicy, require_segment,
    valid_user_id,
};
use crate::{
    db::get_db,
    errors::{Error, Result},
};

/// The grant reaches only the read-only tools.
pub const ACCESS_READ: u8 = 1;
/// The grant reaches what the person's role allows.
pub const ACCESS_ROLE: u8 = 2;
pub const IDLE_CAP_MICROS: i64 = 90 * DAY_MICROS;
pub const ABSOLUTE_CAP_MICROS: i64 = 180 * DAY_MICROS;
/// The shortest gap between two `last_used_at` writes, from refresh and `/mcp` alike.
pub const TOUCH_AFTER_MICROS: i64 = 5 * 60 * 1_000_000;
const GRANT_ID_LEN: usize = 22;
/// A touch between a revoke's read and its delete moves the revision; the next try rereads.
const DELETE_ATTEMPTS: usize = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AppClass {
    Local,
    Web,
}

/// One person's consent to one app in one org; times are microseconds, 0 meaning never.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Grant {
    pub seq: u64,
    pub client_id: String,
    pub app_class: AppClass,
    pub client_name: String,
    pub client_domain: String,
    pub redirect_host: String,
    pub redirect_hash: String,
    pub access: u8,
    pub region: String,
    pub remote_machine: bool,
    /// The last cross-network refusal; a consent screen that saw an older value is stale.
    #[serde(default)]
    pub remote_machine_at: i64,
    pub created_at: i64,
    pub consented_at: i64,
    pub last_used_at: i64,
    pub revoked_at: i64,
    /// When the session that approved it signed in; a later password change or SSO revoke ends it.
    #[serde(default)]
    pub signed_in_at: i64,
}

/// Deterministic, so concurrent consents for one app race on one key.
pub fn grant_id(client_id: &str) -> String {
    let mut id = BASE64_URL_SAFE_NO_PAD.encode(Sha256::digest(client_id.as_bytes()));
    id.truncate(GRANT_ID_LEN);
    id
}

pub fn grant_key(org: &str, user_id: &str, grant_id: &str) -> Result<String> {
    require_segment("org", org)?;
    require_user(user_id)?;
    require_segment("grant id", grant_id)?;
    Ok(format!("{GRANT_PREFIX}{org}/{user_id}/{grant_id}"))
}

/// Read on the primary, as its revision feeds a compare-and-set there.
pub async fn get(key: &str) -> Result<Option<(Grant, u64)>> {
    match get_db().await.get_with_revision_primary(key).await? {
        Some((value, revision)) => Ok(Some((json::from_slice(&value)?, revision))),
        None => Ok(None),
    }
}

/// This node's cached grant, which every write but a `last_used_at` bump evicts on every node.
pub async fn get_cached(key: &str) -> Result<Option<Grant>> {
    decode(cache::read(key).await?)
}

/// False when the key already exists. A true result is not proof the grant still exists.
pub async fn create(key: &str, grant: &Grant) -> Result<bool> {
    let created = get_db()
        .await
        .put_if_revision(key, encode(grant)?, None)
        .await?;
    // A node still caching no grant here refuses it, and a cached refusal is read again.
    if created && let Err(e) = cache::forget_everywhere(&[key.to_string()]).await {
        log::error!("[MCP_OAUTH] created {key}, but other nodes keep its absence cached: {e}");
    }
    Ok(created)
}

/// Writes `grant` with `seq` one past the value read at `revision`; false on a conflict. A
/// write whose eviction fails is an error, as other nodes would keep the old grant.
pub async fn update(key: &str, grant: &Grant, revision: u64) -> Result<bool> {
    let written = write(key, grant, revision).await?.is_some();
    if written {
        cache::forget_everywhere(&[key.to_string()]).await?;
    }
    Ok(written)
}

/// Bumps a `last_used_at` over `TOUCH_AFTER_MICROS` old on the `generation` the caller checked;
/// a grant made since at the same key, or a concurrent write, wins and skips it.
pub async fn touch(key: &str, generation: i64, now: i64) -> Result<()> {
    let read_at = cache::ReadStart::now();
    let Some((grant, revision)) = get(key).await? else {
        return Ok(());
    };
    if grant.created_at != generation || now - grant.last_used_at <= TOUCH_AFTER_MICROS {
        cache::fill(key, Some(encode(&grant)?), read_at);
        return Ok(());
    }
    let touched = Grant {
        last_used_at: now,
        ..grant
    };
    // No eviction: an older `last_used_at` can only refuse, and the check re-reads a refusal.
    if let Some(written) = write(key, &touched, revision).await? {
        cache::fill(key, Some(written), read_at);
    }
    Ok(())
}

pub async fn list_org(org: &str) -> Result<Vec<(String, Grant)>> {
    require_segment("org", org)?;
    list_prefix(&format!("{GRANT_PREFIX}{org}/")).await
}

pub async fn list_user(org: &str, user_id: &str) -> Result<Vec<(String, Grant)>> {
    require_segment("org", org)?;
    require_user(user_id)?;
    list_prefix(&format!("{GRANT_PREFIX}{org}/{user_id}/")).await
}

pub fn is_live(grant: &Grant, policy: &OrgPolicy, email: &str, now: i64) -> bool {
    grant.signed_in_at > policy.signed_in_after
        && dead_since(grant, policy.cut_off(email), now).is_none()
}

/// When the grant stopped being usable under `cut_off`, or `None` while it is live.
pub fn dead_since(grant: &Grant, cut_off: i64, now: i64) -> Option<i64> {
    let idle_from = grant.last_used_at.max(grant.consented_at);
    // a cut-off equal to the consent time counts, so a same-microsecond race fails closed
    let forced = [
        (grant.revoked_at > 0).then_some(grant.revoked_at),
        (cut_off >= grant.consented_at).then_some(cut_off),
    ];
    let caps = [
        idle_from.saturating_add(IDLE_CAP_MICROS),
        grant.consented_at.saturating_add(ABSOLUTE_CAP_MICROS),
    ];
    forced
        .into_iter()
        .flatten()
        .map(|at| at.min(now))
        .chain(caps.into_iter().filter(|&at| at <= now))
        .min()
}

/// This region's grants of one user; a revoke writes the user's cut-off before it.
pub async fn delete_user_grants(org: &str, user_id: &str, made_by: i64) -> Result<()> {
    require_segment("org", org)?;
    require_user(user_id)?;
    delete_made_by(&format!("{GRANT_PREFIX}{org}/{user_id}/"), made_by).await
}

/// This region's grants in `org`; a revoke writes the org's cut-off before it.
pub async fn delete_org_grants(org: &str, made_by: i64) -> Result<()> {
    require_segment("org", org)?;
    delete_made_by(&format!("{GRANT_PREFIX}{org}/"), made_by).await
}

/// Org teardown: this region's grants and the org's policy keys.
pub async fn delete_org(org: &str) -> Result<()> {
    require_segment("org", org)?;
    let db = get_db().await;
    let prefixes = [
        format!("{GRANT_PREFIX}{org}/"),
        format!("{POLICY_PREFIX}{org}/"),
    ];
    for prefix in &prefixes {
        db.delete_if_exists(prefix, true, false).await?;
    }
    cache::forget_everywhere(&prefixes).await
}

pub(crate) fn split_key(key: &str) -> Option<(&str, &str)> {
    let mut parts = key.strip_prefix(GRANT_PREFIX)?.split('/');
    match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some(org), Some(user_id), Some(_), None) => Some((org, user_id)),
        _ => None,
    }
}

pub(crate) fn parse_listing(listing: &HashMap<String, Bytes>) -> Vec<(String, Grant)> {
    let mut grants = Vec::with_capacity(listing.len());
    for (key, value) in listing {
        match json::from_slice::<Grant>(value) {
            Ok(grant) => grants.push((key.clone(), grant)),
            Err(e) => log::error!("[MCP_OAUTH] unreadable grant {key}: {e}"),
        }
    }
    grants
}

fn require_user(user_id: &str) -> Result<()> {
    if valid_user_id(user_id) {
        Ok(())
    } else {
        Err(Error::Message(format!(
            "[MCP_OAUTH] invalid user id {user_id:?}"
        )))
    }
}

fn encode(grant: &Grant) -> Result<Bytes> {
    Ok(Bytes::from(json::to_vec(grant)?))
}

fn decode(value: Option<Bytes>) -> Result<Option<Grant>> {
    match value {
        Some(value) => Ok(Some(json::from_slice(&value)?)),
        None => Ok(None),
    }
}

/// The written value, or `None` on a conflict.
async fn write(key: &str, grant: &Grant, revision: u64) -> Result<Option<Bytes>> {
    let next = encode(&Grant {
        seq: grant.seq + 1,
        ..grant.clone()
    })?;
    let written = get_db()
        .await
        .put_if_revision(key, next.clone(), Some(revision))
        .await?;
    Ok(written.then_some(next))
}

async fn list_prefix(prefix: &str) -> Result<Vec<(String, Grant)>> {
    Ok(parse_listing(&get_db().await.list_primary(prefix).await?))
}

async fn delete_made_by(prefix: &str, made_by: i64) -> Result<()> {
    delete_made_by_within(prefix, made_by, DELETE_ATTEMPTS).await
}

/// Deletes the grants under `prefix`, listed on the primary, whose generation began by `made_by`;
/// a grant still there after `attempts` tries is an error, so the revoke reports failure.
async fn delete_made_by_within(prefix: &str, made_by: i64, attempts: usize) -> Result<()> {
    let mut kept = Vec::new();
    for key in get_db().await.list_primary(prefix).await?.into_keys() {
        if !delete_if_made_by(&key, made_by, attempts).await? {
            kept.push(key);
        }
    }
    if kept.is_empty() {
        return Ok(());
    }
    Err(Error::Message(format!(
        "[MCP_OAUTH] {} grants changed on every delete attempt: {kept:?}",
        kept.len()
    )))
}

/// Whether `key` is gone or a later generation; a re-consent after the revoke is one it must not
/// end, so each delete checks the revision it read.
async fn delete_if_made_by(key: &str, made_by: i64, attempts: usize) -> Result<bool> {
    let db = get_db().await;
    for attempt in 0..=attempts {
        let Some((value, revision)) = db.get_with_revision_primary(key).await? else {
            return Ok(true);
        };
        let created_at = json::from_slice::<Grant>(&value).map_or(i64::MIN, |g| g.created_at);
        if created_at > made_by {
            return Ok(true);
        }
        if attempt < attempts && db.delete_if_revision(key, revision).await? {
            cache::forget_everywhere(&[key.to_string()]).await?;
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(test)]
pub(crate) mod tests {
    use config::utils::rand::random_hex;

    use super::*;
    use crate::{
        db::create_table,
        mcp_oauth::{ALL_USERS, HOUR_MICROS, policy},
    };

    const NOW: i64 = 1_800_000_000_000_000;

    pub(crate) fn sample(created_at: i64) -> Grant {
        Grant {
            seq: 1,
            client_id: "o2dc.client".to_string(),
            app_class: AppClass::Local,
            client_name: "Claude Code".to_string(),
            client_domain: "claude.ai".to_string(),
            redirect_host: "127.0.0.1".to_string(),
            redirect_hash: "h".to_string(),
            access: ACCESS_READ,
            region: "default".to_string(),
            remote_machine: false,
            remote_machine_at: 0,
            created_at,
            consented_at: created_at,
            last_used_at: created_at,
            revoked_at: 0,
            signed_in_at: created_at,
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn concurrent_consent_creates_one_grant() {
        create_table().await.unwrap();
        let org = format!("org_{}", random_hex(6));
        let key = grant_key(&org, "u_01", &grant_id("o2dc.client")).unwrap();
        assert_eq!(grant_id("o2dc.client").len(), GRANT_ID_LEN);
        let racers = [NOW, NOW + 1].map(|at| {
            let key = key.clone();
            tokio::spawn(async move { create(&key, &sample(at)).await.unwrap() })
        });
        let mut won = 0;
        for racer in racers {
            won += usize::from(racer.await.unwrap());
        }
        assert_eq!(won, 1);
        assert_eq!(list_user(&org, "u_01").await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn every_write_changes_the_revision() {
        create_table().await.unwrap();
        let key = grant_key(&format!("org_{}", random_hex(6)), "u_01", "g").unwrap();
        assert!(create(&key, &sample(NOW)).await.unwrap());
        let (grant, first) = get(&key).await.unwrap().unwrap();
        assert!(update(&key, &grant, first).await.unwrap(), "same content");
        let (rewritten, second) = get(&key).await.unwrap().unwrap();
        assert_ne!(first, second);
        assert_eq!(rewritten.seq, grant.seq + 1);
        assert!(
            !update(&key, &grant, first).await.unwrap(),
            "stale revision"
        );
    }

    #[tokio::test]
    async fn grant_liveness() {
        let (user, email) = ("u_01", "a@b.example");
        let cut = |subject: &str, at: i64| {
            let mut policy = OrgPolicy::default();
            if subject == ALL_USERS {
                policy.not_before_all = at;
            } else {
                policy.not_before.insert(policy::email_hash(subject), at);
            }
            policy
        };
        let fresh = sample(NOW - DAY_MICROS);
        let idle = Grant {
            last_used_at: NOW - IDLE_CAP_MICROS - 2 * DAY_MICROS,
            ..sample(NOW - IDLE_CAP_MICROS - DAY_MICROS)
        };
        let old = Grant {
            last_used_at: NOW - HOUR_MICROS,
            ..sample(NOW - ABSOLUTE_CAP_MICROS - 1)
        };
        let revoked = Grant {
            revoked_at: NOW - 1,
            ..fresh.clone()
        };
        for (name, grant, policy, live) in [
            ("fresh", &fresh, OrgPolicy::default(), true),
            ("revoked", &revoked, OrgPolicy::default(), false),
            ("idle over 90 d", &idle, OrgPolicy::default(), false),
            (
                "consented over 180 d ago",
                &old,
                OrgPolicy::default(),
                false,
            ),
            (
                "user cut-off after consent",
                &fresh,
                cut(email, NOW - 1),
                false,
            ),
            (
                "org cut-off after consent",
                &fresh,
                cut(ALL_USERS, NOW - 1),
                false,
            ),
            (
                "cut-off before consent",
                &fresh,
                cut(email, NOW - 2 * DAY_MICROS),
                true,
            ),
            (
                "another user's cut-off",
                &fresh,
                cut("c@b.example", NOW - 1),
                true,
            ),
        ] {
            assert_eq!(is_live(grant, &policy, email, NOW), live, "{name}");
        }

        create_table().await.unwrap();
        let org = format!("org_{}", random_hex(6));
        let key = grant_key(&org, user, "g").unwrap();
        let now = config::utils::time::now_micros();
        let grant = sample(now - DAY_MICROS);
        assert!(create(&key, &grant).await.unwrap());
        policy::bump_not_before(&org, email, now).await.unwrap();
        // a re-consent after the cut-off is a later generation the revoke keeps
        let later_key = grant_key(&org, user, "g2").unwrap();
        assert!(create(&later_key, &sample(now + 1)).await.unwrap());
        // a grant still there once the tries run out fails the revoke instead of passing
        let err = delete_made_by_within(&format!("{GRANT_PREFIX}{org}/{user}/"), now, 0).await;
        assert!(
            err.is_err() && get(&key).await.unwrap().is_some(),
            "{err:?}"
        );
        delete_user_grants(&org, user, now).await.unwrap();
        assert!(get(&key).await.unwrap().is_none(), "prefix deleted");
        assert!(get(&later_key).await.unwrap().is_some(), "later grant kept");
        delete_org_grants(&org, now + 1).await.unwrap();
        assert!(
            get(&later_key).await.unwrap().is_none(),
            "org revoke after it"
        );
        assert!(create(&key, &grant).await.unwrap(), "written back");
        // another region holds the same person under its own user id
        for (user_id, email) in [
            (user, email),
            ("u_02", "A@B.example"),
            ("u_02", " A@B.example "),
        ] {
            let policy = policy::user_policy(&org, user_id, email).await.unwrap();
            assert!(
                !is_live(&grant, &policy, email, now + 1),
                "{user_id} stays cut off"
            );
        }
        let (wide, other_org) = ("d@b.example", format!("org_{}", random_hex(6)));
        // `_user` is a valid org id: its grants work, and its teardown keeps the user-wide cut-off
        let underscore_key = grant_key("_user", "u_03", "g").unwrap();
        create(&underscore_key, &grant).await.unwrap();
        policy::bump_user_cut_off(wide, now).await.unwrap();
        delete_org("_user").await.unwrap();
        assert!(
            get(&underscore_key).await.unwrap().is_none(),
            "_user torn down"
        );
        let minute = 60 * 1_000_000;
        let (during, after) = (sample(now + 5 * minute), sample(now + 11 * minute));
        for (org, user_id) in [
            (org.as_str(), user),
            (&other_org, "u_02"),
            ("_user", "u_03"),
        ] {
            let policy = policy::user_policy(org, user_id, " D@B.example")
                .await
                .unwrap();
            assert!(
                !is_live(&grant, &policy, wide, now + 1),
                "user-wide cut-off in {org}"
            );
            assert!(
                !is_live(&during, &policy, wide, now + 5 * minute + 1),
                "consent during the delete in {org}"
            );
            assert!(
                is_live(&after, &policy, wide, now + 11 * minute + 1),
                "consent after the window in {org}"
            );
        }
    }
}

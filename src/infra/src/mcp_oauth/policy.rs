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

//! Replicated MCP policy keys, merged by the larger `at`. Every write evicts them from the
//! per-request check's cache on each node of this cluster.

use std::{
    collections::{HashMap as StdHashMap, HashSet},
    sync::Arc,
};

use bytes::Bytes;
use config::utils::json;
use hashbrown::HashMap;
use serde::{Deserialize, Serialize};

use super::{
    ALL_USERS, INSTANCE_POLICY_PREFIX, POLICY_PREFIX, Reads, cache, decide_and_write,
    kv_outside_orm, read_primary, read_primary_many, require_segment, sha256_hex, valid_user_id,
};
use crate::{
    db::{get_db, update_on},
    errors::{Error, Result},
};

pub const BLOCKED_DOMAINS_KEY: &str = "/mcp_instance_policy/blocked_domains";
const SWITCH_SEGMENT: &str = "switch";
const NOT_BEFORE_SEGMENT: &str = "not_before";
const READ_ONLY_SEGMENT: &str = "read_only";
/// Keeps a user's cut-off key apart from `_all`.
const USER_SEGMENT: &str = "u/";
/// How far ahead of a user-row delete its cut-off reaches, so one write also covers a grant
/// consented while the delete runs; a user re-created with the same email waits this long.
pub const CONSENT_DURING_DELETE_MICROS: i64 = 10 * 60 * 1_000_000;
/// The one refusal for a membership add whose cut-off write failed; the add is retryable.
pub const MEMBER_ADD_CUT_OFF_FAILED: &str =
    "The user was not added because their earlier MCP access could not be cut off. Try again";
/// Bound each wait in a user delete's transaction, far under [`CONSENT_DURING_DELETE_MICROS`], so
/// a stalled delete rolls back instead of committing a cut-off older than a consent.
const DELETE_LOCK_TIMEOUT_SECS: u64 = 60;
const DELETE_STATEMENT_TIMEOUT_SECS: u64 = 60;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Switch {
    Mcp,
    LocalApps,
    WebApps,
}

impl Switch {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Mcp => "mcp",
            Self::LocalApps => "local_apps",
            Self::WebApps => "web_apps",
        }
    }

    fn from_name(name: &str) -> Option<Self> {
        [Self::Mcp, Self::LocalApps, Self::WebApps]
            .into_iter()
            .find(|switch| switch.as_str() == name)
    }
}

/// An org's switches and cut-offs; a missing switch is on and a missing cut-off is 0.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OrgPolicy {
    pub mcp: bool,
    pub local_apps: bool,
    pub web_apps: bool,
    pub not_before_all: i64,
    /// By `email_hash`: email is the identity every region shares, user ids are per region.
    pub not_before: StdHashMap<String, i64>,
    /// By `email_hash`: the people whose every app an admin limited to read only.
    pub read_only: HashSet<String>,
    /// Only a later sign-in of the person it was read for approves a grant: their last password
    /// change or user-wide cut-off.
    pub signed_in_after: i64,
}

impl OrgPolicy {
    pub fn switch(&self, switch: Switch) -> bool {
        match switch {
            Switch::Mcp => self.mcp,
            Switch::LocalApps => self.local_apps,
            Switch::WebApps => self.web_apps,
        }
    }

    /// The later of the user's and the whole org's cut-off.
    pub fn cut_off(&self, email: &str) -> i64 {
        self.not_before
            .get(&email_hash(email))
            .copied()
            .unwrap_or_default()
            .max(self.not_before_all)
    }

    pub fn is_read_only(&self, email: &str) -> bool {
        self.read_only.contains(&email_hash(email))
    }

    fn apply(&mut self, entry: &str, value: &[u8]) -> Result<()> {
        let unreadable =
            |e: json::Error| Error::Message(format!("[MCP_OAUTH] unreadable policy {entry}: {e}"));
        match entry.split_once('/') {
            Some((SWITCH_SEGMENT, name)) => {
                let on = json::from_slice::<SwitchValue>(value)
                    .map_err(unreadable)?
                    .on;
                match Switch::from_name(name) {
                    Some(Switch::Mcp) => self.mcp = on,
                    Some(Switch::LocalApps) => self.local_apps = on,
                    Some(Switch::WebApps) => self.web_apps = on,
                    None => log::debug!("[MCP_OAUTH] ignoring unknown switch {name}"),
                }
            }
            Some((NOT_BEFORE_SEGMENT, subject)) => {
                let at = json::from_slice::<At>(value).map_err(unreadable)?.at;
                if subject == ALL_USERS {
                    self.not_before_all = at;
                } else if let Some(hash) = subject.strip_prefix(USER_SEGMENT) {
                    self.not_before.insert(hash.to_string(), at);
                } else {
                    log::debug!("[MCP_OAUTH] ignoring unknown cut-off {entry}");
                }
            }
            Some((READ_ONLY_SEGMENT, person)) => {
                if json::from_slice::<SwitchValue>(value)
                    .map_err(unreadable)?
                    .on
                {
                    self.read_only.insert(person.to_string());
                }
            }
            _ => log::debug!("[MCP_OAUTH] ignoring unknown policy entry {entry}"),
        }
        Ok(())
    }
}

impl Default for OrgPolicy {
    fn default() -> Self {
        Self {
            mcp: true,
            local_apps: true,
            web_apps: true,
            not_before_all: 0,
            not_before: StdHashMap::new(),
            read_only: HashSet::new(),
            signed_in_after: 0,
        }
    }
}

/// What a user delete writes in its transaction: the user-wide cut-off, and the outbox entry,
/// encoded by its owner, that replicates it when writes reach other regions.
#[derive(Clone, Copy, Debug, Default)]
pub struct CutOffOnDelete<'a> {
    pub outbox_entry: Option<(&'a str, &'a [u8])>,
}

#[derive(Debug, Serialize, Deserialize)]
struct SwitchValue {
    on: bool,
    at: i64,
}

#[derive(Debug, Serialize, Deserialize)]
struct BlockedDomains {
    domains: Vec<String>,
    at: i64,
}

/// The merge field every policy value carries.
#[derive(Debug, Serialize, Deserialize)]
struct At {
    at: i64,
}

/// The value to keep when `incoming` arrives: the larger `at`, then the larger bytes.
/// `None` keeps `current`; an incoming value without an `at` is dropped.
pub fn merge_newer(current: Option<&[u8]>, incoming: &[u8]) -> Option<Bytes> {
    let incoming_at = json::from_slice::<At>(incoming).ok()?.at;
    let newer =
        match current.and_then(|bytes| Some((json::from_slice::<At>(bytes).ok()?.at, bytes))) {
            Some(kept) => (incoming_at, incoming) > kept,
            None => true,
        };
    newer.then(|| Bytes::copy_from_slice(incoming))
}

/// Whether `key` is a replicated MCP policy key, which `apply_received` merges.
pub fn handles(key: &str) -> bool {
    key.starts_with(POLICY_PREFIX) || key.starts_with(INSTANCE_POLICY_PREFIX)
}

/// Writes a policy value received from another region, keeping the newer one.
pub async fn apply_received(key: &str, value: Bytes) -> Result<()> {
    if !handles(key) {
        return Err(Error::Message(format!(
            "[MCP_OAUTH] {key} is not an MCP policy key"
        )));
    }
    decide_and_write(key, false, move |current| {
        Ok(((), merge_newer(current, &value)))
    })
    .await?;
    cache::forget_everywhere(&[key.to_string()]).await
}

pub async fn put_switch(org: &str, switch: Switch, on: bool, now: i64) -> Result<i64> {
    write_newer(&switch_key(org, switch)?, now, move |at| {
        json::to_vec(&SwitchValue { on, at })
    })
    .await
}

/// Sets or lifts an admin's read-only limit on every app of `email` in `org`.
pub async fn put_read_only(org: &str, email: &str, on: bool, now: i64) -> Result<i64> {
    write_newer(&read_only_key(org, email)?, now, move |at| {
        json::to_vec(&SwitchValue { on, at })
    })
    .await
}

/// Writes a cut-off later than both `now` and the stored one, for an email or `_all`.
pub async fn bump_not_before(org: &str, subject: &str, now: i64) -> Result<i64> {
    write_newer(&not_before_key(org, subject)?, now, |at| {
        json::to_vec(&At { at })
    })
    .await
}

/// Like `bump_not_before`, for the cut-off of `email` in every org, written before a user-row
/// delete and reaching [`CONSENT_DURING_DELETE_MICROS`] past `now`.
pub async fn bump_user_cut_off(email: &str, now: i64) -> Result<i64> {
    cut_off_user(email, now.saturating_add(CONSENT_DURING_DELETE_MICROS)).await
}

/// Ends every grant of `email`, and every sign-in that could still approve one, up to `now`.
pub async fn cut_off_user(email: &str, now: i64) -> Result<i64> {
    write_newer(&user_cut_off_key(email)?, now, |at| {
        json::to_vec(&At { at })
    })
    .await
}

/// Runs first in a user delete's transaction. SQLite needs none: the transaction holds the only
/// write connection, and its writes after the first never wait.
pub async fn bound_delete_on<C: sea_orm::ConnectionTrait>(conn: &C) -> Result<()> {
    if conn.get_database_backend() != sea_orm::DbBackend::Postgres {
        return Ok(());
    }
    for sql in [
        format!("SET LOCAL lock_timeout = '{DELETE_LOCK_TIMEOUT_SECS}s'"),
        format!("SET LOCAL statement_timeout = '{DELETE_STATEMENT_TIMEOUT_SECS}s'"),
    ] {
        conn.execute_unprepared(&sql).await?;
    }
    Ok(())
}

/// The org's cut-off for `email`, dated now, in the transaction that inserts the membership, so no
/// grant from an earlier membership is live once this one is visible, however a removal raced.
pub async fn cut_off_on_add<C: sea_orm::ConnectionTrait>(
    conn: &C,
    org: &str,
    email: &str,
) -> Result<()> {
    if kv_outside_orm() {
        // written before the commit: a cut-off only grows, so a rolled-back add leaves no harm
        bump_not_before(org, email, config::utils::time::now_micros()).await?;
        return Ok(());
    }
    let key = not_before_key(org, email)?;
    update_on(conn, &key, |current| {
        let at = newer_at(current, config::utils::time::now_micros());
        Bytes::from(format!(r#"{{"at":{at}}}"#))
    })
    .await?;
    Ok(())
}

/// The user-wide cut-off as the last statement of the transaction that deletes the users row,
/// after the outbox entry: `now` is read there, so a consent that commits first is older.
pub async fn bump_user_cut_off_on<C: sea_orm::ConnectionTrait>(
    conn: &C,
    emails: &[String],
    cut_off: CutOffOnDelete<'_>,
) -> Result<()> {
    if kv_outside_orm() {
        return bump_user_cut_off_outside(emails, cut_off).await;
    }
    if let Some((id, value)) = cut_off.outbox_entry {
        update_on(conn, id, |_| Bytes::copy_from_slice(value)).await?;
    }
    for email in emails {
        let key = user_cut_off_key(email)?;
        // read once the key's lock is held, so a consent committed during the wait is older
        update_on(conn, &key, |current| {
            let now = config::utils::time::now_micros();
            let at = newer_at(current, now.saturating_add(CONSENT_DURING_DELETE_MICROS));
            Bytes::from(format!(r#"{{"at":{at}}}"#))
        })
        .await?;
    }
    Ok(())
}

pub async fn put_blocked_domains(domains: &[String], now: i64) -> Result<i64> {
    let mut domains: Vec<String> = domains
        .iter()
        .map(|domain| domain.trim().to_ascii_lowercase())
        .filter(|domain| !domain.is_empty())
        .collect();
    domains.sort();
    domains.dedup();
    write_newer(BLOCKED_DOMAINS_KEY, now, move |at| {
        json::to_vec(&BlockedDomains { domains, at })
    })
    .await
}

/// The switches, the user's read-only limit and their cut-offs, the user-wide one folded in, read
/// on the primary. A torn cut-off read only orders the request before the cut-off.
pub async fn user_policy(org: &str, user_id: &str, email: &str) -> Result<OrgPolicy> {
    user_policy_by(org, user_id, email, Reads::Primary).await
}

pub async fn user_policy_by(
    org: &str,
    user_id: &str,
    email: &str,
    reads: Reads,
) -> Result<OrgPolicy> {
    require_segment("org", org)?;
    if !valid_user_id(user_id) {
        return Err(Error::Message(format!(
            "[MCP_OAUTH] invalid user id {user_id:?}"
        )));
    }
    let prefix = format!("{POLICY_PREFIX}{org}/");
    let switch_prefix = format!("{prefix}{SWITCH_SEGMENT}/");
    let (all_key, user_key) = (not_before_key(org, ALL_USERS)?, not_before_key(org, email)?);
    let (wide_key, limit_key) = (user_cut_off_key(email)?, read_only_key(org, email)?);
    let (switches, all, user, wide, limit) = futures::try_join!(
        listing(&switch_prefix, reads),
        value(&all_key, reads),
        value(&user_key, reads),
        value(&wide_key, reads),
        value(&limit_key, reads),
    )?;
    let mut policy = OrgPolicy::default();
    for (key, value) in switches.iter() {
        if let Some(entry) = key.strip_prefix(&prefix) {
            policy.apply(entry, value)?;
        }
    }
    for (key, value) in [(&all_key, all), (&user_key, user), (&limit_key, limit)] {
        if let (Some(entry), Some(value)) = (key.strip_prefix(&prefix), value) {
            policy.apply(entry, &value)?;
        }
    }
    if let Some(value) = wide {
        let at = json::from_slice::<At>(&value)?.at;
        let cut_off = policy.not_before.entry(email_hash(email)).or_default();
        *cut_off = (*cut_off).max(at);
        policy.signed_in_after = at;
    }
    Ok(policy)
}

/// Every switch and cut-off of `org` in one primary listing, for the lists that judge many
/// grants at once; the user-wide cut-offs are not in it.
pub async fn org_policy(org: &str) -> Result<OrgPolicy> {
    require_segment("org", org)?;
    let listing = get_db()
        .await
        .list_primary(&format!("{POLICY_PREFIX}{org}/"))
        .await?;
    parse_policies(&listing)
        .remove(org)
        .unwrap_or_else(|| Ok(OrgPolicy::default()))
}

/// The user-wide cut-off of each of `emails` that has one, in one read of the primary.
pub async fn user_cut_offs(emails: &[String]) -> Result<StdHashMap<String, i64>> {
    let keys = emails
        .iter()
        .map(|email| user_cut_off_key(email))
        .collect::<Result<Vec<_>>>()?;
    let mut values = read_primary_many(&keys).await?;
    let mut cut_offs = StdHashMap::new();
    for (email, key) in emails.iter().zip(&keys) {
        if let Some(value) = values.remove(key) {
            cut_offs.insert(email.clone(), json::from_slice::<At>(&value)?.at);
        }
    }
    Ok(cut_offs)
}

/// The org's switches alone, its cut-offs left at 0.
pub async fn switches_by(org: &str, reads: Reads) -> Result<OrgPolicy> {
    require_segment("org", org)?;
    let prefix = format!("{POLICY_PREFIX}{org}/");
    let mut policy = OrgPolicy::default();
    for (key, value) in listing(&format!("{prefix}{SWITCH_SEGMENT}/"), reads)
        .await?
        .iter()
    {
        if let Some(entry) = key.strip_prefix(&prefix) {
            policy.apply(entry, value)?;
        }
    }
    Ok(policy)
}

/// Read on the primary, like `user_policy`.
pub async fn blocked_domains() -> Result<Arc<Vec<String>>> {
    blocked_domains_by(Reads::Primary).await
}

pub async fn blocked_domains_by(reads: Reads) -> Result<Arc<Vec<String>>> {
    let domains = match value(BLOCKED_DOMAINS_KEY, reads).await? {
        Some(value) => json::from_slice::<BlockedDomains>(&value)?.domains,
        None => Vec::new(),
    };
    Ok(Arc::new(domains))
}

pub fn switch_key(org: &str, switch: Switch) -> Result<String> {
    require_segment("org", org)?;
    Ok(format!(
        "{POLICY_PREFIX}{org}/{SWITCH_SEGMENT}/{}",
        switch.as_str()
    ))
}

/// The cut-off key in `org` of a user's email, or of `_all`.
pub fn not_before_key(org: &str, subject: &str) -> Result<String> {
    require_segment("org", org)?;
    if subject == ALL_USERS {
        return Ok(format!(
            "{POLICY_PREFIX}{org}/{NOT_BEFORE_SEGMENT}/{ALL_USERS}"
        ));
    }
    email_key(&format!("{POLICY_PREFIX}{org}/"), subject)
}

/// The key of a person's read-only limit in `org`, by email as cut-offs are.
pub fn read_only_key(org: &str, email: &str) -> Result<String> {
    require_segment("org", org)?;
    Ok(format!(
        "{POLICY_PREFIX}{org}/{READ_ONLY_SEGMENT}/{}",
        email_hash(email)
    ))
}

/// The key of `email`'s cut-off in every org.
pub fn user_cut_off_key(email: &str) -> Result<String> {
    email_key(INSTANCE_POLICY_PREFIX, email)
}

/// Normalised as `db::sso_binding::normalize_email` does, which this crate cannot call, so every
/// writer and reader hashes one form whatever it is passed.
pub fn email_hash(email: &str) -> String {
    sha256_hex(&email.trim().to_lowercase())
}

/// Every org's policy in a `/mcp_policy/` listing, each an error if one of its entries is
/// unreadable.
pub(crate) fn parse_policies(
    listing: &HashMap<String, Bytes>,
) -> StdHashMap<String, Result<OrgPolicy>> {
    let mut policies: StdHashMap<String, Result<OrgPolicy>> = StdHashMap::new();
    for (key, value) in listing {
        let Some((org, entry)) = key
            .strip_prefix(POLICY_PREFIX)
            .and_then(|rest| rest.split_once('/'))
        else {
            continue;
        };
        let slot = policies
            .entry(org.to_string())
            .or_insert_with(|| Ok(OrgPolicy::default()));
        if let Ok(policy) = slot
            && let Err(e) = policy.apply(entry, value)
        {
            *slot = Err(e);
        }
    }
    policies
}

/// Where cleanup lists the user-wide cut-offs, which age out like the per-org ones.
pub(crate) fn user_cut_off_prefix() -> String {
    format!("{INSTANCE_POLICY_PREFIX}{NOT_BEFORE_SEGMENT}/")
}

pub(crate) fn not_before_at(key: &str, value: &[u8]) -> Option<i64> {
    let entry = match key.strip_prefix(INSTANCE_POLICY_PREFIX) {
        Some(entry) => entry,
        None => key.strip_prefix(POLICY_PREFIX)?.split_once('/')?.1,
    };
    entry.strip_prefix(NOT_BEFORE_SEGMENT)?.strip_prefix('/')?;
    json::from_slice::<At>(value).ok().map(|value| value.at)
}

fn email_key(base: &str, email: &str) -> Result<String> {
    if email.trim().is_empty() {
        return Err(Error::Message("[MCP_OAUTH] empty email".to_string()));
    }
    Ok(format!(
        "{base}{NOT_BEFORE_SEGMENT}/{USER_SEGMENT}{}",
        email_hash(email)
    ))
}

/// `bump_user_cut_off_on` for a KV store outside the delete's transaction: written before the
/// commit, so a rolled-back delete only costs the user a reconnect.
async fn bump_user_cut_off_outside(emails: &[String], cut_off: CutOffOnDelete<'_>) -> Result<()> {
    if let Some((id, value)) = cut_off.outbox_entry {
        let value = Bytes::copy_from_slice(value);
        get_db().await.put(id, value, false, None).await?;
    }
    for email in emails {
        bump_user_cut_off(email, config::utils::time::now_micros()).await?;
    }
    Ok(())
}

/// A write whose eviction fails is an error, as other nodes would keep the old value.
async fn write_newer<F>(key: &str, now: i64, build: F) -> Result<i64>
where
    F: FnOnce(i64) -> std::result::Result<Vec<u8>, json::Error> + Send + 'static,
{
    let at = decide_and_write(key, false, move |current| {
        let at = newer_at(current, now);
        Ok((at, Some(Bytes::from(build(at)?))))
    })
    .await?;
    cache::forget_everywhere(&[key.to_string()]).await?;
    Ok(at)
}

async fn value(key: &str, reads: Reads) -> Result<Option<Bytes>> {
    match reads {
        Reads::Primary => read_primary(key).await,
        Reads::Cached => cache::read(key).await,
    }
}

async fn listing(prefix: &str, reads: Reads) -> Result<Arc<HashMap<String, Bytes>>> {
    match reads {
        Reads::Primary => Ok(Arc::new(get_db().await.list_primary(prefix).await?)),
        Reads::Cached => cache::list(prefix).await,
    }
}

/// `now`, or one past the stored `at` when that is later; an unreadable value counts as none.
fn newer_at(current: Option<&[u8]>, now: i64) -> i64 {
    let current_at = current
        .and_then(|bytes| json::from_slice::<At>(bytes).ok())
        .map_or(i64::MIN, |value| value.at);
    now.max(current_at.saturating_add(1))
}

#[cfg(test)]
mod tests {
    use config::utils::rand::random_hex;

    use super::*;
    use crate::db::{create_table, get_db};

    fn fold(values: &[&[u8]]) -> Option<Bytes> {
        values.iter().fold(None, |kept: Option<Bytes>, value| {
            merge_newer(kept.as_deref(), value).or(kept)
        })
    }

    #[tokio::test]
    async fn policy_merge_converges() {
        let switch_old: &[u8] = br#"{"on":false,"at":10}"#;
        let switch_new: &[u8] = br#"{"on":true,"at":20}"#;
        let tie_low: &[u8] = br#"{"on":false,"at":30}"#;
        let tie_high: &[u8] = br#"{"on":true,"at":30}"#;
        let user_old: &[u8] = br#"{"at":10}"#;
        let user_new: &[u8] = br#"{"at":11}"#;
        let blocked_old: &[u8] = br#"{"domains":["a.com"],"at":5}"#;
        let blocked_new: &[u8] = br#"{"domains":[],"at":6}"#;
        for (name, a, b, kept) in [
            ("switch", switch_old, switch_new, switch_new),
            (
                "not_before for a user or _all",
                user_old,
                user_new,
                user_new,
            ),
            ("blocked list", blocked_old, blocked_new, blocked_new),
            (
                "equal at keeps the larger bytes",
                tie_low,
                tie_high,
                tie_high,
            ),
        ] {
            assert_eq!(fold(&[a, b]).as_deref(), Some(kept), "{name}");
            assert_eq!(fold(&[b, a]).as_deref(), Some(kept), "{name}, reversed");
        }
        assert_eq!(merge_newer(Some(switch_new), b"not json"), None);
        assert_eq!(merge_newer(Some(switch_new), switch_new), None);

        create_table().await.unwrap();
        let org = format!("org_{}", random_hex(6));
        let mcp = format!("{POLICY_PREFIX}{org}/switch/mcp");
        let web = format!("{POLICY_PREFIX}{org}/switch/web_apps");
        let all = format!("{POLICY_PREFIX}{org}/not_before/_all");
        let user = not_before_key(&org, "a@b.example").unwrap();
        let other = not_before_key(&org, "c@b.example").unwrap();
        for (key, value) in [
            (&mcp, r#"{"on":false,"at":20}"#),
            (&web, r#"{"on":false,"at":5}"#),
            (&mcp, r#"{"on":true,"at":10}"#),
            (&all, r#"{"at":7}"#),
            (&all, r#"{"at":3}"#),
            (&user, r#"{"at":9}"#),
            (&other, r#"{"at":50}"#),
        ] {
            apply_received(key, Bytes::from(value)).await.unwrap();
        }
        let policy = user_policy(&org, "u_01", "a@b.example").await.unwrap();
        assert!(!policy.mcp && !policy.web_apps && policy.local_apps);
        assert_eq!(
            (policy.not_before_all, policy.cut_off("a@b.example")),
            (7, 9),
            "only the user's own cut-off is read"
        );
        assert_eq!(policy.not_before.len(), 1);
        assert!(
            apply_received("/mcp_grant/x/y/z", Bytes::from("{}"))
                .await
                .is_err()
        );

        let db = get_db().await;
        db.delete_if_exists(BLOCKED_DOMAINS_KEY, false, true)
            .await
            .unwrap();
        let at = put_blocked_domains(&["B.com ".to_string(), "b.com".to_string()], 100)
            .await
            .unwrap();
        let stale = format!(r#"{{"domains":["old.com"],"at":{}}}"#, at - 1);
        apply_received(BLOCKED_DOMAINS_KEY, Bytes::from(stale))
            .await
            .unwrap();
        assert_eq!(*blocked_domains().await.unwrap(), vec!["b.com".to_string()]);
        assert_eq!(
            bump_not_before(&org, ALL_USERS, 1).await.unwrap(),
            8,
            "after the stored 7"
        );
        assert_eq!(
            user_policy(&org, "u_01", "a@b.example")
                .await
                .unwrap()
                .not_before_all,
            8,
            "the next read sees the write"
        );
        let unreadable = format!("org_{}", random_hex(6));
        db.put(
            &switch_key(&unreadable, Switch::Mcp).unwrap(),
            Bytes::from("not json"),
            false,
            None,
        )
        .await
        .unwrap();
        assert!(
            user_policy(&unreadable, "u_01", "a@b.example")
                .await
                .is_err(),
            "an unreadable switch fails closed"
        );
    }
}

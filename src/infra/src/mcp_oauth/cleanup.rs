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

//! Housekeeping for one region, one node at a time through a lease; every claim checks expiry
//! itself.

use std::collections::HashMap as StdHashMap;

use bytes::Bytes;
use config::{metrics::mcp_oauth::MCP_OAUTH_CLEANUP_DELETED_TOTAL, utils::json};
use hashbrown::HashMap;
use serde::{Deserialize, Serialize};

use super::{
    CODE_PREFIX, DAY_MICROS, GRANT_PREFIX, HOUR_MICROS, LEASE_PREFIX, POLICY_PREFIX,
    REFRESH_PREFIX, code::CodeRecord, grant, grant::Grant, policy, policy::OrgPolicy, read_primary,
    refresh::RefreshRecord, require_segment,
};
use crate::{db::get_db, errors::Result};

pub const CLEANUP_INTERVAL_SECS: u64 = 600;
const LEASE_MICROS: i64 = 15 * 60 * 1_000_000;
const BATCH: usize = 500;
const SPENT_GRACE_MICROS: i64 = HOUR_MICROS;
const DEAD_GRANT_GRACE_MICROS: i64 = 7 * DAY_MICROS;
/// The longest a grant lives, so an older cut-off can no longer refuse anything.
const NOT_BEFORE_MAX_AGE_MICROS: i64 = grant::ABSOLUTE_CAP_MICROS;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Kind {
    Code,
    Refresh,
    Grant,
    NotBefore,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Code => "code",
            Self::Refresh => "refresh",
            Self::Grant => "grant",
            Self::NotBefore => "not_before",
        }
    }
}

#[derive(Debug, Default)]
pub struct Snapshot {
    pub codes: HashMap<String, Bytes>,
    pub refresh: HashMap<String, Bytes>,
    pub grants: HashMap<String, Bytes>,
    pub policy: HashMap<String, Bytes>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Report {
    pub planned: usize,
    pub deleted: usize,
    /// Records rewritten or removed since the listing, so kept.
    pub changed: usize,
    pub lease_lost: bool,
}

#[derive(Debug, Serialize, Deserialize)]
struct Lease {
    seq: u64,
    holder: String,
    expires_at: i64,
}

/// What the snapshot says about the grant a code or refresh token was issued under.
enum GrantState {
    Usable(i64),
    Gone,
    Unknown,
}

/// Takes the region's lease when it is missing, expired or already `holder`'s.
pub async fn try_take_lease(region: &str, holder: &str, now: i64) -> Result<bool> {
    require_segment("region", region)?;
    let key = format!("{LEASE_PREFIX}{region}");
    let db = get_db().await;
    // a replica's older lease would lose every compare-and-set on the primary
    let current = db.get_with_revision_primary(&key).await?;
    let (seq, revision) = match current {
        None => (0, None),
        Some((value, revision)) => match json::from_slice::<Lease>(&value) {
            Ok(lease) if lease.holder != holder && lease.expires_at > now => return Ok(false),
            Ok(lease) => (lease.seq, Some(revision)),
            Err(_) => (0, Some(revision)),
        },
    };
    let lease = Lease {
        seq: seq + 1,
        holder: holder.to_string(),
        expires_at: now + LEASE_MICROS,
    };
    db.put_if_revision(&key, Bytes::from(json::to_vec(&lease)?), revision)
        .await
}

/// The keys to delete, sorted; unreadable records and orgs with an unreadable policy are kept.
pub fn plan(snap: &Snapshot, now: i64) -> Vec<(Kind, String)> {
    let grants: StdHashMap<String, Grant> =
        grant::parse_listing(&snap.grants).into_iter().collect();
    let policies = policy::parse_policies(&snap.policy);
    let default_policy = OrgPolicy::default();
    let policy_of = |grant_key: &str| -> Option<&OrgPolicy> {
        let (org, _) = grant::split_key(grant_key)?;
        match policies.get(org) {
            Some(Ok(policy)) => Some(policy),
            Some(Err(_)) => None,
            None => Some(&default_policy),
        }
    };
    // a grant holds no email, so only `_all` applies here; teardown deletes the user's own grants
    let dead_since = |grant_key: &str, grant: &Grant| {
        Some(grant::dead_since(
            grant,
            policy_of(grant_key)?.not_before_all,
            now,
        ))
    };
    let state = |grant_key: &str| match grants.get(grant_key) {
        None => GrantState::Gone,
        Some(grant) => match dead_since(grant_key, grant) {
            None => GrantState::Unknown,
            Some(Some(_)) => GrantState::Gone,
            Some(None) => GrantState::Usable(grant.created_at),
        },
    };
    let orphaned = |grant_key: &str, grant_at: i64| match state(grant_key) {
        GrantState::Gone => true,
        GrantState::Usable(created_at) => created_at != grant_at,
        GrantState::Unknown => false,
    };

    let mut planned = Vec::new();
    for (key, value) in &snap.codes {
        let Ok(code) = json::from_slice::<CodeRecord>(value) else {
            continue;
        };
        if now > code.expires_at + SPENT_GRACE_MICROS || orphaned(&code.grant_key, code.grant_at) {
            planned.push((Kind::Code, key.clone()));
        }
    }
    for (key, value) in &snap.refresh {
        let Ok(token) = json::from_slice::<RefreshRecord>(value) else {
            continue;
        };
        let spent = token.used_at > 0 && now - token.used_at > SPENT_GRACE_MICROS;
        if now > token.expires_at || spent || orphaned(&token.grant_key, token.grant_at) {
            planned.push((Kind::Refresh, key.clone()));
        }
    }
    for (key, grant) in &grants {
        if let Some(Some(since)) = dead_since(key, grant)
            && now - since > DEAD_GRANT_GRACE_MICROS
        {
            planned.push((Kind::Grant, key.clone()));
        }
    }
    for (key, value) in &snap.policy {
        if policy::not_before_at(key, value).is_some_and(|at| now - at > NOT_BEFORE_MAX_AGE_MICROS)
        {
            planned.push((Kind::NotBefore, key.clone()));
        }
    }
    planned.sort();
    planned
}

/// One pass, or `None` when another node holds the lease. Deletes stay in this region.
pub async fn run_once(region: &str, holder: &str, now: i64) -> Result<Option<Report>> {
    if !try_take_lease(region, holder, now).await? {
        return Ok(None);
    }
    let snap = list_snapshot().await?;
    let planned = plan(&snap, now);
    delete_planned(region, holder, &planned, &snap, BATCH)
        .await
        .map(Some)
}

/// Read on the primary; codes and tokens are listed before grants, so a new one never looks
/// orphaned.
async fn list_snapshot() -> Result<Snapshot> {
    let db = get_db().await;
    let codes = db.list_primary(CODE_PREFIX).await?;
    let refresh = db.list_primary(REFRESH_PREFIX).await?;
    let grants = db.list_primary(GRANT_PREFIX).await?;
    let mut policy = db.list_primary(POLICY_PREFIX).await?;
    policy.extend(db.list_primary(&policy::user_cut_off_prefix()).await?);
    Ok(Snapshot {
        codes,
        refresh,
        grants,
        policy,
    })
}

/// Checks the lease before each batch of `batch` keys, and stops once another node holds it.
async fn delete_planned(
    region: &str,
    holder: &str,
    planned: &[(Kind, String)],
    snap: &Snapshot,
    batch: usize,
) -> Result<Report> {
    let mut report = Report {
        planned: planned.len(),
        ..Report::default()
    };
    for batch in planned.chunks(batch) {
        if !holds_lease(region, holder).await? {
            report.lease_lost = true;
            break;
        }
        for (kind, key) in batch {
            if delete_unchanged(*kind, key, snap).await? {
                report.deleted += 1;
                MCP_OAUTH_CLEANUP_DELETED_TOTAL
                    .with_label_values(&[kind.as_str()])
                    .inc();
            } else {
                report.changed += 1;
            }
        }
    }
    Ok(report)
}

async fn holds_lease(region: &str, holder: &str) -> Result<bool> {
    let lease = read_primary(&format!("{LEASE_PREFIX}{region}")).await?;
    Ok(lease
        .and_then(|value| json::from_slice::<Lease>(&value).ok())
        .is_some_and(|lease| lease.holder == holder))
}

/// One atomic compare and delete, so a consent or revoke written after the listing is kept. The
/// revision is re-read, as NATS revisions are sequence numbers, not value hashes.
async fn delete_unchanged(kind: Kind, key: &str, snap: &Snapshot) -> Result<bool> {
    let listing = match kind {
        Kind::Code => &snap.codes,
        Kind::Refresh => &snap.refresh,
        Kind::Grant => &snap.grants,
        Kind::NotBefore => &snap.policy,
    };
    let Some(listed) = listing.get(key) else {
        return Ok(false);
    };
    let db = get_db().await;
    let deleted = match db.get_with_revision_primary(key).await? {
        Some((value, revision)) if value == listed => db.delete_if_revision(key, revision).await?,
        _ => false,
    };
    if deleted && matches!(kind, Kind::Grant | Kind::NotBefore) {
        super::cache::forget_everywhere(&[key.to_string()]).await?;
    }
    Ok(deleted)
}

#[cfg(test)]
mod tests {
    use config::utils::rand::random_hex;

    use super::*;
    use crate::mcp_oauth::{
        ALL_USERS, code, code::tests::record as code_record, grant::tests::sample, refresh,
    };

    const NOW: i64 = 1_800_000_000_000_000;

    #[tokio::test]
    async fn one_lease_holder() {
        crate::db::create_table().await.unwrap();
        let region = format!("test_{}", random_hex(6));
        let after = NOW + LEASE_MICROS + 1;
        for (holder, at, taken) in [
            ("a", NOW, true),
            ("b", NOW + 1, false),
            ("a", NOW + 2, true),
            ("b", NOW + LEASE_MICROS, false),
            ("b", after + 2, true),
            ("a", after + 3, false),
        ] {
            assert_eq!(
                try_take_lease(&region, holder, at).await.unwrap(),
                taken,
                "{holder} at {at}"
            );
        }
        assert_eq!(run_once(&region, "a", after + 4).await.unwrap(), None);
    }

    /// The pass's own steps on keys only this test owns, as `run_once` would also delete other
    /// tests' records.
    #[tokio::test]
    async fn cleanup_pass_deletes_only_unchanged_records() {
        crate::db::create_table().await.unwrap();
        let db = get_db().await;
        let org = format!("org_{}", random_hex(6));
        let region = format!("test_{}", random_hex(6));
        let dead = |name: &str| {
            let key = grant::grant_key(&org, "u_01", name).unwrap();
            let grant = Grant {
                revoked_at: NOW - 8 * DAY_MICROS,
                ..sample(NOW - 10 * DAY_MICROS)
            };
            (key, grant)
        };
        let (dead_key, dead_grant) = dead("dead");
        let (replaced_key, replaced_grant) = dead("replaced");
        assert!(grant::create(&dead_key, &dead_grant).await.unwrap());
        assert!(grant::create(&replaced_key, &replaced_grant).await.unwrap());
        let cut_off = |subject: &str| policy::not_before_key(&org, subject).unwrap();
        let old_cut = Bytes::from(format!(r#"{{"at":{}}}"#, NOW - 181 * DAY_MICROS));
        let wide = policy::user_cut_off_key(&format!("d@{org}.io")).unwrap();
        for key in [
            cut_off("b@x.example"),
            cut_off("c@x.example"),
            cut_off(ALL_USERS),
            wide.clone(),
        ] {
            db.put(&key, old_cut.clone(), false, None).await.unwrap();
        }
        let code_name = format!("code_{org}");
        let expired = CodeRecord {
            grant_key: dead_key.clone(),
            expires_at: NOW - 2 * HOUR_MICROS,
            ..code_record(true)
        };
        assert!(code::put_new(&code_name, &expired).await.unwrap());
        let token_name = format!("token_{org}");
        let spent = RefreshRecord {
            seq: 1,
            grant_key: dead_key.clone(),
            grant_at: NOW - 10 * DAY_MICROS,
            expires_at: NOW + DAY_MICROS,
            used_at: NOW - 2 * HOUR_MICROS,
            used_net: String::new(),
            replaced_by: String::new(),
            access: 0,
        };
        assert!(refresh::put_new(&token_name, &spent).await.unwrap());
        let mut mine = vec![
            (Kind::Code, code::code_key(&code_name)),
            (Kind::Refresh, refresh::refresh_key(&token_name)),
            (Kind::Grant, dead_key.clone()),
            (Kind::Grant, replaced_key.clone()),
            (Kind::NotBefore, cut_off(ALL_USERS)),
            (Kind::NotBefore, cut_off("b@x.example")),
            (Kind::NotBefore, cut_off("c@x.example")),
            (Kind::NotBefore, wide),
        ];
        mine.sort();

        assert!(try_take_lease(&region, "a", NOW).await.unwrap());
        let snap = list_snapshot().await.unwrap();
        let planned: Vec<_> = plan(&snap, NOW)
            .into_iter()
            .filter(|entry| mine.contains(entry))
            .collect();
        assert_eq!(planned, mine, "every record of this test is due");

        let takeover = NOW + LEASE_MICROS + 1;
        assert!(try_take_lease(&region, "b", takeover).await.unwrap());
        let lost = Report {
            planned: 8,
            lease_lost: true,
            ..Report::default()
        };
        let report = delete_planned(&region, "a", &planned, &snap, 2)
            .await
            .unwrap();
        assert_eq!(report, lost, "the old holder deletes nothing");
        assert!(grant::get(&dead_key).await.unwrap().is_some());

        let (listed, revision) = grant::get(&replaced_key).await.unwrap().unwrap();
        let consent = Grant {
            consented_at: takeover,
            last_used_at: takeover,
            revoked_at: 0,
            ..listed
        };
        assert!(
            grant::update(&replaced_key, &consent, revision)
                .await
                .unwrap()
        );
        for subject in ["c@x.example", ALL_USERS] {
            policy::bump_not_before(&org, subject, takeover)
                .await
                .unwrap();
        }
        let report = delete_planned(&region, "b", &planned, &snap, 2)
            .await
            .unwrap();
        let expected = Report {
            planned: 8,
            deleted: 5,
            changed: 3,
            lease_lost: false,
        };
        assert_eq!(
            report, expected,
            "four batches of two: a consent and two revokes after the listing are kept"
        );
        for (_, key) in &mine {
            let kept = [&replaced_key, &cut_off("c@x.example"), &cut_off(ALL_USERS)].contains(&key);
            assert_eq!(read_primary(key).await.unwrap().is_some(), kept, "{key}");
        }
    }

    #[test]
    fn cleanup_plan() {
        let ga = NOW - DAY_MICROS;
        let old = NOW - 10 * DAY_MICROS;
        let cut = |email: &str| policy::not_before_key("org", email).unwrap();
        let (cut_02, cut_03, cut_08, cut_09) = (
            cut("b@x.example"),
            cut("c@x.example"),
            cut("h@x.example"),
            cut("i@x.example"),
        );
        let grant = |consented_at: i64, revoked_at: i64| {
            Bytes::from(
                json::to_vec(&Grant {
                    revoked_at,
                    ..sample(consented_at)
                })
                .unwrap(),
            )
        };
        let code = |grant_key: &str, grant_at: i64, expires_at: i64| {
            let record = CodeRecord {
                grant_key: grant_key.to_string(),
                grant_at,
                expires_at,
                ..code_record(true)
            };
            Bytes::from(json::to_vec(&record).unwrap())
        };
        let token = |grant_key: &str, expires_at: i64, used_at: i64| {
            let record = RefreshRecord {
                seq: 1,
                grant_key: grant_key.to_string(),
                grant_at: ga,
                expires_at,
                used_at,
                used_net: String::new(),
                replaced_by: String::new(),
                access: 0,
            };
            Bytes::from(json::to_vec(&record).unwrap())
        };
        let at = |at: i64| Bytes::from(format!(r#"{{"at":{at}}}"#));
        let (live, fresh_dead, unknown) = (
            "/mcp_grant/org/u_01/live",
            "/mcp_grant/org/u_01/revoked_6d",
            "/mcp_grant/bad/u_01/revoked",
        );
        let soon = NOW + 60_000_000;
        let rows = [
            (Kind::Grant, live, grant(ga, 0), false),
            (
                Kind::Grant,
                fresh_dead,
                grant(ga, NOW - 6 * DAY_MICROS),
                false,
            ),
            (
                Kind::Grant,
                "/mcp_grant/org/u_01/revoked_8d",
                grant(ga, NOW - 8 * DAY_MICROS),
                true,
            ),
            (
                Kind::Grant,
                "/mcp_grant/org/u_02/cut_8d",
                grant(old, 0),
                // a grant holds no email, so only teardown removes it before its caps
                false,
            ),
            (
                Kind::Grant,
                "/mcp_grant/org/u_03/cut_6d",
                grant(old, 0),
                false,
            ),
            (Kind::Grant, unknown, grant(old, old), false),
            (
                Kind::Code,
                "/mcp_oauth_code/expired_1h",
                code(live, ga, NOW - HOUR_MICROS - 1),
                true,
            ),
            (
                Kind::Code,
                "/mcp_oauth_code/expired_now",
                code(live, ga, NOW - 1),
                false,
            ),
            (
                Kind::Code,
                "/mcp_oauth_code/orphan",
                code("/mcp_grant/org/u_01/gone", ga, soon),
                true,
            ),
            (
                Kind::Code,
                "/mcp_oauth_code/dead_grant",
                code(fresh_dead, ga, soon),
                true,
            ),
            (
                Kind::Code,
                "/mcp_oauth_code/old_grant_at",
                code(live, ga - 1, soon),
                true,
            ),
            (
                Kind::Code,
                "/mcp_oauth_code/unknown_policy",
                code(unknown, old, soon),
                false,
            ),
            (
                Kind::Refresh,
                "/mcp_oauth_refresh/expired",
                token(live, NOW - 1, 0),
                true,
            ),
            (
                Kind::Refresh,
                "/mcp_oauth_refresh/live",
                token(live, soon, 0),
                false,
            ),
            (
                Kind::Refresh,
                "/mcp_oauth_refresh/used_1h",
                token(live, soon, NOW - HOUR_MICROS - 1),
                true,
            ),
            (
                Kind::Refresh,
                "/mcp_oauth_refresh/used_1m",
                token(live, soon, NOW - 60_000_000),
                false,
            ),
            (
                Kind::Refresh,
                "/mcp_oauth_refresh/orphan",
                token("/mcp_grant/org/u_09/gone", soon, 0),
                true,
            ),
            (
                Kind::NotBefore,
                cut_02.as_str(),
                at(NOW - 8 * DAY_MICROS),
                false,
            ),
            (
                Kind::NotBefore,
                cut_03.as_str(),
                at(NOW - 6 * DAY_MICROS),
                false,
            ),
            (
                Kind::NotBefore,
                cut_08.as_str(),
                at(NOW - 179 * DAY_MICROS),
                false,
            ),
            (
                Kind::NotBefore,
                cut_09.as_str(),
                at(NOW - 181 * DAY_MICROS),
                true,
            ),
            (
                Kind::NotBefore,
                "/mcp_policy/bad/switch/mcp",
                Bytes::from("unreadable"),
                false,
            ),
        ];
        let mut snap = Snapshot::default();
        for (kind, key, value, _) in &rows {
            let listing = match kind {
                Kind::Code => &mut snap.codes,
                Kind::Refresh => &mut snap.refresh,
                Kind::Grant => &mut snap.grants,
                Kind::NotBefore => &mut snap.policy,
            };
            listing.insert(key.to_string(), value.clone());
        }
        let mut expected: Vec<(Kind, String)> = rows
            .iter()
            .filter(|row| row.3)
            .map(|row| (row.0, row.1.to_string()))
            .collect();
        expected.sort();
        assert_eq!(plan(&snap, NOW), expected);
    }
}

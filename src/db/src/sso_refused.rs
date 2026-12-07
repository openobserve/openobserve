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

//! Recent refused SSO sign-ins, kept per email domain so an org admin can see and fix them.

use bytes::Bytes;
use infra::db::get_db;
use serde::{Deserialize, Serialize};

use crate::{
    sso_binding::{Identity, SubjectKind, normalize_email},
    sso_lock::normalize_domain,
};

// Outside `/sso_binding/`, which the binding cache reloads in full.
const PREFIX: &str = "/sso_refused/";
const DROPPED_PREFIX: &str = "/sso_refused_dropped/";
pub const KEEP_MICROS: i64 = 30 * 24 * 3600 * 1_000_000;
pub const MAX_PER_DOMAIN: usize = 1_000;
const REWRITE_AFTER_MICROS: i64 = 60 * 1_000_000;
const MAX_EMAIL: usize = 254;
const MAX_FIELD: usize = 512;
const DROPPED_CAS_ATTEMPTS: usize = 64;
const DROPPED_JITTER_MICROS: i64 = 4_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum RefusedReason {
    /// The email already signs in with another identity.
    OtherMethod,
    /// The domain's own method is the only one that may add identities there.
    DomainMethod,
    RetiredMethod,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RefusedSignIn {
    pub email: String,
    pub domain: String,
    pub identity: Identity,
    pub subject_kind: SubjectKind,
    pub reason: RefusedReason,
    pub first_at: i64,
    pub last_at: i64,
    pub attempts: u32,
    /// When this attempt's emailed link went out; none when no link was sent, whatever SMTP says
    /// now, which is how the previous build's records read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link_sent_at: Option<i64>,
}

/// One domain's kept records, newest first, and the attempts the cap pushed out in the last
/// 30 days, so a flood shows as a count instead of hiding the real entries silently.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RefusedList {
    pub records: Vec<RefusedSignIn>,
    pub dropped_attempts: u64,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Retained {
    pub kept: Vec<RefusedSignIn>,
    pub expired: Vec<String>,
    pub evicted: Vec<String>,
    pub evicted_attempts: u64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Dropped {
    pub attempts: u64,
    pub last_at: i64,
}

impl RefusedSignIn {
    /// Opaque, URL-safe and stable for one (email, identity).
    pub fn key(&self) -> String {
        record_key(&self.email, &self.identity)
    }
}

/// One refused attempt; `None` when the stored record needs no write (a repeat within a minute).
pub fn after_attempt(
    stored: Option<&RefusedSignIn>,
    attempt: &RefusedSignIn,
    now: i64,
) -> Option<RefusedSignIn> {
    match stored {
        Some(old) if now - old.last_at > KEEP_MICROS => Some(attempt.clone()),
        Some(old)
            if now - old.last_at < REWRITE_AFTER_MICROS
                && old.link_sent_at.is_some() == attempt.link_sent_at.is_some() =>
        {
            None
        }
        Some(old) => Some(RefusedSignIn {
            reason: attempt.reason,
            link_sent_at: attempt.link_sent_at,
            last_at: now,
            attempts: old.attempts.saturating_add(1),
            ..old.clone()
        }),
        None => Some(attempt.clone()),
    }
}

/// Splits one domain's records into the kept ones, newest first, the expired keys, and the
/// oldest ones past the cap with their attempts.
pub fn retained(mut records: Vec<RefusedSignIn>, now: i64) -> Retained {
    records.sort_by_key(|r| std::cmp::Reverse(r.last_at));
    let mut out = Retained::default();
    for record in records {
        if now - record.last_at > KEEP_MICROS {
            out.expired.push(record.key());
        } else if out.kept.len() >= MAX_PER_DOMAIN {
            out.evicted_attempts += u64::from(record.attempts);
            out.evicted.push(record.key());
        } else {
            out.kept.push(record);
        }
    }
    out
}

/// The domain's count of attempts the cap pushed out; it restarts 30 days after the last one.
pub fn dropped_after(stored: Option<Dropped>, evicted: u64, now: i64) -> Dropped {
    let base = stored
        .filter(|d| now - d.last_at <= KEEP_MICROS)
        .unwrap_or_default();
    if evicted == 0 {
        return base;
    }
    Dropped {
        attempts: base.attempts.saturating_add(evicted),
        last_at: now,
    }
}

/// Claims are untrusted text: an over-long or control-character field is not recorded at all,
/// since trimming it would record a different identity.
pub fn recordable(email: &str, identity: &Identity) -> bool {
    let clean = |s: &str, max: usize| s.len() <= max && !s.chars().any(char::is_control);
    clean(email, MAX_EMAIL)
        && clean(&identity.issuer, MAX_FIELD)
        && clean(&identity.connector_id, MAX_FIELD)
        && clean(&identity.subject, MAX_FIELD)
}

/// Records one refused attempt; a new key also enforces the domain's cap.
pub async fn record(attempt: RefusedSignIn, now: i64) -> anyhow::Result<()> {
    if !recordable(&attempt.email, &attempt.identity) {
        log::warn!(
            "[SSO] a refused sign-in with over-long or control-character claims was not recorded"
        );
        return Ok(());
    }
    let key = full_key(&attempt.domain, &attempt.key());
    let db = get_db().await;
    let stored = db.get_with_revision(&key).await?;
    let parsed = stored
        .as_ref()
        .and_then(|(value, _)| serde_json::from_slice::<RefusedSignIn>(value).ok());
    let Some(next) = after_attempt(parsed.as_ref(), &attempt, now) else {
        return Ok(());
    };
    let value = Bytes::from(serde_json::to_vec(&next)?);
    // A lost race means another node recorded the same attempt.
    if !crate::sso_outbox::put_if_revision(&key, value, stored.map(|(_, rev)| rev)).await? {
        return Ok(());
    }
    if parsed.is_none() {
        list(&attempt.domain, now).await?;
    }
    Ok(())
}

/// One domain's kept records; expired and over-cap records are deleted, and the attempts the
/// cap pushed out are counted.
pub async fn list(domain: &str, now: i64) -> anyhow::Result<RefusedList> {
    let db = get_db().await;
    let rows = db.list(&domain_prefix(domain)).await?;
    let mut raw = std::collections::HashMap::with_capacity(rows.len());
    let mut records = Vec::with_capacity(rows.len());
    for value in rows.values() {
        if let Ok(record) = serde_json::from_slice::<RefusedSignIn>(value) {
            raw.insert(record.key(), (value.clone(), record.attempts));
            records.push(record);
        }
    }
    let out = retained(records, now);
    for key in &out.expired {
        if let Err(e) = crate::sso_outbox::delete_if_exists(&full_key(domain, key)).await {
            log::warn!("[SSO] sweeping a refused sign-in of {domain} failed: {e}");
        }
    }
    let mut evicted = 0;
    for key in &out.evicted {
        let Some((listed, attempts)) = raw.get(key) else {
            continue;
        };
        match evict_counted(&full_key(domain, key), listed, *attempts).await {
            Ok(counted) => evicted += counted,
            Err(e) => log::warn!("[SSO] sweeping a refused sign-in of {domain} failed: {e}"),
        }
    }
    let dropped_key = format!("{DROPPED_PREFIX}{}", normalize_domain(domain));
    let dropped = count_dropped(&dropped_key, evicted, now).await?;
    Ok(RefusedList {
        records: out.kept,
        dropped_attempts: dropped.attempts,
    })
}

/// Deletes an evicted record only while it is still the copy the sweep listed, and returns the
/// attempts that delete dropped: concurrent sweeps count it once, a bumped one later in full.
async fn evict_counted(key: &str, listed: &[u8], attempts: u32) -> anyhow::Result<u64> {
    let Some((stored, revision)) = get_db().await.get_with_revision(key).await? else {
        return Ok(0);
    };
    if stored.as_ref() != listed {
        return Ok(0);
    }
    let landed = crate::sso_outbox::delete_if_revision(key, revision).await?;
    Ok(if landed { u64::from(attempts) } else { 0 })
}

/// Adds `evicted` to the domain's count by compare-and-set, so concurrent sweeps under a flood
/// all add up.
async fn count_dropped(key: &str, evicted: u64, now: i64) -> anyhow::Result<Dropped> {
    let db = get_db().await;
    let mut dropped = Dropped::default();
    for _ in 0..DROPPED_CAS_ATTEMPTS {
        let stored = db.get_with_revision(key).await?;
        let revision = stored.as_ref().map(|(_, rev)| *rev);
        let parsed = stored.and_then(|(value, _)| serde_json::from_slice::<Dropped>(&value).ok());
        dropped = dropped_after(parsed, evicted, now);
        if evicted == 0 {
            return Ok(dropped);
        }
        let value = Bytes::from(serde_json::to_vec(&dropped)?);
        if db.put_if_revision(key, value, revision).await? {
            return Ok(dropped);
        }
        let jitter = config::utils::time::now_micros().rem_euclid(DROPPED_JITTER_MICROS);
        tokio::time::sleep(std::time::Duration::from_micros(jitter.unsigned_abs())).await;
    }
    log::warn!("[SSO] the dropped count {key} kept changing; {evicted} attempts not counted");
    Ok(dropped)
}

pub async fn get(domain: &str, key: &str) -> anyhow::Result<Option<RefusedSignIn>> {
    let Some(value) = get_db()
        .await
        .get_with_revision(&full_key(domain, key))
        .await?
    else {
        return Ok(None);
    };
    Ok(serde_json::from_slice(&value.0).ok())
}

pub async fn forget(email: &str, identity: &Identity) -> anyhow::Result<()> {
    let email = normalize_email(email);
    let Some(domain) = email.rsplit_once('@').map(|(_, d)| d.to_string()) else {
        return Ok(());
    };
    crate::sso_outbox::delete_if_exists(&full_key(&domain, &record_key(&email, identity))).await?;
    Ok(())
}

/// Drops every record of a deleted user.
pub async fn delete_for_email(email: &str) -> anyhow::Result<()> {
    let email = normalize_email(email);
    let Some((_, domain)) = email.rsplit_once('@') else {
        return Ok(());
    };
    let db = get_db().await;
    for (key, value) in db.list(&domain_prefix(domain)).await? {
        if serde_json::from_slice::<RefusedSignIn>(&value).is_ok_and(|r| r.email == email) {
            crate::sso_outbox::delete_if_exists(&key).await?;
        }
    }
    Ok(())
}

/// Applies another region's write to a refused sign-in; the later attempt wins.
pub async fn apply_replica(key: &str, value: Option<Bytes>) -> anyhow::Result<()> {
    let Some(value) = value else {
        get_db().await.delete_if_exists(key, false, false).await?;
        return Ok(());
    };
    let incoming: RefusedSignIn = serde_json::from_slice(&value)?;
    crate::sso_binding::apply_unless(key, value, |stored: RefusedSignIn| {
        stored.last_at >= incoming.last_at
    })
    .await
}

fn record_key(email: &str, identity: &Identity) -> String {
    sha256::digest(format!("{}|{}", normalize_email(email), identity.id()))
}

/// One spelling per domain, so `v@x.io.` is recorded, forgotten and deleted under `x.io`.
fn domain_prefix(domain: &str) -> String {
    format!("{PREFIX}{}/", normalize_domain(domain))
}

fn full_key(domain: &str, key: &str) -> String {
    format!("{}{key}", domain_prefix(domain))
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: i64 = 60 * 1_000_000;

    fn refused(email: &str, last_at: i64) -> RefusedSignIn {
        RefusedSignIn {
            email: email.into(),
            domain: "acme.io".into(),
            identity: Identity {
                issuer: "dex:x#github".into(),
                connector_id: "github".into(),
                subject: email.into(),
            },
            subject_kind: SubjectKind::Upstream,
            reason: RefusedReason::OtherMethod,
            first_at: last_at,
            last_at,
            attempts: 1,
            link_sent_at: None,
        }
    }

    #[test]
    fn a_refused_attempt_updates_its_record() {
        let now = 100 * KEEP_MICROS;
        let attempt = refused("a@acme.io", now);
        let sent = RefusedSignIn {
            link_sent_at: Some(now),
            ..attempt.clone()
        };
        let stored = |age: i64| refused("a@acme.io", now - age);
        let stored_sent = RefusedSignIn {
            link_sent_at: Some(now - 10 * 1_000_000),
            ..stored(10 * 1_000_000)
        };
        #[rustfmt::skip]
        let cases = [
            ("new", None, &attempt, Some((now, now, 1, None))),
            ("repeat within a minute", Some(stored(10 * 1_000_000)), &attempt, None),
            ("repeat after a minute", Some(stored(2 * MIN)), &attempt, Some((now - 2 * MIN, now, 2, None))),
            ("repeat after it expired", Some(stored(KEEP_MICROS + MIN)), &attempt, Some((now, now, 1, None))),
            ("a sent link is recorded with its time", None, &sent, Some((now, now, 1, Some(now)))),
            ("a sent link marks a recent refusal at once", Some(stored(10 * 1_000_000)), &sent, Some((now - 10 * 1_000_000, now, 2, Some(now)))),
            ("a link that could not be sent clears the mark at once", Some(stored_sent), &attempt, Some((now - 10 * 1_000_000, now, 2, None))),
        ];
        for (name, stored, attempt, want) in cases {
            let next = after_attempt(stored.as_ref(), attempt, now);
            assert_eq!(
                next.map(|r| (r.first_at, r.last_at, r.attempts, r.link_sent_at)),
                want,
                "{name}"
            );
        }
    }

    #[test]
    fn a_domain_keeps_its_newest_unexpired_records_up_to_the_cap() {
        let now = 100 * KEEP_MICROS;
        let mut records: Vec<RefusedSignIn> = (0..MAX_PER_DOMAIN as i64 + 5)
            .map(|i| refused(&format!("u{i}@acme.io"), now - i * MIN))
            .collect();
        records.push(refused("old@acme.io", now - KEEP_MICROS - 1));
        let out = retained(records, now);
        assert_eq!(out.kept.len(), MAX_PER_DOMAIN);
        assert_eq!(out.kept[0].email, "u0@acme.io", "newest first");
        assert_eq!(out.expired, [refused("old@acme.io", 0).key()]);
        assert_eq!(
            (out.evicted.len(), out.evicted_attempts),
            (5, 5),
            "the oldest five go"
        );
    }

    #[test]
    fn a_flood_past_the_cap_is_counted_not_hidden() {
        let now = 100 * KEEP_MICROS;
        let at = |attempts, last_at| Dropped { attempts, last_at };
        #[rustfmt::skip]
        let cases = [
            ("first eviction", None, 5, at(5, now)),
            ("adds to a recent count", Some(at(7, now - MIN)), 5, at(12, now)),
            ("nothing new keeps the count", Some(at(7, now - MIN)), 0, at(7, now - MIN)),
            ("a count older than 30 days restarts", Some(at(7, now - KEEP_MICROS - MIN)), 2, at(2, now)),
            ("and reads as zero", Some(at(7, now - KEEP_MICROS - MIN)), 0, at(0, 0)),
        ];
        for (name, stored, evicted, want) in cases {
            assert_eq!(dropped_after(stored, evicted, now), want, "{name}");
        }
    }

    #[test]
    fn claims_that_are_too_long_or_hold_control_characters_are_not_recorded() {
        let ok = refused("a@acme.io", 0);
        let with = |f: &dyn Fn(&mut RefusedSignIn)| {
            let mut r = ok.clone();
            f(&mut r);
            recordable(&r.email, &r.identity)
        };
        assert!(with(&|_| {}));
        assert!(!with(&|r| r.email = format!("{}@acme.io", "a".repeat(260))));
        assert!(!with(&|r| r.identity.subject = "x".repeat(600)));
        assert!(!with(&|r| r.identity.subject = "a\u{1b}[31mb".into()));
        assert!(!with(&|r| r.email = "a\n@acme.io".into()));
    }

    #[tokio::test]
    async fn concurrent_sweeps_count_every_dropped_attempt() {
        let _ = infra::db::create_table().await;
        let now = config::utils::time::now_micros();
        let key = format!("{DROPPED_PREFIX}c{now}.io");
        let mut sweeps = tokio::task::JoinSet::new();
        for _ in 0..12 {
            let key = key.clone();
            sweeps.spawn(async move { count_dropped(&key, 2, now).await });
        }
        while let Some(swept) = sweeps.join_next().await {
            swept.unwrap().unwrap();
        }
        assert_eq!(count_dropped(&key, 0, now).await.unwrap().attempts, 24);

        // Parallel lists over one over-cap domain count each evicted record's attempts once.
        let domain = format!("f{now}.io");
        let db = get_db().await;
        for i in 0..MAX_PER_DOMAIN as i64 + 6 {
            let record = RefusedSignIn {
                domain: domain.clone(),
                attempts: 3,
                ..refused(&format!("u{i}@{domain}"), now - i * MIN)
            };
            let value = Bytes::from(serde_json::to_vec(&record).unwrap());
            let stored = full_key(&domain, &record.key());
            db.put(&stored, value, false, None).await.unwrap();
        }
        let mut lists = tokio::task::JoinSet::new();
        for _ in 0..12 {
            let domain = domain.clone();
            lists.spawn(async move { list(&domain, now).await });
        }
        while let Some(listed) = lists.join_next().await {
            listed.unwrap().unwrap();
        }
        let dropped = list(&domain, now).await.unwrap().dropped_attempts;
        assert_eq!(dropped, 18, "six evicted records of three attempts each");

        // A record bumped after the listing is kept, to be counted later with its real attempts.
        let bumped = RefusedSignIn {
            domain: domain.clone(),
            ..refused(&format!("bumped@{domain}"), now)
        };
        let stored = full_key(&domain, &bumped.key());
        let listed = serde_json::to_vec(&bumped).unwrap();
        let newer = RefusedSignIn {
            attempts: 2,
            ..bumped.clone()
        };
        let value = Bytes::from(serde_json::to_vec(&newer).unwrap());
        db.put(&stored, value, false, None).await.unwrap();
        assert_eq!(evict_counted(&stored, &listed, 1).await.unwrap(), 0);
        assert!(get(&domain, &bumped.key()).await.unwrap().is_some(), "kept");
    }

    #[tokio::test]
    async fn refused_sign_ins_are_stored_listed_and_forgotten() {
        let _ = infra::db::create_table().await;
        let domain = format!("t{}.io", config::utils::time::now_micros());
        let now = config::utils::time::now_micros();
        let attempt = |email: &str, at| RefusedSignIn {
            domain: domain.clone(),
            ..refused(&format!("{email}@{domain}"), at)
        };
        record(attempt("a", now), now).await.unwrap();
        let sent = RefusedSignIn {
            link_sent_at: Some(now + 2 * MIN),
            ..attempt("a", now + 2 * MIN)
        };
        record(sent, now + 2 * MIN).await.unwrap();
        record(attempt("b", now - KEEP_MICROS - MIN), now)
            .await
            .unwrap();
        let listed = list(&domain, now + 2 * MIN).await.unwrap().records;
        assert_eq!(listed.len(), 1, "the expired one is swept: {listed:?}");
        assert_eq!(listed[0].attempts, 2);
        assert_eq!(
            listed[0].link_sent_at,
            Some(now + 2 * MIN),
            "the sent link is kept"
        );
        let a = &listed[0];
        assert!(get(&domain, &a.key()).await.unwrap().is_some());
        forget(&a.email, &a.identity).await.unwrap();
        assert!(list(&domain, now).await.unwrap().records.is_empty());

        // The previous build wrote `link_unsent` (false on the settle path) and no send time.
        let old = attempt("old", now);
        for link_unsent in [false, true] {
            let mut value = serde_json::to_value(&old).unwrap();
            value["link_unsent"] = link_unsent.into();
            let value = Bytes::from(serde_json::to_vec(&value).unwrap());
            let db = get_db().await;
            db.put(&full_key(&domain, &old.key()), value, false, None)
                .await
                .unwrap();
            let read = get(&domain, &old.key()).await.unwrap().unwrap();
            assert_eq!(
                read.link_sent_at, None,
                "old record, link_unsent {link_unsent}"
            );
        }
        forget(&old.email, &old.identity).await.unwrap();

        let dotted = attempt("c", now);
        let dotted = RefusedSignIn {
            email: format!("c@{domain}."),
            ..dotted
        };
        for clear in ["forget", "delete"] {
            record(dotted.clone(), now).await.unwrap();
            assert_eq!(list(&domain, now).await.unwrap().records.len(), 1);
            match clear {
                "forget" => forget(&dotted.email, &dotted.identity).await.unwrap(),
                _ => delete_for_email(&dotted.email).await.unwrap(),
            }
            let left = list(&domain, now).await.unwrap().records;
            assert!(left.is_empty(), "a trailing dot, {clear}: {left:?}");
        }
    }
}

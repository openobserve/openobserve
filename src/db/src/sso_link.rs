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

use std::sync::atomic::{AtomicI64, Ordering};

use bytes::Bytes;
use hashbrown::HashMap;
use infra::db::get_db;
use serde::{Deserialize, Serialize};

use crate::sso_binding::{Identity, SubjectKind};

const LINK_PREFIX: &str = "/sso_link/request/";
const SENDS_PREFIX: &str = "/sso_link/sends/";
const SWEEP_EVERY_MICROS: i64 = 5 * 60 * 1_000_000;
/// How long a wrong code counts toward the email's daily cap.
pub const WRONG_CODE_WINDOW_MICROS: i64 = 24 * 60 * 60 * 1_000_000;

static LAST_SWEEP: AtomicI64 = AtomicI64::new(0);

/// One browser's refused SSO sign-in for `email`, keyed by that browser's cookie hash and the
/// email; it holds the hash of the emailed code when one went out.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct LinkRequest {
    pub email: String,
    #[serde(flatten)]
    pub purpose: LinkPurpose,
    pub cookie_hash: String,
    /// The `users.id` it was issued for; it redeems only while the email's row still has it.
    #[serde(default)]
    pub account_id: String,
    /// The account's cluster-wide key: it redeems in any region while the key is still live.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_key: Option<String>,
    pub created_at: i64,
    pub expires_at: i64,
    #[serde(default)]
    pub used_at: Option<i64>,
    /// sha256 of the browser's cookie and the code; none when no code went out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_hash: Option<String>,
    /// Wrong codes tried against this code so far.
    #[serde(default)]
    pub tries: u32,
    /// When this browser asked for a code for the email, kept across codes for the send limit.
    #[serde(default)]
    pub sends: Vec<i64>,
}

impl LinkRequest {
    pub fn key(&self) -> String {
        key(&self.cookie_hash, &self.email)
    }

    /// Grows with every write of the key: a new code or limited ask restamps `created_at`, a
    /// claim sets `used_at` and a try bumps `tries`.
    fn write_order(&self) -> (i64, bool, u32) {
        (self.created_at, self.used_at.is_some(), self.tries)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "purpose", rename_all = "snake_case")]
pub enum LinkPurpose {
    /// Binds a new identity to the existing account.
    Link {
        identity: Identity,
        subject_kind: SubjectKind,
    },
    /// Proves a first sign-up's email: binds the identity before any account holds the email,
    /// and its next sign-in creates the account.
    SignUp {
        identity: Identity,
        subject_kind: SubjectKind,
    },
    /// Accepts a Cloud invite the signed-in identity could not prove the email for, and binds
    /// that identity.
    Invite {
        org_id: String,
        invite_token: String,
        identity: Identity,
        subject_kind: SubjectKind,
    },
    /// A refused sign-in that gets no code, held so its page behaves like one that did.
    Refused,
}

/// One email's code sends and wrong codes from every browser, kept apart from the requests so a
/// claimed or swept request never leaves the counts.
#[derive(Debug, Default, Serialize, Deserialize)]
struct SendRecord {
    #[serde(default)]
    sends: Vec<i64>,
    #[serde(default)]
    wrong: Vec<i64>,
}

/// Stores a request only while its key still holds `revision`, `None` for a new key.
pub async fn put(request: &LinkRequest, revision: Option<u64>) -> anyhow::Result<bool> {
    let value = Bytes::from(serde_json::to_vec(request)?);
    crate::sso_outbox::put_if_revision(&request.key(), value, revision).await
}

pub async fn get(cookie_hash: &str, email: &str) -> anyhow::Result<Option<(LinkRequest, u64)>> {
    read(&key(cookie_hash, email)).await
}

/// The browser's newest request, which is the one its page shows.
pub async fn latest_for_browser(cookie_hash: &str) -> anyhow::Result<Option<(LinkRequest, u64)>> {
    let prefix = format!("{LINK_PREFIX}{cookie_hash}/");
    let newest = get_db()
        .await
        .list(&prefix)
        .await?
        .into_iter()
        .filter_map(|(key, value)| {
            let request = serde_json::from_slice::<LinkRequest>(&value).ok()?;
            Some((request.created_at, key))
        })
        .max();
    match newest {
        Some((_, key)) => read(&key).await,
        None => Ok(None),
    }
}

/// Marks the request used only while it still holds `revision`, so one redeem wins; the row is
/// then deleted.
pub async fn claim(request: &LinkRequest, revision: u64, now: i64) -> anyhow::Result<bool> {
    let used = LinkRequest {
        used_at: Some(now),
        ..request.clone()
    };
    if !put(&used, Some(revision)).await? {
        return Ok(false);
    }
    let used = |value: &[u8]| {
        serde_json::from_slice::<LinkRequest>(value).is_ok_and(|row| row.used_at.is_some())
    };
    if let Err(e) = delete_if_still(&request.key(), true, used).await {
        log::warn!("[SSO] deleting a used code request failed: {e}");
    }
    Ok(true)
}

/// When codes for `email` were sent since `since`, from every browser, read from the email's own
/// record, so a claimed or swept request never takes its send out of the count.
pub async fn sends_since(email: &str, since: i64) -> anyhow::Result<Vec<i64>> {
    let (record, _) = read_sends(email).await?;
    let mut sends = record.sends;
    sends.retain(|at| *at >= since);
    sends.sort_unstable();
    Ok(sends)
}

/// When a wrong code was typed for `email` since `since`, from any browser.
pub async fn wrong_codes_since(email: &str, since: i64) -> anyhow::Result<Vec<i64>> {
    let (record, _) = read_sends(email).await?;
    let mut wrong = record.wrong;
    wrong.retain(|at| *at >= since);
    wrong.sort_unstable();
    Ok(wrong)
}

/// Adds a wrong code at `at` to the email's record; the caller holds the email's lock.
pub async fn note_wrong_code(email: &str, at: i64) -> anyhow::Result<()> {
    let (mut record, revision) = read_sends(email).await?;
    record
        .wrong
        .retain(|wrong| *wrong >= at - WRONG_CODE_WINDOW_MICROS);
    record.wrong.push(at);
    write_sends(email, &record, revision).await
}

/// Adds a send at `at` to the email's record and drops those before `since`; the caller holds
/// the email's lock, so a changed revision means a writer outside it and refuses.
pub async fn note_send(email: &str, at: i64, since: i64) -> anyhow::Result<()> {
    let (mut record, revision) = read_sends(email).await?;
    record.sends.retain(|sent| *sent >= since);
    record.sends.push(at);
    record
        .wrong
        .retain(|wrong| *wrong >= at - WRONG_CODE_WINDOW_MICROS);
    write_sends(email, &record, revision).await
}

/// Drops requests used or expired and last stored before `keep_since`, and send records with no
/// send since `since`, at most once per interval on this node.
pub async fn sweep(now: i64, keep_since: i64, since: i64) {
    if !sweep_due(&LAST_SWEEP, now) {
        return;
    }
    if let Err(e) = sweep_rows(now, keep_since, since).await {
        log::warn!("[SSO] sweeping code requests failed: {e}");
    }
}

/// Drops every request for `email`, so no code sent before a user delete works after it.
pub async fn delete_for_email(email: &str) -> anyhow::Result<()> {
    let db = get_db().await;
    for (key, value) in db.list(LINK_PREFIX).await? {
        if serde_json::from_slice::<LinkRequest>(&value).is_ok_and(|r| r.email == email) {
            crate::sso_outbox::delete_if_exists(&key).await?;
        }
    }
    Ok(())
}

/// Applies another region's write to a request unless the stored copy is that write or a later
/// one, so the newest copy stays whatever order the writes arrive in.
pub async fn apply_replica(key: &str, value: Option<bytes::Bytes>) -> anyhow::Result<()> {
    let Some(value) = value else {
        get_db().await.delete_if_exists(key, false, false).await?;
        return Ok(());
    };
    let incoming: LinkRequest = serde_json::from_slice(&value)?;
    crate::sso_binding::apply_unless(key, value, |stored: LinkRequest| {
        stored.write_order() >= incoming.write_order()
    })
    .await
}

/// The stored form of `code` typed in the browser holding `cookie`, so it matches only there.
pub fn code_hash(cookie: &str, code: &str) -> String {
    sha256::digest(format!("{cookie}:{code}"))
}

/// Whether a full-prefix sweep last run at `last` may run again; one caller per node wins it.
pub(crate) fn sweep_due(last: &AtomicI64, now: i64) -> bool {
    let at = last.load(Ordering::Relaxed);
    now - at >= SWEEP_EVERY_MICROS
        && last
            .compare_exchange(at, now, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
}

async fn sweep_rows(now: i64, keep_since: i64, since: i64) -> anyhow::Result<()> {
    let db = get_db().await;
    let requests = db.list(LINK_PREFIX).await?;
    let sends = db.list(SENDS_PREFIX).await?;
    drop_listed(requests, sends, [now, keep_since, since]).await
}

/// Drops the listed rows that are done; `times` is `[now, keep_since, since]` as `sweep` takes.
async fn drop_listed(
    requests: HashMap<String, Bytes>,
    sends: HashMap<String, Bytes>,
    [now, keep_since, since]: [i64; 3],
) -> anyhow::Result<()> {
    // Kept while its browser's cookie lives, so "Send a new code" still finds it.
    let request_done = |value: &[u8]| {
        serde_json::from_slice::<LinkRequest>(value).is_ok_and(|request| {
            (request.used_at.is_some() || request.expires_at <= now)
                && request.created_at < keep_since
        })
    };
    let sends_done = |value: &[u8]| {
        let record: SendRecord = serde_json::from_slice(value).unwrap_or_default();
        let day = now - WRONG_CODE_WINDOW_MICROS;
        record.sends.iter().all(|at| *at < since) && record.wrong.iter().all(|at| *at < day)
    };
    for (key, value) in requests {
        if request_done(&value) {
            delete_if_still(&key, true, request_done).await?;
        }
    }
    for (key, value) in sends {
        if sends_done(&value) {
            delete_if_still(&key, false, sends_done).await?;
        }
    }
    Ok(())
}

/// Deletes `key` only while it still reads as `done`, at the revision read, so a resend or a
/// count written since the caller looked at it stays.
async fn delete_if_still(
    key: &str,
    replicated: bool,
    done: impl Fn(&[u8]) -> bool,
) -> anyhow::Result<()> {
    let db = get_db().await;
    let Some((value, revision)) = db.get_with_revision(key).await? else {
        return Ok(());
    };
    if !done(&value) {
        return Ok(());
    }
    if replicated {
        crate::sso_outbox::delete_if_revision(key, revision).await?;
    } else {
        db.delete_if_revision(key, revision).await?;
    }
    Ok(())
}

async fn read_sends(email: &str) -> anyhow::Result<(SendRecord, Option<u64>)> {
    match get_db().await.get_with_revision(&sends_key(email)).await? {
        Some((value, revision)) => Ok((serde_json::from_slice(&value)?, Some(revision))),
        None => Ok((SendRecord::default(), None)),
    }
}

/// A changed revision means a writer outside the email's lock, so the write refuses.
async fn write_sends(
    email: &str,
    record: &SendRecord,
    revision: Option<u64>,
) -> anyhow::Result<()> {
    let value = Bytes::from(serde_json::to_vec(record)?);
    if !get_db()
        .await
        .put_if_revision(&sends_key(email), value, revision)
        .await?
    {
        anyhow::bail!("the send record of a code request changed concurrently");
    }
    Ok(())
}

async fn read(key: &str) -> anyhow::Result<Option<(LinkRequest, u64)>> {
    let Some((value, revision)) = get_db().await.get_with_revision(key).await? else {
        return Ok(None);
    };
    Ok(Some((serde_json::from_slice(&value)?, revision)))
}

/// The email is hashed so the key never carries an address.
fn key(cookie_hash: &str, email: &str) -> String {
    format!("{LINK_PREFIX}{cookie_hash}/{}", sha256::digest(email))
}

fn sends_key(email: &str) -> String {
    format!("{SENDS_PREFIX}{}", sha256::digest(email))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(cookie_hash: &str, email: &str, sends: Vec<i64>) -> LinkRequest {
        LinkRequest {
            email: email.into(),
            purpose: LinkPurpose::Link {
                identity: Identity {
                    issuer: "dex:x#google".into(),
                    connector_id: "google".into(),
                    subject: "g1".into(),
                },
                subject_kind: SubjectKind::Upstream,
            },
            cookie_hash: cookie_hash.into(),
            account_id: "acct".into(),
            account_key: None,
            created_at: sends.last().copied().unwrap_or_default(),
            expires_at: i64::MAX,
            used_at: None,
            code_hash: Some("h".into()),
            tries: 0,
            sends,
        }
    }

    #[tokio::test]
    async fn only_one_of_two_redeems_of_a_code_wins() {
        let _ = infra::db::create_table().await;
        let cookie = format!("claim{}", config::utils::time::now_micros());
        assert!(
            put(&request(&cookie, "a@x.io", vec![1]), None)
                .await
                .unwrap()
        );
        let (row, revision) = latest_for_browser(&cookie).await.unwrap().unwrap();
        let (first, second) = tokio::join!(claim(&row, revision, 1), claim(&row, revision, 2));
        assert_eq!(
            [first.unwrap(), second.unwrap()]
                .iter()
                .filter(|won| **won)
                .count(),
            1
        );
        assert!(
            get(&cookie, "a@x.io").await.unwrap().is_none(),
            "a claimed code is deleted"
        );
    }

    // Sends count per email in their own record, so another email or a claimed request never
    // changes a limit; the page reads the browser's newest row, and rows outlive their code.
    #[tokio::test]
    async fn sends_count_per_email_across_browsers_and_rows() {
        let _ = infra::db::create_table().await;
        let run = config::utils::time::now_micros();
        let email = format!("sends{run}@x.io");
        let other = format!("other{run}@x.io");
        let (one, two) = (format!("b1-{run}"), format!("b2-{run}"));
        for (to, at) in [
            (&email, run - 20),
            (&email, run - 10),
            (&other, run - 5),
            (&email, run - 1_000_000),
            (&email, run - 2),
        ] {
            note_send(to, at, run - 100).await.unwrap();
        }
        for row in [
            request(&one, &email, vec![run - 20]),
            request(&one, &other, vec![run - 5]),
            request(&two, &email, vec![run - 2]),
        ] {
            assert!(put(&row, None).await.unwrap());
        }
        let (row, revision) = latest_for_browser(&two).await.unwrap().unwrap();
        assert!(claim(&row, revision, run).await.unwrap());
        let sends = sends_since(&email, run - 100).await.unwrap();
        let want = [run - 20, run - 10, run - 2];
        assert_eq!(sends, want, "a claimed request keeps its send in the count");
        let newest = latest_for_browser(&one).await.unwrap().unwrap().0;
        assert_eq!(newest.email, other, "the browser's newest row");
        assert!(!newest.key().contains(&other), "{}", newest.key());
        let expired = |name: &str, stored_at: i64| LinkRequest {
            expires_at: run,
            ..request(&format!("{name}-{run}"), &email, vec![stored_at])
        };
        for row in [expired("kept", run - 10), expired("swept", run - 1_000)] {
            assert!(put(&row, None).await.unwrap());
        }
        sweep_rows(run + 1, run - 100, run - 100).await.unwrap();
        for (name, kept) in [("kept", true), ("swept", false)] {
            let held = get(&format!("{name}-{run}"), &email).await.unwrap();
            assert_eq!(held.is_some(), kept, "{name}: kept while its cookie lives");
        }
        // A resend and a count that land after the sweep listed their rows survive the sweep.
        let quiet = format!("quiet{run}@x.io");
        note_send(&quiet, run - 1_000, run - 2_000).await.unwrap();
        let stale = expired("resent", run - 1_000);
        assert!(put(&stale, None).await.unwrap());
        let db = get_db().await;
        let listed = (db.list(LINK_PREFIX).await, db.list(SENDS_PREFIX).await);
        let (_, revision) = get(&stale.cookie_hash, &email).await.unwrap().unwrap();
        let resent = request(&stale.cookie_hash, &email, vec![run]);
        assert!(put(&resent, Some(revision)).await.unwrap());
        note_send(&quiet, run, run - 100).await.unwrap();
        let (requests, sends) = (listed.0.unwrap(), listed.1.unwrap());
        drop_listed(requests, sends, [run + 1, run - 100, run - 100])
            .await
            .unwrap();
        let held = get(&stale.cookie_hash, &email).await.unwrap();
        assert_eq!(
            held.map(|(row, _)| row),
            Some(resent),
            "a resent request stays"
        );
        let counted = sends_since(&quiet, run - 100).await.unwrap();
        assert_eq!(counted, [run], "a send counted after the listing stays");
    }
}

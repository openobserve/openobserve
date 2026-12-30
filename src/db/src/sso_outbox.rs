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

//! A local outbox for SSO and domain-owner writes the other regions must get: an entry is written
//! before the data write and removed once its message is queued, so a failed send is resent.

use std::{collections::BTreeMap, future::Future, time::Duration};

use bytes::Bytes;
use config::utils::time::now_micros;
use infra::db::get_db;
use serde::{Deserialize, Serialize};

use crate::sso_lock::LockKey;

#[cfg(test)]
tokio::task_local! {
    static REPLICATING: bool;
    // How many re-puts of an outbox entry fail before they succeed again.
    static FAILING_REPOSTS: std::cell::Cell<usize>;
}

/// Not under a replicated prefix: an entry describes this region's writes only.
const OUTBOX_PREFIX: &str = "/sso_outbox/";
/// Org entries: a build that predates them would sweep one as a KV delete, and never lists this.
const ORG_OUTBOX_PREFIX: &str = "/sso_outbox_org/";
const OWNERSHIP_PREFIX: &str = "/org_domain_ownership/";
/// An older entry is a send that failed or never ran; a younger one may still be in flight.
pub const RESEND_AFTER: Duration = Duration::from_secs(60);
const REPOST_ATTEMPTS: u32 = 3;
const REPOST_BACKOFF: Duration = Duration::from_millis(50);

/// One message for the other regions.
#[derive(Clone, Debug, PartialEq)]
pub enum Replica {
    Put(String, Bytes),
    Delete(String),
}

/// The outbox entry one write made for `key`.
#[derive(Debug)]
struct Entry {
    id: String,
    key: String,
    carried: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Stored {
    key: String,
    at: i64,
    /// Set on a user delete's entry, which an older build reads as a resend of the email key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tombstone: Option<Pending>,
    /// The org settings row a failed send carried, so its writer can tell its commit is covered.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    carried: Option<String>,
}

/// A user delete in progress: the users row it removes and the email whose tombstone follows.
#[derive(Serialize, Deserialize)]
struct Pending {
    email: String,
    #[serde(default)]
    account_id: Option<String>,
    /// The deleted account's key when noted; an older entry reads it from the record.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    account_key: Option<String>,
}

/// An entry the caller writes in its own transaction, so it commits with the write it replicates.
pub struct Noted {
    entry: Entry,
    value: Bytes,
}

impl Noted {
    pub fn id(&self) -> &str {
        &self.entry.id
    }

    /// The entry as `note_entry` stores it.
    pub fn value(&self) -> &[u8] {
        &self.value
    }
}

/// Whether SSO writes replicate: Enterprise with the super cluster on.
pub fn enabled() -> bool {
    #[cfg(test)]
    let forced = REPLICATING.try_with(|on| *on).unwrap_or(false);
    #[cfg(not(test))]
    let forced = false;
    #[cfg(feature = "enterprise")]
    let on = o2_enterprise::enterprise::common::config::get_config()
        .super_cluster
        .enabled;
    #[cfg(not(feature = "enterprise"))]
    let on = false;
    forced || on
}

/// This region's name in a super cluster, which orders two regions' writes of one generation.
pub fn local_region() -> String {
    #[cfg(feature = "enterprise")]
    if enabled() {
        return o2_enterprise::enterprise::super_cluster::kv::cluster::get_local_cluster_name();
    }
    String::new()
}

/// Writes `value` while the key holds `revision` (`None`: only while free); a write that lands
/// goes to the other regions.
pub async fn put_if_revision(
    key: &str,
    value: Bytes,
    revision: Option<u64>,
) -> anyhow::Result<bool> {
    let db = get_db().await;
    if !enabled() {
        return Ok(db.put_if_revision(key, value, revision).await?);
    }
    let replica = Replica::Put(key.to_string(), value.clone());
    let write = || async { Ok(db.put_if_revision(key, value, revision).await?) };
    // Boxed, so the lock and outbox frames do not grow every caller future past a thread stack.
    Box::pin(replicated(key, write, replica, send)).await
}

/// Deletes the key while it holds `revision`; a delete that lands goes to the other regions.
pub async fn delete_if_revision(key: &str, revision: u64) -> anyhow::Result<bool> {
    let db = get_db().await;
    if !enabled() {
        return Ok(db.delete_if_revision(key, revision).await?);
    }
    let write = || async { Ok(db.delete_if_revision(key, revision).await?) };
    Box::pin(replicated(
        key,
        write,
        Replica::Delete(key.to_string()),
        send,
    ))
    .await
}

pub async fn delete_if_exists(key: &str) -> anyhow::Result<()> {
    let db = get_db().await;
    if !enabled() {
        return Ok(db.delete_if_exists(key, false, false).await?);
    }
    let write = || async {
        db.delete_if_exists(key, false, false).await?;
        Ok(true)
    };
    Box::pin(replicated(
        key,
        write,
        Replica::Delete(key.to_string()),
        send,
    ))
    .await?;
    Ok(())
}

/// Runs `write`, then sends the key as it stands, for a write merged with the stored value; the
/// entry noted first makes the sweep resend it when the send fails or never runs.
pub async fn write_then_send<T, W, WF>(key: &str, write: W) -> anyhow::Result<T>
where
    W: FnOnce() -> WF,
    WF: Future<Output = anyhow::Result<T>>,
{
    if !enabled() {
        return write().await;
    }
    Box::pin(write_then_send_with(key, write, send)).await
}

/// The entry for a write to `key` that commits in the caller's transaction; `None` when writes do
/// not replicate. Once committed, the sweep finds it like any other entry.
pub fn note_in_transaction(key: &str) -> anyhow::Result<Option<Noted>> {
    if !enabled() {
        return Ok(None);
    }
    let entry = new_entry(key);
    let value = entry_value(&entry, now_micros())?;
    Ok(Some(Noted { entry, value }))
}

/// Writes the entry on the caller's transaction; a meta store outside it (NATS) gets it at once,
/// so a write that rolls back costs only a sweep resending its key as it stands.
pub async fn write_noted_on<C: sea_orm::ConnectionTrait>(
    conn: &C,
    noted: &Noted,
) -> anyhow::Result<()> {
    if infra::mcp_oauth::kv_outside_orm() {
        get_db()
            .await
            .put(&noted.entry.id, noted.value.clone(), false, None)
            .await?;
    } else {
        infra::db::update_on(conn, &noted.entry.id, |_| noted.value.clone()).await?;
    }
    Ok(())
}

/// After the commit, best-effort: an entry not delivered stays for the sweep, which sends the key
/// as it stands.
pub async fn send_noted(noted: Noted) {
    send_noted_with(noted, send).await;
}

/// Writes the org's domain row at a new stamp and sends it as it stands to the other regions; the
/// outbox entry written first makes the sweep resend it when the send fails or never runs.
pub async fn owner_write(
    org_id: &str,
    domain: &str,
    deleted: bool,
    write: impl Future<Output = anyhow::Result<()>>,
) -> anyhow::Result<()> {
    if !enabled() {
        return write.await;
    }
    let region = local_region();
    Box::pin(owner_write_with(
        org_id, domain, deleted, &region, write, send,
    ))
    .await
}

/// Resends the current value of every key whose entry is older than [`RESEND_AFTER`], and
/// completes user deletes that never wrote their tombstone. Returns how many keys it sent.
pub async fn sweep(now: i64) -> usize {
    sweep_with(now, send).await
}

/// Records, never replicated, that the users row `account_id` of `email` is being deleted;
/// returns the entry the delete removes once its tombstone landed.
pub async fn note_tombstone(
    email: &str,
    account_id: Option<String>,
    account_key: String,
) -> anyhow::Result<String> {
    let id = format!("{OUTBOX_PREFIX}{}", config::ider::generate());
    let stored = Stored {
        key: crate::sso_binding::email_key(email),
        at: now_micros(),
        tombstone: Some(Pending {
            email: email.to_string(),
            account_id,
            account_key: Some(account_key),
        }),
        carried: None,
    };
    get_db()
        .await
        .put(&id, Bytes::from(serde_json::to_vec(&stored)?), false, None)
        .await?;
    Ok(id)
}

pub async fn forget_tombstone(id: &str) {
    forget(id).await;
}

/// The key's lock is held from the entry to the send, so the sweep never drops an entry in flight.
async fn replicated<W, WF, E, EF>(
    key: &str,
    write: W,
    replica: Replica,
    emit: E,
) -> anyhow::Result<bool>
where
    W: FnOnce() -> WF,
    WF: Future<Output = anyhow::Result<bool>>,
    E: FnOnce(Replica) -> EF,
    EF: Future<Output = anyhow::Result<()>>,
{
    let keys = [LockKey::Key(key)];
    crate::sso_lock::serialized(&keys, replicate(key, write, replica, emit)).await
}

/// A failed or unconfirmed data write keeps its entry, since the write may have landed.
async fn replicate<W, WF, E, EF>(
    key: &str,
    write: W,
    replica: Replica,
    emit: E,
) -> anyhow::Result<bool>
where
    W: FnOnce() -> WF,
    WF: Future<Output = anyhow::Result<bool>>,
    E: FnOnce(Replica) -> EF,
    EF: Future<Output = anyhow::Result<()>>,
{
    crate::sso_lock::fence().await?;
    let entry = note_entry(key, now_micros()).await?;
    match write().await {
        Ok(true) => {}
        Ok(false) => {
            forget(&entry.id).await;
            return Ok(false);
        }
        Err(e) => {
            repost(&entry).await?;
            return Err(e);
        }
    }
    deliver_with(entry, Ok(Some(replica)), emit).await?;
    Ok(true)
}

/// `replicate` with the message read after the write, under the key lock the sweep takes too.
pub(crate) async fn write_then_send_with<T, W, WF, E, EF>(
    key: &str,
    write: W,
    emit: E,
) -> anyhow::Result<T>
where
    W: FnOnce() -> WF,
    WF: Future<Output = anyhow::Result<T>>,
    E: FnOnce(Replica) -> EF,
    EF: Future<Output = anyhow::Result<()>>,
{
    let keys = [LockKey::Key(key)];
    let work = async {
        crate::sso_lock::fence().await?;
        let entry = note_entry(key, now_micros()).await?;
        let written = match write().await {
            Ok(written) => written,
            Err(e) => {
                repost(&entry).await?;
                return Err(e);
            }
        };
        deliver_with(entry, current(key).await, emit).await?;
        Ok(written)
    };
    crate::sso_lock::serialized(&keys, work).await
}

/// Runs after the data write. A sweep that took the lock while this writer's lease was lost may
/// have removed the entry, so a lost lease or a failed send puts it back before returning.
async fn deliver_with<E, EF>(
    entry: Entry,
    replica: anyhow::Result<Option<Replica>>,
    emit: E,
) -> anyhow::Result<()>
where
    E: FnOnce(Replica) -> EF,
    EF: Future<Output = anyhow::Result<()>>,
{
    let carried = match &replica {
        Ok(Some(Replica::Put(key, value))) if is_org_setting(key) => {
            String::from_utf8(value.to_vec()).ok()
        }
        _ => None,
    };
    let sent = async {
        crate::sso_lock::fence().await?;
        match replica? {
            Some(replica) => emit(replica).await,
            None => Ok(()),
        }
    };
    if let Err(e) = sent.await {
        log::error!(
            "[SSO] queueing {} for the other regions failed; the outbox resends it: {e}",
            entry.key
        );
        repost(&Entry { carried, ..entry }).await?;
        return Err(e);
    }
    forget(&entry.id).await;
    Ok(())
}

/// Stamp, row, stamp: a sweep that sent the old row at the first stamp while this writer's lease
/// was lost is superseded, since another region refuses a second put at an equal stamp.
async fn owner_write_with<E, EF>(
    org_id: &str,
    domain: &str,
    deleted: bool,
    region: &str,
    write: impl Future<Output = anyhow::Result<()>>,
    emit: E,
) -> anyhow::Result<()>
where
    E: FnOnce(Replica) -> EF,
    EF: Future<Output = anyhow::Result<()>>,
{
    use infra::table::org_domain_ownership::bump_stamp;
    let entry = note_entry(
        &format!("{OWNERSHIP_PREFIX}{org_id}/{domain}"),
        now_micros(),
    )
    .await?;
    let written = async {
        bump_stamp(org_id, domain, deleted, region).await?;
        write.await?;
        bump_stamp(org_id, domain, deleted, region).await
    };
    if let Err(e) = written.await {
        repost(&entry).await?;
        return Err(e);
    }
    let replica = current(&entry.key).await;
    deliver_with(entry, replica, emit).await
}

pub(crate) async fn send_noted_with<E, EF>(noted: Noted, emit: E)
where
    E: FnOnce(Replica) -> EF,
    EF: Future<Output = anyhow::Result<()>>,
{
    let key = noted.entry.key.clone();
    let keys = [LockKey::Key(&key)];
    let work = async { deliver_with(noted.entry, current(&key).await, emit).await };
    if let Err(e) = Box::pin(crate::sso_lock::serialized(&keys, work)).await {
        log::warn!("[SSO] sending {key} after its commit failed; the outbox resends it: {e}");
    }
}

pub(crate) async fn sweep_with<E, EF>(now: i64, emit: E) -> usize
where
    E: Fn(Replica) -> EF,
    EF: Future<Output = anyhow::Result<()>>,
{
    let mut listed = Vec::new();
    for prefix in [OUTBOX_PREFIX, ORG_OUTBOX_PREFIX] {
        match get_db().await.list(prefix).await {
            Ok(entries) => listed.extend(entries),
            Err(e) => {
                log::error!("[SSO] reading the replication outbox {prefix} failed: {e}");
                return 0;
            }
        }
    }
    let cutoff = now.saturating_sub(i64::try_from(RESEND_AFTER.as_micros()).unwrap_or(i64::MAX));
    let mut due: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut deletes = Vec::new();
    for (id, value) in listed {
        match serde_json::from_slice::<Stored>(&value) {
            Ok(stored) if stored.at <= cutoff => match stored.tombstone {
                Some(pending) => deletes.push((id, pending)),
                None => due.entry(stored.key).or_default().push(id),
            },
            Ok(_) => {}
            Err(_) => forget(&id).await,
        }
    }
    for (id, pending) in deletes {
        let keys = [LockKey::Email(&pending.email)];
        let completion = complete_delete(&id, &pending);
        if let Err(e) = crate::sso_lock::serialized(&keys, completion).await {
            log::warn!(
                "[SSO] outbox: completing the delete of {} failed, retrying next pass: {e}",
                pending.email
            );
        }
    }
    let mut sent = 0;
    for (key, ids) in due {
        let keys = [writer_lock(&key)];
        match crate::sso_lock::serialized(&keys, resend(&key, &ids, &emit)).await {
            Ok(true) => sent += 1,
            Ok(false) => {}
            Err(e) => log::warn!("[SSO] outbox: resending {key} failed, retrying next pass: {e}"),
        }
    }
    sent
}

/// Runs under the lock every writer of `key` holds from its entry to its send, so the entries
/// left are writes that failed or died: the key is sent as it stands, then each entry read goes.
async fn resend<E, EF>(key: &str, ids: &[String], emit: &E) -> anyhow::Result<bool>
where
    E: Fn(Replica) -> EF,
    EF: Future<Output = anyhow::Result<()>>,
{
    let db = get_db().await;
    let mut held = Vec::with_capacity(ids.len());
    for id in ids {
        if let Some((_, revision)) = db.get_with_revision_primary(id).await? {
            held.push((id, revision));
        }
    }
    if held.is_empty() {
        return Ok(false);
    }
    crate::sso_lock::fence().await?;
    if let Some(replica) = current(key).await? {
        emit(replica).await?;
    }
    for (id, revision) in held {
        if let Err(e) = db.delete_if_revision(id, revision).await {
            log::warn!("[SSO] removing the outbox entry {id} failed: {e}");
        }
    }
    Ok(true)
}

/// Under the email's lock no delete of it is in flight: only a row still holding the recorded id
/// survived it; a replacement row gets the old account's tombstone, no row the whole email's.
async fn complete_delete(id: &str, pending: &Pending) -> anyhow::Result<()> {
    let db = get_db().await;
    let Some((_, revision)) = db.get_with_revision_primary(id).await? else {
        return Ok(());
    };
    let row = infra::table::users::find_row_primary(&pending.email).await?;
    crate::sso_lock::fence().await?;
    match (row, &pending.account_id) {
        (Some(row), Some(old)) if row.id == *old => {}
        // No row when noted: nothing was deleted, and the row since is the only account.
        (Some(_), None) => {}
        (Some(_), Some(old)) => {
            crate::sso_binding::delete_for_account(
                &pending.email,
                old,
                pending.account_key.as_deref(),
            )
            .await?;
            log::warn!(
                "[SSO] {}: a user delete never wrote its binding tombstone; written now for the \
                 deleted account",
                pending.email
            );
        }
        (None, _) => {
            crate::sso_binding::delete_for_email(&pending.email).await?;
            log::warn!(
                "[SSO] {}: a user delete never wrote its binding tombstone; written now",
                pending.email
            );
        }
    }
    db.delete_if_revision(id, revision).await?;
    Ok(())
}

/// A domain row's writers hold its domain's lock across stamp, row and send; others the key's.
fn writer_lock(key: &str) -> LockKey<'_> {
    key.strip_prefix(OWNERSHIP_PREFIX)
        .and_then(|rest| rest.split_once('/'))
        .map_or(LockKey::Key(key), |(_, domain)| LockKey::Domain(domain))
}

/// The message that brings another region to this region's state of `key`; `None` for an org that
/// is gone, since its delete travels as its own message.
async fn current(key: &str) -> anyhow::Result<Option<Replica>> {
    if let Some(rest) = key.strip_prefix(OWNERSHIP_PREFIX) {
        let (org_id, domain) = rest
            .split_once('/')
            .ok_or_else(|| anyhow::anyhow!("not an org domain key: {key}"))?;
        let value = infra::table::org_domain_ownership::replica(org_id, domain).await?;
        return Ok(Some(Replica::Put(key.to_string(), value)));
    }
    if let Some(org_id) = key.strip_prefix(crate::organization::ORG_KEY_PREFIX) {
        let value = crate::organization::replica(org_id).await?;
        return Ok(value.map(|value| Replica::Put(key.to_string(), value)));
    }
    Ok(Some(
        match get_db().await.get_with_revision_primary(key).await? {
            Some((value, _)) => Replica::Put(key.to_string(), value),
            None => Replica::Delete(key.to_string()),
        },
    ))
}

async fn note_entry(key: &str, at: i64) -> anyhow::Result<Entry> {
    let entry = new_entry(key);
    put_entry(&entry, at).await?;
    Ok(entry)
}

fn new_entry(key: &str) -> Entry {
    let prefix = if key.starts_with(crate::organization::ORG_KEY_PREFIX) {
        ORG_OUTBOX_PREFIX
    } else {
        OUTBOX_PREFIX
    };
    Entry {
        id: format!("{prefix}{}", config::ider::generate()),
        key: key.to_string(),
        carried: None,
    }
}

async fn put_entry(entry: &Entry, at: i64) -> anyhow::Result<()> {
    let value = entry_value(entry, at)?;
    get_db().await.put(&entry.id, value, false, None).await?;
    Ok(())
}

fn entry_value(entry: &Entry, at: i64) -> anyhow::Result<Bytes> {
    let stored = Stored {
        key: entry.key.clone(),
        at,
        tombstone: None,
        carried: entry.carried.clone(),
    };
    Ok(Bytes::from(serde_json::to_vec(&stored)?))
}

/// A new `at` gives a new revision, so a sweep deleting the revision it read leaves this one.
/// Once every attempt failed no sweep resends the write, so the caller gets that error.
async fn repost(entry: &Entry) -> anyhow::Result<()> {
    let mut attempt = 1;
    loop {
        let Err(e) = repost_once(entry).await else {
            return Ok(());
        };
        if attempt == REPOST_ATTEMPTS {
            log::error!(
                "[SSO] re-recording the outbox entry for {} failed {REPOST_ATTEMPTS} times; no sweep resends it: {e}",
                entry.key
            );
            return Err(e.context(format!("re-recording the outbox entry for {}", entry.key)));
        }
        tokio::time::sleep(REPOST_BACKOFF * attempt).await;
        attempt += 1;
    }
}

async fn repost_once(entry: &Entry) -> anyhow::Result<()> {
    #[cfg(test)]
    if FAILING_REPOSTS
        .try_with(|n| n.get().checked_sub(1).map(|left| n.set(left)))
        .is_ok_and(|failed| failed.is_some())
    {
        anyhow::bail!("test re-put failure");
    }
    put_entry(entry, now_micros()).await
}

/// A failed delete only costs a harmless resend.
async fn forget(id: &str) {
    if let Err(e) = get_db().await.delete_if_exists(id, false, false).await {
        log::warn!("[SSO] removing the outbox entry {id} failed: {e}");
    }
}

async fn entries_for(key: &str) -> anyhow::Result<Vec<(String, Stored)>> {
    let mut entries = Vec::new();
    for prefix in [OUTBOX_PREFIX, ORG_OUTBOX_PREFIX] {
        for (id, value) in get_db().await.list(prefix).await? {
            match serde_json::from_slice::<Stored>(&value) {
                Ok(stored) if stored.key == key => entries.push((id, stored)),
                _ => {}
            }
        }
    }
    Ok(entries)
}

fn is_org_setting(key: &str) -> bool {
    key.strip_prefix(crate::organization::ORG_SETTINGS_KEY_PREFIX)
        .is_some_and(|rest| rest.starts_with('/'))
}

/// The rows that failed sends of `key` carried, from the entries left for the sweep.
pub(crate) async fn carried(key: &str) -> anyhow::Result<Vec<String>> {
    Ok(entries_for(key)
        .await?
        .into_iter()
        .filter_map(|(_, stored)| stored.carried)
        .collect())
}

/// Runs `work` as if writes replicated, so a test sees the outbox entries a super cluster writes.
#[cfg(test)]
pub(crate) async fn replicating<F: Future>(work: F) -> F::Output {
    REPLICATING.scope(true, work).await
}

/// Runs `work` with its first `failing` re-puts of an outbox entry failing.
#[cfg(test)]
pub(crate) async fn failing_reposts<F: Future>(failing: usize, work: F) -> F::Output {
    FAILING_REPOSTS
        .scope(std::cell::Cell::new(failing), work)
        .await
}

#[cfg(test)]
pub(crate) async fn queued_for(key: &str) -> usize {
    entries_for(key).await.unwrap().len()
}

/// Drops `key`'s entries, as a sweep does once it has resent the key.
#[cfg(test)]
pub(crate) async fn swept(key: &str) {
    for (id, _) in entries_for(key).await.unwrap() {
        forget(&id).await;
    }
}

/// Leaves an entry for `key` stamped `at` that carries `row`, as a failed send leaves one.
#[cfg(all(test, feature = "enterprise"))]
pub(crate) async fn leave_carried(key: &str, at: i64, row: String) {
    let entry = Entry {
        carried: Some(row),
        ..new_entry(key)
    };
    put_entry(&entry, at).await.unwrap();
}

#[cfg_attr(not(feature = "enterprise"), allow(clippy::unused_async))]
pub(crate) async fn send(replica: Replica) -> anyhow::Result<()> {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::super_cluster::queue;
        match replica {
            // Other regions insert an org only from its own message type, never from a plain put.
            Replica::Put(key, value) if key.starts_with(crate::organization::ORG_KEY_PREFIX) => {
                queue::organization_add(&key, value, infra::db::NEED_WATCH, None).await?
            }
            // Every node caches org settings through the watch, so another region's put must fire
            // it.
            Replica::Put(key, value) if is_org_setting(&key) => {
                queue::put(&key, value, infra::db::NEED_WATCH, None).await?
            }
            Replica::Put(key, value) => queue::put(&key, value, false, None).await?,
            Replica::Delete(key) => queue::delete(&key, false, false, None).await?,
        }
    }
    #[cfg(not(feature = "enterprise"))]
    let _ = replica;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    };

    use infra::table::org_domain_ownership::{self as ownership, OwnershipState, Stamp};

    use super::*;

    /// A queue that fails while `down` is set and records what it was sent.
    #[derive(Clone, Default)]
    struct Queue {
        down: Arc<AtomicBool>,
        sent: Arc<Mutex<Vec<Replica>>>,
    }

    impl Queue {
        fn emit(&self) -> impl Fn(Replica) -> std::future::Ready<anyhow::Result<()>> + '_ {
            move |replica| {
                if self.down.load(Ordering::SeqCst) {
                    return std::future::ready(Err(anyhow::anyhow!("queue unavailable")));
                }
                self.sent.lock().unwrap().push(replica);
                std::future::ready(Ok(()))
            }
        }
    }

    // A write whose send failed, or whose process died before the send, keeps its entry
    // until a sweep resends the key as it stands; another region then applies it.
    #[tokio::test]
    async fn a_write_whose_send_failed_is_resent_by_the_sweep() {
        let _ = infra::db::create_table().await;
        let db = get_db().await;
        let queue = Queue::default();
        let run = now_micros();
        let (failed, crashed, deleted) = (
            format!("/sso_link/request/outbox-failed-{run}"),
            format!("/sso_link/request/outbox-crashed-{run}"),
            format!("/sso_link/request/outbox-deleted-{run}"),
        );
        let link = |used_at: Option<i64>| {
            let request = crate::sso_link::LinkRequest {
                email: "a@x.io".into(),
                purpose: crate::sso_link::LinkPurpose::Link {
                    identity: crate::sso_binding::Identity {
                        issuer: "dex:x#google".into(),
                        connector_id: "google".into(),
                        subject: "g1".into(),
                    },
                    subject_kind: crate::sso_binding::SubjectKind::Upstream,
                },
                cookie_hash: "c".into(),
                account_id: "acct".into(),
                account_key: None,
                created_at: 0,
                expires_at: i64::MAX,
                used_at,
                code_hash: None,
                tries: 0,
                sends: vec![0],
            };
            Bytes::from(serde_json::to_vec(&request).unwrap())
        };

        queue.down.store(true, Ordering::SeqCst);
        let write = || async { Ok(db.put_if_revision(&failed, link(Some(1)), None).await?) };
        let replica = Replica::Put(failed.clone(), link(Some(1)));
        let sent = replicated(&failed, write, replica, queue.emit()).await;
        assert!(sent.is_err(), "the caller hears that the send failed");
        assert_eq!(
            db.get(&failed).await.unwrap(),
            link(Some(1)),
            "the write landed"
        );
        assert_eq!(queued_for(&failed).await, 1, "its entry stays");
        let write = || async {
            db.put(&deleted, link(None), false, None).await?;
            db.delete_if_exists(&deleted, false, false).await?;
            Ok(true)
        };
        let replica = Replica::Delete(deleted.clone());
        assert!(
            replicated(&deleted, write, replica, queue.emit())
                .await
                .is_err()
        );
        // The process dies after the data write: the entry was written, nothing was sent.
        note_entry(&crashed, run).await.unwrap();
        db.put(&crashed, link(None), false, None).await.unwrap();

        queue.down.store(false, Ordering::SeqCst);
        sweep_with(now_micros(), queue.emit()).await;
        let ours = |sent: &[Replica]| {
            let run = run.to_string();
            sent.iter()
                .filter(|r| match r {
                    Replica::Put(key, _) | Replica::Delete(key) => key.contains(&run),
                })
                .cloned()
                .collect::<Vec<_>>()
        };
        assert_eq!(
            ours(&queue.sent.lock().unwrap()),
            [],
            "a young entry may be in flight"
        );
        let later = now_micros() + i64::try_from(RESEND_AFTER.as_micros()).unwrap();
        sweep_with(later, queue.emit()).await;
        let mut resent = ours(&queue.sent.lock().unwrap());
        resent.sort_by_key(|r| format!("{r:?}"));
        let mut want = vec![
            Replica::Put(failed.clone(), link(Some(1))),
            Replica::Put(crashed.clone(), link(None)),
            Replica::Delete(deleted.clone()),
        ];
        want.sort_by_key(|r| format!("{r:?}"));
        assert_eq!(resent, want, "each key resent as it stands");
        for key in [&failed, &crashed, &deleted] {
            assert_eq!(queued_for(key).await, 0, "{key}: delivered entries leave");
        }

        // Another region, which never got the used link, applies the resend.
        db.delete_if_exists(&failed, false, false).await.unwrap();
        crate::sso_link::apply_replica(&failed, Some(link(Some(1))))
            .await
            .unwrap();
        assert_eq!(db.get(&failed).await.unwrap(), link(Some(1)), "applied");

        // A writer paused after its entry holds the key's lock, so the sweep waits for it and
        // sends what it wrote, though the writer's own send failed.
        let paused = format!("/sso_link/request/outbox-paused-{run}");
        let later = later + i64::try_from(RESEND_AFTER.as_micros()).unwrap();
        let up = Queue::default();
        let (entered, entry_made) = tokio::sync::oneshot::channel();
        let write = || async {
            let _ = entered.send(());
            tokio::time::sleep(Duration::from_millis(300)).await;
            Ok(db.put_if_revision(&paused, link(Some(2)), None).await?)
        };
        queue.down.store(true, Ordering::SeqCst);
        let replica = Replica::Put(paused.clone(), link(Some(2)));
        let writer = replicated(&paused, write, replica.clone(), queue.emit());
        let sweeper = async {
            let _ = entry_made.await;
            sweep_with(later, up.emit()).await
        };
        let (wrote, _) = tokio::join!(writer, sweeper);
        assert!(wrote.is_err(), "the writer's own send failed");
        assert_eq!(
            ours(&up.sent.lock().unwrap()),
            [replica],
            "the sweep sent it"
        );
        assert_eq!(queued_for(&paused).await, 0, "and cleared its entry");

        // Once a paused writer's lease expired, the sweep sends the old value and drops
        // the entry; the writer's landed write puts it back, retrying, or returns why it could not.
        let step = i64::try_from(RESEND_AFTER.as_micros()).unwrap();
        let attempts = usize::try_from(REPOST_ATTEMPTS).unwrap();
        for (name, lose_lease, failing) in [
            ("lease-lost", true, 0),
            ("send-failed", false, 0),
            ("reput-retried", false, 1),
            ("reput-failed", false, attempts),
        ] {
            let back = failing < attempts;
            let key = format!("/sso_link/request/outbox-{name}-{run}");
            let sweeps = Queue::default();
            let (entered, entry_made) = tokio::sync::oneshot::channel();
            let (swept, sweep_done) = tokio::sync::oneshot::channel();
            let write = || async {
                let _ = entered.send(());
                let _ = sweep_done.await;
                if lose_lease {
                    crate::sso_lock::lose_leases();
                }
                Ok(db.put_if_revision(&key, link(Some(3)), None).await?)
            };
            queue.down.store(!lose_lease, Ordering::SeqCst);
            let replica = Replica::Put(key.clone(), link(Some(3)));
            // A domain lock stands in for the lost lease; a key lock may share this key's stripe.
            let lease = format!("{key}-lease");
            let lease = [LockKey::Domain(&lease)];
            let writer = crate::sso_lock::serialized(
                &lease,
                replicate(&key, write, replica.clone(), queue.emit()),
            );
            let sweeper = async {
                let _ = entry_made.await;
                sweep_with(now_micros() + step, sweeps.emit()).await;
                let _ = swept.send(());
            };
            let (wrote, ()) =
                failing_reposts(failing, async { tokio::join!(writer, sweeper) }).await;
            let said = format!("{:#}", wrote.expect_err("the writer hears it"));
            assert_eq!(
                said.contains("re-recording the outbox entry"),
                !back,
                "{name}: {said}"
            );
            let entries = queued_for(&key).await;
            assert_eq!(entries, usize::from(back), "{name}: its entry is back");
            sweep_with(now_micros() + step, sweeps.emit()).await;
            let mut want = vec![Replica::Delete(key.clone())];
            want.extend(back.then_some(replica));
            assert_eq!(
                ours(&sweeps.sent.lock().unwrap()),
                want,
                "{name}: the old value, then the write"
            );
            assert_eq!(queued_for(&key).await, 0, "{name}: delivered");
        }

        // A domain-owner writer paused between its stamp and its row holds the domain's
        // lock, so the sweep sends the new row at its stamp; one that died sends the stored row.
        let (org, domain) = ("o1", format!("outbox{run}.io"));
        let owner_key = format!("{OWNERSHIP_PREFIX}{org}/{domain}");
        // The id column is a 27-character KSUID, which Postgres enforces and SQLite does not.
        let id_of = |domain: &str| {
            use std::hash::{Hash, Hasher};
            let mut hasher = std::hash::DefaultHasher::new();
            domain.hash(&mut hasher);
            format!("odo{:024}", hasher.finish())
        };
        let row = |domain: &str, state: OwnershipState| {
            infra::table::entity::org_domain_ownership::Model {
                id: id_of(domain),
                org_id: org.to_string(),
                domain: domain.to_string(),
                verification_token: "t".into(),
                verification_state: state as i32,
                verification_failure_reason: None,
                verified_at: Some(1),
                released_at: None,
                last_checked_at: None,
                created_at: 1,
                updated_at: 1,
                meta_mapped: false,
            }
        };
        let stamp = |generation| Stamp {
            generation,
            region: "a".into(),
        };
        let seeded = |domain: &str| ownership::Replica {
            stamp: stamp(1),
            row: Some(row(domain, OwnershipState::Verified)),
        };
        let seed = ownership::apply_replica(org, &domain, seeded(&domain));
        assert!(seed.await.unwrap());
        let sent_for = |queue: &Queue, owner_key: &str| {
            let sent = queue.sent.lock().unwrap();
            sent.iter()
                .filter_map(|r| match r {
                    Replica::Put(key, value) if key == owner_key => {
                        serde_json::from_slice::<ownership::Replica>(value).ok()
                    }
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        let lock = [LockKey::Domain(&domain)];
        let (entered, entry_made) = tokio::sync::oneshot::channel();
        let write = async {
            let _ = entered.send(());
            tokio::time::sleep(Duration::from_millis(300)).await;
            ownership::save_domain_org_record(row(&domain, OwnershipState::Failed)).await
        };
        let writer = crate::sso_lock::serialized(
            &lock,
            owner_write_with(org, &domain, false, "a", write, queue.emit()),
        );
        let sweeper = async {
            let _ = entry_made.await;
            sweep_with(later, up.emit()).await
        };
        let (wrote, _) = tokio::join!(writer, sweeper);
        assert!(wrote.is_err(), "the writer's own send failed");
        let failed_row = ownership::Replica {
            stamp: stamp(3),
            row: Some(row(&domain, OwnershipState::Failed)),
        };
        assert_eq!(
            sent_for(&up, &owner_key),
            std::slice::from_ref(&failed_row),
            "the new row at its stamp"
        );
        let died = crate::sso_lock::serialized::<()>(&lock, async {
            note_entry(&owner_key, now_micros()).await?;
            ownership::bump_stamp(org, &domain, true, "a").await?;
            anyhow::bail!("the writer died before its row")
        });
        assert!(died.await.is_err());
        sweep_with(later + 1, up.emit()).await;
        let stored = ownership::replica(org, &domain).await.unwrap();
        let stored: ownership::Replica = serde_json::from_slice(&stored).unwrap();
        assert_eq!(stored.stamp, stamp(4));
        assert_eq!(
            sent_for(&up, &owner_key),
            [failed_row, stored],
            "the stored row at the bumped stamp, which another region then holds too"
        );
        assert_eq!(queued_for(&owner_key).await, 0);

        // Once a writer paused after its first stamp lost its lease, the sweep sends the
        // old row at that stamp; the second stamp makes another region take the new row.
        for (name, lose_lease) in [("lease-lost", true), ("lease-unseen", false)] {
            let domain = format!("{name}{run}.io");
            let (key, remote) = (
                format!("{OWNERSHIP_PREFIX}{org}/{domain}"),
                format!("r-{domain}"),
            );
            let seed = ownership::apply_replica(org, &domain, seeded(&domain));
            assert!(seed.await.unwrap());
            let sweeps = Queue::default();
            let (entered, entry_made) = tokio::sync::oneshot::channel();
            let (swept, sweep_done) = tokio::sync::oneshot::channel();
            let write = async {
                let _ = entered.send(());
                let _ = sweep_done.await;
                if lose_lease {
                    crate::sso_lock::lose_leases();
                }
                ownership::save_domain_org_record(row(&domain, OwnershipState::Failed)).await
            };
            // Another key's lock stands in for the expired lease on the domain.
            let lease = [LockKey::Key(&key)];
            let writer = crate::sso_lock::serialized(
                &lease,
                owner_write_with(org, &domain, false, "a", write, sweeps.emit()),
            );
            let sweeper = async {
                let _ = entry_made.await;
                sweep_with(now_micros() + step, sweeps.emit()).await;
                let _ = swept.send(());
            };
            let (wrote, ()) = tokio::join!(writer, sweeper);
            assert_eq!(wrote.is_err(), lose_lease, "{name}: the fence saw it");
            sweep_with(now_micros() + step, sweeps.emit()).await;
            for sent in sent_for(&sweeps, &key) {
                let row = sent
                    .row
                    .map(|row| infra::table::entity::org_domain_ownership::Model {
                        id: id_of(&remote),
                        domain: remote.clone(),
                        ..row
                    });
                let replica = ownership::Replica {
                    stamp: sent.stamp,
                    row,
                };
                ownership::apply_replica(org, &remote, replica)
                    .await
                    .unwrap();
            }
            let applied = ownership::get_domain_org_record_primary(org, &remote).await;
            assert_eq!(
                applied.unwrap().map(|row| row.verification_state),
                Some(OwnershipState::Failed as i32),
                "{name}: another region ends with the new row"
            );
            assert_eq!(queued_for(&key).await, 0, "{name}: delivered");
        }
    }
}

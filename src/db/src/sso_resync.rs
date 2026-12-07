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

//! Re-sends this region's sign-in bindings and domain owners to the other regions: a region on
//! an older build acks and drops them, and nothing else sends them again once it upgrades.

use std::{collections::BTreeMap, future::Future, time::Duration};

use bytes::Bytes;
use infra::db::get_db;

use crate::{
    sso_binding::{BINDING_PREFIX, Binding, EMAIL_PREFIX, PAIR_PREFIX, email_key, normalize_email},
    sso_lock::LockKey,
    sso_outbox::Replica,
};

/// Under the replicated binding prefix, so an older region's queue acks and skips it.
const REQUEST_PREFIX: &str = "/sso_binding/resync/";
/// Meta KV, never replicated: the builds this region already asked its peers to resync for.
const MARKER_PREFIX: &str = "/sso_resync/";
/// Meta KV, never replicated: peers' requests this region acked but has not republished for.
const OWED_PREFIX: &str = "/sso_resync_owed/";
const OWNERSHIP_PREFIX: &str = "/org_domain_ownership/";
const BATCH_KEYS: usize = 200;
const BATCH_PAUSE: Duration = Duration::from_millis(50);
const RETRY_FIRST: Duration = Duration::from_secs(30);
const RETRY_MAX: Duration = Duration::from_secs(15 * 60);
// At the cap every fourth failure still warns, about hourly; the others log at debug.
const CAP_WARN_EVERY: u32 = 4;

/// What one republish sent.
#[derive(Debug, Default, PartialEq, serde::Serialize, utoipa::ToSchema)]
pub struct Republished {
    pub email_records: usize,
    /// Email records that carry a deleted account's tombstone; counted in `email_records` too.
    pub tombstones: usize,
    pub pairs: usize,
    /// Org domain rows and the stamps of deleted ones.
    pub domains: usize,
    pub batches: usize,
}

/// One email's record and the pairs that name it, sent together so a peer never holds one alone.
#[derive(Default)]
struct Unit {
    record: Option<String>,
    pairs: Vec<String>,
}

pub fn is_request(key: &str) -> bool {
    key.starts_with(REQUEST_PREFIX)
}

/// Sends every binding key and domain row this region holds as it stands; peers apply each by
/// version, so a stale copy loses and a second run changes nothing.
pub async fn republish() -> anyhow::Result<Republished> {
    republish_with(crate::sso_outbox::send).await
}

/// Asks every peer region on this build to republish, once per build of this region, retrying
/// until the request goes; a crash before it asks again at the next start.
pub async fn request_resync() {
    if !crate::sso_outbox::enabled() {
        return;
    }
    let build = format!("{}-{}", config::VERSION, config::COMMIT_HASH);
    let region = crate::sso_outbox::local_region();
    request_until_sent(&build, &region, crate::sso_outbox::send, RETRY_FIRST).await;
}

/// Records another region's request as owed before the queue acks it, then republishes off the
/// consumer, which a long send would stall; an error here leaves the request to redeliver.
pub async fn answer(key: &str) -> anyhow::Result<()> {
    let region = key.strip_prefix(REQUEST_PREFIX).unwrap_or(key);
    let owed = owe(region).await?;
    tokio::spawn(async move { pay_owed(&[owed], republish, RETRY_FIRST).await });
    Ok(())
}

/// Republishes for the requests a crash left owed; run once at startup.
pub async fn resume_owed() {
    if crate::sso_outbox::enabled() {
        resume_owed_with(republish, RETRY_FIRST).await;
    }
}

pub(crate) async fn republish_with<E, EF>(emit: E) -> anyhow::Result<Republished>
where
    E: Fn(Replica) -> EF,
    EF: Future<Output = anyhow::Result<()>>,
{
    let mut sent = Republished::default();
    let mut batch = 0;
    for unit in binding_units().await?.into_values() {
        for key in unit.record.iter().chain(&unit.pairs) {
            let Some(value) = resend_key(key, &emit).await? else {
                continue;
            };
            if key.starts_with(EMAIL_PREFIX) {
                sent.email_records += 1;
                sent.tombstones += usize::from(crate::sso_binding::holds_tombstone(&value));
            } else {
                sent.pairs += 1;
            }
            batch += 1;
        }
        if batch >= BATCH_KEYS {
            end_batch(&mut sent, &mut batch).await;
        }
    }
    for (org_id, domain) in infra::table::org_domain_ownership::list_stamped().await? {
        let key = format!("{OWNERSHIP_PREFIX}{org_id}/{domain}");
        let resent = async {
            crate::sso_lock::fence().await?;
            let value = infra::table::org_domain_ownership::replica(&org_id, &domain).await?;
            emit(Replica::Put(key, value)).await
        };
        crate::sso_lock::serialized(&[LockKey::Domain(&domain)], resent).await?;
        sent.domains += 1;
        batch += 1;
        if batch >= BATCH_KEYS {
            end_batch(&mut sent, &mut batch).await;
        }
    }
    if batch > 0 {
        sent.batches += 1;
    }
    Ok(sent)
}

/// The marker follows the send, so a crash in between asks again at the next start; nodes that
/// start together may both ask, which only repeats an idempotent republish.
pub(crate) async fn request_with<E, EF>(build: &str, region: &str, emit: E) -> anyhow::Result<bool>
where
    E: FnOnce(Replica) -> EF,
    EF: Future<Output = anyhow::Result<()>>,
{
    let db = get_db().await;
    let marker = format!("{MARKER_PREFIX}{build}");
    if db.get_with_revision_primary(&marker).await?.is_some() {
        return Ok(false);
    }
    let request = Replica::Put(
        format!("{REQUEST_PREFIX}{region}"),
        Bytes::from(build.to_string()),
    );
    emit(request).await?;
    db.put(&marker, Bytes::from(region.to_string()), false, None)
        .await?;
    Ok(true)
}

pub(crate) async fn request_until_sent<E, EF>(build: &str, region: &str, emit: E, first: Duration)
where
    E: Fn(Replica) -> EF,
    EF: Future<Output = anyhow::Result<()>>,
{
    let mut failures = 0;
    loop {
        match request_with(build, region, &emit).await {
            Ok(true) => {
                log::info!("[SSO] asked the other regions to resend their bindings for {build}");
                return;
            }
            Ok(false) => return,
            Err(e) => {
                failures += 1;
                let what = "asking the other regions for a resync";
                tokio::time::sleep(retry_delay_noted(failures, first, what, &e)).await;
            }
        }
    }
}

/// Republishes until a run succeeds, then clears the owed marks it covered unless a newer
/// request rewrote them; a crash leaves them for the next start.
pub(crate) async fn pay_owed<R, RF>(owed: &[(String, Bytes)], republish: R, first: Duration)
where
    R: Fn() -> RF,
    RF: Future<Output = anyhow::Result<Republished>>,
{
    let mut failures = 0;
    loop {
        match republish().await {
            Ok(sent) => {
                log::info!(
                    "[SSO] resent the bindings {} owed regions asked for: {sent:?}",
                    owed.len()
                );
                for (key, value) in owed {
                    if let Err(e) = clear_owed(key, value).await {
                        log::warn!("[SSO] clearing the owed resync {key} failed: {e}");
                    }
                }
                return;
            }
            Err(e) => {
                failures += 1;
                let what = "resending the bindings other regions asked for";
                tokio::time::sleep(retry_delay_noted(failures, first, what, &e)).await;
            }
        }
    }
}

pub(crate) async fn resume_owed_with<R, RF>(republish: R, first: Duration)
where
    R: Fn() -> RF,
    RF: Future<Output = anyhow::Result<Republished>>,
{
    let mut failures = 0;
    let owed = loop {
        match get_db().await.list_primary(OWED_PREFIX).await {
            Ok(owed) => break owed.into_iter().collect::<Vec<_>>(),
            Err(e) => {
                failures += 1;
                let what = "reading the owed resyncs";
                tokio::time::sleep(retry_delay_noted(failures, first, what, &e)).await;
            }
        }
    };
    if !owed.is_empty() {
        pay_owed(&owed, republish, first).await;
    }
}

/// Each request gets its own mark value, so a republish that started before it never clears it.
async fn owe(region: &str) -> anyhow::Result<(String, Bytes)> {
    let key = format!("{OWED_PREFIX}{region}");
    let value = Bytes::from(config::ider::generate());
    get_db().await.put(&key, value.clone(), false, None).await?;
    Ok((key, value))
}

async fn clear_owed(key: &str, value: &Bytes) -> anyhow::Result<()> {
    let db = get_db().await;
    if let Some((stored, revision)) = db.get_with_revision_primary(key).await?
        && stored == *value
    {
        db.delete_if_revision(key, revision).await?;
    }
    Ok(())
}

/// Every email record with the pairs that name its email, keyed by the record's key.
async fn binding_units() -> anyhow::Result<BTreeMap<String, Unit>> {
    let listed = get_db().await.list_primary(BINDING_PREFIX).await?;
    let mut units: BTreeMap<String, Unit> = BTreeMap::new();
    for (key, value) in listed {
        if key.starts_with(EMAIL_PREFIX) {
            let unit = units.entry(key.clone()).or_default();
            unit.record = Some(key);
        } else if key.starts_with(PAIR_PREFIX) {
            let unit = serde_json::from_slice::<Binding>(&value)
                .map_or_else(|_| key.clone(), |b| email_key(&normalize_email(&b.email)));
            units.entry(unit).or_default().pairs.push(key);
        }
    }
    Ok(units)
}

/// Sends the key as it stands under its writers' lock, so this copy follows every earlier send
/// of it; a key deleted since was sent by its deleter, so nothing goes.
async fn resend_key<E, EF>(key: &str, emit: &E) -> anyhow::Result<Option<Bytes>>
where
    E: Fn(Replica) -> EF,
    EF: Future<Output = anyhow::Result<()>>,
{
    let resent = async {
        let Some((value, _)) = get_db().await.get_with_revision_primary(key).await? else {
            return Ok(None);
        };
        crate::sso_lock::fence().await?;
        emit(Replica::Put(key.to_string(), value.clone())).await?;
        Ok(Some(value))
    };
    crate::sso_lock::serialized(&[LockKey::Key(key)], resent).await
}

/// The wait after `failures` failures in a row: `first` doubling up to [`RETRY_MAX`].
fn retry_delay(failures: u32, first: Duration) -> Duration {
    let doublings = failures.saturating_sub(1).min(10);
    first.saturating_mul(1 << doublings).min(RETRY_MAX)
}

/// Logs a failure, at warn unless at the cap, and returns how long to wait before the next try.
fn retry_delay_noted(
    failures: u32,
    first: Duration,
    what: &str,
    e: &dyn std::fmt::Display,
) -> Duration {
    let delay = retry_delay(failures, first);
    let secs = delay.as_secs();
    if delay < RETRY_MAX || failures.is_multiple_of(CAP_WARN_EVERY) {
        log::warn!("[SSO] {what} failed ({failures} in a row), retrying in {secs}s: {e}");
    } else {
        log::debug!("[SSO] {what} failed ({failures} in a row), retrying in {secs}s: {e}");
    }
    delay
}

async fn end_batch(sent: &mut Republished, batch: &mut usize) {
    sent.batches += 1;
    *batch = 0;
    tokio::time::sleep(BATCH_PAUSE).await;
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use config::utils::time::now_micros;

    use super::*;
    use crate::sso_binding::{
        BindMethod, BindingState, EmailGuard, Identity, SubjectKind, WriteOutcome,
    };

    fn capture(
        sent: &Mutex<Vec<Replica>>,
    ) -> impl Fn(Replica) -> std::future::Ready<anyhow::Result<()>> + '_ {
        move |replica| {
            sent.lock().unwrap().push(replica);
            std::future::ready(Ok(()))
        }
    }

    // A peer on an older build acked this region's writes and kept nothing; after it upgrades,
    // the republish brings it to this region's state, and a stale copy never undoes a newer one.
    #[tokio::test]
    async fn a_region_that_dropped_the_writes_gets_them_back() {
        use infra::table::org_domain_ownership as owners;

        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        let db = get_db().await;
        let run = now_micros();
        let email = format!("resync-{run}@x.io");
        let binding = Binding {
            identity: Identity {
                issuer: "dex:x#corp".into(),
                connector_id: "corp".into(),
                subject: format!("corp-{run}"),
            },
            email: email.clone(),
            state: BindingState::Bound,
            subject_kind: SubjectKind::Upstream,
            bind_method: BindMethod::SignUp,
            remap_from: None,
            account_id: Some("acct".into()),
            sign_up_token: None,
            account_key: None,
            row_region: None,
            rows: Default::default(),
            first: true,
            moved_to: None,
            retired_at: None,
            created_at: 1,
            updated_at: 1,
        };
        let outcome = crate::sso_binding::commit(&binding, None, EmailGuard::Latest).await;
        assert_eq!(outcome.unwrap(), WriteOutcome::Written);
        let (org, live, gone) = ("o1", format!("live{run}.io"), format!("gone{run}.io"));
        let record = |domain: &str| owners::OwnershipRecord {
            org_id: org.into(),
            domain: domain.into(),
            state: owners::OwnershipState::Verified,
        };
        owners::save_org_domain_mapping(record(&live), false)
            .await
            .unwrap();
        owners::bump_stamp(org, &gone, true, "").await.unwrap();
        let here = crate::sso_binding::load(&email).await.unwrap();

        let sent = Mutex::new(Vec::new());
        let counts = republish_with(capture(&sent)).await.unwrap();
        let sent = sent.into_inner().unwrap();
        let ours: Vec<(String, Bytes)> = sent
            .iter()
            .filter_map(|replica| match replica {
                Replica::Put(key, value) if key == &email_key(&email) => {
                    Some((key.clone(), value.clone()))
                }
                Replica::Put(key, value) if key.starts_with(PAIR_PREFIX) => {
                    serde_json::from_slice::<Binding>(value)
                        .is_ok_and(|b| b.email == email)
                        .then(|| (key.clone(), value.clone()))
                }
                _ => None,
            })
            .collect();
        let keys: Vec<&str> = ours.iter().map(|(key, _)| key.as_str()).collect();
        assert_eq!(keys.len(), 2, "the email record and its pair");
        assert_eq!(
            keys[0],
            email_key(&email),
            "the record goes before its pair"
        );
        let domain = |name: &str| {
            sent.iter().find_map(|replica| match replica {
                Replica::Put(key, value) if key == &format!("{OWNERSHIP_PREFIX}{org}/{name}") => {
                    serde_json::from_slice::<owners::Replica>(value).ok()
                }
                _ => None,
            })
        };
        assert!(
            domain(&live).is_some_and(|r| r.row.is_some()),
            "a live domain row"
        );
        assert!(
            domain(&gone).is_some_and(|r| r.row.is_none()),
            "a deleted domain's tombstone"
        );
        assert!(counts.email_records >= 1 && counts.pairs >= 1 && counts.domains >= 2);
        assert!(counts.batches >= 1);

        for (key, _) in &ours {
            db.delete_if_exists(key, false, false).await.unwrap();
        }
        let dropped = crate::sso_binding::load(&email).await.unwrap();
        assert!(dropped.bindings.is_empty(), "the peer kept nothing");
        let apply = || async {
            for (key, value) in &ours {
                crate::sso_binding::apply_replica(key, Some(value.clone()))
                    .await
                    .unwrap();
            }
        };
        apply().await;
        assert_eq!(
            crate::sso_binding::load(&email).await.unwrap(),
            here,
            "the peer lists the same methods"
        );
        let stored = || async {
            let mut values = Vec::new();
            for key in &keys {
                values.push(
                    db.get_with_revision_primary(key)
                        .await
                        .unwrap()
                        .map(|(v, _)| v),
                );
            }
            values
        };
        let once = stored().await;
        apply().await;
        assert_eq!(stored().await, once, "a second republish changes nothing");

        crate::sso_binding::retire_pairs(&email, std::slice::from_ref(&binding.identity))
            .await
            .unwrap();
        apply().await;
        let after = crate::sso_binding::load(&email).await.unwrap();
        assert_eq!(
            after.find(&binding.identity).map(|b| b.state),
            Some(BindingState::Retired),
            "a newer local retirement stays"
        );
    }

    // A region asks its peers once per build; a send that failed or died asks again.
    #[tokio::test]
    async fn a_region_asks_its_peers_once_per_build() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let _ = infra::db::create_table().await;
        let build = format!("test-{}", now_micros());
        let marker = format!("{MARKER_PREFIX}{build}");
        let dies = |_: Replica| async {
            let db = get_db().await;
            let marked = db.get_with_revision_primary(&marker).await.unwrap();
            assert!(marked.is_none(), "a crash during the send leaves no marker");
            Err(anyhow::anyhow!("queue unavailable"))
        };
        assert!(request_with(&build, "r2", dies).await.is_err());
        for (name, want) in [("the first start", true), ("a second start", false)] {
            let sent = Mutex::new(Vec::new());
            assert_eq!(
                request_with(&build, "r2", capture(&sent)).await.unwrap(),
                want,
                "{name}"
            );
            let keys: Vec<String> = sent
                .into_inner()
                .unwrap()
                .into_iter()
                .map(|replica| match replica {
                    Replica::Put(key, _) | Replica::Delete(key) => key,
                })
                .collect();
            let asked = want.then(|| format!("{REQUEST_PREFIX}r2"));
            assert_eq!(keys, Vec::from_iter(asked), "{name}");
            assert!(keys.iter().all(|key| is_request(key)));
        }

        let delays = [1, 2, 5, 6, 40].map(|n| retry_delay(n, RETRY_FIRST).as_secs());
        assert_eq!(delays, [30, 60, 480, 900, 900], "30 s doubling to 15 min");
        // A queue down for more than three sends still gets the request once it recovers.
        let build = format!("{build}-flaky");
        let (calls, sent) = (AtomicUsize::new(0), AtomicUsize::new(0));
        let recovers = |_: Replica| {
            if calls.fetch_add(1, Ordering::SeqCst) < 4 {
                return std::future::ready(Err(anyhow::anyhow!("queue unavailable")));
            }
            sent.fetch_add(1, Ordering::SeqCst);
            std::future::ready(Ok(()))
        };
        request_until_sent(&build, "r2", recovers, Duration::ZERO).await;
        assert_eq!(
            calls.load(Ordering::SeqCst),
            5,
            "retried past three failures"
        );
        assert_eq!(sent.load(Ordering::SeqCst), 1, "and sent once");
    }

    // A republish the queue already acked for is retried until it goes, and one a crash left
    // owed is resumed at the next start.
    #[tokio::test]
    async fn an_acked_resync_request_is_republished_until_it_goes() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let _ = infra::db::create_table().await;
        let owed_keys = || async {
            let listed = get_db().await.list(OWED_PREFIX).await.unwrap();
            listed.into_keys().collect::<Vec<_>>()
        };
        let region = format!("r{}", now_micros());
        let key = format!("{OWED_PREFIX}{region}");
        let calls = AtomicUsize::new(0);
        let flaky = || async {
            match calls.fetch_add(1, Ordering::SeqCst) {
                0..=5 => Err(anyhow::anyhow!("queue unavailable")),
                _ => Ok(Republished::default()),
            }
        };
        let owed = owe(&region).await.unwrap();
        pay_owed(&[owed], flaky, Duration::ZERO).await;
        assert_eq!(
            calls.load(Ordering::SeqCst),
            7,
            "retried past five failures"
        );
        assert!(
            !owed_keys().await.contains(&key),
            "and cleared once it went"
        );

        // The node crashed after the ack, before its republish.
        owe(&region).await.unwrap();
        let up = || std::future::ready(Ok(Republished::default()));
        resume_owed_with(up, Duration::ZERO).await;
        assert!(!owed_keys().await.contains(&key), "the next start pays it");
    }
}

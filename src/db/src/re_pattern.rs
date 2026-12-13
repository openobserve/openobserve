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

use std::{any::Any, panic::AssertUnwindSafe, time::Duration};

use anyhow::Context;
use config::meta::stream::{PatternAssociation, StreamType, UpdateSettingsWrapper};
use futures::FutureExt;
use infra::{
    coordinator::get_coordinator,
    db::Event,
    errors,
    table::{
        re_pattern::PatternEntry,
        re_pattern_stream_map::{
            self, ApplyPolicy, PatternAssociationEntry, PatternPolicy, is_search_rewrite,
            search_association_conflict,
        },
    },
};
use o2_enterprise::enterprise::re_patterns::{PatternManager, get_pattern_manager};
use tokio::{sync::mpsc, time::Instant};

// DBKey to set patterns
pub const RE_PATTERN_PREFIX: &str = "/re_patterns/";
// DBKey to set re_pattern_associations
pub const RE_PATTERN_ASSOCIATIONS_PREFIX: &str = "/re_pattern_associations/";

// An event older than the coordinator stream's max age is lost silently; this bounds the drift.
const RESYNC_INTERVAL: Duration = Duration::from_secs(600);
const BACKOFF_START: Duration = Duration::from_secs(1);
const BACKOFF_MAX: Duration = Duration::from_secs(60);
const DB_READ_RETRY_DELAYS: [Duration; 3] = [
    Duration::from_millis(200),
    Duration::from_millis(400),
    Duration::from_millis(800),
];

/// What applying one watched event leaves for the watcher loop.
#[derive(Debug, PartialEq, Eq)]
enum Applied {
    Nothing,
    /// The redaction of this org changed, so its stored public dashboard results are stale.
    Org(String),
    /// The meta store could not be read, so only a full resync brings this node in line.
    Unsynced,
}

/// A coordinator prefix the pattern manager follows.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Feed {
    Patterns,
    Associations,
}

impl Feed {
    // In the order `run_watcher` indexes its receivers by.
    const ALL: [Self; 2] = [Self::Patterns, Self::Associations];

    fn prefix(self) -> &'static str {
        match self {
            Self::Patterns => RE_PATTERN_PREFIX,
            Self::Associations => RE_PATTERN_ASSOCIATIONS_PREFIX,
        }
    }
}

/// What `run_watcher` keeps in line with the meta store; both feeds share its one resync.
trait Mirror {
    fn subscribe(
        &self,
        feed: Feed,
    ) -> impl Future<Output = Result<mpsc::Receiver<Event>, anyhow::Error>> + Send;

    /// Returns the orgs whose redaction the resync changed.
    fn resync(&self) -> impl Future<Output = Result<Vec<String>, anyhow::Error>> + Send;

    fn handle(
        &self,
        feed: Feed,
        ev: Event,
    ) -> impl Future<Output = Result<Applied, anyhow::Error>> + Send;

    fn org_changed(&self, org: &str) -> impl Future<Output = ()> + Send;
}

struct ManagerMirror(&'static PatternManager);

impl Mirror for ManagerMirror {
    async fn subscribe(&self, feed: Feed) -> Result<mpsc::Receiver<Event>, anyhow::Error> {
        subscribe(feed.prefix()).await
    }

    async fn resync(&self) -> Result<Vec<String>, anyhow::Error> {
        self.0.reload_all().await
    }

    async fn handle(&self, feed: Feed, ev: Event) -> Result<Applied, anyhow::Error> {
        match feed {
            // The primary, since a replica may not yet hold the write this event announces.
            Feed::Patterns => {
                apply_pattern_event(self.0, ev, |id| async move {
                    infra::table::re_pattern::get_primary(&id).await
                })
                .await
            }
            Feed::Associations => apply_association_event(self.0, ev),
        }
    }

    async fn org_changed(&self, org: &str) {
        invalidate_public_dashboards(org).await;
    }
}

/// Doubles from `BACKOFF_START` up to `BACKOFF_MAX`; a success starts it over.
struct Backoff(Duration);

impl Backoff {
    fn next_delay(&mut self) -> Duration {
        let delay = self.0;
        self.0 = (delay * 2).min(BACKOFF_MAX);
        delay
    }

    fn reset(&mut self) {
        self.0 = BACKOFF_START;
    }
}

impl Default for Backoff {
    fn default() -> Self {
        Self(BACKOFF_START)
    }
}

pub async fn add(entry: PatternEntry) -> Result<PatternEntry, anyhow::Error> {
    match infra::table::re_pattern::add(entry.clone()).await {
        Ok(_) => {}
        Err(errors::Error::DbError(errors::DbError::UniqueViolation)) => {
            return Err(anyhow::anyhow!(
                "Pattern with given id/name already exists in the org"
            ));
        }
        Err(e) => {
            log::error!("error while saving pattern to db : {e}");
            return Err(anyhow::anyhow!(e));
        }
    }

    // trigger watch event by putting value to cluster coordinator
    let key = format!("{RE_PATTERN_PREFIX}{}", entry.id);
    let cluster_coordinator = get_coordinator().await;
    let announced = cluster_coordinator
        .put(
            &key,
            bytes::Bytes::new(), // no actual data, the receiver can query the db
            true,
            None,
        )
        .await;
    log_unannounced(&key, announced);

    #[cfg(feature = "enterprise")]
    {
        let config = o2_enterprise::enterprise::common::config::get_config();
        if config.super_cluster.enabled {
            match o2_enterprise::enterprise::super_cluster::queue::patterns_put(entry.clone()).await
            {
                Ok(_) => {
                    log::info!(
                        "successfully sent pattern add notification to super cluster queue for {}/{}",
                        entry.org,
                        entry.name
                    );
                }
                Err(e) => {
                    log::error!(
                        "error in sending pattern add notification to super cluster queue for {}/{} : {e}",
                        entry.org,
                        entry.name
                    );
                }
            }
        }
    }
    Ok(entry)
}

pub async fn update(id: &str, new_pattern: &str) -> Result<(), errors::Error> {
    infra::table::re_pattern::update_pattern(id, new_pattern).await?;

    // trigger watch event by putting value to cluster coordinator
    let key = format!("{RE_PATTERN_PREFIX}{id}");
    let cluster_coordinator = get_coordinator().await;
    let announced = cluster_coordinator
        .put(
            &key,
            bytes::Bytes::new(), // no actual data, the receiver can query the db
            true,
            None,
        )
        .await;
    log_unannounced(&key, announced);
    #[cfg(feature = "enterprise")]
    {
        let config = o2_enterprise::enterprise::common::config::get_config();
        if config.super_cluster.enabled {
            match o2_enterprise::enterprise::super_cluster::queue::patterns_update(id, new_pattern)
                .await
            {
                Ok(_) => {
                    log::info!(
                        "successfully sent pattern update notification to super cluster queue for {id}",
                    );
                }
                Err(e) => {
                    log::error!(
                        "error in sending pattern update notification to super cluster queue for {id} : {e}",
                    );
                }
            }
        }
    }

    Ok(())
}

pub async fn remove(org_id: &str, pattern_id: &str) -> Result<(), errors::Error> {
    infra::table::re_pattern::remove(org_id, pattern_id).await?;

    // trigger watch event by putting value to cluster coordinator
    let key = format!("{RE_PATTERN_PREFIX}{pattern_id}");
    let cluster_coordinator = get_coordinator().await;
    let announced = cluster_coordinator.delete(&key, false, true, None).await;
    log_unannounced(&key, announced);

    #[cfg(feature = "enterprise")]
    {
        let config = o2_enterprise::enterprise::common::config::get_config();
        if config.super_cluster.enabled {
            match o2_enterprise::enterprise::super_cluster::queue::pattern_delete(
                org_id, pattern_id,
            )
            .await
            {
                Ok(_) => {
                    log::info!(
                        "successfully sent pattern delete notification to super cluster queue for {pattern_id}"
                    );
                }
                Err(e) => {
                    log::error!(
                        "error in sending pattern delete notification to super cluster queue for {pattern_id} : {e}"
                    );
                }
            }
        }
    }

    Ok(())
}

/// Makes every stored public dashboard result of `org` rebuild before it is served again, so
/// anonymous viewers never keep values that a new or changed redaction pattern now hides.
/// Callers run it after this node's pattern manager holds the change, and every node's watcher
/// runs it again, so the last bump follows the last node. A failure is retried, then logged,
/// never returned, so it never stops a redaction change from reaching the other nodes.
pub async fn invalidate_public_dashboards(org: &str) {
    let db = infra::db::get_orm_client_rw().await;
    for attempt in 1..=3 {
        let now = config::utils::time::now_micros();
        match infra::table::public_dashboards::bump_settings_rev(db, org, "re_pattern", now).await {
            Ok(()) => return,
            Err(e) if attempt < 3 => {
                log::warn!("[re_pattern] public dashboards of {org}: bump {attempt} failed: {e}");
                tokio::time::sleep(std::time::Duration::from_millis(200 * attempt)).await;
            }
            Err(e) => {
                log::error!("[re_pattern] failed to invalidate public dashboards of {org}: {e}")
            }
        }
    }
}

pub async fn process_association_changes(
    org: &str,
    stream: &str,
    stype: StreamType,
    update: UpdateSettingsWrapper<PatternAssociation>,
) -> Result<(), errors::Error> {
    if update.add.is_empty() && update.remove.is_empty() {
        return Ok(());
    }

    validate_associations_to_add(org, stream, stype, &update.add)?;

    let mgr = get_pattern_manager().await?;

    // An unknown id is caller input, so it must not surface as a server error; removing one is
    // how an association whose pattern is gone gets cleared.
    for item in &update.add {
        if !mgr.check_pattern_exists(&item.pattern_id) {
            return Err(errors::Error::ErrorCode(errors::ErrorCodes::InvalidParams(
                format!("pattern with id {} not found", item.pattern_id),
            )));
        }
    }

    // Built before the write, so a field that cannot compile is refused; installed only after the
    // commit, so a resync that read the store before it cannot revert this node's map.
    let prepared = mgr.prepare_associations(
        org,
        stype,
        stream,
        update.remove.clone(),
        update.add.clone(),
    );
    prepared.check()?;

    let serialized = association_event_payload(&update)?;
    let added = update
        .add
        .into_iter()
        .map(|item| PatternAssociationEntry {
            id: 0,
            org: org.to_string(),
            stream: stream.to_string(),
            stream_type: stype,
            field: item.field,
            pattern_id: item.pattern_id,
            policy: PatternPolicy::from(&item.policy),
            policy_repr: Some(item.policy),
            apply_at: ApplyPolicy::from(item.apply_at),
        })
        .collect();
    let removed = update
        .remove
        .into_iter()
        .map(|item| PatternAssociationEntry {
            id: 0,
            org: org.to_string(),
            stream: stream.to_string(),
            stream_type: stype,
            field: item.field,
            pattern_id: item.pattern_id,
            policy: PatternPolicy::from(&item.policy),
            policy_repr: Some(item.policy),
            apply_at: ApplyPolicy::from(item.apply_at),
        })
        .collect();

    re_pattern_stream_map::batch_process(added, removed).await?;
    if let Err(e) = mgr.install_associations(prepared) {
        log::error!("[re_pattern] associations of {org}/{stype}/{stream}: {e:#}");
    }
    // Before the put, so a coordinator failure still invalidates; the watchers bump again.
    invalidate_public_dashboards(org).await;

    // trigger watch event by putting value to cluster coordinator
    let key = format!("{RE_PATTERN_ASSOCIATIONS_PREFIX}{org}/{stype}/{stream}");
    let cluster_coordinator = get_coordinator().await;
    let announced = cluster_coordinator
        .put(
            &key,
            bytes::Bytes::from_owner(serialized.clone()),
            true,
            None,
        )
        .await;
    log_unannounced(&key, announced);

    #[cfg(feature = "enterprise")]
    {
        let config = o2_enterprise::enterprise::common::config::get_config();
        if config.super_cluster.enabled {
            match o2_enterprise::enterprise::super_cluster::queue::pattern_associations_update(
                org, stype, stream, serialized,
            )
            .await
            {
                Ok(_) => {
                    log::info!(
                        "successfully sent association update notification to super cluster queue for {org}/{stype}/{stream}",
                    );
                }
                Err(e) => {
                    log::error!(
                        "error in sending association update notification to super cluster queue for {org}/{stype}/{stream} : {e}",
                    );
                }
            }
        }
    }
    Ok(())
}

pub async fn remove_stream_associations_after_deletion(
    org: &str,
    stream: &str,
    stype: StreamType,
) -> Result<(), anyhow::Error> {
    let mgr = get_pattern_manager().await?;
    re_pattern_stream_map::remove_associations_by_stream(org, stream, stype).await?;
    // After the delete, so a resync that read the store before it cannot restore the rows here.
    mgr.remove_stream_associations(org, stype, stream);

    // trigger watch event by putting value to cluster coordinator
    let cluster_coordinator = get_coordinator().await;
    cluster_coordinator
        .delete(
            &format!("{RE_PATTERN_ASSOCIATIONS_PREFIX}{org}/{stype}/{stream}",),
            false,
            true,
            None,
        )
        .await?;
    // we do not need to trigger for super cluster, because the stream deletion handler
    // for super cluster takes care of calling this function
    Ok(())
}

/// Associations saved before the scan-level redaction that it cannot honour: a non-string field
/// is skipped by the scan, and a partition key carries its raw value in the file path.
pub async fn warn_unenforceable_search_associations() {
    let entries = match re_pattern_stream_map::list_all().await {
        Ok(entries) => entries,
        Err(e) => {
            log::warn!("[SDR] could not list pattern associations to check them: {e}");
            return;
        }
    };
    for entry in entries
        .iter()
        .filter(|e| is_search_rewrite(e.apply_at, e.policy))
    {
        let Ok(schema) = infra::schema::get(&entry.org, &entry.stream, entry.stream_type).await
        else {
            continue;
        };
        let settings = infra::schema::unwrap_stream_settings(&schema).unwrap_or_default();
        let partition_keys: Vec<&str> = settings
            .partition_keys
            .iter()
            .filter(|p| !p.disabled)
            .map(|p| p.field.as_str())
            .collect();
        if let Some(conflict) = search_association_conflict(&schema, &partition_keys, &entry.field)
        {
            log::warn!(
                "[SDR] search-time pattern {} on {}/{}/{} is not fully enforced: {conflict}",
                entry.pattern_id,
                entry.org,
                entry.stream_type,
                entry.stream
            );
        }
    }
}

/// The coordinator event body that announces an association change to every node.
pub fn association_event_payload(
    update: &UpdateSettingsWrapper<PatternAssociation>,
) -> Result<Vec<u8>, serde_json::Error> {
    serde_json::to_vec(update)
}

/// Follows pattern and association changes for the life of the process; nothing ends it.
pub async fn watch_patterns_and_associations() {
    run_watcher(&ManagerMirror(pattern_manager().await), resync_interval()).await
}

/// Retries until the manager loads, so a meta store that is briefly down stops no watcher.
async fn pattern_manager() -> &'static PatternManager {
    let mut backoff = Backoff::default();
    loop {
        match get_pattern_manager().await {
            Ok(mgr) => return mgr,
            Err(e) => {
                let delay = backoff.next_delay();
                log::error!(
                    "[re_pattern] pattern manager did not load, retrying in {delay:?}: {e}"
                );
                tokio::time::sleep(delay).await;
            }
        }
    }
}

async fn subscribe(prefix: &str) -> Result<mpsc::Receiver<Event>, anyhow::Error> {
    let events = get_coordinator().await.watch(prefix).await?;
    std::sync::Arc::into_inner(events)
        .ok_or_else(|| anyhow::anyhow!("the {prefix} event receiver is shared"))
}

/// The change is already committed, so a failed announcement is left to the other nodes' resync.
fn log_unannounced(key: &str, announced: Result<(), errors::Error>) {
    if let Err(e) = announced {
        log::error!(
            "[re_pattern] {key} is saved, but other nodes get it only at their resync: {e}"
        );
    }
}

fn panic_message(payload: &(dyn Any + Send)) -> &str {
    payload
        .downcast_ref::<&str>()
        .copied()
        .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
        .unwrap_or("non-string panic payload")
}

/// Up to a tenth longer per node, so nodes started together do not resync together.
fn resync_interval() -> Duration {
    let jitter = config::utils::rand::get_rand_num_within(0, RESYNC_INTERVAL.as_secs() / 10);
    RESYNC_INTERVAL + Duration::from_secs(jitter)
}

async fn run_watcher<M: Mirror + Sync>(m: &M, interval: Duration) {
    let mut backoff = Backoff::default();
    let mut feeds: [Option<mpsc::Receiver<Event>>; 2] = [None, None];
    loop {
        for (feed, slot) in Feed::ALL.into_iter().zip(feeds.iter_mut()) {
            if slot.is_some() {
                continue;
            }
            match m.subscribe(feed).await {
                Ok(events) => {
                    log::info!("Start watching {}", feed.prefix());
                    *slot = Some(events);
                }
                Err(e) => log::error!("[re_pattern] subscribing to {} failed: {e}", feed.prefix()),
            }
        }
        let closed = match &mut feeds {
            [Some(patterns), Some(associations)] => {
                Some(drain_events(m, [patterns, associations], interval, &mut backoff).await)
            }
            _ => None,
        };
        if let Some(feed) = closed {
            log::error!(
                "[re_pattern] {} event channel closed; subscribing again",
                feed.prefix()
            );
            feeds[feed as usize] = None;
        }
        tokio::time::sleep(backoff.next_delay()).await;
    }
}

/// Resyncs on start, every `interval`, and with backoff while one is owed; returns the feed whose
/// channel ended.
async fn drain_events<M: Mirror + Sync>(
    m: &M,
    [patterns, associations]: [&mut mpsc::Receiver<Event>; 2],
    interval: Duration,
    backoff: &mut Backoff,
) -> Feed {
    // Owed from the start: a change made before the subscription was never delivered here.
    let mut owed = true;
    let mut resync_at = Instant::now();
    loop {
        let (feed, ev) = tokio::select! {
            biased;
            _ = tokio::time::sleep_until(resync_at) => {
                (owed, resync_at) = resync(m, interval, backoff).await;
                continue;
            }
            ev = patterns.recv() => (Feed::Patterns, ev),
            ev = associations.recv() => (Feed::Associations, ev),
        };
        let Some(ev) = ev else {
            return feed;
        };
        if apply_event(m, feed, ev).await == Applied::Unsynced && !owed {
            owed = true;
            resync_at = Instant::now();
        }
    }
}

/// Returns whether a resync is still owed and when the next one runs.
async fn resync<M: Mirror + Sync>(
    m: &M,
    interval: Duration,
    backoff: &mut Backoff,
) -> (bool, Instant) {
    let resynced = AssertUnwindSafe(m.resync())
        .catch_unwind()
        .await
        .unwrap_or_else(|p| Err(anyhow::anyhow!("panicked: {}", panic_message(&*p))));
    match resynced {
        Ok(changed) => {
            backoff.reset();
            let next = Instant::now() + interval;
            for org in changed {
                m.org_changed(&org).await;
            }
            (false, next)
        }
        Err(e) => {
            let delay = backoff.next_delay();
            log::error!("[re_pattern] resync failed, retrying in {delay:?}: {e:#}");
            (true, Instant::now() + delay)
        }
    }
}

/// An error is logged with the event key and never returned: one bad event must not stop the loop.
async fn apply_event<M: Mirror + Sync>(m: &M, feed: Feed, ev: Event) -> Applied {
    let key = match &ev {
        Event::Put(data) | Event::Delete(data) => data.key.clone(),
        Event::Empty => String::new(),
    };
    let handled = match AssertUnwindSafe(m.handle(feed, ev)).catch_unwind().await {
        Ok(handled) => handled,
        Err(p) => {
            log::error!(
                "[re_pattern] event {key} panicked, resyncing: {}",
                panic_message(&*p)
            );
            return Applied::Unsynced;
        }
    };
    match handled {
        Ok(Applied::Org(org)) => {
            m.org_changed(&org).await;
            Applied::Org(org)
        }
        Ok(applied) => applied,
        Err(e) => {
            log::error!("[re_pattern] event {key} not applied: {e:#}");
            Applied::Nothing
        }
    }
}

async fn apply_pattern_event<F, Fut>(
    mgr: &PatternManager,
    ev: Event,
    fetch: F,
) -> Result<Applied, anyhow::Error>
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = Result<Option<PatternEntry>, errors::DbError>>,
{
    match ev {
        Event::Put(ev) => {
            let id = pattern_id(&ev.key)?;
            let entry = match fetch_pattern(&fetch, id).await {
                Ok(Some(entry)) => entry,
                Ok(None) => {
                    log::error!("unexpected missing pattern for id {id}");
                    return Ok(Applied::Nothing);
                }
                Err(e) => {
                    log::error!("[re_pattern] cannot read pattern {id}, resyncing: {e}");
                    return Ok(Applied::Unsynced);
                }
            };
            let org = entry.org.clone();
            // The regex is held even when a field fails to build, so the org changed either way.
            if let Err(e) = mgr.upsert_pattern(entry) {
                log::error!("[re_pattern] pattern {id} did not build for every field: {e:#}");
            }
            // Each node bumps once it holds the new regex, so the last bump follows it.
            Ok(Applied::Org(org))
        }
        Event::Delete(ev) => {
            mgr.remove_pattern(pattern_id(&ev.key)?);
            Ok(Applied::Nothing)
        }
        Event::Empty => Ok(Applied::Nothing),
    }
}

async fn fetch_pattern<F, Fut>(fetch: &F, id: &str) -> Result<Option<PatternEntry>, errors::DbError>
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = Result<Option<PatternEntry>, errors::DbError>>,
{
    let mut result = fetch(id.to_string()).await;
    for delay in DB_READ_RETRY_DELAYS {
        let Err(e) = &result else {
            break;
        };
        log::warn!("[re_pattern] reading pattern {id} failed, retrying in {delay:?}: {e}");
        tokio::time::sleep(delay).await;
        result = fetch(id.to_string()).await;
    }
    result
}

fn apply_association_event(mgr: &PatternManager, ev: Event) -> Result<Applied, anyhow::Error> {
    // there is no separate delete event for associations,
    // everything is notified via put event only
    match ev {
        Event::Put(ev) => {
            let (org, stype, stream) = association_key(&ev.key)?;
            let value = ev.value.as_ref().ok_or_else(|| {
                anyhow::anyhow!("expected value with pattern association message, found none")
            })?;
            let mut updates: UpdateSettingsWrapper<PatternAssociation> =
                serde_json::from_slice(value)
                    .context("error deserializing pattern association message")?;
            degrade_unsupported_policies(org, stream, stype, &mut updates.add);
            // The lists are stored even when a field fails to build, so the org changed either way.
            if let Err(e) = mgr.update_associations(org, stype, stream, updates.remove, updates.add)
            {
                log::error!("[re_pattern] associations of {org}/{stype}/{stream}: {e:#}");
            }
            Ok(Applied::Org(org.to_string()))
        }
        Event::Delete(ev) => {
            let (org, stype, stream) = association_key(&ev.key)?;
            mgr.remove_stream_associations(org, stype, stream);
            Ok(Applied::Nothing)
        }
        Event::Empty => Ok(Applied::Nothing),
    }
}

fn pattern_id(key: &str) -> Result<&str, anyhow::Error> {
    key.strip_prefix(RE_PATTERN_PREFIX)
        .ok_or_else(|| anyhow::anyhow!("unexpected pattern key {key}"))
}

fn association_key(key: &str) -> Result<(&str, StreamType, &str), anyhow::Error> {
    let mut parts = key
        .strip_prefix(RE_PATTERN_ASSOCIATIONS_PREFIX)
        .ok_or_else(|| anyhow::anyhow!("unexpected association key {key}"))?
        .split('/');
    match (parts.next(), parts.next(), parts.next()) {
        (Some(org), Some(stype), Some(stream)) => Ok((org, StreamType::from(stype), stream)),
        _ => Err(anyhow::anyhow!("unexpected association key {key}")),
    }
}

/// Add-list only: rejecting a remove would strand a bad row, and an edit is a remove plus an add.
fn validate_associations_to_add(
    org: &str,
    stream: &str,
    stype: StreamType,
    add: &[PatternAssociation],
) -> Result<(), errors::Error> {
    for item in add.iter() {
        let policy = PatternPolicy::parse_strict(&item.policy).map_err(|e| {
            errors::Error::ErrorCode(errors::ErrorCodes::InvalidParams(format!(
                "invalid policy for field {}: {e}",
                item.field
            )))
        })?;
        ApplyPolicy::parse_strict(&item.apply_at).map_err(|e| {
            errors::Error::ErrorCode(errors::ErrorCodes::InvalidParams(format!(
                "invalid apply_at for field {}: {e}",
                item.field
            )))
        })?;
        if policy == PatternPolicy::Detect {
            log::warn!(
                "[SDR] accepting Detect association for {org}/{stype}/{stream} field {} pattern {}; this propagates cluster-wide and a node predating Detect will stop redacting this field",
                item.field,
                item.pattern_id
            );
        }
    }
    Ok(())
}

/// The row already exists in the DB, so refusing it would only leave this node's map stale.
pub fn degrade_unsupported_policies(
    org: &str,
    stream: &str,
    stype: StreamType,
    add: &mut [PatternAssociation],
) {
    for item in add.iter_mut() {
        if !PatternPolicy::is_recognised(&item.policy) {
            log::error!(
                "[SDR] replicated association {org}/{stype}/{stream} field {} pattern {} carries policy {:?}, which this build cannot decode; degrading it to Detect, so this field is counted but NOT redacted on this node",
                item.field,
                item.pattern_id,
                item.policy
            );
            item.policy = PatternPolicy::Detect.to_string();
        } else if item.policy == PatternPolicy::Detect.to_string()
            && !config::get_config().common.sdr_detect_policy_enabled
        {
            log::warn!(
                "[SDR] replicated association {org}/{stype}/{stream} field {} pattern {} uses Detect while ZO_SDR_DETECT_POLICY_ENABLED is false here; the flag gates authoring only, so this node honours it as count-only",
                item.field,
                item.pattern_id
            );
        }
        if let Err(e) = ApplyPolicy::parse_strict(&item.apply_at) {
            log::error!(
                "[SDR] replicated association {org}/{stype}/{stream} field {} pattern {} carries apply_at {e}; applying it at ingestion",
                item.field,
                item.pattern_id
            );
            item.apply_at = ApplyPolicy::AtIngestion.to_string();
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{
        collections::VecDeque,
        sync::{
            Mutex,
            atomic::{AtomicUsize, Ordering},
        },
    };

    use super::*;

    const ORG: &str = "watch_org";

    /// Drives `run_watcher` with scripted subscriptions and resyncs, over the real handlers.
    struct Fake {
        mgr: PatternManager,
        // Every read of a pattern fails, and each attempt is counted.
        pattern_reads: AtomicUsize,
        receivers: Mutex<[VecDeque<mpsc::Receiver<Event>>; 2]>,
        // Senders of the channels handed out once `receivers` ran dry, kept so the loop waits.
        idle: Mutex<Vec<mpsc::Sender<Event>>>,
        resyncs: Mutex<VecDeque<Result<Vec<String>, String>>>,
        // Calls that panic once each, the next time they run.
        panics: Mutex<Vec<&'static str>>,
        calls: Mutex<Vec<String>>,
    }

    impl Fake {
        fn new(
            patterns: Vec<mpsc::Receiver<Event>>,
            associations: Vec<mpsc::Receiver<Event>>,
        ) -> Self {
            Self {
                mgr: PatternManager::empty(),
                pattern_reads: AtomicUsize::new(0),
                receivers: Mutex::new([patterns.into(), associations.into()]),
                idle: Mutex::new(Vec::new()),
                resyncs: Mutex::new(VecDeque::new()),
                panics: Mutex::new(Vec::new()),
                calls: Mutex::new(Vec::new()),
            }
        }

        fn panic_once(&self, call: &'static str) {
            let mut panics = self.panics.lock().unwrap();
            if let Some(i) = panics.iter().position(|p| *p == call) {
                panics.remove(i);
                drop(panics);
                panic!("{call} blew up");
            }
        }

        fn record(&self, call: &str) {
            self.calls.lock().unwrap().push(call.to_string());
        }

        fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }
    }

    impl Mirror for Fake {
        async fn subscribe(&self, feed: Feed) -> Result<mpsc::Receiver<Event>, anyhow::Error> {
            self.record(&format!("subscribe:{feed:?}"));
            let next = self.receivers.lock().unwrap()[feed as usize].pop_front();
            Ok(next.unwrap_or_else(|| {
                let (tx, rx) = mpsc::channel(1);
                self.idle.lock().unwrap().push(tx);
                rx
            }))
        }

        async fn resync(&self) -> Result<Vec<String>, anyhow::Error> {
            self.record("resync");
            self.panic_once("resync");
            let next = self.resyncs.lock().unwrap().pop_front();
            next.unwrap_or(Ok(vec![])).map_err(anyhow::Error::msg)
        }

        async fn handle(&self, feed: Feed, ev: Event) -> Result<Applied, anyhow::Error> {
            self.record("event");
            self.panic_once("event");
            match feed {
                Feed::Associations => apply_association_event(&self.mgr, ev),
                Feed::Patterns => {
                    apply_pattern_event(&self.mgr, ev, |_| {
                        self.pattern_reads.fetch_add(1, Ordering::SeqCst);
                        async {
                            Err::<Option<PatternEntry>, _>(errors::DbError::SeaORMError(
                                "connection refused".into(),
                            ))
                        }
                    })
                    .await
                }
            }
        }

        async fn org_changed(&self, org: &str) {
            self.record(&format!("changed:{org}"));
        }
    }

    fn pattern(id: &str, regex: &str) -> PatternEntry {
        PatternEntry {
            id: id.to_string(),
            org: ORG.to_string(),
            name: id.to_string(),
            description: String::new(),
            created_by: String::new(),
            created_at: 0,
            updated_at: 0,
            pattern: regex.to_string(),
        }
    }

    fn association_put(stream: &str, pattern_id: &str) -> Event {
        let update = UpdateSettingsWrapper {
            add: vec![PatternAssociation {
                field: "msg".to_string(),
                pattern_id: pattern_id.to_string(),
                policy: "Redact".to_string(),
                apply_at: "AtSearch".to_string(),
                ..Default::default()
            }],
            remove: vec![],
        };
        Event::Put(infra::db::EventData {
            key: format!("{RE_PATTERN_ASSOCIATIONS_PREFIX}{ORG}/logs/{stream}"),
            value: Some(association_event_payload(&update).unwrap().into()),
            start_dt: None,
        })
    }

    fn pattern_put(id: &str) -> Event {
        Event::Put(infra::db::EventData {
            key: format!("{RE_PATTERN_PREFIX}{id}"),
            value: None,
            start_dt: None,
        })
    }

    async fn run_for(fake: &Fake, secs: u64) {
        let watch = run_watcher(fake, RESYNC_INTERVAL);
        let ran = tokio::time::timeout(Duration::from_secs(secs), watch).await;
        assert!(ran.is_err(), "the watcher must never return");
    }

    const SUBSCRIBED: [&str; 2] = ["subscribe:Patterns", "subscribe:Associations"];

    #[tokio::test(start_paused = true)]
    async fn a_non_compiling_association_event_does_not_stop_the_watcher() {
        let (tx, rx) = mpsc::channel(8);
        let fake = Fake::new(vec![], vec![rx]);
        fake.mgr.insert_pattern(pattern("bad", "("));
        fake.mgr.insert_pattern(pattern("good", r"SECRET\d+"));
        tx.send(association_put("s1", "bad")).await.unwrap();
        tx.send(association_put("s2", "good")).await.unwrap();

        run_for(&fake, 30).await;

        // The failed build still stored its lists, so its org changed too.
        let changed = format!("changed:{ORG}");
        let mut expected = SUBSCRIBED.to_vec();
        expected.extend([
            "resync",
            "event",
            changed.as_str(),
            "event",
            changed.as_str(),
        ]);
        assert_eq!(fake.calls(), expected);
        let s2 = fake.mgr.get_associations(ORG, StreamType::Logs, "s2");
        assert_eq!(s2.len(), 1);
        assert_eq!(s2[0].pattern_id, "good");
        assert!(
            fake.mgr
                .search_protection(ORG, StreamType::Logs, "s1")
                .is_err()
        );
        drop(tx);
    }

    #[tokio::test(start_paused = true)]
    async fn a_closed_channel_subscribes_that_feed_again_and_then_resyncs() {
        let (closed_tx, closed_rx) = mpsc::channel(1);
        drop(closed_tx);
        let fake = Fake::new(vec![], vec![closed_rx]);

        run_for(&fake, 30).await;

        let mut expected = SUBSCRIBED.to_vec();
        expected.extend(["resync", "subscribe:Associations", "resync"]);
        assert_eq!(fake.calls(), expected);
    }

    #[tokio::test(start_paused = true)]
    async fn an_unreadable_pattern_owes_a_resync_until_one_succeeds() {
        let (tx, rx) = mpsc::channel(8);
        let fake = Fake::new(vec![rx], vec![]);
        fake.resyncs.lock().unwrap().extend([
            Ok(vec![]),
            Err("meta store down".to_string()),
            Ok(vec![]),
        ]);
        tx.send(pattern_put("p1")).await.unwrap();

        run_for(&fake, 120).await;

        assert_eq!(
            fake.pattern_reads.load(Ordering::SeqCst),
            1 + DB_READ_RETRY_DELAYS.len()
        );
        // The failed resync is retried, and the success clears the debt: no further resync.
        let mut expected = SUBSCRIBED.to_vec();
        expected.extend(["resync", "event", "resync", "resync"]);
        assert_eq!(fake.calls(), expected);
        drop(tx);
    }

    #[tokio::test(start_paused = true)]
    async fn the_periodic_resync_runs_and_invalidates_the_orgs_it_changed() {
        let fake = Fake::new(vec![], vec![]);
        fake.resyncs
            .lock()
            .unwrap()
            .extend([Ok(vec![]), Ok(vec![ORG.to_string()])]);

        run_for(&fake, 2 * RESYNC_INTERVAL.as_secs() + 100).await;

        let changed = format!("changed:{ORG}");
        let mut expected = SUBSCRIBED.to_vec();
        expected.extend(["resync", "resync", changed.as_str(), "resync"]);
        assert_eq!(fake.calls(), expected);
    }

    #[tokio::test(start_paused = true)]
    async fn both_feeds_share_one_resync_per_tick() {
        let (pattern_tx, pattern_rx) = mpsc::channel(8);
        let (association_tx, association_rx) = mpsc::channel(8);
        let fake = Fake::new(vec![pattern_rx], vec![association_rx]);
        fake.mgr.insert_pattern(pattern("good", r"SECRET\d+"));
        pattern_tx.send(Event::Empty).await.unwrap();
        association_tx
            .send(association_put("s1", "good"))
            .await
            .unwrap();

        run_for(&fake, 2 * RESYNC_INTERVAL.as_secs() + 100).await;

        let calls = fake.calls();
        let count = |call: &str| calls.iter().filter(|c| c.as_str() == call).count();
        assert_eq!(count("event"), 2);
        // One at subscription and one per interval, whichever feed delivered the events.
        assert_eq!(count("resync"), 3);
        assert_eq!(count(SUBSCRIBED[0]), 1);
        assert_eq!(count(SUBSCRIBED[1]), 1);
        drop((pattern_tx, association_tx));
    }

    #[tokio::test(start_paused = true)]
    async fn a_resync_that_panics_is_retried_with_backoff() {
        let fake = Fake::new(vec![], vec![]);
        fake.panics.lock().unwrap().push("resync");

        run_for(&fake, 30).await;

        let mut expected = SUBSCRIBED.to_vec();
        expected.extend(["resync", "resync"]);
        assert_eq!(fake.calls(), expected);
    }

    #[tokio::test(start_paused = true)]
    async fn an_event_whose_handler_panics_is_skipped_and_a_resync_follows() {
        let (tx, rx) = mpsc::channel(8);
        let fake = Fake::new(vec![], vec![rx]);
        fake.mgr.insert_pattern(pattern("good", r"SECRET\d+"));
        fake.panics.lock().unwrap().push("event");
        tx.send(association_put("s1", "good")).await.unwrap();
        tx.send(association_put("s2", "good")).await.unwrap();

        run_for(&fake, 30).await;

        let changed = format!("changed:{ORG}");
        let mut expected = SUBSCRIBED.to_vec();
        expected.extend(["resync", "event", "resync", "event", changed.as_str()]);
        assert_eq!(fake.calls(), expected);
        assert!(
            fake.mgr
                .get_associations(ORG, StreamType::Logs, "s1")
                .is_empty()
        );
        assert_eq!(
            fake.mgr.get_associations(ORG, StreamType::Logs, "s2").len(),
            1
        );
        drop(tx);
    }

    #[test]
    fn the_resync_interval_carries_a_jitter_of_at_most_a_tenth() {
        for _ in 0..32 {
            let interval = resync_interval();
            assert!(interval >= RESYNC_INTERVAL);
            assert!(interval < RESYNC_INTERVAL + RESYNC_INTERVAL / 10);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_pattern_read_that_recovers_within_the_retries_applies_the_pattern() {
        let mgr = PatternManager::empty();
        let reads = AtomicUsize::new(0);
        let applied = apply_pattern_event(&mgr, pattern_put("p1"), |id| {
            let attempt = reads.fetch_add(1, Ordering::SeqCst);
            async move {
                if attempt < DB_READ_RETRY_DELAYS.len() {
                    Err(errors::DbError::SeaORMError("connection refused".into()))
                } else {
                    Ok(Some(pattern(&id, r"\d+")))
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(applied, Applied::Org(ORG.to_string()));
        assert!(mgr.check_pattern_exists("p1"));
    }

    #[test]
    fn test_re_pattern_prefix_value() {
        assert_eq!(RE_PATTERN_PREFIX, "/re_patterns/");
    }

    #[test]
    fn test_re_pattern_associations_prefix_value() {
        assert_eq!(RE_PATTERN_ASSOCIATIONS_PREFIX, "/re_pattern_associations/");
    }

    #[test]
    fn test_prefixes_are_distinct() {
        assert_ne!(RE_PATTERN_PREFIX, RE_PATTERN_ASSOCIATIONS_PREFIX);
    }

    fn association(policy: &str, apply_at: &str) -> PatternAssociation {
        PatternAssociation {
            field: "message".to_string(),
            pattern_name: "card".to_string(),
            description: String::new(),
            pattern: "[0-9]{16}".to_string(),
            pattern_id: "p1".to_string(),
            policy: policy.to_string(),
            apply_at: apply_at.to_string(),
        }
    }

    #[test]
    fn a_replicated_undecodable_policy_is_degraded_before_it_reaches_the_manager() {
        let mut add = vec![association("SomeFuturePolicy", "AtIngestion")];
        degrade_unsupported_policies("org", "logs", StreamType::Logs, &mut add);
        assert_eq!(add[0].policy, "Detect");
        assert_ne!(add[0].policy, "Redact");
    }

    #[test]
    fn a_replicated_supported_policy_is_passed_through_untouched() {
        for policy in ["DropField", "Redact", "Hash", "Detect"] {
            let mut add = vec![association(policy, "Both")];
            degrade_unsupported_policies("org", "logs", StreamType::Logs, &mut add);
            assert_eq!(add[0].policy, policy);
            assert_eq!(add[0].apply_at, "Both");
        }
    }

    #[test]
    fn a_replicated_undecodable_apply_at_falls_back_to_ingestion() {
        let mut add = vec![association("Redact", "SomeFutureTime")];
        degrade_unsupported_policies("org", "logs", StreamType::Logs, &mut add);
        assert_eq!(add[0].apply_at, "AtIngestion");
        assert_eq!(add[0].policy, "Redact");
    }
}

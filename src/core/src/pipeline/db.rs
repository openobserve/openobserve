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
    collections::{HashMap, HashSet},
    future::Future,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};

use config::{
    DEFAULT_ORG,
    cluster::LOCAL_NODE,
    meta::{
        pipeline::{Pipeline, PipelineDependencyItem, PipelineKind, components::NodeData},
        self_reporting::error::{ErrorData, ErrorSource, PipelineError as PipelineErrorReport},
        stream::StreamParams,
    },
};
use dashmap::DashMap;
use infra::{
    coordinator::pipelines::PIPELINES_WATCH_PREFIX,
    db::Event,
    pipeline as infra_pipeline,
    pipeline::{self as db_pipeline, PipelineRef, UnreadablePipeline},
};
use tokio::sync::mpsc;

use crate::{
    cache::STREAM_EXECUTABLE_PIPELINES,
    common::infra::config::{PIPELINE_STREAM_MAPPING, SCHEDULED_PIPELINES},
    pipeline::batch_execution::ExecutablePipeline,
};

const BROKEN_PIPELINE_LOG_INTERVAL: Duration = Duration::from_secs(60);

/// Enabled realtime pipelines this node could not compile, by pipeline id.
static BROKEN_REALTIME_PIPELINES: LazyLock<tokio::sync::RwLock<HashMap<String, BrokenPipeline>>> =
    LazyLock::new(Default::default);
static BROKEN_PIPELINE_LAST_LOG: LazyLock<Mutex<HashMap<StreamParams, Instant>>> =
    LazyLock::new(Default::default);
/// Every pipeline of every kind, so ownership checks and one org's list need no database read.
static PIPELINE_REFS: LazyLock<RefCache> = LazyLock::new(Default::default);

#[derive(Debug, thiserror::Error)]
pub enum PipelineError {
    // internal
    #[error("InfraError# {0}")]
    InfraError(infra::errors::Error),
    // not found
    #[error("Pipeline with ID {0} not found.")]
    NotFound(String),
    // conflict
    #[error("Pipeline with ID {0} modified by someone else. Please refresh.")]
    Modified(String),
    #[error("Pipeline with ID {0} is running. Please retry after the run ends.")]
    RunInProgress(String),
    // bad request
    #[error("A realtime pipeline with same source stream already exists")]
    StreamInUse,
    #[error("Invalid pipeline {0}")]
    InvalidPipeline(String),
    #[error("Invalid DerivedStream config: {0}")]
    InvalidDerivedStream(String),
    #[error("Reset only applied to scheduled pipelines")]
    PipelineDoesNotApply,
    #[error("Error deleting previous DerivedStream: {0}")]
    DeleteDerivedStream(String),
    // the caller's write check refused, and already holds the response to send
    #[error("Refused before the write")]
    Refused(crate::authz::Refusal),
}

impl From<infra::errors::Error> for PipelineError {
    fn from(value: infra::errors::Error) -> Self {
        match value {
            infra::errors::Error::DbError(infra::errors::DbError::KeyNotExists(key)) => {
                PipelineError::NotFound(key)
            }
            err => PipelineError::InfraError(err),
        }
    }
}

struct BrokenPipeline {
    name: String,
    stream: StreamParams,
    error: String,
}

/// Pipelines by org, then by id, plus the org of each id: a delete event names only the id.
/// Writes to one id serialize on its `org_of` entry; `orgs` is only ever locked inside it.
#[derive(Debug, Default)]
struct RefCache {
    orgs: DashMap<String, HashMap<String, CachedRef>>,
    org_of: DashMap<String, String>,
}

impl RefCache {
    /// Replaces the contents with `refs`; an id dropped here that a writer just added comes back
    /// through that writer's event, which the watcher applies after the load.
    fn load(&self, refs: Vec<PipelineRef>) {
        let loaded: HashSet<&str> = refs.iter().map(|pipeline| pipeline.id.as_str()).collect();
        let stale: Vec<String> = self
            .org_of
            .iter()
            .filter(|owner| !loaded.contains(owner.key().as_str()))
            .map(|owner| owner.key().clone())
            .collect();
        for pipeline_id in stale {
            self.remove(&pipeline_id);
        }
        for pipeline in refs {
            self.upsert(pipeline);
        }
    }

    fn upsert(&self, pipeline: PipelineRef) {
        let PipelineRef {
            id,
            org,
            name,
            enabled,
            kind,
        } = pipeline;
        let mut owner = self.org_of.entry(id.clone()).or_insert_with(|| org.clone());
        if *owner != org {
            self.drop_from_org(&owner, &id);
            *owner = org.clone();
        }
        self.orgs.entry(org).or_default().insert(
            id,
            CachedRef {
                name,
                enabled,
                kind,
            },
        );
        drop(owner);
    }

    fn remove(&self, pipeline_id: &str) {
        self.org_of.remove_if(pipeline_id, |_, org_id| {
            self.drop_from_org(org_id, pipeline_id);
            true
        });
    }

    /// Drops an org left with no pipelines under its shard lock, so no concurrent insert is lost.
    fn drop_from_org(&self, org_id: &str, pipeline_id: &str) {
        self.orgs.remove_if_mut(org_id, |_, org| {
            org.remove(pipeline_id);
            org.is_empty()
        });
    }

    /// Applies what a put event's read of the primary found.
    fn apply_put(&self, pipeline_id: &str, read: infra::errors::Result<Option<PipelineRef>>) {
        match read {
            Ok(Some(pipeline)) => self.upsert(pipeline),
            Ok(None) => self.remove(pipeline_id),
            // Kept: a real delete arrives as its own event, and the next put re-reads the row.
            Err(e) => log::warn!("[Pipeline::watch] {pipeline_id} kept as cached: {e}"),
        }
    }

    fn org_of(&self, pipeline_id: &str) -> Option<String> {
        self.org_of.get(pipeline_id).map(|org_id| org_id.clone())
    }

    fn list(&self, org_id: &str) -> Vec<PipelineRef> {
        let Some(org) = self.orgs.get(org_id) else {
            return vec![];
        };
        org.iter()
            .map(|(id, cached)| PipelineRef {
                id: id.clone(),
                org: org_id.to_string(),
                name: cached.name.clone(),
                enabled: cached.enabled,
                kind: cached.kind.clone(),
            })
            .collect()
    }
}

#[derive(Debug)]
struct CachedRef {
    name: String,
    enabled: bool,
    kind: PipelineKind,
}

/// Stores a new pipeline to database.
///
/// Pipeline validation should be handled by the caller.
pub async fn set(pipeline: &Pipeline) -> Result<(), PipelineError> {
    infra_pipeline::put(pipeline).await.map_err(write_error)?;
    // Before the event: its re-read of the primary must land last, in case a delete raced.
    PIPELINE_REFS.upsert(PipelineRef::from(pipeline));
    update_cache(PipelineTableEvent::Add(pipeline)).await;

    Ok(())
}

/// Inserts a new pipeline only: a racing call that created the same id first wins, and this one
/// fails as modified.
pub async fn create(pipeline: &Pipeline) -> Result<(), PipelineError> {
    if !infra_pipeline::create(pipeline)
        .await
        .map_err(write_error)?
    {
        return Err(PipelineError::Modified(pipeline.id.clone()));
    }
    PIPELINE_REFS.upsert(PipelineRef::from(pipeline));
    update_cache(PipelineTableEvent::Add(pipeline)).await;
    Ok(())
}

/// Updates a pipeline entry with the sane values.
///
/// Pipeline validation should be handled by the caller.
pub async fn update(
    pipeline: &Pipeline,
    prev_source_stream: Option<StreamParams>,
) -> Result<(), PipelineError> {
    if prev_source_stream.is_some() {
        // remove first since source stream changed
        update_cache(PipelineTableEvent::Remove(&pipeline.id)).await;
    }

    infra_pipeline::put(pipeline).await.map_err(write_error)?;
    PIPELINE_REFS.upsert(PipelineRef::from(pipeline));
    update_cache(PipelineTableEvent::Add(pipeline)).await;

    Ok(())
}

/// [`update`] only while the stored row still has `expected_version`, so a concurrent edit is
/// refused instead of overwritten.
pub async fn update_checked(
    pipeline: &Pipeline,
    prev_source_stream: Option<StreamParams>,
    expected_version: i32,
) -> Result<(), PipelineError> {
    if !infra_pipeline::update_if_version(pipeline, expected_version)
        .await
        .map_err(write_error)?
    {
        return Err(PipelineError::Modified(pipeline.id.clone()));
    }
    if prev_source_stream.is_some() {
        update_cache(PipelineTableEvent::Remove(&pipeline.id)).await;
    }
    PIPELINE_REFS.upsert(PipelineRef::from(pipeline));
    update_cache(PipelineTableEvent::Add(pipeline)).await;
    Ok(())
}

/// Returns all streams with existing pipelines.
pub async fn list_streams_with_pipeline(org: &str) -> Result<Vec<StreamParams>, PipelineError> {
    Ok(db_pipeline::list_streams_with_pipeline(org).await?)
}

/// Retrieve cached ExecutablePipelines for a stream. User pipelines come first,
/// followed by evaluation pipelines.
///
/// Used for pipeline execution.
pub async fn get_executable_pipelines(stream_params: &StreamParams) -> Vec<ExecutablePipeline> {
    let mut pipelines: Vec<ExecutablePipeline> = STREAM_EXECUTABLE_PIPELINES
        .read()
        .await
        .get(stream_params)
        .cloned()
        .unwrap_or_default();
    if pipelines.len() > 1 {
        pipelines.sort_by_key(|p| p.kind != PipelineKind::User);
    }
    pipelines
}

/// Reports, at most once a minute per stream, each enabled pipeline the stream is ingested without.
pub async fn report_broken_realtime_pipelines(stream_params: &StreamParams) {
    let on_stream: Vec<ErrorData> = {
        let broken = BROKEN_REALTIME_PIPELINES.read().await;
        if broken.is_empty() {
            return;
        }
        broken
            .iter()
            .filter(|(_, broken)| broken.stream == *stream_params)
            .map(|(id, broken)| broken_pipeline_error(id, broken))
            .collect()
    };
    if on_stream.is_empty() {
        return;
    }
    let due = {
        let mut last_log = BROKEN_PIPELINE_LAST_LOG
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        broken_pipeline_log_due(&mut last_log, stream_params, Instant::now())
    };
    if !due {
        return;
    }
    for error_data in on_stream {
        if let ErrorSource::Pipeline(report) = &error_data.error_source {
            log::error!(
                "[Pipeline] stream {}/{}/{}: {} ({})",
                stream_params.org_id,
                stream_params.stream_type,
                stream_params.stream_name,
                report.error.as_deref().unwrap_or_default(),
                report.pipeline_id,
            );
        }
        usage_reporting::publish_error(error_data).await;
    }
}

/// Returns all realtime pipelines for the given stream. User pipelines first.
pub async fn get_by_stream(stream_params: &StreamParams) -> Vec<Pipeline> {
    db_pipeline::get_by_stream(stream_params)
        .await
        .unwrap_or_default()
}

/// Returns the pipeline by id.
///
/// Used to get the pipeline associated with the ID when scheduled job is ran.
pub async fn get_by_id(pipeline_id: &str) -> Result<Pipeline, PipelineError> {
    Ok(db_pipeline::get_by_id(pipeline_id).await?)
}

/// The org owning a pipeline. A miss asks the primary but never fills the cache, so a stale read
/// cannot bring back a deleted pipeline.
pub async fn get_org_by_id(pipeline_id: &str) -> Option<String> {
    if let Some(org) = PIPELINE_REFS.org_of(pipeline_id) {
        return Some(org);
    }
    match db_pipeline::get_ref_primary(pipeline_id).await {
        Ok(found) => found.map(|pipeline| pipeline.org),
        Err(e) => {
            log::error!("[Pipeline] error reading the org of pipeline {pipeline_id}: {e}");
            None
        }
    }
}

/// One org's pipelines of every kind, enabled or not, in no particular order, from memory.
pub fn list_refs_by_org(org_id: &str) -> Vec<PipelineRef> {
    PIPELINE_REFS.list(org_id)
}

/// Loads every pipeline's [`PipelineRef`], then applies pipeline events on this node.
/// Subscribes before the load, so a write during the load is applied after it, not lost.
pub async fn cache_refs_and_watch() -> Result<(), anyhow::Error> {
    let events = infra::db::get_coordinator()
        .await
        .watch(PIPELINES_WATCH_PREFIX)
        .await?;
    let refs = db_pipeline::list_refs_primary().await?;
    log::info!("[Pipeline] cached {} pipeline refs", refs.len());
    PIPELINE_REFS.load(refs);
    tokio::task::spawn(watch(events));
    Ok(())
}

/// Returns the cached scheduled pipeline by id, or fetches from DB if not cached.
pub async fn get_scheduled_pipeline_from_cache(pipeline_id: &str) -> Option<Pipeline> {
    SCHEDULED_PIPELINES.read().await.get(pipeline_id).cloned()
}

/// Adds or updates a scheduled pipeline in the cache.
pub async fn cache_scheduled_pipeline(pipeline: &Pipeline) {
    if matches!(
        pipeline.source,
        config::meta::pipeline::components::PipelineSource::Scheduled(_)
    ) {
        SCHEDULED_PIPELINES
            .write()
            .await
            .insert(pipeline.id.clone(), pipeline.clone());
    }
}

/// Removes a scheduled pipeline from the cache.
#[cfg(test)]
pub async fn remove_scheduled_pipeline_from_cache(pipeline_id: &str) {
    SCHEDULED_PIPELINES.write().await.remove(pipeline_id);
}

/// Returns the number of scheduled pipelines in the cache.
pub async fn get_scheduled_pipelines_cache_size() -> usize {
    SCHEDULED_PIPELINES.read().await.len()
}

/// Returns cache statistics for monitoring.
pub async fn get_cache_stats() -> (usize, usize) {
    let realtime_count = STREAM_EXECUTABLE_PIPELINES.read().await.len();
    let scheduled_count = SCHEDULED_PIPELINES.read().await.len();
    (realtime_count, scheduled_count)
}

/// Clears the scheduled pipelines cache. Used for maintenance.
pub async fn clear_scheduled_pipelines_cache() {
    SCHEDULED_PIPELINES.write().await.clear();
    log::info!("[Pipeline] Scheduled pipelines cache cleared");
}

/// Finds the pipelines with the same source
///
/// Used to validate if a duplicate pipeline exists.
pub async fn get_with_same_source_stream(
    pipeline: &Pipeline,
) -> Result<Vec<Pipeline>, PipelineError> {
    Ok(db_pipeline::get_with_same_source_stream(pipeline).await?)
}

/// Lists all pipelines across all orgs.
pub async fn list() -> Result<Vec<Pipeline>, PipelineError> {
    Ok(db_pipeline::list().await?)
}

/// Lists all pipelines for a given organization.
pub async fn list_by_org(org: &str) -> Result<Vec<Pipeline>, PipelineError> {
    Ok(db_pipeline::list_by_org(org).await?)
}

/// Deletes a pipeline by ID.
pub async fn delete(pipeline_id: &str) -> Result<(), PipelineError> {
    // remove from cache first
    update_cache(PipelineTableEvent::Remove(pipeline_id)).await;

    infra_pipeline::delete(pipeline_id).await?;
    PIPELINE_REFS.remove(pipeline_id);

    Ok(())
}

/// Deletes every pipeline row of an org and returns the deleted ids, evicted on every node.
pub async fn delete_by_org(org_id: &str) -> Result<Vec<String>, PipelineError> {
    let deleted = infra_pipeline::delete_by_org(org_id).await?;
    evict_deleted(&deleted, runs_pipelines(), |pipeline_id| async move {
        update_cache(PipelineTableEvent::Remove(&pipeline_id)).await;
    })
    .await;
    Ok(deleted)
}

/// Preloads the enabled pipelines this node executes; the refs load in [`cache_refs_and_watch`].
pub async fn cache<W, WFut>(wait_for_mmdb: W) -> Result<(), anyhow::Error>
where
    W: FnOnce() -> WFut,
    WFut: Future<Output = ()>,
{
    if !runs_pipelines() {
        return Ok(());
    }
    let db_pipeline::DecodedPipelines {
        pipelines,
        unreadable,
    } = db_pipeline::list_decoded().await?;
    if pipelines
        .iter()
        .any(|pl| pl.enabled && pl.num_of_func() > 0)
        && !config::get_config().common.mmdb_disable_download
    {
        log::info!("[PIPELINE:CACHE] waiting mmdb data to be available");
        wait_for_mmdb().await;
        log::info!("[PIPELINE:CACHE] done waiting");
    }
    let mut pipeline_stream_mapping_cache = PIPELINE_STREAM_MAPPING.write().await;
    let mut stream_exec_pl = STREAM_EXECUTABLE_PIPELINES.write().await;
    let mut scheduled_pipelines_cache = SCHEDULED_PIPELINES.write().await;
    // clear the cache first in case of a refresh
    pipeline_stream_mapping_cache.clear();
    stream_exec_pl.clear();
    scheduled_pipelines_cache.clear();
    BROKEN_REALTIME_PIPELINES.write().await.clear();
    for row in &unreadable {
        record_unreadable_pipeline(row).await;
    }

    for pipeline in pipelines.into_iter() {
        if pipeline.enabled {
            match &pipeline.source {
                config::meta::pipeline::components::PipelineSource::Realtime(stream_params) => {
                    match compile_realtime_pipeline(&pipeline, stream_params).await {
                        Err(e) => {
                            log::error!(
                                "[Pipeline] error initializing ExecutablePipeline from pipeline {}/{}. {}. Not cached",
                                pipeline.org,
                                pipeline.id,
                                e
                            )
                        }
                        Ok(exec_pl) => {
                            pipeline_stream_mapping_cache
                                .insert(pipeline.id.clone(), stream_params.clone());
                            stream_exec_pl
                                .entry(stream_params.clone())
                                .or_default()
                                .push(exec_pl);
                        }
                    };
                }
                config::meta::pipeline::components::PipelineSource::Scheduled(_) => {
                    scheduled_pipelines_cache.insert(pipeline.id.clone(), pipeline);
                }
            }
        }
    }

    log::info!(
        "[Pipeline] Cached realtime pipelines: {}, scheduled pipelines: {}",
        stream_exec_pl.len(),
        scheduled_pipelines_cache.len()
    );
    Ok(())
}

/// Compiles a realtime pipeline and records the outcome for ingestion and the list API.
async fn compile_realtime_pipeline(
    pipeline: &Pipeline,
    stream_params: &StreamParams,
) -> anyhow::Result<ExecutablePipeline> {
    let compiled = ExecutablePipeline::new(pipeline).await;
    let mut broken = BROKEN_REALTIME_PIPELINES.write().await;
    // A broken entry is reported on the source stream, so never on another org's.
    if !stream_params.org_id.is_empty() && stream_params.org_id.as_str() != pipeline.org {
        broken.remove(&pipeline.id);
        return compiled;
    }
    match &compiled {
        Ok(_) => {
            broken.remove(&pipeline.id);
        }
        Err(e) => {
            broken.insert(
                pipeline.id.clone(),
                BrokenPipeline {
                    name: pipeline.name.clone(),
                    stream: stream_params.clone(),
                    error: e.to_string(),
                },
            );
        }
    }
    compiled
}

/// Marks an enabled realtime pipeline this version cannot read as broken, like a compile failure.
async fn record_unreadable_pipeline(row: &UnreadablePipeline) {
    let mut broken = BROKEN_REALTIME_PIPELINES.write().await;
    match &row.realtime_stream {
        Some(stream)
            if row.enabled && (stream.org_id.is_empty() || stream.org_id.as_str() == row.org) =>
        {
            broken.insert(
                row.id.clone(),
                BrokenPipeline {
                    name: row.name.clone(),
                    stream: stream.clone(),
                    error: format!("this version cannot read it: {}", row.error),
                },
            );
        }
        _ => {
            broken.remove(&row.id);
        }
    }
}

/// Drops a pipeline the watch could not read from every cache, as `cache` would on a restart.
async fn forget_unreadable_pipeline(row: &UnreadablePipeline) {
    remove_realtime_pipeline_cache(&row.id).await;
    SCHEDULED_PIPELINES.write().await.remove(&row.id);
    record_unreadable_pipeline(row).await;
}

/// The pipeline table's only unique key besides the id is one enabled user realtime pipeline per
/// source, so a concurrent writer that passed the in-use check fails like the check would.
fn write_error(e: infra::errors::Error) -> PipelineError {
    match e {
        infra::errors::Error::DbError(infra::errors::DbError::UniqueViolation) => {
            PipelineError::StreamInUse
        }
        e => e.into(),
    }
}

fn broken_pipeline_error(pipeline_id: &str, broken: &BrokenPipeline) -> ErrorData {
    ErrorData {
        _timestamp: chrono::Utc::now().timestamp_micros(),
        stream_params: broken.stream.clone(),
        error_source: ErrorSource::Pipeline(PipelineErrorReport {
            pipeline_id: pipeline_id.to_string(),
            pipeline_name: broken.name.clone(),
            error: Some(format!(
                "Records are ingested without this pipeline: it failed to load: {}",
                broken.error
            )),
            node_errors: HashMap::new(),
        }),
    }
}

fn broken_pipeline_log_due(
    last_log: &mut HashMap<StreamParams, Instant>,
    stream_params: &StreamParams,
    now: Instant,
) -> bool {
    match last_log.get(stream_params) {
        Some(last) if now.duration_since(*last) < BROKEN_PIPELINE_LOG_INTERVAL => false,
        _ => {
            last_log.insert(stream_params.clone(), now);
            true
        }
    }
}

/// Update STREAM_PIPELINES cache for realtime pipelines
async fn update_cache(event: PipelineTableEvent<'_>) {
    match event {
        PipelineTableEvent::Remove(pipeline_id) => {
            if let Err(e) = infra::coordinator::pipelines::emit_delete_event(pipeline_id).await {
                log::error!("[Pipeline] error triggering event to remove pipeline from cache: {e}");
            }

            #[cfg(feature = "enterprise")]
            if o2_enterprise::enterprise::common::config::get_config()
                .super_cluster
                .enabled
            {
                let key = format!("{PIPELINES_WATCH_PREFIX}{pipeline_id}");
                if let Err(e) =
                    o2_enterprise::enterprise::super_cluster::queue::pipelines_delete(&key).await
                {
                    log::error!(
                        "[Pipeline] error triggering super cluster event to remove pipeline from cache: {e}"
                    );
                }
            }
        }
        PipelineTableEvent::Add(pipeline) => {
            if let Err(e) = infra::coordinator::pipelines::emit_put_event(&pipeline.id).await {
                log::error!("[Pipeline] error triggering event to add pipeline to cache: {e}");
            }

            // super cluster
            #[cfg(feature = "enterprise")]
            if o2_enterprise::enterprise::common::config::get_config()
                .super_cluster
                .enabled
            {
                let key = format!("{PIPELINES_WATCH_PREFIX}{}", pipeline.id);
                match config::utils::json::to_vec(pipeline) {
                    Err(e) => {
                        log::error!(
                            "[Pipeline] error serializing pipeline for super_cluster event: {e}"
                        );
                    }
                    Ok(value_vec) => {
                        if let Err(e) =
                            o2_enterprise::enterprise::super_cluster::queue::pipelines_put(
                                &key,
                                value_vec.into(),
                            )
                            .await
                        {
                            log::error!(
                                "[Pipeline] error triggering super cluster event to add pipeline to cache: {e}"
                            );
                        }
                    }
                };
            }
        }
    }
}

/// Inserts or replaces a realtime pipeline's `ExecutablePipeline` in the stream caches.
///
/// A coordinator Put event fires for updates as well as creates, so any previously cached
/// copy of the same pipeline id must be dropped first — including one cached under a
/// different source stream if the pipeline was re-pointed. Otherwise every save of an
/// enabled pipeline would stack another copy and records would be processed once per save.
async fn upsert_realtime_pipeline_cache(
    pipeline_id: &str,
    stream_params: &StreamParams,
    exec_pl: ExecutablePipeline,
) {
    let mut pipeline_stream_mapping_cache = PIPELINE_STREAM_MAPPING.write().await;
    let mut stream_exec_pl = STREAM_EXECUTABLE_PIPELINES.write().await;
    if let Some(prev_stream) =
        pipeline_stream_mapping_cache.insert(pipeline_id.to_string(), stream_params.clone())
        && prev_stream != *stream_params
        && let Some(vec) = stream_exec_pl.get_mut(&prev_stream)
    {
        vec.retain(|pl| pl.id != pipeline_id);
        if vec.is_empty() {
            stream_exec_pl.remove(&prev_stream);
        }
    }
    let vec = stream_exec_pl.entry(stream_params.clone()).or_default();
    vec.retain(|pl| pl.id != pipeline_id);
    vec.push(exec_pl);
}

/// Removes a realtime pipeline's `ExecutablePipeline` from the stream caches.
///
/// Used when a pipeline is disabled or deleted. Returns true if the pipeline was cached.
async fn remove_realtime_pipeline_cache(pipeline_id: &str) -> bool {
    let mut pipeline_stream_mapping_cache = PIPELINE_STREAM_MAPPING.write().await;
    let mut stream_exec_pl = STREAM_EXECUTABLE_PIPELINES.write().await;
    let Some(removed_stream) = pipeline_stream_mapping_cache.remove(pipeline_id) else {
        return false;
    };
    if let Some(vec) = stream_exec_pl.get_mut(&removed_stream) {
        vec.retain(|pl| pl.id != pipeline_id);
        if vec.is_empty() {
            stream_exec_pl.remove(&removed_stream);
        }
    }
    true
}

/// Whether this node executes pipelines, so it caches their compiled form, not only their refs.
fn runs_pipelines() -> bool {
    LOCAL_NODE.is_ingester() || LOCAL_NODE.is_querier() || LOCAL_NODE.is_scheduler()
}

/// One subscription serves both caches: the SQLite coordinator keeps one watcher per prefix.
async fn watch(mut events: Arc<mpsc::Receiver<Event>>) {
    let Some(events) = Arc::get_mut(&mut events) else {
        log::error!("[Pipeline::watch] event receiver is shared");
        return;
    };
    log::info!("[Pipeline::watch] started");
    while let Some(event) = events.recv().await {
        apply_event(event).await;
    }
    log::error!("[Pipeline::watch] event channel closed");
}

async fn apply_event(event: Event) {
    let (Event::Put(ev) | Event::Delete(ev)) = &event else {
        return;
    };
    let Some(pipeline_id) = ev.key.strip_prefix(PIPELINES_WATCH_PREFIX) else {
        log::warn!("[Pipeline::watch] malformed key: {}", ev.key);
        return;
    };
    if matches!(event, Event::Delete(_)) {
        forget_deleted(pipeline_id, runs_pipelines()).await;
        return;
    }
    // A put can arrive after the delete that followed it, so the primary decides.
    let read = db_pipeline::get_ref_primary(pipeline_id).await;
    PIPELINE_REFS.apply_put(pipeline_id, read);
    if runs_pipelines() {
        cache_executable_pipeline(pipeline_id).await;
    }
}

/// Recompiles or drops one pipeline's executable caches after its put event.
async fn cache_executable_pipeline(pipeline_id: &str) {
    let pipeline = match db_pipeline::get_decoded_by_id(pipeline_id).await {
        Ok(Ok(pipeline)) => pipeline,
        Ok(Err(row)) => {
            forget_unreadable_pipeline(&row).await;
            return;
        }
        Err(e) => {
            log::error!("[Pipeline::watch] error getting pipeline {pipeline_id} from db: {e}");
            return;
        }
    };
    match &pipeline.source {
        config::meta::pipeline::components::PipelineSource::Realtime(stream_params) => {
            if pipeline.enabled {
                match compile_realtime_pipeline(&pipeline, stream_params).await {
                    Err(e) => {
                        log::error!(
                            "[Pipeline::watch] {}/{}/{}: Error initializing pipeline into ExecutablePipeline when updating cache: {}",
                            pipeline.org,
                            pipeline.name,
                            pipeline.id,
                            e
                        );
                    }
                    Ok(exec_pl) => {
                        upsert_realtime_pipeline_cache(pipeline_id, stream_params, exec_pl).await;
                        log::info!(
                            "[Pipeline::watch]: realtime pipeline {} added to cache.",
                            pipeline.id
                        );
                    }
                };
            } else {
                BROKEN_REALTIME_PIPELINES.write().await.remove(pipeline_id);
                if remove_realtime_pipeline_cache(pipeline_id).await {
                    log::info!(
                        "[Pipeline]: realtime pipeline {pipeline_id} disabled and removed from cache."
                    );
                }
            }
        }
        config::meta::pipeline::components::PipelineSource::Scheduled(_) => {
            BROKEN_REALTIME_PIPELINES.write().await.remove(pipeline_id);
            let mut scheduled_pipelines_cache = SCHEDULED_PIPELINES.write().await;
            if pipeline.enabled {
                scheduled_pipelines_cache.insert(pipeline_id.to_string(), pipeline);
                log::info!("[Pipeline::watch]: scheduled pipeline {pipeline_id} added to cache.");
            } else {
                // remove pipeline from cache if the update is to disable
                if scheduled_pipelines_cache.remove(pipeline_id).is_some() {
                    log::info!(
                        "[Pipeline]: scheduled pipeline {pipeline_id} disabled and removed from cache."
                    );
                }
            }
        }
    }
}

/// Drops a deleted pipeline from this node's caches; an id it never cached changes nothing.
async fn forget_deleted(pipeline_id: &str, executes: bool) {
    PIPELINE_REFS.remove(pipeline_id);
    if executes {
        uncache_executable_pipeline(pipeline_id).await;
    }
}

/// Evicts each id here before broadcasting it, so this node never waits for its own event.
async fn evict_deleted<B, BFut>(pipeline_ids: &[String], executes: bool, broadcast: B)
where
    B: Fn(String) -> BFut,
    BFut: Future<Output = ()>,
{
    for pipeline_id in pipeline_ids {
        forget_deleted(pipeline_id, executes).await;
        broadcast(pipeline_id.clone()).await;
    }
}

/// Drops one pipeline from the executable caches after its delete event.
async fn uncache_executable_pipeline(pipeline_id: &str) {
    BROKEN_REALTIME_PIPELINES.write().await.remove(pipeline_id);
    if remove_realtime_pipeline_cache(pipeline_id).await {
        log::info!("[Pipeline]: realtime pipeline {pipeline_id} deleted and removed from cache.");
    }
    // Also remove from scheduled pipelines cache
    if SCHEDULED_PIPELINES
        .write()
        .await
        .remove(pipeline_id)
        .is_some()
    {
        log::info!("[Pipeline]: scheduled pipeline {pipeline_id} deleted and removed from cache.");
    }
}

/// Pipelines whose functions read enrichment table `table_org/table_name`, in every org it serves.
pub async fn enrichment_table_readers(
    table_org: &str,
    table_name: &str,
) -> Result<Vec<PipelineDependencyItem>, infra::errors::Error> {
    let pipelines = if table_org == DEFAULT_ORG {
        db_pipeline::list().await?
    } else {
        db_pipeline::list_by_org(table_org).await?
    };
    Ok(pipelines_reading_table(&pipelines, (table_org, table_name)))
}

/// Recompiles cached pipelines reading the table. [weak: a failed DB read keeps the old compile]
pub async fn recompile_enrichment_table_readers(table_org: String, table_name: String) {
    let table = (table_org.as_str(), table_name.as_str());
    for pipeline_id in cached_enrichment_table_readers(table).await {
        let pipeline = match db_pipeline::get_decoded_by_id(&pipeline_id).await {
            Ok(Ok(pipeline)) => pipeline,
            Ok(Err(row)) => {
                forget_unreadable_pipeline(&row).await;
                continue;
            }
            Err(e) => {
                log::error!(
                    "[Pipeline] error getting pipeline {pipeline_id} to recompile after enrichment table {table_org}/{table_name} changed: {e}"
                );
                continue;
            }
        };
        if let config::meta::pipeline::components::PipelineSource::Realtime(stream_params) =
            &pipeline.source
            && pipeline.enabled
            && let Some(error) =
                recompile_cached_realtime_pipeline(&pipeline, stream_params, table).await
        {
            usage_reporting::publish_error(error).await;
        }
    }
}

/// The pipelines whose function nodes read `table`. [no-fail]
fn pipelines_reading_table(
    pipelines: &[Pipeline],
    table: (&str, &str),
) -> Vec<PipelineDependencyItem> {
    pipelines
        .iter()
        .filter(|pl| {
            pl.nodes.iter().any(|node| match &node.data {
                NodeData::Function(func) => vrl_function_reads_table(&pl.org, &func.name, table),
                _ => false,
            })
        })
        .map(|pl| PipelineDependencyItem {
            id: pl.id.clone(),
            name: pl.name.clone(),
        })
        .collect()
}

/// Ids of cached realtime pipelines, in orgs that see the table, whose VRL reads it. [no-fail]
async fn cached_enrichment_table_readers((table_org, table_name): (&str, &str)) -> Vec<String> {
    let cached: Vec<(String, Vec<String>)> = STREAM_EXECUTABLE_PIPELINES
        .read()
        .await
        .values()
        .flatten()
        .map(|pl| {
            (
                pl.id.clone(),
                pl.function_names().map(String::from).collect(),
            )
        })
        .collect();
    let candidates: Vec<(String, String, Vec<String>)> = cached
        .into_iter()
        .filter_map(|(id, functions)| {
            let org = PIPELINE_REFS.org_of(&id)?;
            (org == table_org || table_org == DEFAULT_ORG).then_some((id, org, functions))
        })
        .collect();
    candidates
        .into_iter()
        .filter(|(_, org, functions)| {
            functions
                .iter()
                .any(|name| vrl_function_reads_table(org, name, (table_org, table_name)))
        })
        .map(|(id, ..)| id)
        .collect()
}

/// Whether org function `name` is VRL that compiles and reads `table`. [no-fail]
fn vrl_function_reads_table(org: &str, name: &str, table: (&str, &str)) -> bool {
    let Some(function) = transform::QUERY_FUNCTIONS.get(&format!("{org}/{name}")) else {
        return false;
    };
    !function.is_js()
        && transform::enrichment_tables_read(&function.function, org)
            .is_ok_and(|reads| reads.iter().any(|(o, n)| (o.as_str(), n.as_str()) == table))
}

/// Swaps in a fresh compile, or keeps the old one and returns the one error to publish. [no-fail]
async fn recompile_cached_realtime_pipeline(
    pipeline: &Pipeline,
    stream_params: &StreamParams,
    (table_org, table_name): (&str, &str),
) -> Option<ErrorData> {
    match ExecutablePipeline::new_unreported(pipeline).await {
        Ok(exec_pl) => {
            if replace_cached_realtime_pipeline(stream_params, exec_pl).await {
                BROKEN_REALTIME_PIPELINES.write().await.remove(&pipeline.id);
            }
            None
        }
        Err(e) => {
            log::error!(
                "[Pipeline] {}/{}: recompile after enrichment table {table_org}/{table_name} changed failed: {e}",
                pipeline.org,
                pipeline.id
            );
            Some(ErrorData {
                _timestamp: chrono::Utc::now().timestamp_micros(),
                stream_params: stream_params.clone(),
                error_source: ErrorSource::Pipeline(PipelineErrorReport {
                    pipeline_id: pipeline.id.clone(),
                    pipeline_name: pipeline.name.clone(),
                    error: Some(format!(
                        "Failed to recompile after enrichment table {table_org}/{table_name} changed; the previous version keeps running"
                    )),
                    node_errors: HashMap::new(),
                }),
            })
        }
    }
}

/// Replaces only the cached compile of the same version, never a deleted or newer one. [no-fail]
async fn replace_cached_realtime_pipeline(
    stream_params: &StreamParams,
    exec_pl: ExecutablePipeline,
) -> bool {
    let mapping = PIPELINE_STREAM_MAPPING.read().await;
    let mut stream_exec_pl = STREAM_EXECUTABLE_PIPELINES.write().await;
    if mapping.get(&exec_pl.id) != Some(stream_params) {
        return false;
    }
    let Some(cached) = stream_exec_pl
        .get_mut(stream_params)
        .and_then(|pls| pls.iter_mut().find(|pl| pl.id == exec_pl.id))
    else {
        return false;
    };
    if cached.version != exec_pl.version {
        return false;
    }
    *cached = exec_pl;
    true
}

#[derive(Debug)]
enum PipelineTableEvent<'a> {
    Add(&'a Pipeline),
    Remove(&'a str),
}

#[cfg(test)]
mod tests {
    use config::meta::{
        pipeline::components::{DerivedStream, Edge, Node, NodeData, PipelineSource},
        stream::{StreamParams, StreamType},
    };

    use super::*;

    fn realtime_pipeline(id: &str, source_stream: &StreamParams) -> Pipeline {
        let source = Node::new(
            "source".to_string(),
            NodeData::Stream(source_stream.clone()),
            0.0,
            0.0,
            "input".to_string(),
        );
        let dest = Node::new(
            "dest".to_string(),
            NodeData::Stream(StreamParams::new(
                &source_stream.org_id,
                "dest_stream",
                StreamType::Logs,
            )),
            100.0,
            0.0,
            "output".to_string(),
        );
        Pipeline {
            id: id.to_string(),
            version: 1,
            enabled: true,
            org: source_stream.org_id.to_string(),
            name: id.to_string(),
            description: String::new(),
            source: PipelineSource::Realtime(source_stream.clone()),
            nodes: vec![source, dest],
            edges: vec![Edge::new("source".to_string(), "dest".to_string())],
            kind: config::meta::pipeline::PipelineKind::User,
        }
    }

    async fn clear_realtime_cache_entries(pipeline_ids: &[&str], streams: &[&StreamParams]) {
        let mut mapping = PIPELINE_STREAM_MAPPING.write().await;
        let mut stream_exec_pl = STREAM_EXECUTABLE_PIPELINES.write().await;
        for id in pipeline_ids {
            mapping.remove(*id);
        }
        for stream in streams {
            stream_exec_pl.remove(*stream);
        }
    }

    // regression test for #13169: every save of an enabled realtime pipeline stacked
    // another ExecutablePipeline copy, multiplying ingester CPU and destination writes
    #[tokio::test]
    async fn test_upsert_realtime_pipeline_cache_replaces_on_update() {
        let stream = StreamParams::new("upsert_org_1", "upsert_stream_1", StreamType::Logs);
        let pipeline = realtime_pipeline("upsert_pl_1", &stream);

        for _ in 0..3 {
            let exec_pl = ExecutablePipeline::new(&pipeline).await.unwrap();
            upsert_realtime_pipeline_cache(&pipeline.id, &stream, exec_pl).await;
        }

        let cached = get_executable_pipelines(&stream).await;
        assert_eq!(cached.len(), 1);
        assert_eq!(cached[0].id, pipeline.id);

        clear_realtime_cache_entries(&[&pipeline.id], &[&stream]).await;
    }

    #[tokio::test]
    async fn test_upsert_realtime_pipeline_cache_keeps_other_pipelines() {
        let stream = StreamParams::new("upsert_org_2", "upsert_stream_2", StreamType::Logs);
        let pipeline_a = realtime_pipeline("upsert_pl_2a", &stream);
        let pipeline_b = realtime_pipeline("upsert_pl_2b", &stream);

        let exec_a = ExecutablePipeline::new(&pipeline_a).await.unwrap();
        upsert_realtime_pipeline_cache(&pipeline_a.id, &stream, exec_a).await;
        let exec_b = ExecutablePipeline::new(&pipeline_b).await.unwrap();
        upsert_realtime_pipeline_cache(&pipeline_b.id, &stream, exec_b).await;

        // both pipelines coexist on the same stream
        assert_eq!(get_executable_pipelines(&stream).await.len(), 2);

        // updating one must not drop or duplicate the other
        let exec_a = ExecutablePipeline::new(&pipeline_a).await.unwrap();
        upsert_realtime_pipeline_cache(&pipeline_a.id, &stream, exec_a).await;
        let cached = get_executable_pipelines(&stream).await;
        assert_eq!(cached.len(), 2);
        assert!(cached.iter().any(|pl| pl.id == pipeline_a.id));
        assert!(cached.iter().any(|pl| pl.id == pipeline_b.id));

        clear_realtime_cache_entries(&[&pipeline_a.id, &pipeline_b.id], &[&stream]).await;
    }

    #[tokio::test]
    async fn test_remove_realtime_pipeline_cache() {
        let stream = StreamParams::new("upsert_org_4", "upsert_stream_4", StreamType::Logs);
        let pipeline_a = realtime_pipeline("upsert_pl_4a", &stream);
        let pipeline_b = realtime_pipeline("upsert_pl_4b", &stream);

        let exec_a = ExecutablePipeline::new(&pipeline_a).await.unwrap();
        upsert_realtime_pipeline_cache(&pipeline_a.id, &stream, exec_a).await;
        let exec_b = ExecutablePipeline::new(&pipeline_b).await.unwrap();
        upsert_realtime_pipeline_cache(&pipeline_b.id, &stream, exec_b).await;

        // removing one keeps the other
        assert!(remove_realtime_pipeline_cache(&pipeline_a.id).await);
        let cached = get_executable_pipelines(&stream).await;
        assert_eq!(cached.len(), 1);
        assert_eq!(cached[0].id, pipeline_b.id);

        // removing the last one drops the stream key entirely
        assert!(remove_realtime_pipeline_cache(&pipeline_b.id).await);
        assert!(
            !STREAM_EXECUTABLE_PIPELINES
                .read()
                .await
                .contains_key(&stream)
        );

        // removing an uncached pipeline is a no-op
        assert!(!remove_realtime_pipeline_cache(&pipeline_a.id).await);
    }

    #[tokio::test]
    async fn test_upsert_realtime_pipeline_cache_moves_on_source_stream_change() {
        let old_stream = StreamParams::new("upsert_org_3", "upsert_stream_3a", StreamType::Logs);
        let new_stream = StreamParams::new("upsert_org_3", "upsert_stream_3b", StreamType::Logs);
        let pipeline = realtime_pipeline("upsert_pl_3", &old_stream);

        let exec_pl = ExecutablePipeline::new(&pipeline).await.unwrap();
        upsert_realtime_pipeline_cache(&pipeline.id, &old_stream, exec_pl).await;
        let exec_pl = ExecutablePipeline::new(&pipeline).await.unwrap();
        upsert_realtime_pipeline_cache(&pipeline.id, &new_stream, exec_pl).await;

        assert!(get_executable_pipelines(&old_stream).await.is_empty());
        let cached = get_executable_pipelines(&new_stream).await;
        assert_eq!(cached.len(), 1);
        assert_eq!(cached[0].id, pipeline.id);

        clear_realtime_cache_entries(&[&pipeline.id], &[&old_stream, &new_stream]).await;
    }

    #[tokio::test]
    async fn test_scheduled_pipeline_cache_operations() {
        let test_id = "test_pipeline_cache_ops_456";

        // Create a test scheduled pipeline
        let pipeline = Pipeline {
            id: test_id.to_string(),
            version: 1,
            enabled: true,
            org: "test_org".to_string(),
            name: "test_pipeline".to_string(),
            description: "Test pipeline".to_string(),
            source: PipelineSource::Scheduled(DerivedStream::default()),
            nodes: vec![],
            edges: vec![],
            kind: config::meta::pipeline::PipelineKind::User,
        };

        // Cache the pipeline
        cache_scheduled_pipeline(&pipeline).await;

        // Retrieve from cache
        let cached_pipeline = get_scheduled_pipeline_from_cache(test_id).await;
        assert!(cached_pipeline.is_some());
        assert_eq!(cached_pipeline.unwrap().id, test_id);

        // Remove from cache
        remove_scheduled_pipeline_from_cache(test_id).await;

        // Verify it's not in cache anymore
        let cached_pipeline = get_scheduled_pipeline_from_cache(test_id).await;
        assert!(cached_pipeline.is_none());
    }

    #[tokio::test]
    async fn test_cache_only_scheduled_pipelines() {
        let realtime_id = "realtime_pipeline_789";
        let scheduled_id = "scheduled_pipeline_789";

        // Create a realtime pipeline
        let realtime_pipeline = Pipeline {
            id: realtime_id.to_string(),
            version: 1,
            enabled: true,
            org: "test_org".to_string(),
            name: "realtime_pipeline".to_string(),
            description: "Realtime pipeline".to_string(),
            source: PipelineSource::Realtime(StreamParams::new(
                "test_org",
                "test_stream",
                StreamType::Logs,
            )),
            nodes: vec![],
            edges: vec![],
            kind: config::meta::pipeline::PipelineKind::User,
        };

        // Try to cache the realtime pipeline (should be ignored)
        cache_scheduled_pipeline(&realtime_pipeline).await;

        // Verify realtime pipeline was not cached
        let cached_realtime = get_scheduled_pipeline_from_cache(realtime_id).await;
        assert!(cached_realtime.is_none());

        // Create a scheduled pipeline
        let scheduled_pipeline = Pipeline {
            id: scheduled_id.to_string(),
            version: 1,
            enabled: true,
            org: "test_org".to_string(),
            name: "scheduled_pipeline".to_string(),
            description: "Scheduled pipeline".to_string(),
            source: PipelineSource::Scheduled(DerivedStream::default()),
            nodes: vec![],
            edges: vec![],
            kind: config::meta::pipeline::PipelineKind::User,
        };

        // Cache the scheduled pipeline
        cache_scheduled_pipeline(&scheduled_pipeline).await;

        // Verify only the scheduled pipeline is cached
        let cached = get_scheduled_pipeline_from_cache(scheduled_id).await;
        assert!(cached.is_some());

        // Clean up
        remove_scheduled_pipeline_from_cache(scheduled_id).await;
    }

    #[test]
    fn test_key_not_exists_maps_to_not_found() {
        let err = PipelineError::from(infra::errors::Error::DbError(
            infra::errors::DbError::KeyNotExists("0".to_string()),
        ));

        assert!(matches!(err, PipelineError::NotFound(id) if id == "0"));
    }

    fn function_pipeline(id: &str, source_stream: &StreamParams, function: &str) -> Pipeline {
        let mut pipeline = realtime_pipeline(id, source_stream);
        pipeline.nodes.push(Node::new(
            "func".to_string(),
            NodeData::Function(config::meta::pipeline::components::FunctionParams {
                name: function.to_string(),
                after_flatten: false,
                num_args: 0,
                raw_fn: None,
            }),
            50.0,
            0.0,
            "default".to_string(),
        ));
        pipeline.edges = vec![
            Edge::new("source".to_string(), "func".to_string()),
            Edge::new("func".to_string(), "dest".to_string()),
        ];
        pipeline
    }

    fn put_vrl_function(org: &str, name: &str, source: &str) {
        transform::QUERY_FUNCTIONS.insert(
            format!("{org}/{name}"),
            config::meta::function::Transform {
                function: source.to_string(),
                name: name.to_string(),
                params: "row".to_string(),
                num_args: 1,
                trans_type: Some(0),
                streams: None,
            },
        );
    }

    #[tokio::test]
    async fn a_pipeline_using_a_denied_vrl_function_is_reported_broken_until_it_compiles() {
        let stream = StreamParams::new("broken_org_1", "broken_stream_1", StreamType::Logs);
        put_vrl_function("broken_org_1", "tag_host", ".node = get_hostname!()\n.");
        let pipeline = function_pipeline("broken_pl_1", &stream, "tag_host");

        assert!(compile_realtime_pipeline(&pipeline, &stream).await.is_err());
        let errors = broken_on_node("broken_org_1").await;
        let error = errors
            .get("broken_pl_1")
            .expect("broken pipeline is not reported");
        assert!(error.contains("get_hostname"), "{error}");
        assert!(broken_on_node("other_org").await.is_empty());
        assert!(
            crate::ingestion::get_stream_executable_pipelines(&stream)
                .await
                .is_empty()
        );

        put_vrl_function("broken_org_1", "tag_host", ".node = \"n1\"\n.");
        assert!(compile_realtime_pipeline(&pipeline, &stream).await.is_ok());
        assert!(broken_on_node("broken_org_1").await.is_empty());
        transform::QUERY_FUNCTIONS.remove("broken_org_1/tag_host");
    }

    #[tokio::test]
    async fn ingestion_into_a_stream_whose_pipeline_failed_to_load_still_succeeds() {
        infra::db::create_table().await.unwrap();
        let stream = StreamParams::new("broken_org_2", "broken_stream_2", StreamType::Logs);
        put_vrl_function("broken_org_2", "tag_host", ".node = get_hostname!()\n.");
        let pipeline = function_pipeline("broken_pl_2", &stream, "tag_host");
        assert!(compile_realtime_pipeline(&pipeline, &stream).await.is_err());

        let resp = crate::logs::ingest::ingest(
            0,
            &stream.org_id,
            &stream.stream_name,
            ingestion_common::IngestionRequest::JSON(bytes::Bytes::from(format!(
                r#"[{{"_timestamp": {}, "message": "hello"}}]"#,
                chrono::Utc::now().timestamp_micros()
            ))),
            ingestion_common::IngestUser::from_user_email("root@example.com".to_string()),
            None,
            false,
        )
        .await
        .unwrap();
        assert_eq!(resp.code, 200, "{resp:?}");
        assert_eq!(resp.status[0].status.successful, 1, "{resp:?}");
        assert!(
            broken_on_node("broken_org_2")
                .await
                .contains_key("broken_pl_2")
        );
        assert!(
            BROKEN_PIPELINE_LAST_LOG
                .lock()
                .unwrap()
                .contains_key(&stream),
            "the ingestion batch did not report the pipeline it bypassed"
        );

        BROKEN_REALTIME_PIPELINES
            .write()
            .await
            .remove("broken_pl_2");
        transform::QUERY_FUNCTIONS.remove("broken_org_2/tag_host");
    }

    fn unreadable(id: &str, org: &str, stream: Option<&StreamParams>) -> UnreadablePipeline {
        UnreadablePipeline {
            id: id.to_string(),
            org: org.to_string(),
            name: format!("{id}_name"),
            enabled: true,
            realtime_stream: stream.cloned(),
            error: "unknown variant `future_op`".to_string(),
        }
    }

    #[tokio::test]
    async fn an_unreadable_enabled_realtime_pipeline_is_marked_broken() {
        let stream = StreamParams::new("unreadable_org", "unreadable_stream", StreamType::Logs);
        record_unreadable_pipeline(&unreadable("unread_pl_1", "unreadable_org", Some(&stream)))
            .await;
        let broken = broken_on_node("unreadable_org").await;
        let error = broken.get("unread_pl_1").expect("marked broken");
        assert!(error.contains("future_op"), "{error}");

        let mut disabled = unreadable("unread_pl_1", "unreadable_org", Some(&stream));
        disabled.enabled = false;
        record_unreadable_pipeline(&disabled).await;
        assert!(
            !broken_on_node("unreadable_org")
                .await
                .contains_key("unread_pl_1")
        );

        record_unreadable_pipeline(&unreadable("unread_pl_2", "unreadable_org", None)).await;
        let other_org = StreamParams::new("someone_else", "s", StreamType::Logs);
        record_unreadable_pipeline(&unreadable(
            "unread_pl_3",
            "unreadable_org",
            Some(&other_org),
        ))
        .await;
        assert!(broken_on_node("unreadable_org").await.is_empty());
        assert!(broken_on_node("someone_else").await.is_empty());
    }

    #[tokio::test]
    async fn the_watch_drops_a_pipeline_it_cannot_read_from_the_caches() {
        let stream = StreamParams::new("unread_watch_org", "unread_watch_s", StreamType::Logs);
        let pipeline = realtime_pipeline("unread_watch_pl", &stream);
        let exec_pl = ExecutablePipeline::new(&pipeline).await.unwrap();
        upsert_realtime_pipeline_cache(&pipeline.id, &stream, exec_pl).await;

        forget_unreadable_pipeline(&unreadable(
            "unread_watch_pl",
            "unread_watch_org",
            Some(&stream),
        ))
        .await;

        assert!(get_executable_pipelines(&stream).await.is_empty());
        assert!(
            !PIPELINE_STREAM_MAPPING
                .read()
                .await
                .contains_key("unread_watch_pl")
        );
        assert!(
            broken_on_node("unread_watch_org")
                .await
                .contains_key("unread_watch_pl")
        );
        BROKEN_REALTIME_PIPELINES
            .write()
            .await
            .remove("unread_watch_pl");
    }

    async fn broken_on_node(org: &str) -> HashMap<String, String> {
        BROKEN_REALTIME_PIPELINES
            .read()
            .await
            .iter()
            .filter(|(_, broken)| broken.stream.org_id == org)
            .map(|(id, broken)| (id.clone(), broken.error.clone()))
            .collect()
    }

    #[test]
    fn a_broken_pipeline_is_reported_to_the_pipeline_error_stream() {
        let stream = StreamParams::new("err_org", "err_stream", StreamType::Logs);
        let broken = BrokenPipeline {
            name: "mask_pii".to_string(),
            stream: stream.clone(),
            error: "unknown function get_hostname".to_string(),
        };
        let data = broken_pipeline_error("pl_7", &broken);
        assert_eq!(data.stream_params, stream);
        let ErrorSource::Pipeline(report) = data.error_source else {
            panic!("not reported as a pipeline error");
        };
        assert_eq!(report.pipeline_id, "pl_7");
        assert_eq!(report.pipeline_name, "mask_pii");
        let error = report.error.unwrap_or_default();
        assert!(error.contains("get_hostname"), "{error}");
        assert!(error.contains("ingested without"), "{error}");
    }

    #[test]
    fn a_broken_pipeline_is_logged_at_most_once_a_minute_per_stream() {
        let stream_a = StreamParams::new("log_org", "stream_a", StreamType::Logs);
        let stream_b = StreamParams::new("log_org", "stream_b", StreamType::Logs);
        let mut last_log = HashMap::new();
        let start = Instant::now();
        assert!(broken_pipeline_log_due(&mut last_log, &stream_a, start));
        assert!(!broken_pipeline_log_due(
            &mut last_log,
            &stream_a,
            start + Duration::from_secs(59)
        ));
        assert!(broken_pipeline_log_due(&mut last_log, &stream_b, start));
        assert!(broken_pipeline_log_due(
            &mut last_log,
            &stream_a,
            start + BROKEN_PIPELINE_LOG_INTERVAL
        ));
    }

    #[tokio::test]
    async fn a_pipeline_with_a_node_in_another_org_does_not_compile() {
        let foreign = StreamParams::new("exec_org_b", "exec_stream", StreamType::Logs);
        let mut pipeline = realtime_pipeline("exec_cross_org", &foreign);
        pipeline.org = "exec_org_a".to_string();
        assert!(ExecutablePipeline::new(&pipeline).await.is_err());
        assert!(
            compile_realtime_pipeline(&pipeline, &foreign)
                .await
                .is_err()
        );
        assert!(
            broken_on_node("exec_org_b").await.is_empty(),
            "a cross-org pipeline must not be reported on the other org's stream"
        );

        let own = StreamParams::new("exec_org_c", "exec_stream", StreamType::Logs);
        let mut pipeline = realtime_pipeline("exec_foreign_dest", &own);
        pipeline.nodes[1].data =
            NodeData::Stream(StreamParams::new("exec_org_d", "dest", StreamType::Logs));
        assert!(compile_realtime_pipeline(&pipeline, &own).await.is_err());
        assert!(
            broken_on_node("exec_org_c")
                .await
                .contains_key("exec_foreign_dest"),
            "a foreign destination is still reported on the pipeline's own source stream"
        );

        let legacy = StreamParams::new("", "exec_stream", StreamType::Logs);
        let mut pipeline = realtime_pipeline("exec_legacy", &legacy);
        pipeline.org = "exec_org_a".to_string();
        assert!(ExecutablePipeline::new(&pipeline).await.is_ok());
    }

    fn put_enrichment_table(org: &str, name: &str) -> String {
        let key = format!("{org}/enrichment_tables/{name}");
        transform::enrichment::ENRICHMENT_TABLES.insert(
            key.clone(),
            transform::enrichment::StreamTable {
                org_id: org.to_string(),
                stream_name: name.to_string(),
                data: Arc::new(vec![]),
            },
        );
        key
    }

    /// Caches compiled realtime pipelines of `org`, each running the named function.
    async fn cache_function_pipelines(
        org: &str,
        stream: &StreamParams,
        pipelines: &[(&str, &str)],
    ) {
        for (id, function) in pipelines {
            let pipeline = function_pipeline(id, stream, function);
            let exec_pl = compile_realtime_pipeline(&pipeline, stream).await.unwrap();
            upsert_realtime_pipeline_cache(id, stream, exec_pl).await;
            PIPELINE_REFS.upsert(PipelineRef {
                org: org.to_string(),
                ..PipelineRef::from(&pipeline)
            });
        }
    }

    async fn cached_ids(stream: &StreamParams) -> Vec<String> {
        let mut ids: Vec<String> = get_executable_pipelines(stream)
            .await
            .into_iter()
            .map(|pl| pl.id)
            .collect();
        ids.sort();
        ids
    }

    async fn forget_function_pipelines(
        org: &str,
        stream: &StreamParams,
        ids: &[&str],
        functions: &[&str],
    ) {
        for name in functions {
            transform::QUERY_FUNCTIONS.remove(&format!("{org}/{name}"));
        }
        for id in ids {
            PIPELINE_REFS.remove(id);
        }
        let mut broken = BROKEN_REALTIME_PIPELINES.write().await;
        for id in ids {
            broken.remove(*id);
        }
        drop(broken);
        clear_realtime_cache_entries(ids, &[stream]).await;
    }

    async fn readers(org: &str, table: &str) -> Vec<String> {
        cached_enrichment_table_readers((org, table)).await
    }

    #[tokio::test]
    async fn a_put_swaps_in_the_readers_recompile_and_a_failed_one_keeps_the_old_with_one_error() {
        let org = "et_put_org";
        let stream = StreamParams::new(org, "et_put_stream", StreamType::Logs);
        let table_key = put_enrichment_table(org, "et_geo");
        put_vrl_function(
            org,
            "enrich",
            ".geo = get_enrichment_table_record!(\"et_geo\", {\"ip\": .ip})\n.",
        );
        put_vrl_function(org, "plain", ".a = 1\n.");
        cache_function_pipelines(
            org,
            &stream,
            &[("et_reader", "enrich"), ("et_other", "plain")],
        )
        .await;
        let reader = function_pipeline("et_reader", &stream, "enrich");
        let table = (org, "et_geo");

        assert_eq!(readers(org, "et_geo").await, vec!["et_reader".to_string()]);
        assert!(readers(org, "et_ip").await.is_empty());
        assert!(
            recompile_cached_realtime_pipeline(&reader, &stream, table)
                .await
                .is_none()
        );
        assert_eq!(cached_ids(&stream).await, vec!["et_other", "et_reader"]);

        // a removed table selects nothing, so a Delete recompiles nothing
        transform::enrichment::ENRICHMENT_TABLES.remove(&table_key);
        assert!(readers(org, "et_geo").await.is_empty());

        // a failed recompile keeps the cached compile and yields exactly one fixed-shape error
        let error = recompile_cached_realtime_pipeline(&reader, &stream, table)
            .await
            .expect("a failed recompile is reported");
        assert_eq!(cached_ids(&stream).await, vec!["et_other", "et_reader"]);
        assert_eq!(error.stream_params, stream);
        let ErrorSource::Pipeline(report) = error.error_source else {
            panic!("not a pipeline error");
        };
        assert_eq!(report.pipeline_id, "et_reader");
        assert_eq!(
            report.error.as_deref(),
            Some(
                "Failed to recompile after enrichment table et_put_org/et_geo changed; the previous version keeps running"
            )
        );
        assert!(report.node_errors.is_empty());

        forget_function_pipelines(
            org,
            &stream,
            &["et_reader", "et_other"],
            &["enrich", "plain"],
        )
        .await;
    }

    #[tokio::test]
    async fn a_pipeline_whose_function_no_longer_compiles_is_never_selected() {
        let org = "et_sel_org";
        let stream = StreamParams::new(org, "et_sel_stream", StreamType::Logs);
        let table_key = put_enrichment_table(org, "et_geo");
        put_vrl_function(org, "tag", ".a = 1\n.");
        cache_function_pipelines(org, &stream, &[("et_sel", "tag")]).await;
        // the function no longer compiles, for a reason unrelated to any table
        put_vrl_function(org, "tag", ".node = get_hostname!()\n.");

        assert!(readers(org, "et_geo").await.is_empty());

        transform::enrichment::ENRICHMENT_TABLES.remove(&table_key);
        forget_function_pipelines(org, &stream, &["et_sel"], &["tag"]).await;
    }

    #[tokio::test]
    async fn delete_readers_follow_the_table_each_org_resolves_including_a_shadowing_one() {
        let (org_a, org_b) = ("et_shadow_org_a", "et_shadow_org_b");
        let source = ".s = get_enrichment_table_record!(\"et_shadowed\", {\"k\": .k})\n.";
        let keys = [
            put_enrichment_table(org_a, "et_shadowed"),
            put_enrichment_table(config::DEFAULT_ORG, "et_shadowed"),
        ];
        put_vrl_function(org_a, "lookup", source);
        put_vrl_function(org_b, "lookup", source);
        put_vrl_function(org_b, "plain", ".a = 1\n.");
        let stream_a = StreamParams::new(org_a, "s", StreamType::Logs);
        let stream_b = StreamParams::new(org_b, "s", StreamType::Logs);
        let pipelines = [
            function_pipeline("et_shadow_a", &stream_a, "lookup"),
            function_pipeline("et_shadow_b", &stream_b, "lookup"),
            function_pipeline("et_shadow_plain", &stream_b, "plain"),
        ];
        let ids = |table: (&str, &str)| -> Vec<String> {
            pipelines_reading_table(&pipelines, table)
                .into_iter()
                .map(|pl| pl.id)
                .collect()
        };

        // org A's own table shadows the default one for org A's pipeline
        assert_eq!(ids((org_a, "et_shadowed")), vec!["et_shadow_a"]);
        // the default table is read by every org without its own table of that name
        assert_eq!(
            ids((config::DEFAULT_ORG, "et_shadowed")),
            vec!["et_shadow_b"]
        );
        assert!(ids((org_b, "et_shadowed")).is_empty());

        for key in keys {
            transform::enrichment::ENRICHMENT_TABLES.remove(&key);
        }
        for (org, name) in [(org_a, "lookup"), (org_b, "lookup"), (org_b, "plain")] {
            transform::QUERY_FUNCTIONS.remove(&format!("{org}/{name}"));
        }
    }

    fn pipeline_ref(org: &str, id: &str, name: &str, enabled: bool) -> PipelineRef {
        PipelineRef {
            id: id.to_string(),
            org: org.to_string(),
            name: name.to_string(),
            enabled,
            kind: PipelineKind::User,
        }
    }

    fn cache_of(refs: Vec<PipelineRef>) -> RefCache {
        let cache = RefCache::default();
        cache.load(refs);
        cache
    }

    fn sorted(mut refs: Vec<PipelineRef>) -> Vec<PipelineRef> {
        refs.sort_by(|a, b| a.id.cmp(&b.id));
        refs
    }

    #[test]
    fn list_returns_only_the_orgs_pipelines_of_every_kind() {
        let mut evaluation = pipeline_ref("a", "2", "Eval", false);
        evaluation.kind = PipelineKind::Evaluation;
        let cache = cache_of(vec![
            pipeline_ref("a", "1", "One", true),
            evaluation.clone(),
            pipeline_ref("b", "3", "Three", true),
        ]);
        assert_eq!(
            sorted(cache.list("a")),
            [pipeline_ref("a", "1", "One", true), evaluation]
        );
        assert_eq!(cache.org_of("3").as_deref(), Some("b"));
        assert!(cache.list("missing").is_empty());
        assert_eq!(cache.org_of("missing"), None);
    }

    #[test]
    fn upsert_replaces_the_fields_and_moves_a_pipeline_to_its_new_org() {
        let cache = cache_of(vec![pipeline_ref("a", "1", "Old", true)]);
        cache.upsert(pipeline_ref("a", "1", "New", false));
        assert_eq!(cache.list("a"), [pipeline_ref("a", "1", "New", false)]);
        cache.upsert(pipeline_ref("b", "1", "Moved", true));
        assert_eq!(cache.org_of("1").as_deref(), Some("b"));
        assert!(!cache.orgs.contains_key("a"));
        assert_eq!(cache.list("b"), [pipeline_ref("b", "1", "Moved", true)]);
    }

    #[test]
    fn remove_drops_the_pipeline_and_an_emptied_org() {
        let cache = cache_of(vec![
            pipeline_ref("a", "1", "One", true),
            pipeline_ref("b", "2", "Two", true),
        ]);
        cache.remove("1");
        cache.remove("missing");
        assert_eq!(cache.org_of("1"), None);
        assert!(!cache.orgs.contains_key("a"));
        assert_eq!(cache.list("b"), [pipeline_ref("b", "2", "Two", true)]);
    }

    /// Every id in `org_of` sits in its org's map and in no other, and no org map is empty.
    fn assert_indexes_agree(cache: &RefCache) {
        let orgs: Vec<(String, Vec<String>)> = cache
            .orgs
            .iter()
            .map(|org| (org.key().clone(), org.keys().cloned().collect()))
            .collect();
        let owners: Vec<(String, String)> = cache
            .org_of
            .iter()
            .map(|owner| (owner.key().clone(), owner.value().clone()))
            .collect();
        for (org_id, ids) in &orgs {
            assert!(!ids.is_empty(), "org {org_id} kept empty");
            for id in ids {
                assert!(
                    owners.contains(&(id.clone(), org_id.clone())),
                    "{id} in {org_id}"
                );
            }
        }
        let indexed = orgs.iter().map(|(_, ids)| ids.len()).sum::<usize>();
        assert_eq!(indexed, owners.len(), "{orgs:?} vs {owners:?}");
    }

    #[test]
    fn the_load_replaces_entries_written_before_it() {
        // A super-cluster eval-job consumer can write before the load; the row may be gone since.
        let cache = cache_of(vec![
            pipeline_ref("a", "gone", "Gone", true),
            pipeline_ref("a", "kept", "Old", true),
        ]);
        cache.load(vec![
            pipeline_ref("a", "kept", "New", false),
            pipeline_ref("b", "new", "New", true),
        ]);
        assert_eq!(cache.org_of("gone"), None);
        assert_eq!(cache.list("a"), [pipeline_ref("a", "kept", "New", false)]);
        assert_eq!(cache.list("b"), [pipeline_ref("b", "new", "New", true)]);
        assert_indexes_agree(&cache);
    }

    #[test]
    fn concurrent_upserts_moves_and_removes_of_one_pipeline_leave_the_indexes_agreeing() {
        let cache = RefCache::default();
        let barrier = std::sync::Barrier::new(4);
        for _ in 0..500 {
            std::thread::scope(|scope| {
                let (cache, barrier) = (&cache, &barrier);
                scope.spawn(move || {
                    barrier.wait();
                    cache.upsert(pipeline_ref("a", "1", "A", true));
                });
                scope.spawn(move || {
                    barrier.wait();
                    cache.remove("1");
                });
                scope.spawn(move || {
                    barrier.wait();
                    cache.upsert(pipeline_ref("b", "1", "B", true));
                });
                scope.spawn(move || {
                    barrier.wait();
                    cache.upsert(pipeline_ref("a", "2", "Other", true));
                });
            });
            assert_indexes_agree(&cache);
            // Dropping an emptied org "a" must never lose this concurrent insert.
            assert_eq!(cache.org_of("2").as_deref(), Some("a"));
            assert!(cache.list("a").iter().any(|p| p.id == "2"));
            cache.remove("2");
        }
    }

    #[test]
    fn a_put_event_applies_the_primary_row_its_absence_or_keeps_on_a_failed_read() {
        let cache = cache_of(vec![
            pipeline_ref("a", "1", "One", true),
            pipeline_ref("a", "2", "Two", true),
        ]);
        cache.apply_put("1", Ok(Some(pipeline_ref("a", "1", "Renamed", false))));
        cache.apply_put("new", Ok(Some(pipeline_ref("a", "new", "New", true))));
        cache.apply_put("2", Ok(None));
        cache.apply_put(
            "1",
            Err(infra::errors::Error::Message("read failed".to_string())),
        );
        assert_eq!(
            sorted(cache.list("a")),
            [
                pipeline_ref("a", "1", "Renamed", false),
                pipeline_ref("a", "new", "New", true)
            ]
        );
    }

    #[tokio::test]
    async fn ownership_and_an_orgs_list_are_answered_from_memory() {
        PIPELINE_REFS.upsert(pipeline_ref("memory-org", "memory-pl", "M", true));
        assert_eq!(
            get_org_by_id("memory-pl").await.as_deref(),
            Some("memory-org")
        );
        assert_eq!(
            list_refs_by_org("memory-org"),
            [pipeline_ref("memory-org", "memory-pl", "M", true)]
        );
        PIPELINE_REFS.remove("memory-pl");
    }

    #[tokio::test]
    async fn an_org_delete_evicts_each_deleted_id_here_and_broadcasts_every_one() {
        let org = "org_del_org";
        let stream = StreamParams::new(org, "org_del_stream", StreamType::Logs);
        let realtime = realtime_pipeline("org_del_rt", &stream);
        let exec_pl = ExecutablePipeline::new(&realtime).await.unwrap();
        upsert_realtime_pipeline_cache(&realtime.id, &stream, exec_pl).await;
        let mut scheduled = realtime.clone();
        scheduled.id = "org_del_sched".to_string();
        SCHEDULED_PIPELINES
            .write()
            .await
            .insert(scheduled.id.clone(), scheduled);
        PIPELINE_REFS.upsert(pipeline_ref(org, "org_del_rt", "R", true));
        PIPELINE_REFS.upsert(pipeline_ref(org, "org_del_kept", "K", true));
        let sent = Mutex::new(Vec::new());
        let sent_ref = &sent;
        let broadcast = move |id: String| async move { sent_ref.lock().unwrap().push(id) };
        // A stale node lacks org_del_sched's ref and never cached org_del_none; both still go out.
        let deleted = ["org_del_rt", "org_del_sched", "org_del_none"].map(String::from);

        evict_deleted(&deleted, true, broadcast).await;

        assert_eq!(*sent.lock().unwrap(), deleted);
        assert_eq!(get_org_by_id("org_del_rt").await, None);
        assert_eq!(
            list_refs_by_org(org),
            [pipeline_ref(org, "org_del_kept", "K", true)]
        );
        assert!(get_executable_pipelines(&stream).await.is_empty());
        assert!(
            !SCHEDULED_PIPELINES
                .read()
                .await
                .contains_key("org_del_sched")
        );
        PIPELINE_REFS.remove("org_del_kept");
    }

    #[tokio::test]
    async fn a_node_that_runs_no_pipelines_evicts_only_the_refs() {
        let mut pipeline = realtime_pipeline("org_del_router", &StreamParams::default());
        pipeline.org = "org_del_router_org".to_string();
        SCHEDULED_PIPELINES
            .write()
            .await
            .insert(pipeline.id.clone(), pipeline);
        PIPELINE_REFS.upsert(pipeline_ref(
            "org_del_router_org",
            "org_del_router",
            "R",
            true,
        ));

        evict_deleted(&["org_del_router".to_string()], false, |_| async {}).await;

        assert!(list_refs_by_org("org_del_router_org").is_empty());
        assert!(
            SCHEDULED_PIPELINES
                .write()
                .await
                .remove("org_del_router")
                .is_some()
        );
    }

    #[tokio::test]
    async fn a_recompile_never_resurrects_or_overwrites_a_newer_pipeline() {
        let org = "et_gone_org";
        let stream = StreamParams::new(org, "et_gone_stream", StreamType::Logs);
        put_vrl_function(org, "plain", ".a = 1\n.");
        cache_function_pipelines(org, &stream, &[("et_gone", "plain")]).await;
        let pipeline = function_pipeline("et_gone", &stream, "plain");

        // a newer version is cached while an older read is recompiled
        let mut newer = pipeline.clone();
        newer.version = 2;
        let exec_pl = compile_realtime_pipeline(&newer, &stream).await.unwrap();
        upsert_realtime_pipeline_cache("et_gone", &stream, exec_pl).await;
        recompile_cached_realtime_pipeline(&pipeline, &stream, (org, "t")).await;
        let versions: Vec<i32> = get_executable_pipelines(&stream)
            .await
            .iter()
            .map(|pl| pl.version)
            .collect();
        assert_eq!(versions, vec![2]);

        // deleted or disabled while its recompile was in flight
        remove_realtime_pipeline_cache("et_gone").await;
        recompile_cached_realtime_pipeline(&pipeline, &stream, (org, "t")).await;
        assert!(cached_ids(&stream).await.is_empty());

        forget_function_pipelines(org, &stream, &["et_gone"], &["plain"]).await;
    }

    #[tokio::test]
    async fn get_executable_pipelines_shares_compiled_state_without_deep_cloning() {
        let org = "shared_arc_org";
        let stream = StreamParams::new(org, "shared_arc_stream", StreamType::Logs);
        put_vrl_function(org, "tag_fn", ".tagged = true\n.");
        cache_function_pipelines(org, &stream, &[("shared_arc_pl", "tag_fn")]).await;

        let first = get_executable_pipelines(&stream).await;
        let second = get_executable_pipelines(&stream).await;
        assert_eq!(first.len(), 1);
        assert_eq!(second.len(), 1);
        assert!(first[0].shares_compiled_state_with(&second[0]));

        forget_function_pipelines(org, &stream, &["shared_arc_pl"], &["tag_fn"]).await;
    }
}

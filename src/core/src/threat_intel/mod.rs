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

//! Per-org threat-intel snapshots that ingest matches against (design 27).

pub mod retro;

use std::{
    collections::HashMap,
    sync::{
        Arc, LazyLock,
        atomic::{AtomicI64, Ordering},
    },
};

use config::{
    RwHashMap,
    meta::stream::SecuritySourceSetting,
    utils::{
        json::{Map, Value},
        time::now_micros,
    },
};
use infra::{
    db as infra_db,
    table::{kv_store, security_intel_feeds, security_intel_indicators},
};
use o2_enterprise::enterprise::security::{
    intel::{
        is_intel_list,
        lists::{list_indicator, timestamp_micros},
        matcher::{MatchSettings, Snapshot, SnapshotBuilder, Source, SourceKind, feed_indicator},
    },
    streams::is_security_source,
};

/// Every node watches this prefix; a put under it means the org's intel changed.
pub const CHANGE_PREFIX: &str = "/threat_intel_match/";
const SETTINGS_KEY: &str = "security_intel_match/settings";
const RECHECK_MICROS: i64 = 5 * 60 * 1_000_000;
const FEED_PAGE: u64 = 5_000;

static SNAPSHOTS: LazyLock<RwHashMap<String, Arc<OrgIntel>>> = LazyLock::new(Default::default);
/// Orgs with a build in flight; true when a change arrived during it, so it builds again.
static BUILDS: LazyLock<parking_lot::Mutex<HashMap<String, bool>>> =
    LazyLock::new(Default::default);
/// Times each org was forgotten; a build that started under an older count never installs.
static FORGOTTEN: LazyLock<parking_lot::Mutex<HashMap<String, u64>>> =
    LazyLock::new(Default::default);

/// One org's snapshot with the settings and inputs it was built from.
#[derive(Debug)]
pub struct OrgIntel {
    pub snapshot: Snapshot,
    pub settings: MatchSettings,
    signature: Signature,
    checked_at: AtomicI64,
    /// False for the stand-in a failed build leaves, which only keeps ingest from rebuilding.
    built: bool,
}

/// What a snapshot was built from; a node rebuilds when it moves.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct Signature {
    feeds: Vec<(String, String, bool, Option<i64>)>,
    lists: Vec<(String, usize, usize)>,
    settings: Option<MatchSettings>,
}

/// The node's snapshot for the org, if one is built.
pub fn current(org_id: &str) -> Option<Arc<OrgIntel>> {
    SNAPSHOTS.get(org_id).map(|entry| entry.value().clone())
}

/// The snapshot an interactive read may trust: built here when none was, or a list it read changed.
pub async fn fresh(org_id: &str) -> Result<Arc<OrgIntel>, anyhow::Error> {
    if let Some(intel) = current(org_id)
        && servable(&intel, &list_signature(org_id))
    {
        recheck_when_due(org_id, &intel);
        return Ok(intel);
    }
    let started = generation(org_id);
    let intel = Arc::new(build(org_id, max_indicators()).await?);
    install_from(org_id, started, intel.clone());
    Ok(intel)
}

/// Drops the node's snapshot of a deleted org, and whatever a build in flight would install.
pub fn forget(org_id: &str) {
    let mut forgotten = FORGOTTEN.lock();
    *forgotten.entry(org_id.to_string()).or_default() += 1;
    SNAPSHOTS.remove(org_id);
}

/// Whether ingest tags this stream's rows: a Security source on a Security-licensed node.
pub fn reads_stream(security: Option<&SecuritySourceSetting>) -> bool {
    is_security_source(security) && crate::security::security_licensed()
}

/// Whether ingest must take the JSON path for the org's Security sources.
pub fn holds_intel(org_id: &str) -> bool {
    match ready(org_id) {
        Some(intel) => !intel.snapshot.is_empty(),
        None => true,
    }
}

/// Tags one Security source's rows; the first batch of an org only starts its build.
pub fn tag_rows<'a>(org_id: &str, rows: impl Iterator<Item = &'a mut Map<String, Value>>) {
    let Some(intel) = ready(org_id) else {
        return;
    };
    if intel.snapshot.is_empty() {
        return;
    }
    let now = now_micros();
    let min = intel.settings.min_confidence;
    for row in rows {
        intel.snapshot.tag(row, min, now);
    }
}

/// Rebuilds the org's snapshot in the background, once at a time.
pub fn request_rebuild(org_id: &str) {
    {
        let mut builds = BUILDS.lock();
        if let Some(again) = builds.get_mut(org_id) {
            *again = true;
            return;
        }
        builds.insert(org_id.to_string(), false);
    }
    let org_id = org_id.to_string();
    tokio::spawn(async move {
        loop {
            rebuild(&org_id).await;
            let mut builds = BUILDS.lock();
            if builds.get(&org_id) == Some(&true) {
                builds.insert(org_id.clone(), false);
                continue;
            }
            builds.remove(&org_id);
            break;
        }
    });
}

/// Tells every node the org's intel changed.
pub async fn publish_change(org_id: &str) {
    let key = format!("{CHANGE_PREFIX}{org_id}");
    if let Err(e) = infra_db::get_coordinator()
        .await
        .put(&key, "".into(), true, None)
        .await
    {
        log::error!("[THREAT_INTEL] publishing a change of {org_id}: {e}");
    }
}

/// Rebuilds a held snapshot when its org's intel changes; nodes without one build lazily.
pub async fn watch() -> Result<(), anyhow::Error> {
    let mut events = infra_db::get_coordinator()
        .await
        .watch(CHANGE_PREFIX)
        .await?;
    let events = Arc::get_mut(&mut events)
        .ok_or_else(|| anyhow::anyhow!("threat-intel watch channel is shared"))?;
    log::info!("Start watching threat-intel changes");
    while let Some(event) = events.recv().await {
        if let infra_db::Event::Put(ev) = event
            && let Some(org_id) = ev.key.strip_prefix(CHANGE_PREFIX)
            && current(org_id).is_some()
        {
            request_rebuild(org_id);
        }
    }
    log::error!("[THREAT_INTEL] watch channel closed");
    Ok(())
}

/// After the node reloaded an enrichment table: a held org rebuilds when it is an intel list.
pub async fn list_changed(org_id: String, table: String) {
    if is_intel_list(&table) && current(&org_id).is_some() {
        request_rebuild(&org_id);
    }
}

pub async fn load_settings(org_id: &str) -> Result<MatchSettings, anyhow::Error> {
    Ok(match kv_store::get(org_id, SETTINGS_KEY).await? {
        Some(row) => serde_json::from_slice(&row.value).unwrap_or_default(),
        None => MatchSettings::default(),
    })
}

pub async fn save_settings(org_id: &str, settings: &MatchSettings) -> Result<(), anyhow::Error> {
    kv_store::set(org_id, SETTINGS_KEY, &serde_json::to_vec(settings)?).await?;
    publish_change(org_id).await;
    Ok(())
}

/// Builds the org's snapshot from its lists, held in memory, and its enabled feeds' active rows.
pub async fn build(org_id: &str, budget: usize) -> Result<OrgIntel, anyhow::Error> {
    let now = now_micros();
    let settings = load_settings(org_id).await?;
    let feeds = security_intel_feeds::list(org_id).await?;
    let mut builder = SnapshotBuilder::new(budget, now);
    let lists = add_lists(org_id, &mut builder, now);
    let enabled: HashMap<&str, Source> = feeds
        .iter()
        .filter(|feed| feed.enabled)
        .map(|feed| {
            let source = Source {
                kind: SourceKind::Feed,
                id: feed.id.clone(),
                name: feed.name.clone(),
            };
            (feed.id.as_str(), source)
        })
        .collect();
    let mut after: Option<(String, String)> = None;
    while !enabled.is_empty() {
        let cursor = after.as_ref().map(|(f, k)| (f.as_str(), k.as_str()));
        let page = security_intel_indicators::active_page(org_id, cursor, FEED_PAGE).await?;
        for row in &page {
            let Some(source) = enabled.get(row.feed_id.as_str()) else {
                continue;
            };
            let indicator = feed_indicator(
                &row.kind,
                &row.value,
                row.confidence,
                &row.severity,
                &row.tlp,
                row.valid_until,
                row.last_seen,
            );
            if let Some(indicator) = indicator {
                builder.add(source, &indicator);
            }
        }
        if (page.len() as u64) < FEED_PAGE {
            break;
        }
        after = page
            .last()
            .map(|r| (r.feed_id.clone(), r.value_key.clone()));
    }
    let snapshot = builder.build();
    let stats = snapshot.stats();
    if stats.truncated > 0 {
        log::warn!(
            "[THREAT_INTEL] {org_id}: {} indicators left out of matching past the budget of {budget}",
            stats.truncated
        );
    }
    Ok(OrgIntel {
        snapshot,
        settings,
        signature: Signature {
            feeds: feed_signature(&feeds),
            lists,
            settings: Some(settings),
        },
        checked_at: AtomicI64::new(now),
        built: true,
    })
}

/// An org with no intel yet, under the default settings.
pub fn build_empty() -> OrgIntel {
    OrgIntel {
        snapshot: SnapshotBuilder::new(0, now_micros()).build(),
        settings: MatchSettings::default(),
        signature: Signature::default(),
        checked_at: AtomicI64::new(now_micros()),
        built: true,
    }
}

/// Swaps the org's snapshot whole, so a reader keeps the one it already holds.
pub fn install(org_id: &str, intel: OrgIntel) {
    SNAPSHOTS.insert(org_id.to_string(), Arc::new(intel));
}

/// When a held list row holding `indicator` was added, for the triage panel.
pub fn list_added_at(org_id: &str, table: &str, indicator: &str) -> Option<i64> {
    let key = format!("{org_id}/enrichment_tables/{table}");
    let table = transform::enrichment::ENRICHMENT_TABLES.get(&key)?;
    let now = now_micros();
    table.data.iter().find_map(|row| {
        let vrl::value::Value::Object(map) = row else {
            return None;
        };
        let cell = |name: &str| map.get(name).map(cell_text).unwrap_or_default();
        let stored = list_indicator(cell, now)?;
        (stored.value == indicator)
            .then(|| timestamp_micros(&cell("added_at")))
            .flatten()
    })
}

pub fn max_indicators() -> usize {
    config::get_config()
        .limit
        .threat_intel_match_max_indicators
        .max(1)
}

/// Installs a build that started at `started`, unless the org was forgotten since.
fn install_from(org_id: &str, started: u64, intel: Arc<OrgIntel>) -> bool {
    let forgotten = FORGOTTEN.lock();
    if forgotten.get(org_id).copied().unwrap_or(0) != started {
        return false;
    }
    SNAPSHOTS.insert(org_id.to_string(), intel);
    true
}

fn generation(org_id: &str) -> u64 {
    FORGOTTEN.lock().get(org_id).copied().unwrap_or(0)
}

/// The held snapshot, starting a build when there is none and a recheck when it is due.
fn ready(org_id: &str) -> Option<Arc<OrgIntel>> {
    let Some(intel) = current(org_id) else {
        request_rebuild(org_id);
        return None;
    };
    recheck_when_due(org_id, &intel);
    Some(intel)
}

/// Starts one background recheck of `intel` once its last one is older than the interval.
fn recheck_when_due(org_id: &str, intel: &Arc<OrgIntel>) {
    let now = now_micros();
    let checked = intel.checked_at.load(Ordering::Relaxed);
    if now - checked > RECHECK_MICROS
        && intel
            .checked_at
            .compare_exchange(checked, now, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
    {
        let org_id = org_id.to_string();
        let held = intel.clone();
        tokio::spawn(async move { recheck(&org_id, &held).await });
    }
}

/// A built snapshot whose lists are the ones the node holds now.
fn servable(intel: &OrgIntel, lists: &[(String, usize, usize)]) -> bool {
    intel.built && intel.signature.lists == lists
}

async fn recheck(org_id: &str, held: &OrgIntel) {
    let feeds = match security_intel_feeds::list(org_id).await {
        Ok(feeds) => feeds,
        Err(e) => {
            log::warn!("[THREAT_INTEL] rechecking {org_id}: {e}");
            return;
        }
    };
    let settings = load_settings(org_id).await.ok();
    let now = Signature {
        feeds: feed_signature(&feeds),
        lists: list_signature(org_id),
        settings,
    };
    if !held.built || now != held.signature {
        request_rebuild(org_id);
    }
}

async fn rebuild(org_id: &str) {
    let started = std::time::Instant::now();
    let generation = generation(org_id);
    match build(org_id, max_indicators()).await {
        Ok(intel) => {
            log::info!(
                "[THREAT_INTEL] {org_id}: snapshot of {} indicators built in {:?}",
                intel.snapshot.stats().indicators,
                started.elapsed()
            );
            install_from(org_id, generation, Arc::new(intel));
        }
        Err(e) => {
            log::error!("[THREAT_INTEL] building the snapshot of {org_id}: {e}");
            // A held snapshot keeps serving; without one an empty one stops a build per batch.
            match current(org_id) {
                Some(held) => held.checked_at.store(now_micros(), Ordering::Relaxed),
                None => {
                    let stand_in = OrgIntel {
                        built: false,
                        ..build_empty()
                    };
                    install_from(org_id, generation, Arc::new(stand_in));
                }
            }
        }
    }
}

/// Adds every intel list the node holds; returns what they were, for the signature.
fn add_lists(org_id: &str, builder: &mut SnapshotBuilder, now: i64) -> Vec<(String, usize, usize)> {
    let mut seen = vec![];
    for table in transform::enrichment::ENRICHMENT_TABLES.iter() {
        let table = table.value();
        if table.org_id != org_id || !is_intel_list(&table.stream_name) {
            continue;
        }
        let source = Source {
            kind: SourceKind::List,
            id: table.stream_name.clone(),
            name: table.stream_name.clone(),
        };
        for row in table.data.iter() {
            let vrl::value::Value::Object(map) = row else {
                continue;
            };
            let cell = |name: &str| map.get(name).map(cell_text).unwrap_or_default();
            if let Some(indicator) = list_indicator(cell, now) {
                builder.add(&source, &indicator);
            }
        }
        seen.push(list_mark(table));
    }
    seen.sort();
    seen
}

fn list_signature(org_id: &str) -> Vec<(String, usize, usize)> {
    let mut seen: Vec<_> = transform::enrichment::ENRICHMENT_TABLES
        .iter()
        .filter(|t| t.value().org_id == org_id && is_intel_list(&t.value().stream_name))
        .map(|t| list_mark(t.value()))
        .collect();
    seen.sort();
    seen
}

/// A reload replaces the table's rows, so their address and length tell a new load apart.
fn list_mark(table: &transform::enrichment::StreamTable) -> (String, usize, usize) {
    (
        table.stream_name.clone(),
        Arc::as_ptr(&table.data) as usize,
        table.data.len(),
    )
}

fn feed_signature(
    feeds: &[security_intel_feeds::Model],
) -> Vec<(String, String, bool, Option<i64>)> {
    let mut out: Vec<_> = feeds
        .iter()
        .map(|f| {
            (
                f.id.clone(),
                f.name.clone(),
                f.enabled,
                f.content_changed_at,
            )
        })
        .collect();
    out.sort();
    out
}

fn cell_text(value: &vrl::value::Value) -> String {
    match value {
        vrl::value::Value::Bytes(bytes) => String::from_utf8_lossy(bytes).into_owned(),
        vrl::value::Value::Null => String::new(),
        other => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use o2_enterprise::enterprise::security::intel::{
        IndicatorType, IntelSeverity,
        matcher::{Indicator, MATCH_COLUMN, Tlp},
    };
    use transform::enrichment::{ENRICHMENT_TABLES, StreamTable};

    use super::*;

    fn intel_of(values: &[&str]) -> OrgIntel {
        let mut builder = SnapshotBuilder::new(100, now_micros());
        let source = Source {
            kind: SourceKind::List,
            id: "ioc_t".to_string(),
            name: "ioc_t".to_string(),
        };
        for value in values {
            builder.add(
                &source,
                &Indicator {
                    kind: IndicatorType::Ip,
                    value: value.to_string(),
                    confidence: 90,
                    severity: IntelSeverity::High,
                    tlp: Tlp::Clear,
                    valid_until: None,
                    seen: 0,
                },
            );
        }
        OrgIntel {
            snapshot: builder.build(),
            settings: MatchSettings::default(),
            signature: Signature::default(),
            checked_at: AtomicI64::new(now_micros()),
            built: true,
        }
    }

    fn row(ip: &str) -> Map<String, Value> {
        let mut row = Map::new();
        row.insert("dst_endpoint_ip".to_string(), Value::from(ip));
        row
    }

    #[tokio::test]
    async fn test_a_swap_replaces_the_snapshot_while_a_reader_keeps_its_own() {
        let org = "ti_swap_org";
        install(org, intel_of(&["10.1.1.1"]));
        let before = current(org).unwrap();
        install(org, intel_of(&["10.2.2.2"]));
        let after = current(org).unwrap();
        assert_eq!(before.snapshot.lookup("10.1.1.1", now_micros()).len(), 1);
        assert!(after.snapshot.lookup("10.1.1.1", now_micros()).is_empty());
        assert_eq!(after.snapshot.lookup("10.2.2.2", now_micros()).len(), 1);
    }

    #[tokio::test]
    async fn test_rows_are_tagged_against_the_held_snapshot() {
        let org = "ti_tag_org";
        install(org, intel_of(&["45.137.21.9"]));
        let mut rows = [row("45.137.21.9"), row("8.8.8.8")];
        tag_rows(org, rows.iter_mut());
        assert_eq!(rows[0][MATCH_COLUMN], Value::Bool(true));
        assert_eq!(rows[1][MATCH_COLUMN], Value::Bool(false));
        assert!(holds_intel(org));
        install(org, intel_of(&[]));
        let mut untouched = [row("45.137.21.9")];
        tag_rows(org, untouched.iter_mut());
        assert!(
            !untouched[0].contains_key(MATCH_COLUMN),
            "no intel, no columns"
        );
        assert!(!holds_intel(org));
    }

    #[test]
    fn test_only_security_sources_are_read() {
        let excluded = SecuritySourceSetting {
            included: Some(false),
            pack_id: "windows_sysmon_process".to_string(),
            ..Default::default()
        };
        assert!(
            !reads_stream(None),
            "an ordinary stream gets no intel columns"
        );
        assert!(!reads_stream(Some(&excluded)));
        let chosen = SecuritySourceSetting {
            included: Some(true),
            ..Default::default()
        };
        assert_eq!(
            reads_stream(Some(&chosen)),
            crate::security::security_licensed()
        );
    }

    #[test]
    fn test_held_intel_lists_join_the_snapshot_and_the_signature() {
        let org = "ti_lists_org";
        let mut indicator = vrl::value::ObjectMap::new();
        indicator.insert("indicator".into(), vrl::value::Value::from("203.0.113.9"));
        indicator.insert("confidence".into(), vrl::value::Value::from(80));
        for name in ["ioc_c2", "geoip"] {
            ENRICHMENT_TABLES.insert(
                format!("{org}/enrichment_tables/{name}"),
                StreamTable {
                    org_id: org.to_string(),
                    stream_name: name.to_string(),
                    data: Arc::new(vec![vrl::value::Value::Object(indicator.clone())]),
                },
            );
        }
        let mut builder = SnapshotBuilder::new(100, now_micros());
        let lists = add_lists(org, &mut builder, now_micros());
        assert_eq!(lists.len(), 1, "only intel lists are read");
        assert_eq!(lists, list_signature(org));
        let snapshot = builder.build();
        let hits = snapshot.lookup("203.0.113.9", now_micros());
        assert_eq!(hits[0].hits[0].confidence, 80);
        assert_eq!(snapshot.source(hits[0].hits[0]).name, "ioc_c2");
        for name in ["ioc_c2", "geoip"] {
            ENRICHMENT_TABLES.remove(&format!("{org}/enrichment_tables/{name}"));
        }
    }

    #[test]
    fn test_a_failed_build_or_a_deleted_list_is_never_served_to_a_reader() {
        let org = "ti_servable_org";
        let failed = OrgIntel {
            built: false,
            ..build_empty()
        };
        assert!(
            !servable(&failed, &[]),
            "a failed build is not an empty one"
        );
        assert!(servable(&build_empty(), &[]));
        let mut indicator = vrl::value::ObjectMap::new();
        indicator.insert("indicator".into(), vrl::value::Value::from("203.0.113.9"));
        let key = format!("{org}/enrichment_tables/ioc_gone");
        ENRICHMENT_TABLES.insert(
            key.clone(),
            StreamTable {
                org_id: org.to_string(),
                stream_name: "ioc_gone".to_string(),
                data: Arc::new(vec![vrl::value::Value::Object(indicator)]),
            },
        );
        let mut builder = SnapshotBuilder::new(100, now_micros());
        let held = OrgIntel {
            signature: Signature {
                lists: add_lists(org, &mut builder, now_micros()),
                ..Default::default()
            },
            snapshot: builder.build(),
            ..build_empty()
        };
        assert!(servable(&held, &list_signature(org)));
        ENRICHMENT_TABLES.remove(&key);
        assert!(
            !servable(&held, &list_signature(org)),
            "the list was deleted"
        );
    }

    #[tokio::test]
    async fn test_a_deleted_org_leaves_no_snapshot_behind() {
        let org = "ti_forget_org";
        install(org, intel_of(&["10.1.1.1"]));
        forget(org);
        assert!(current(org).is_none());
    }

    #[test]
    fn test_a_build_that_crossed_the_org_cleanup_never_installs() {
        let org = "ti_forget_in_flight_org";
        let started = generation(org);
        forget(org);
        assert!(!install_from(
            org,
            started,
            Arc::new(intel_of(&["10.1.1.1"]))
        ));
        assert!(
            current(org).is_none(),
            "the deleted org's snapshot came back"
        );
        assert!(install_from(
            org,
            generation(org),
            Arc::new(intel_of(&["10.1.1.1"]))
        ));
        assert!(current(org).is_some());
    }
}

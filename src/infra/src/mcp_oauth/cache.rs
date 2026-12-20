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

//! The grant and policy values the per-request check reads, cached on each node the way
//! `db::session` caches sessions: read through from the primary, evicted by coordinator events.

use std::sync::{
    Arc, LazyLock,
    atomic::{AtomicI64, AtomicU64, Ordering},
};

use bytes::Bytes;
use config::{RwHashMap, utils::time::now_micros};
use hashbrown::HashMap;

use super::read_primary;
use crate::{
    db::{Event, delete_from_db_coordinator, get_coordinator, get_db, send_until_delivered},
    errors::Result,
};

/// Coordinator key prefix of eviction events; the evicted store key, without its leading `/`,
/// follows it.
pub const EVICT_KEY: &str = "/mcp_oauth_cache/";
/// How long a node trusts a cached value before reading it again, so a lost eviction event
/// cannot keep a revoked grant or an older policy alive.
pub const CACHE_REVALIDATE_MICROS: i64 = 60 * 1_000_000;
// Each failed eviction event is sent again this many times before the write reports it.
const EVICTION_RESENDS: u32 = 2;

// Single keys, an absent one cached as `None`.
static VALUES: LazyLock<RwHashMap<String, Cached<Option<Bytes>>>> = LazyLock::new(Default::default);
// Listings of a key prefix ending in `/`, holding only its direct children.
static LISTINGS: LazyLock<RwHashMap<String, Cached<Listing>>> = LazyLock::new(Default::default);
// Keys and their parent prefixes evicted within the revalidation window, with the eviction's
// number and time; a read that began before the eviction must not cache what it read.
static RECENTLY_EVICTED: LazyLock<RwHashMap<String, (u64, i64)>> = LazyLock::new(Default::default);
// Counts evictions on this node, so the race guard never compares clock readings.
static EVICTIONS: AtomicU64 = AtomicU64::new(0);
static PRUNED_AT: AtomicI64 = AtomicI64::new(0);

type Listing = Arc<HashMap<String, Bytes>>;

#[derive(Clone)]
struct Cached<V> {
    value: V,
    read_at: i64,
}

/// When a primary read began: the eviction count guards its store, the clock dates its value.
#[derive(Clone, Copy, Debug)]
pub struct ReadStart {
    evictions: u64,
    at: i64,
}

impl ReadStart {
    pub fn now() -> Self {
        Self {
            evictions: EVICTIONS.load(Ordering::SeqCst),
            at: now_micros(),
        }
    }
}

/// The value of `key` on the primary, from this node's cache while it is fresh.
pub async fn read(key: &str) -> Result<Option<Bytes>> {
    if let Some(value) = fresh(&VALUES, key) {
        return Ok(value);
    }
    reread(key).await
}

/// `read` past the cache, refreshing it.
pub async fn reread(key: &str) -> Result<Option<Bytes>> {
    let started = ReadStart::now();
    let value = read_primary(key).await?;
    fill(key, value.clone(), started);
    Ok(value)
}

/// The direct children of `prefix`, listed on the primary, from this node's cache while fresh.
pub async fn list(prefix: &str) -> Result<Listing> {
    if let Some(listing) = fresh(&LISTINGS, prefix) {
        return Ok(listing);
    }
    let started = ReadStart::now();
    let listing = Arc::new(get_db().await.list_primary(prefix).await?);
    store(&LISTINGS, prefix, listing.clone(), started);
    Ok(listing)
}

/// Caches `value`, read from the primary since `started`, unless an eviction came since.
pub fn fill(key: &str, value: Option<Bytes>, started: ReadStart) {
    store(&VALUES, key, value, started);
}

/// Drops changed keys, or every key under a prefix ending in `/`, from this node's cache and
/// every other node's, sending each failed eviction again before giving up.
pub async fn forget_everywhere(keys: &[String]) -> Result<()> {
    for key in keys {
        forget(key);
    }
    let events = keys
        .iter()
        .map(|key| format!("{EVICT_KEY}{}", key.trim_start_matches('/')))
        .collect();
    send_until_delivered(events, EVICTION_RESENDS, |event| async move {
        delete_from_db_coordinator(&event, false, true, None)
            .await
            .map_err(|e| {
                log::error!("[MCP_OAUTH] eviction event failed: {event} - {e}");
                anyhow::anyhow!("MCP OAuth eviction event failed: {e}")
            })
    })
    .await
    .map_err(|e| crate::errors::Error::Message(e.to_string()))
}

/// Evicts what another node changed. A coordinator gap is replayed on reconnect, and an event
/// lost anyway is healed by the revalidation window, as for sessions.
pub async fn watch() -> anyhow::Result<()> {
    let mut events = get_coordinator().await.watch(EVICT_KEY).await?;
    let events = Arc::get_mut(&mut events).unwrap();
    log::info!("Start watching MCP OAuth cache evictions");
    while let Some(event) = events.recv().await {
        on_event(&event);
    }
    log::error!("[MCP_OAUTH] eviction event channel closed");
    Ok(())
}

fn on_event(event: &Event) {
    let (Event::Put(data) | Event::Delete(data)) = event else {
        return;
    };
    if let Some(key) = data.key.strip_prefix(EVICT_KEY) {
        forget(&format!("/{key}"));
    }
}

fn fresh<V: Clone>(map: &RwHashMap<String, Cached<V>>, key: &str) -> Option<V> {
    let cached = map.get(key)?;
    (now_micros() - cached.read_at <= CACHE_REVALIDATE_MICROS).then(|| cached.value.clone())
}

fn store<V>(map: &RwHashMap<String, Cached<V>>, key: &str, value: V, started: ReadStart) {
    prune(now_micros());
    if evicted_since(key, started) {
        return;
    }
    let read_at = started.at;
    map.insert(key.to_string(), Cached { value, read_at });
    // An eviction between the check and the insert ran before it, so ours must go too.
    if evicted_since(key, started) {
        map.remove(key);
    }
}

/// Whether `key`, or a prefix above it, was evicted after the read `started`.
fn evicted_since(key: &str, started: ReadStart) -> bool {
    std::iter::once(key)
        .chain(key.match_indices('/').map(|(at, _)| &key[..=at]))
        .any(|scope| {
            RECENTLY_EVICTED
                .get(scope)
                .is_some_and(|evicted| evicted.0 > started.evictions)
        })
}

fn forget(key: &str) {
    let now = now_micros();
    let number = EVICTIONS.fetch_add(1, Ordering::SeqCst) + 1;
    record_eviction(key, number, now);
    VALUES.remove(key);
    LISTINGS.remove(key);
    if let Some(at) = key.trim_end_matches('/').rfind('/') {
        let parent = &key[..=at];
        record_eviction(parent, number, now);
        LISTINGS.remove(parent);
    }
    if key.ends_with('/') {
        VALUES.retain(|cached, _| !cached.starts_with(key));
        LISTINGS.retain(|cached, _| !cached.starts_with(key));
    }
    prune(now);
}

/// Keeps the latest eviction of `scope`, whichever of two concurrent ones records last.
fn record_eviction(scope: &str, number: u64, now: i64) {
    RECENTLY_EVICTED
        .entry(scope.to_string())
        .and_modify(|evicted| *evicted = (evicted.0.max(number), now))
        .or_insert((number, now));
}

/// Once per window, drops the evictions and the entries the window has outlived.
fn prune(now: i64) {
    let pruned_at = PRUNED_AT.load(Ordering::Relaxed);
    if now - pruned_at <= CACHE_REVALIDATE_MICROS
        || PRUNED_AT
            .compare_exchange(pruned_at, now, Ordering::Relaxed, Ordering::Relaxed)
            .is_err()
    {
        return;
    }
    let live = |at: i64| now - at <= CACHE_REVALIDATE_MICROS;
    RECENTLY_EVICTED.retain(|_, evicted| live(evicted.1));
    VALUES.retain(|_, cached| live(cached.read_at));
    LISTINGS.retain(|_, cached| live(cached.read_at));
}

#[cfg(test)]
mod tests {
    use config::utils::rand::random_hex;

    use super::*;
    use crate::db::EventData;

    fn evicted_by_another_node(key: &str) {
        on_event(&Event::Delete(EventData {
            key: format!("{EVICT_KEY}{}", key.trim_start_matches('/')),
            value: None,
            start_dt: None,
        }));
    }

    #[tokio::test]
    async fn an_evicted_value_never_returns_to_a_cache() {
        crate::db::create_table().await.unwrap();
        let db = get_db().await;
        let dir = format!("/mcp_policy/cache_{}/switch/", random_hex(6));
        let key = format!("{dir}mcp");
        let put = |value: &'static str| {
            let key = key.clone();
            async move { db.put(&key, value.into(), false, None).await.unwrap() }
        };

        put("on").await;
        assert_eq!(read(&key).await.unwrap(), Some("on".into()));
        assert_eq!(list(&dir).await.unwrap().len(), 1);
        // A write no event announced is not seen until one is, as on a node that missed it.
        put("off").await;
        assert_eq!(read(&key).await.unwrap(), Some("on".into()), "cached");
        evicted_by_another_node(&key);
        assert_eq!(read(&key).await.unwrap(), Some("off".into()));
        assert_eq!(list(&dir).await.unwrap()[&key], Bytes::from("off"));

        // A read that began before an eviction, here or by event, is not cached.
        let before = ReadStart::now();
        forget_everywhere(std::slice::from_ref(&key)).await.unwrap();
        fill(&key, Some("stale".into()), before);
        store(&LISTINGS, &dir, Arc::new(HashMap::new()), before);
        assert_eq!(read(&key).await.unwrap(), Some("off".into()));
        assert_eq!(list(&dir).await.unwrap().len(), 1);
        let org_wide = dir.trim_end_matches("switch/").to_string();
        let before = ReadStart::now();
        evicted_by_another_node(&org_wide);
        fill(&key, Some("stale".into()), before);
        assert!(VALUES.get(&key).is_none(), "under an evicted prefix");
        // The clock only dates a value: one stepped back across a read still sees its eviction.
        let ahead = ReadStart {
            at: now_micros() + CACHE_REVALIDATE_MICROS,
            ..ReadStart::now()
        };
        evicted_by_another_node(&key);
        fill(&key, Some("stale".into()), ahead);
        assert!(VALUES.get(&key).is_none(), "evicted after the read began");

        // An entry older than the window is read again, so a lost eviction heals.
        let lost = format!("/mcp_grant/cache_{}/u_01/g", random_hex(6));
        db.put(&lost, "healed".into(), false, None).await.unwrap();
        let old = ReadStart {
            at: now_micros() - CACHE_REVALIDATE_MICROS - 1,
            ..ReadStart::now()
        };
        fill(&lost, None, old);
        assert!(VALUES.contains_key(&lost));
        assert_eq!(read(&lost).await.unwrap(), Some("healed".into()));
    }
}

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

//! Data health results in memory: a bounded map with a short life, one compute per key.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, MutexGuard},
};

use tokio::sync::OnceCell;

use super::CACHE_TTL_MICROS;

/// With [`MAX_ENTRY_BYTES`] this holds one cache to 16 MiB.
const MAX_ENTRIES: usize = 128;
const MAX_ENTRY_BYTES: usize = 128 * 1024;

type Flight<V> = OnceCell<Result<V, String>>;
type Flights<V> = HashMap<String, Arc<Flight<V>>>;

pub(super) trait CachedResult: Clone {
    /// When its compute started, microseconds.
    fn checked_at(&self) -> i64;
    /// The bytes it owns outside its own struct.
    fn heap_bytes(&self) -> usize;
}

pub(super) struct ResultCache<V> {
    entries: Mutex<Entries<V>>,
    flights: Mutex<Flights<V>>,
}

impl<V: CachedResult> ResultCache<V> {
    pub(super) fn new() -> Self {
        Self {
            entries: Mutex::new(Entries {
                map: HashMap::new(),
                floor: i64::MIN,
            }),
            flights: Mutex::new(HashMap::new()),
        }
    }

    pub(super) fn get(&self, key: &str, now: i64) -> Option<V> {
        lock(&self.entries)
            .map
            .get(key)
            .filter(|cached| !is_expired(*cached, now))
            .cloned()
    }

    /// The entry under `key`, else the result of `compute`, which concurrent callers share. An
    /// error reaches the callers that waited for it and is never cached. A caller that misses joins
    /// a compute already running, even if a newer result was cached and evicted since it started.
    pub(super) async fn get_or_compute(
        &self,
        key: String,
        now: i64,
        compute: impl Future<Output = Result<V, anyhow::Error>>,
    ) -> Result<V, anyhow::Error> {
        if let Some(hit) = self.get(&key, now) {
            return Ok(hit);
        }
        let key = &key;
        let waiter = FlightWaiter::join(&self.flights, key);
        let flight = waiter.flight();
        let outcome = flight
            .get_or_init(|| async move {
                // A flight that ended after the miss above has already filled the cache.
                let result = match self.get(key, now) {
                    Some(hit) => Ok(hit),
                    None => compute
                        .await
                        .inspect(|value| self.put(key.clone(), value.clone()))
                        .map_err(|e| format!("{e:#}")),
                };
                // A later caller must read the cache or start over, never join a finished flight.
                forget_flight(&mut lock(&self.flights), key, flight);
                result
            })
            .await;
        outcome.clone().map_err(anyhow::Error::msg)
    }

    /// Runs `compute` whatever is cached or in flight, and caches its result.
    pub(super) async fn refresh(
        &self,
        key: String,
        compute: impl Future<Output = Result<V, anyhow::Error>>,
    ) -> Result<V, anyhow::Error> {
        let value = compute.await?;
        self.put(key, value.clone());
        Ok(value)
    }

    fn put(&self, key: String, value: V) {
        lock(&self.entries).insert(key, value);
    }
}

struct Entries<V> {
    map: HashMap<String, V>,
    /// No check that left the map or was refused for its size is newer. An older one may be of the
    /// same key, so it is not cached.
    floor: i64,
}

impl<V: CachedResult> Entries<V> {
    /// Keeps the newest check of a key: a refresh can end before an older compute does.
    fn insert(&mut self, key: String, value: V) {
        let checked_at = value.checked_at();
        let is_newer = |cached: &V| cached.checked_at() > checked_at;
        if self.map.get(&key).is_some_and(is_newer) {
            return;
        }
        if checked_at < self.floor {
            // What the key still holds is older than this check, so it must not be served either.
            self.map.remove(&key);
            return;
        }
        self.map.retain(|_, cached| !is_expired(cached, checked_at));
        self.floor = self.floor.max(checked_at - CACHE_TTL_MICROS);
        if entry_bytes(&key, &value) > MAX_ENTRY_BYTES {
            self.map.remove(&key);
            self.floor = checked_at;
            return;
        }
        self.map.insert(key, value);
        if self.map.len() > MAX_ENTRIES {
            self.evict_oldest();
        }
    }

    /// The oldest check expires first, so no live entry leaves before an expired one.
    fn evict_oldest(&mut self) {
        let oldest = self
            .map
            .iter()
            .min_by_key(|(_, cached)| cached.checked_at())
            .map(|(key, cached)| (key.clone(), cached.checked_at()));
        if let Some((key, checked_at)) = oldest {
            self.map.remove(&key);
            self.floor = self.floor.max(checked_at);
        }
    }
}

fn is_expired(cached: &impl CachedResult, now: i64) -> bool {
    now - cached.checked_at() >= CACHE_TTL_MICROS
}

fn entry_bytes<V: CachedResult>(key: &String, value: &V) -> usize {
    std::mem::size_of::<(String, V)>() + key.capacity() + value.heap_bytes()
}

/// A caller of one flight. When the caller computing is cancelled, the next one waiting takes over
/// the same flight; the last one to leave removes it.
struct FlightWaiter<'a, V> {
    flights: &'a Mutex<Flights<V>>,
    key: &'a str,
    flight: Option<Arc<Flight<V>>>,
}

impl<'a, V> FlightWaiter<'a, V> {
    fn join(flights: &'a Mutex<Flights<V>>, key: &'a str) -> Self {
        let flight = lock(flights).entry(key.to_string()).or_default().clone();
        Self {
            flights,
            key,
            flight: Some(flight),
        }
    }

    fn flight(&self) -> &Arc<Flight<V>> {
        self.flight.as_ref().expect("held until drop")
    }
}

impl<V> Drop for FlightWaiter<'_, V> {
    fn drop(&mut self) {
        let Some(flight) = self.flight.take() else {
            return;
        };
        // Joining and leaving both happen under this lock, so the count below is exact: this
        // caller and the map.
        let mut flights = lock(self.flights);
        if Arc::strong_count(&flight) == 2 {
            forget_flight(&mut flights, self.key, &flight);
        }
        drop(flight);
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// Removes `flight`, but not a newer one that has taken its key.
fn forget_flight<V>(flights: &mut Flights<V>, key: &str, flight: &Arc<Flight<V>>) {
    if flights
        .get(key)
        .is_some_and(|current| Arc::ptr_eq(current, flight))
    {
        flights.remove(key);
    }
}

#[cfg(test)]
mod tests {
    use tokio::sync::oneshot;

    use super::*;

    const NOW: i64 = 1_000 * CACHE_TTL_MICROS;

    #[derive(Clone)]
    struct Checked {
        at: i64,
        bytes: usize,
    }

    impl CachedResult for Checked {
        fn checked_at(&self) -> i64 {
            self.at
        }

        fn heap_bytes(&self) -> usize {
            self.bytes
        }
    }

    type Store = ResultCache<Checked>;

    fn entry(at: i64) -> Checked {
        Checked { at, bytes: 0 }
    }

    fn put(store: &Store, name: &str, at: i64) {
        store.put(name.to_string(), entry(at));
    }

    fn cached(store: &Store, name: &str) -> Option<i64> {
        store.get(name, NOW).map(|e| e.at)
    }

    fn names(store: &Store) -> Vec<String> {
        let mut names: Vec<_> = lock(&store.entries).map.keys().cloned().collect();
        names.sort();
        names
    }

    /// Fills the cache with live entries "0", "1", ... whose checks end 1 us before `NOW`.
    fn filled() -> Store {
        let store = Store::new();
        for i in 0..MAX_ENTRIES {
            put(&store, &i.to_string(), NOW - (MAX_ENTRIES - i) as i64);
        }
        assert_eq!(names(&store).len(), MAX_ENTRIES);
        store
    }

    /// A caller of "k" whose compute reports that it started, then ends when it is told how.
    struct Caller {
        task: tokio::task::JoinHandle<Result<i64, String>>,
        started: oneshot::Receiver<()>,
        finish: oneshot::Sender<Result<i64, String>>,
    }

    impl Caller {
        fn spawn(store: &Arc<Store>, now: i64) -> Self {
            let store = Arc::clone(store);
            let (start, started) = oneshot::channel();
            let (finish, finished) = oneshot::channel::<Result<i64, String>>();
            let task = tokio::spawn(async move {
                store
                    .get_or_compute("k".to_string(), now, async move {
                        start.send(()).unwrap();
                        let checked_at = finished.await.unwrap().map_err(anyhow::Error::msg)?;
                        Ok(entry(checked_at))
                    })
                    .await
                    .map(|e| e.at)
                    .map_err(|e| e.to_string())
            });
            Self {
                task,
                started,
                finish,
            }
        }
    }

    /// Waits until `callers` callers share the flight of "k"; the map holds one reference more.
    async fn wait_for_callers(store: &Store, callers: usize) {
        for _ in 0..1_000 {
            let refs = lock(&store.flights).get("k").map(Arc::strong_count);
            if refs == Some(callers + 1) {
                return;
            }
            tokio::task::yield_now().await;
        }
        panic!("{callers} callers never shared the flight");
    }

    #[tokio::test]
    async fn an_older_compute_does_not_replace_a_newer_refresh() {
        let store = Arc::new(Store::new());
        let mut older = Caller::spawn(&store, NOW);
        (&mut older.started).await.unwrap();

        let refreshed = store
            .refresh("k".to_string(), async { Ok(entry(NOW + 5)) })
            .await
            .unwrap();
        assert_eq!(refreshed.at, NOW + 5);
        older.finish.send(Ok(NOW)).unwrap();

        assert_eq!(older.task.await.unwrap(), Ok(NOW));
        assert_eq!(cached(&store, "k"), Some(NOW + 5));
        assert_eq!(names(&store), ["k"]);
    }

    #[tokio::test]
    async fn an_older_refresh_does_not_replace_a_newer_one() {
        let store = Store::new();
        for checked_at in [NOW + 5, NOW] {
            store
                .refresh("k".to_string(), async move { Ok(entry(checked_at)) })
                .await
                .unwrap();
        }
        assert_eq!(cached(&store, "k"), Some(NOW + 5));
        // A later one does.
        store
            .refresh("k".to_string(), async { Ok(entry(NOW + 6)) })
            .await
            .unwrap();
        assert_eq!(cached(&store, "k"), Some(NOW + 6));
    }

    #[tokio::test]
    async fn a_caller_after_the_eviction_joins_the_older_compute_that_still_runs() {
        let store = Arc::new(Store::new());
        let mut older = Caller::spawn(&store, NOW);
        (&mut older.started).await.unwrap();
        put(&store, "k", NOW + 1);
        for i in 0..MAX_ENTRIES {
            put(&store, &i.to_string(), NOW + 2);
        }
        assert_eq!(cached(&store, "k"), None, "the newer entry was evicted");

        let joined = Caller::spawn(&store, NOW + 3);
        wait_for_callers(&store, 2).await;
        older.finish.send(Ok(NOW)).unwrap();
        assert_eq!(older.task.await.unwrap(), Ok(NOW));
        assert_eq!(joined.task.await.unwrap(), Ok(NOW));

        // The older result went only to the callers of that compute; the next one starts over.
        assert_eq!(cached(&store, "k"), None);
        let next = Caller::spawn(&store, NOW + 4);
        next.finish.send(Ok(NOW + 4)).unwrap();
        assert_eq!(next.task.await.unwrap(), Ok(NOW + 4));
        assert_eq!(cached(&store, "k"), Some(NOW + 4));
    }

    #[tokio::test]
    async fn concurrent_callers_share_one_compute() {
        let store = Arc::new(Store::new());
        let mut leader = Caller::spawn(&store, NOW);
        (&mut leader.started).await.unwrap();
        let mut follower = Caller::spawn(&store, NOW + 1);
        wait_for_callers(&store, 2).await;

        leader.finish.send(Ok(NOW)).unwrap();
        assert_eq!(leader.task.await.unwrap(), Ok(NOW));
        assert_eq!(follower.task.await.unwrap(), Ok(NOW));
        assert!(follower.started.try_recv().is_err(), "it computed again");
        assert!(lock(&store.flights).is_empty());
        assert_eq!(cached(&store, "k"), Some(NOW));
    }

    #[tokio::test]
    async fn an_error_reaches_every_waiter_and_is_not_cached() {
        let store = Arc::new(Store::new());
        let mut leader = Caller::spawn(&store, NOW);
        (&mut leader.started).await.unwrap();
        let follower = Caller::spawn(&store, NOW);
        wait_for_callers(&store, 2).await;

        leader.finish.send(Err("boom".to_string())).unwrap();
        assert_eq!(leader.task.await.unwrap(), Err("boom".to_string()));
        assert_eq!(follower.task.await.unwrap(), Err("boom".to_string()));
        assert_eq!(cached(&store, "k"), None);
        assert!(lock(&store.flights).is_empty());

        let failed = store
            .refresh("k".to_string(), async { Err(anyhow::anyhow!("boom")) })
            .await;
        assert!(failed.is_err());
        assert_eq!(cached(&store, "k"), None);

        let retry = Caller::spawn(&store, NOW + 1);
        retry.finish.send(Ok(NOW + 1)).unwrap();
        assert_eq!(retry.task.await.unwrap(), Ok(NOW + 1));
    }

    #[tokio::test]
    async fn a_new_caller_does_not_join_a_failed_flight_still_held_by_a_waiter() {
        let store = Arc::new(Store::new());
        let mut leader = Caller::spawn(&store, NOW);
        (&mut leader.started).await.unwrap();
        let mut waiter = std::pin::pin!(store.get_or_compute("k".to_string(), NOW, async {
            panic!("the waiter computed")
        }));
        std::future::poll_fn(|cx| {
            assert!(waiter.as_mut().poll(cx).is_pending());
            std::task::Poll::Ready(())
        })
        .await;

        leader.finish.send(Err("boom".to_string())).unwrap();
        assert!(leader.task.await.unwrap().is_err());
        let fresh = store
            .get_or_compute("k".to_string(), NOW + 1, async { Ok(entry(NOW + 1)) })
            .await
            .unwrap();
        assert_eq!(fresh.at, NOW + 1);
        assert!(waiter.await.is_err());
        assert_eq!(cached(&store, "k"), Some(NOW + 1));
    }

    #[tokio::test]
    async fn a_waiter_takes_over_when_the_leader_is_cancelled() {
        let store = Arc::new(Store::new());
        let mut leader = Caller::spawn(&store, NOW);
        (&mut leader.started).await.unwrap();
        let mut second = Caller::spawn(&store, NOW + 1);
        wait_for_callers(&store, 2).await;

        leader.task.abort();
        assert!(leader.task.await.unwrap_err().is_cancelled());
        (&mut second.started).await.unwrap();
        // The flight stayed registered, so a new caller joins it instead of computing.
        let mut third = Caller::spawn(&store, NOW + 2);
        wait_for_callers(&store, 2).await;

        second.finish.send(Ok(NOW + 1)).unwrap();
        assert_eq!(second.task.await.unwrap(), Ok(NOW + 1));
        assert_eq!(third.task.await.unwrap(), Ok(NOW + 1));
        assert!(third.started.try_recv().is_err(), "it computed again");
        assert!(lock(&store.flights).is_empty());
    }

    #[tokio::test]
    async fn the_last_caller_to_cancel_removes_the_flight() {
        let store = Arc::new(Store::new());
        let mut only = Caller::spawn(&store, NOW);
        (&mut only.started).await.unwrap();
        only.task.abort();
        assert!(only.task.await.unwrap_err().is_cancelled());
        assert!(lock(&store.flights).is_empty());
    }

    #[test]
    fn a_full_cache_evicts_the_oldest_check() {
        let store = filled();
        assert!(cached(&store, "0").is_some());
        put(&store, "next", NOW);
        assert_eq!(names(&store).len(), MAX_ENTRIES);
        assert_eq!(cached(&store, "0"), None);
        assert!(cached(&store, "1").is_some());

        // Replacing a cached key evicts nothing.
        put(&store, "1", NOW);
        assert_eq!(names(&store).len(), MAX_ENTRIES);
        assert!(cached(&store, "2").is_some());
    }

    #[test]
    fn a_slow_compute_evicts_no_live_entry() {
        let store = filled();
        let before = names(&store);
        put(&store, "slow", NOW - CACHE_TTL_MICROS);
        assert_eq!(names(&store), before);
    }

    #[test]
    fn an_older_compute_is_not_cached_after_the_newer_entry_was_evicted() {
        let store = filled();
        put(&store, "next", NOW);
        assert_eq!(cached(&store, "0"), None, "the refreshed entry was evicted");
        // Room again, so only the floor can refuse the older compute of "0".
        lock(&store.entries).map.remove("5");
        put(&store, "0", NOW - MAX_ENTRIES as i64 - 1);
        assert_eq!(cached(&store, "0"), None);
        put(&store, "0", NOW);
        assert_eq!(cached(&store, "0"), Some(NOW));
    }

    #[test]
    fn an_older_compute_is_not_cached_after_the_newer_entry_expired() {
        let store = Store::new();
        put(&store, "k", NOW);
        put(&store, "next", NOW + CACHE_TTL_MICROS);
        put(&store, "k", NOW - 1);
        // A caller that waited long still reads with the time it started.
        assert_eq!(cached(&store, "k"), None);
    }

    #[test]
    fn an_entry_over_the_size_limit_is_not_cached_and_leaves_no_older_one() {
        let overhead = entry_bytes(&"k".to_string(), &entry(NOW));
        let sized = |at, total: usize| Checked {
            at,
            bytes: total - overhead,
        };
        let store = Store::new();
        put(&store, "other", NOW - 2);
        store.put("k".to_string(), sized(NOW - 2, MAX_ENTRY_BYTES));
        assert_eq!(cached(&store, "k"), Some(NOW - 2));

        store.put("k".to_string(), sized(NOW, MAX_ENTRY_BYTES + 1));
        assert_eq!(names(&store), ["other"]);
        put(&store, "k", NOW - 1);
        assert_eq!(cached(&store, "k"), None, "an older check came back");
        put(&store, "k", NOW + 1);
        assert_eq!(cached(&store, "k"), Some(NOW + 1));
    }

    #[test]
    fn a_refresh_refused_by_the_floor_removes_the_older_entry() {
        let store = Store::new();
        put(&store, "k", NOW - 3);
        // Another key started after the refresh of "k", ended first and was too large.
        let too_large = Checked {
            at: NOW - 1,
            bytes: MAX_ENTRY_BYTES,
        };
        store.put("other".to_string(), too_large);
        assert_eq!(cached(&store, "k"), Some(NOW - 3));

        put(&store, "k", NOW - 2);
        assert_eq!(cached(&store, "k"), None, "the check before the refresh");
        put(&store, "k", NOW);
        assert_eq!(cached(&store, "k"), Some(NOW));
    }

    #[test]
    fn a_long_key_counts_toward_the_size_limit() {
        let store = Store::new();
        put(&store, &"k".repeat(MAX_ENTRY_BYTES), NOW);
        assert!(names(&store).is_empty());
    }

    #[test]
    fn expired_entries_are_not_served_and_leave_on_the_next_insert() {
        let store = Store::new();
        put(&store, "idle", NOW - CACHE_TTL_MICROS);
        put(&store, "live", NOW - CACHE_TTL_MICROS + 1);
        assert_eq!(cached(&store, "idle"), None);
        assert_eq!(names(&store), ["idle", "live"]);
        put(&store, "next", NOW);
        assert_eq!(names(&store), ["live", "next"]);
    }
}

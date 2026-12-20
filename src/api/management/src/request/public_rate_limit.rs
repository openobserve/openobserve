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

//! Fixed-window per-IP limiter shared by the unauthenticated public planes.

use std::{
    collections::{HashMap, VecDeque},
    hash::{BuildHasher, RandomState},
    net::{IpAddr, Ipv6Addr},
    sync::Mutex,
    time::{Duration, Instant},
};

use axum::{
    Json,
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use config::axum::middlewares::RealIp;

use crate::common::meta::http::HttpResponse as MetaHttpResponse;

/// How a client whose `RealIp` was not resolved shows up in logs.
pub const UNKNOWN_IP: &str = "unknown";
pub const MAX_KEYS: usize = 65_536;
const TOO_MANY_REQUESTS: &str = "Too many requests; please retry later";
const SHARDS: usize = 16;

/// Hit counts per key in fixed windows, holding at most a fixed number of keys; a full map evicts
/// the oldest window.
pub struct Counters {
    max_keys: usize,
    fail_open: bool,
    state: Mutex<CounterState>,
}

impl Counters {
    pub fn new(max_keys: usize) -> Self {
        Self {
            max_keys,
            fail_open: false,
            state: Mutex::new(CounterState::default()),
        }
    }

    /// Fails open: a new key while the map is full is admitted untracked instead of evicting one.
    pub fn fail_open(max_keys: usize) -> Self {
        Self {
            fail_open: true,
            ..Self::new(max_keys)
        }
    }

    /// Counts one hit for `key`; true past its budget.
    pub fn over_budget(&self, key: &str, window: Duration, max: u32) -> bool {
        self.over_budget_at(key, window, max, 1, Instant::now())
    }

    /// Counts `amount` units for `key`, for budgets measured in bytes rather than calls.
    pub fn over_budget_by(&self, key: &str, window: Duration, max: u32, amount: u32) -> bool {
        self.over_budget_at(key, window, max, amount, Instant::now())
    }

    /// Whether `key` already spent `max` hits in its window; counts nothing.
    pub fn exhausted(&self, key: &str, window: Duration, max: u32) -> bool {
        let Ok(state) = self.state.lock() else {
            return false;
        };
        state
            .hits
            .get(key)
            .is_some_and(|(n, at)| Instant::now().duration_since(*at) < window && *n >= max)
    }

    fn over_budget_at(
        &self,
        key: &str,
        window: Duration,
        max: u32,
        amount: u32,
        now: Instant,
    ) -> bool {
        let Ok(mut state) = self.state.lock() else {
            return false;
        };
        // One sweep per window keeps a flood of keys from making every hit O(n).
        if state
            .swept_at
            .is_none_or(|at| now.duration_since(at) >= window)
        {
            let CounterState { hits, order, .. } = &mut *state;
            hits.retain(|_, (_, at)| now.duration_since(*at) < window);
            order.retain(|(k, at)| hits.get(k).is_some_and(|e| e.1 == *at));
            state.swept_at = Some(now);
        }
        if let Some(entry) = state.hits.get_mut(key) {
            let renewed = now.duration_since(entry.1) >= window;
            if renewed {
                *entry = (0, now);
            }
            entry.0 = entry.0.saturating_add(amount);
            let over = entry.0 > max;
            if renewed {
                state.order.push_back((key.to_owned(), now));
            }
            return over;
        }
        if state.hits.len() >= self.max_keys {
            if self.fail_open {
                return false;
            }
            state.evict_oldest();
        }
        state.hits.insert(key.to_owned(), (amount, now));
        state.order.push_back((key.to_owned(), now));
        amount > max
    }
}

impl Default for Counters {
    fn default() -> Self {
        Self::new(MAX_KEYS)
    }
}

#[derive(Default)]
struct CounterState {
    hits: HashMap<String, (u32, Instant)>,
    // Window starts in arrival order; an entry whose start no longer matches `hits` is stale.
    order: VecDeque<(String, Instant)>,
    swept_at: Option<Instant>,
}

impl CounterState {
    fn evict_oldest(&mut self) {
        while let Some((key, at)) = self.order.pop_front() {
            if self.hits.get(&key).is_some_and(|e| e.1 == at) {
                self.hits.remove(&key);
                return;
            }
        }
    }
}

/// [`Counters`] split over shards by a hash of the key, so unrelated keys rarely share a lock.
pub struct ShardedCounters {
    // Seeded per process, so a client cannot aim its keys at one shard to fill it.
    hasher: RandomState,
    shards: [Counters; SHARDS],
}

impl ShardedCounters {
    /// Counts one hit for `key`; true past its budget.
    pub fn over_budget(&self, key: &str, window: Duration, max: u32) -> bool {
        self.shard(key).over_budget(key, window, max)
    }

    fn shard(&self, key: &str) -> &Counters {
        &self.shards[self.hasher.hash_one(key) as usize % SHARDS]
    }
}

impl Default for ShardedCounters {
    fn default() -> Self {
        Self {
            hasher: RandomState::new(),
            shards: std::array::from_fn(|_| Counters::new(MAX_KEYS / SHARDS)),
        }
    }
}

/// The client's address for logs: the ingress-resolved `RealIp`, or [`UNKNOWN_IP`].
pub fn client_ip(ip: Option<RealIp>) -> String {
    ip.map_or_else(|| UNKNOWN_IP.to_owned(), |ip| ip.0.to_string())
}

/// IPv6 callers own a whole /64, so one host cannot spread over 2^64 keys.
pub fn ip_key(ip: IpAddr) -> String {
    match ip {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => v4.to_string(),
            None => {
                let s = v6.segments();
                format!("{}/64", Ipv6Addr::new(s[0], s[1], s[2], s[3], 0, 0, 0, 0))
            }
        },
    }
}

/// A JSON 429 telling the client when to come back.
pub fn too_many_requests(retry_after: Duration) -> Response {
    let resp = MetaHttpResponse::too_many_requests(TOO_MANY_REQUESTS);
    with_retry_after(resp, retry_after)
}

/// The same 429 with an RFC 6749 error body, which OAuth clients parse.
pub fn oauth_too_many_requests(retry_after: Duration) -> Response {
    let body = serde_json::json!({
        "error": "temporarily_unavailable",
        "error_description": TOO_MANY_REQUESTS,
    });
    let resp = (StatusCode::TOO_MANY_REQUESTS, Json(body)).into_response();
    with_retry_after(resp, retry_after)
}

fn with_retry_after(mut resp: Response, retry_after: Duration) -> Response {
    resp.headers_mut().insert(
        header::RETRY_AFTER,
        HeaderValue::from(retry_after.as_secs().max(1)),
    );
    resp
}

#[cfg(test)]
mod tests {
    use std::net::Ipv4Addr;

    use super::*;

    #[test]
    fn over_budget_trips_after_max_hits_in_the_window() {
        let counters = Counters::default();
        let window = Duration::from_secs(60);
        assert!(!counters.over_budget("ip", window, 2));
        assert!(!counters.over_budget("ip", window, 2));
        assert!(counters.over_budget("ip", window, 2));
        assert!(!counters.over_budget("other", window, 2));
    }

    #[test]
    fn a_full_map_admits_a_new_key_by_evicting_the_oldest() {
        let counters = Counters::new(2);
        let window = Duration::from_secs(60);
        let t0 = Instant::now();
        assert!(!counters.over_budget_at("a", window, 1, 1, t0));
        assert!(!counters.over_budget_at("b", window, 1, 1, t0 + Duration::from_secs(1)));
        assert!(!counters.over_budget_at("c", window, 1, 1, t0 + Duration::from_secs(2)));
        {
            let state = counters.state.lock().unwrap();
            assert_eq!(state.hits.len(), 2);
            assert!(!state.hits.contains_key("a"), "the oldest key is evicted");
            assert!(state.hits.contains_key("b") && state.hits.contains_key("c"));
        }
        assert!(
            counters.over_budget_at("b", window, 1, 1, t0 + Duration::from_secs(3)),
            "a kept key keeps its count"
        );
        assert!(!counters.over_budget_at("a", window, 1, 1, t0 + Duration::from_secs(4)));
        assert!(!counters.state.lock().unwrap().hits.contains_key("b"));
    }

    #[test]
    fn a_full_ip_map_fails_open() {
        let counters = Counters::fail_open(2);
        let window = Duration::from_secs(60);
        let t0 = Instant::now();
        assert!(!counters.over_budget_at("a", window, 1, 1, t0));
        assert!(!counters.over_budget_at("b", window, 1, 1, t0));
        assert!(!counters.over_budget_at("c", window, 1, 1, t0));
        assert!(!counters.over_budget_at("c", window, 1, 1, t0));
        assert!(
            counters.over_budget_at("a", window, 1, 1, t0),
            "keys already tracked keep their budget"
        );
        assert_eq!(counters.state.lock().unwrap().hits.len(), 2);
    }

    #[test]
    fn byte_budget_counts_bytes_not_calls() {
        let counters = Counters::default();
        let window = Duration::from_secs(60);
        assert!(!counters.over_budget_by("org", window, 1000, 600));
        assert!(!counters.over_budget_by("org", window, 1000, 400));
        assert!(counters.over_budget_by("org", window, 1000, 1));
        assert!(!counters.over_budget_by("other", window, 1000, 1000));
        assert!(counters.over_budget_by("big", window, 1000, 1001));
    }

    #[tokio::test]
    async fn too_many_requests_is_json_with_retry_after() {
        for (reply, key, want) in [
            (
                too_many_requests as fn(Duration) -> Response,
                "code",
                serde_json::json!(429),
            ),
            (
                oauth_too_many_requests,
                "error",
                serde_json::json!("temporarily_unavailable"),
            ),
        ] {
            let resp = reply(Duration::from_secs(60));
            assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);
            assert_eq!(resp.headers()[header::RETRY_AFTER], "60");
            let body = axum::body::to_bytes(resp.into_body(), 1024).await.unwrap();
            let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(json[key], want);
            assert_eq!(reply(Duration::ZERO).headers()[header::RETRY_AFTER], "1");
        }
    }

    #[test]
    fn unresolved_clients_log_as_unknown() {
        assert_eq!(client_ip(None), UNKNOWN_IP);
    }

    #[test]
    fn exhausted_reads_the_budget_without_counting() {
        let counters = Counters::default();
        let window = Duration::from_secs(60);
        assert!(!counters.exhausted("slug", window, 2));
        assert!(!counters.over_budget("slug", window, 2));
        assert!(!counters.exhausted("slug", window, 2));
        assert!(!counters.over_budget("slug", window, 2));
        assert!(counters.exhausted("slug", window, 2));
        assert!(counters.exhausted("slug", window, 2), "a peek is not a hit");
        assert!(!counters.exhausted("other", window, 2));
    }

    #[test]
    fn ipv6_addresses_share_a_slash_64_key() {
        let a: IpAddr = "2001:db8:1:2:aaaa::1".parse().unwrap();
        let b: IpAddr = "2001:db8:1:2:bbbb:cccc:dddd:eeee".parse().unwrap();
        let other: IpAddr = "2001:db8:1:3::1".parse().unwrap();
        assert_eq!(ip_key(a), ip_key(b));
        assert_ne!(ip_key(a), ip_key(other));
        assert_eq!(ip_key(a), "2001:db8:1:2::/64");
    }

    #[test]
    fn ipv4_addresses_are_keyed_per_host() {
        let a = IpAddr::V4(Ipv4Addr::new(203, 0, 113, 7));
        let b = IpAddr::V4(Ipv4Addr::new(203, 0, 113, 8));
        assert_ne!(ip_key(a), ip_key(b));
        assert_eq!(ip_key(a), "203.0.113.7");
        let mapped = IpAddr::V6(Ipv4Addr::new(203, 0, 113, 7).to_ipv6_mapped());
        assert_eq!(
            ip_key(mapped),
            "203.0.113.7",
            "a v4-mapped address keys as v4"
        );
    }

    #[test]
    fn a_sharded_key_trips_after_max_hits_in_the_window() {
        let counters = ShardedCounters::default();
        let window = Duration::from_secs(60);
        assert!(!counters.over_budget("ip", window, 2));
        assert!(!counters.over_budget("ip", window, 2));
        assert!(counters.over_budget("ip", window, 2));
    }

    #[test]
    fn keys_in_different_shards_do_not_share_a_count() {
        let counters = ShardedCounters::default();
        let window = Duration::from_secs(60);
        let other = (0..1000)
            .map(|i| format!("k{i}"))
            .find(|k| !std::ptr::eq(counters.shard(k), counters.shard("a")))
            .expect("1000 keys land in more than one of 16 shards");
        assert!(!counters.over_budget("a", window, 1));
        assert!(counters.over_budget("a", window, 1));
        assert!(!counters.over_budget(&other, window, 1));
        let tracked = |key: &str| counters.shard(key).state.lock().unwrap().hits.len();
        assert_eq!((tracked("a"), tracked(&other)), (1, 1));
    }

    #[test]
    fn a_sharded_key_starts_over_in_a_new_window() {
        let counters = ShardedCounters::default();
        let window = Duration::from_secs(60);
        assert!(!counters.over_budget("ip", window, 1));
        assert!(counters.over_budget("ip", window, 1));
        let next_window = Instant::now() + window;
        assert!(
            !counters
                .shard("ip")
                .over_budget_at("ip", window, 1, 1, next_window)
        );
    }
}

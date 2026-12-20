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

//! Live sync of the AI chat list: committed version bumps fanned out to the owner's `/ai/events`
//! streams over core NATS (in process in local mode), and the broker health that makes them poll.

use std::{
    collections::{BTreeMap, HashMap},
    sync::{
        Arc, LazyLock, OnceLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use bytes::Bytes;
use config::{cluster::LOCAL_NODE, metrics, utils::time::now_micros};
use futures::StreamExt;
use infra::table::ai_chat_user_versions::{self, Bumped, Change};
use o2_enterprise::enterprise::common::config::get_config as get_o2_config;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::{Notify, OnceCell, mpsc, watch};

/// A comment line at least this often; the browser aborts a stream silent for 20 s.
pub const KEEPALIVE: Duration = Duration::from_secs(15);
pub const KEEPALIVE_MESSAGE: &[u8] = b": keepalive\n\n";
/// NATS interest can trail a subscribe by ~14 ms (p99.99); this re-read catches writes in between.
pub const ATTACH_REREAD_DELAY: Duration = Duration::from_secs(2);
/// The path org plus up to seven more.
pub const MAX_ORGS_PER_STREAM: usize = 8;
pub const MAX_STREAMS_PER_USER: usize = 8;
/// Closes well before the router's 600 s request timeout; the jitter spreads reconnects.
const LIFETIME_BASE_SECS: u64 = 300;
const LIFETIME_JITTER_SECS: u64 = 60;
const DRAIN_RETRY_MAX_MS: u64 = 3_000;
const STREAM_CHANNEL: usize = 64;
const PUBLISH_QUEUE: usize = 1_024;
const PUBLISH_TIMEOUT: Duration = Duration::from_secs(1);
const RECONCILE_RETRY: Duration = Duration::from_secs(2);
/// A restart's `Disconnected` state lasts milliseconds, so only the connects counter shows it.
const HEALTH_POLL: Duration = Duration::from_secs(1);
const CANARY_ROUND: Duration = Duration::from_secs(5);
const CANARY_JITTER_MS: u64 = 500;
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const SERVER_MAP_TTL: Duration = Duration::from_secs(60);
/// Rounds go on this long after the last local stream ends.
const CANARY_LINGER: Duration = Duration::from_secs(60);
const REREAD_JITTER_MS: u64 = 5_000;
const ADMISSION_RETRY_SECS: (u64, u64) = (1, 5);
/// Far longer than a handshake: a request authenticated before its sign-out cannot register after.
const SIGNED_OUT_MEMORY: Duration = Duration::from_secs(600);
const SUBJECT_ROOT: &str = "ai_chat";

static BUS: LazyLock<Bus> = LazyLock::new(Bus::default);
static PUBLISHER: OnceLock<mpsc::Sender<LiveEvent>> = OnceLock::new();
/// Set when an event could not be queued or sent; the next send asks every node to re-read.
static OVERFLOWED: AtomicBool = AtomicBool::new(false);
static DRAINING: AtomicBool = AtomicBool::new(false);
static STARTED: AtomicBool = AtomicBool::new(false);
static NEXT_STREAM_ID: AtomicU64 = AtomicU64::new(1);
static HEALTH: LazyLock<watch::Sender<LiveHealth>> =
    LazyLock::new(|| watch::channel(LiveHealth::default()).0);
static ADMISSION: LazyLock<Mutex<TokenBucket>> = LazyLock::new(|| {
    let rate = get_o2_config().ai.chat_live_connects_per_sec;
    Mutex::new(TokenBucket::new(rate, Instant::now()))
});

/// A change of `(org, user_id)`'s chat list at `version`; `hint` is the browser hint naming it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LiveEvent {
    pub org: String,
    pub user_id: String,
    pub version: i64,
    pub hint: Option<Value>,
}

impl LiveEvent {
    /// The event of a committed bump; `at_ms` is the hint's time, in ms like every other producer.
    pub fn from_bump(bumped: Bumped, at_ms: i64) -> Self {
        let hint = hint_of(&bumped.org_id, bumped.change, at_ms);
        Self {
            org: bumped.org_id,
            user_id: bumped.user_id,
            version: bumped.version,
            hint,
        }
    }
}

/// One NATS message; the full identity rides along because subjects carry only hashes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Envelope {
    region: String,
    cluster: String,
    event: LiveEvent,
    /// Microseconds, for the fan-out latency metric.
    sent_at: i64,
}

impl Envelope {
    fn is_for(&self, (region, cluster): (&str, &str), (org, user_id): (&str, &str)) -> bool {
        self.region == region
            && self.cluster == cluster
            && self.event.org == org
            && self.event.user_id == user_id
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LiveHealth {
    pub degraded: bool,
}

/// Why a stream re-reads its versions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Trigger {
    Attach,
    Reconnect,
    SlowConsumer,
    Overflow,
    StreamFull,
    Canary,
}

impl Trigger {
    pub fn label(self) -> &'static str {
        match self {
            Self::Attach => "attach",
            Self::Reconnect => "reconnect",
            Self::SlowConsumer => "slow_consumer",
            Self::Overflow => "overflow",
            Self::StreamFull => "stream_full",
            Self::Canary => "canary",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ByeReason {
    MaxAge,
    Drain,
    SignedOut,
}

impl ByeReason {
    pub fn label(self) -> &'static str {
        match self {
            Self::MaxAge => "max_age",
            Self::Drain => "drain",
            Self::SignedOut => "signed_out",
        }
    }
}

/// Why a new stream was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    Draining,
    /// The login signed out while this request was being admitted.
    SignedOut,
    /// The node's or the user's stream cap: the browser falls back to polling.
    Cap,
    /// The connect rate: the browser waits `retry_after_secs` and stays live.
    Admission {
        retry_after_secs: u64,
    },
}

/// Per-node limits on streams.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub max_streams: usize,
    pub max_per_user: usize,
}

/// One message on `/ai/events`, written as a single `data:` JSON line (design §5.2).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "k", rename_all = "snake_case")]
pub enum Wire {
    Hello {
        versions: BTreeMap<String, i64>,
        refused: Vec<String>,
        max_age_s: u64,
        degraded: bool,
    },
    Chat {
        org: String,
        version: i64,
        hint: Value,
    },
    Version {
        org: String,
        version: i64,
    },
    Ctl {
        state: &'static str,
    },
    Bye {
        retry_ms: u64,
        reason: &'static str,
    },
}

impl Wire {
    /// A hinted event is `chat`; a bump without a hint is `version`.
    pub fn of_event(event: &LiveEvent) -> Self {
        match &event.hint {
            Some(hint) => Self::Chat {
                org: event.org.clone(),
                version: event.version,
                hint: hint.clone(),
            },
            None => Self::Version {
                org: event.org.clone(),
                version: event.version,
            },
        }
    }

    pub fn health(health: LiveHealth) -> Self {
        Self::Ctl {
            state: if health.degraded {
                "degraded"
            } else {
                "healthy"
            },
        }
    }

    /// No `event:` or `id:` lines: the browser's line reader takes every `data:` line as JSON.
    pub fn encode(&self) -> Bytes {
        let mut value = serde_json::to_value(self).unwrap_or_else(|_| json!({}));
        if let Some(object) = value.as_object_mut() {
            object.insert("v".to_string(), json!(1));
        }
        Bytes::from(format!("data: {value}\n\n"))
    }
}

/// What reaches a stream through its channel.
#[derive(Debug, Clone, PartialEq)]
pub enum Signal {
    Event { event: LiveEvent, sent_at: i64 },
}

/// State a stream's task shares with the bus; only events go through the bounded channel.
#[derive(Debug, Default)]
pub struct StreamShared {
    reread: Mutex<Option<(Trigger, Instant)>>,
    bye: Mutex<Option<(ByeReason, u64)>>,
    notify: Notify,
}

impl StreamShared {
    /// Wakes when a re-read or a close was asked for.
    pub async fn notified(&self) {
        self.notify.notified().await;
    }

    /// The close asked for, once.
    pub fn take_bye(&self) -> Option<(ByeReason, u64)> {
        self.bye.lock().take()
    }

    pub fn next_reread(&self) -> Option<Instant> {
        self.reread.lock().map(|(_, due)| due)
    }

    /// The re-read due by `now`, once.
    pub fn take_due_reread(&self, now: Instant) -> Option<Trigger> {
        let mut reread = self.reread.lock();
        match *reread {
            Some((trigger, due)) if due <= now => {
                *reread = None;
                Some(trigger)
            }
            _ => None,
        }
    }

    /// Keeps the earliest due time; the trigger is only a metric label.
    fn request_reread(&self, trigger: Trigger, due: Instant) {
        let mut reread = self.reread.lock();
        if reread.is_none_or(|(_, at)| due < at) {
            *reread = Some((trigger, due));
        }
        drop(reread);
        self.notify.notify_one();
    }

    fn close(&self, reason: ByeReason, retry_ms: u64) {
        let mut bye = self.bye.lock();
        if bye.is_none() {
            *bye = Some((reason, retry_ms));
        }
        drop(bye);
        self.notify.notify_one();
    }
}

/// A registered stream; dropping it detaches every org and unsubscribes unused subjects.
pub struct LiveStream {
    pub id: u64,
    pub rx: mpsc::Receiver<Signal>,
    pub shared: Arc<StreamShared>,
    tx: mpsc::Sender<Signal>,
    bus: &'static Bus,
}

impl LiveStream {
    /// Joins `(org, user_id)`'s fan-out; `false` when its NATS subscription failed.
    pub async fn attach(&self, org: &str, user_id: &str) -> bool {
        let nats = !config::get_config().common.local_mode;
        self.bus.attach(self, (org, user_id), nats).await
    }
}

impl Drop for LiveStream {
    fn drop(&mut self) {
        self.bus.release(self.id);
    }
}

/// Local fan-out of `(org, user_id)` topics to streams, and the registry drains and sign-outs use.
#[derive(Default)]
pub struct Bus {
    state: Mutex<BusState>,
}

impl Bus {
    fn open(
        &'static self,
        (user, auth_handle): (&str, Option<String>),
        orgs: usize,
        limits: Limits,
        admit: impl FnOnce(usize) -> Result<(), u64>,
    ) -> Result<LiveStream, Refusal> {
        if DRAINING.load(Ordering::Acquire) {
            return Err(Refusal::Draining);
        }
        let mut state = self.state.lock();
        if let Some(handle) = auth_handle.as_deref()
            && state
                .signed_out
                .get(handle)
                .is_some_and(|at| at.elapsed() < SIGNED_OUT_MEMORY)
        {
            return Err(Refusal::SignedOut);
        }
        let mine = state.per_user.get(user).copied().unwrap_or(0);
        if state.streams.len() >= limits.max_streams || mine >= limits.max_per_user {
            return Err(Refusal::Cap);
        }
        admit(orgs).map_err(|retry_after_secs| Refusal::Admission { retry_after_secs })?;
        let id = NEXT_STREAM_ID.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel(STREAM_CHANNEL);
        let shared = Arc::new(StreamShared::default());
        state.streams.insert(
            id,
            StreamInfo {
                user: user.to_string(),
                auth_handle,
                topics: Vec::new(),
                shared: shared.clone(),
            },
        );
        *state.per_user.entry(user.to_string()).or_default() += 1;
        Ok(LiveStream {
            id,
            rx,
            shared,
            tx,
            bus: self,
        })
    }

    async fn attach(&self, stream: &LiveStream, (org, user_id): (&str, &str), nats: bool) -> bool {
        let key = (org.to_string(), user_id.to_string());
        let sub = {
            let mut state = self.state.lock();
            let Some(info) = state.streams.get_mut(&stream.id) else {
                return false;
            };
            if info.topics.contains(&key) {
                return true;
            }
            info.topics.push(key.clone());
            let shared = info.shared.clone();
            let topic = state.topics.entry(key.clone()).or_default();
            topic.members.insert(stream.id, (stream.tx.clone(), shared));
            topic.nats.clone()
        };
        metrics::AI_LIVE_STREAMS.with_label_values(&[org]).inc();
        if !nats {
            return true;
        }
        // Awaited by every stream, so none reads its version before the subject is subscribed.
        *sub.ready.get_or_init(|| subscribe(&sub, key)).await
    }

    /// Delivers `event` to the local streams of its topic; a full stream re-reads instead.
    fn deliver(&self, event: &LiveEvent, sent_at: i64) {
        let state = self.state.lock();
        let Some(topic) = state
            .topics
            .get(&(event.org.clone(), event.user_id.clone()))
        else {
            return;
        };
        for (tx, shared) in topic.members.values() {
            let signal = Signal::Event {
                event: event.clone(),
                sent_at,
            };
            if let Err(mpsc::error::TrySendError::Full(_)) = tx.try_send(signal) {
                shared.request_reread(Trigger::StreamFull, Instant::now());
                metrics::AI_LIVE_EVENTS_TOTAL
                    .with_label_values(&["dropped"])
                    .inc();
            }
        }
    }

    /// Asks every stream to re-read, spread over `jitter_ms` so the database sees no burst.
    fn reread_all(&self, trigger: Trigger, jitter_ms: u64) {
        let now = Instant::now();
        for info in self.state.lock().streams.values() {
            let delay = if jitter_ms == 0 {
                0
            } else {
                rand::random_range(0..=jitter_ms)
            };
            info.shared
                .request_reread(trigger, now + Duration::from_millis(delay));
        }
    }

    fn close_where(&self, reason: ByeReason, keep: impl Fn(&StreamInfo) -> bool) -> usize {
        let state = self.state.lock();
        let mut closed = 0;
        for info in state.streams.values().filter(|info| keep(info)) {
            let retry_ms = match reason {
                ByeReason::Drain => rand::random_range(0..=DRAIN_RETRY_MAX_MS),
                _ => 0,
            };
            info.shared.close(reason, retry_ms);
            closed += 1;
        }
        closed
    }

    /// Closes the login's streams and refuses its new ones; one lock, so no stream slips between.
    fn sign_out(&self, auth_handle: &str, now: Instant) -> usize {
        let mut state = self.state.lock();
        state
            .signed_out
            .retain(|_, at| now.duration_since(*at) < SIGNED_OUT_MEMORY);
        state.signed_out.insert(auth_handle.to_string(), now);
        let mut closed = 0;
        for info in state.streams.values() {
            if info.auth_handle.as_deref() == Some(auth_handle) {
                info.shared.close(ByeReason::SignedOut, 0);
                closed += 1;
            }
        }
        closed
    }

    fn release(&self, id: u64) {
        let mut state = self.state.lock();
        let Some(info) = state.streams.remove(&id) else {
            return;
        };
        if let Some(count) = state.per_user.get_mut(&info.user) {
            *count -= 1;
            if *count == 0 {
                state.per_user.remove(&info.user);
            }
        }
        for key in &info.topics {
            metrics::AI_LIVE_STREAMS.with_label_values(&[&key.0]).dec();
            let empty = state.topics.get_mut(key).is_some_and(|topic| {
                topic.members.remove(&id);
                topic.members.is_empty()
            });
            if empty {
                state.topics.remove(key);
            }
        }
        if state.streams.is_empty() {
            state.last_stream_end = Some(Instant::now());
        }
    }

    /// Canary rounds run while a stream is open here and for a while after the last one ends.
    fn wants_canary(&self, now: Instant) -> bool {
        let state = self.state.lock();
        !state.streams.is_empty()
            || state
                .last_stream_end
                .is_some_and(|at| now.duration_since(at) < CANARY_LINGER)
    }
}

#[derive(Default)]
struct BusState {
    streams: HashMap<u64, StreamInfo>,
    topics: HashMap<TopicKey, Topic>,
    per_user: HashMap<String, usize>,
    last_stream_end: Option<Instant>,
    /// Logins signed out within `SIGNED_OUT_MEMORY`.
    signed_out: HashMap<String, Instant>,
}

/// `(org, user_id)`.
type TopicKey = (String, String);

struct StreamInfo {
    user: String,
    auth_handle: Option<String>,
    topics: Vec<TopicKey>,
    shared: Arc<StreamShared>,
}

#[derive(Default)]
struct Topic {
    members: HashMap<u64, (mpsc::Sender<Signal>, Arc<StreamShared>)>,
    nats: Arc<NatsSub>,
}

/// A topic's NATS subscription; the last stream's detach drops it, which unsubscribes.
#[derive(Default)]
struct NatsSub {
    ready: OnceCell<bool>,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl Drop for NatsSub {
    fn drop(&mut self) {
        if let Some(task) = self.task.lock().take() {
            task.abort();
        }
    }
}

/// Connect admission per node: `rate` org attaches a second, bursting to twice that.
#[derive(Debug, Clone, PartialEq)]
struct TokenBucket {
    rate: f64,
    burst: f64,
    tokens: f64,
    at: Instant,
}

impl TokenBucket {
    fn new(rate: u32, now: Instant) -> Self {
        let rate = f64::from(rate);
        // Never below one full connect, or an eight-org stream could never be admitted.
        let burst = (2.0 * rate).max(MAX_ORGS_PER_STREAM as f64);
        Self {
            rate,
            burst,
            tokens: burst,
            at: now,
        }
    }

    /// Takes `n` tokens; a rate of 0 admits everything.
    fn take(&mut self, n: usize, now: Instant) -> bool {
        if self.rate <= 0.0 {
            return true;
        }
        let elapsed = now.saturating_duration_since(self.at).as_secs_f64();
        self.tokens = (self.tokens + elapsed * self.rate).min(self.burst);
        self.at = now;
        let n = n as f64;
        if self.tokens < n {
            return false;
        }
        self.tokens -= n;
        true
    }
}

/// The heartbeat canary's memory: which NATS server each peer last answered from.
#[derive(Debug, Default)]
struct CanaryState {
    servers: HashMap<String, (String, Instant)>,
    degraded: bool,
}

impl CanaryState {
    fn learn(&mut self, node: &str, server: &str, now: Instant) {
        self.servers
            .insert(node.to_string(), (server.to_string(), now));
    }

    /// A stale entry still routes: a peer cut off by a partition never refreshes its own entry.
    fn known_server(&self, peer: &str) -> Option<&str> {
        self.servers.get(peer).map(|(server, _)| server.as_str())
    }

    fn is_fresh(&self, peer: &str, now: Instant) -> bool {
        self.servers
            .get(peer)
            .is_some_and(|(_, at)| now.duration_since(*at) < SERVER_MAP_TTL)
    }

    /// Drops nodes that left the roster, so the map stays the size of the cluster.
    fn forget_departed(&mut self, peers: &[String], own: &str) {
        self.servers
            .retain(|node, _| node == own || peers.iter().any(|peer| peer == node));
    }

    /// One random peer per other server, plus one peer whose server is unknown or stale.
    fn plan(
        &self,
        peers: &[String],
        own_server: &str,
        now: Instant,
        pick: &mut impl FnMut(usize) -> usize,
    ) -> CanaryPlan {
        let mut by_server: BTreeMap<&str, Vec<&String>> = BTreeMap::new();
        let mut unknown = Vec::new();
        for peer in peers {
            if !self.is_fresh(peer, now) {
                unknown.push(peer);
            }
            if let Some(server) = self.known_server(peer)
                && server != own_server
            {
                by_server.entry(server).or_default().push(peer);
            }
        }
        let route = by_server
            .into_iter()
            .map(|(server, peers)| (server.to_string(), peers[pick(peers.len())].clone()))
            .collect();
        let discovery = (!unknown.is_empty()).then(|| unknown[pick(unknown.len())].clone());
        CanaryPlan { route, discovery }
    }

    /// Another peer last seen on `server`, to tell a broken path from one broken peer.
    fn confirm_peer(
        &self,
        server: &str,
        failed: &str,
        peers: &[String],
        pick: &mut impl FnMut(usize) -> usize,
    ) -> Option<String> {
        let others: Vec<&String> = peers
            .iter()
            .filter(|peer| peer.as_str() != failed && self.known_server(peer) == Some(server))
            .collect();
        (!others.is_empty()).then(|| others[pick(others.len())].clone())
    }

    /// `Some(degraded)` when the round changed the health.
    fn finish_round(&mut self, passed: bool) -> Option<bool> {
        if passed == self.degraded {
            self.degraded = !passed;
            return Some(self.degraded);
        }
        None
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct CanaryPlan {
    /// `(server, peer)`.
    route: Vec<(String, String)>,
    discovery: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProbeKind {
    Own,
    Route,
    Confirm,
    Discovery,
}

impl ProbeKind {
    fn label(self) -> &'static str {
        match self {
            Self::Own => "self",
            Self::Route => "route",
            Self::Confirm => "confirm",
            Self::Discovery => "discovery",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct HeartbeatReply {
    node: String,
    server: String,
}

/// Wires the writers' bumps, the sign-out hook and the background tasks; call once at start-up.
pub fn init() {
    if STARTED.swap(true, Ordering::AcqRel) {
        return;
    }
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        STARTED.store(false, Ordering::Release);
        return;
    };
    let (tx, rx) = mpsc::channel(PUBLISH_QUEUE);
    if PUBLISHER.set(tx).is_ok() {
        runtime.spawn(run_publisher(rx));
    }
    ai_chat_user_versions::set_announcer(announce_bump);
    o2_enterprise::enterprise::ai::chat::lease::on_sign_out(end_streams_for_login);
    if !flag_on() {
        return;
    }
    if !namespace_ok() {
        log::warn!(
            "[AI-LIVE] live sync stays off: super cluster is on and ZO_CLUSTER_NAME is empty, so \
             two regions could share one NATS namespace"
        );
        return;
    }
    if !config::get_config().common.local_mode {
        runtime.spawn(supervise_health());
    }
}

/// `O2_AI_CHAT_LIVE_SYNC`; writers publish whatever it says.
pub fn flag_on() -> bool {
    get_o2_config().ai.chat_live_sync
}

/// Two super-cluster regions may share NATS, so each needs an explicit cluster name.
pub fn namespace_ok() -> bool {
    !get_o2_config().super_cluster.enabled || !config::get_config().common.cluster_name.is_empty()
}

/// Registers a stream of `user` across `orgs` orgs, under the node's caps and connect rate.
pub fn open(user: &str, auth_handle: Option<String>, orgs: usize) -> Result<LiveStream, Refusal> {
    let o2 = get_o2_config();
    let limits = Limits {
        max_streams: o2.ai.chat_live_max_streams,
        max_per_user: MAX_STREAMS_PER_USER,
    };
    let admit = |n| {
        if ADMISSION.lock().take(n, Instant::now()) {
            Ok(())
        } else {
            Err(rand::random_range(
                ADMISSION_RETRY_SECS.0..=ADMISSION_RETRY_SECS.1,
            ))
        }
    };
    let opened = BUS.open((user, auth_handle), orgs, limits, admit);
    if let Err(refusal) = &opened {
        let reason = match refusal {
            Refusal::Draining => "drain",
            Refusal::SignedOut => "signed_out",
            Refusal::Cap => "cap",
            Refusal::Admission { .. } => "admission",
        };
        count_close(reason);
    }
    opened
}

/// Queues `event` for delivery; never blocks, and a full queue makes every node re-read.
pub fn publish(event: LiveEvent) {
    let Some(tx) = PUBLISHER.get() else {
        return;
    };
    if let Err(mpsc::error::TrySendError::Full(_)) = tx.try_send(event) {
        OVERFLOWED.store(true, Ordering::Release);
        metrics::AI_LIVE_EVENTS_TOTAL
            .with_label_values(&["overflow"])
            .inc();
    }
}

pub fn health() -> watch::Receiver<LiveHealth> {
    HEALTH.subscribe()
}

/// Shutdown, first step: new streams get `503 draining`.
pub fn begin_drain() {
    DRAINING.store(true, Ordering::Release);
}

/// Shutdown, once the node is unscheduled: open streams reconnect elsewhere over 0-3 s.
pub fn drain_streams() {
    let closed = BUS.close_where(ByeReason::Drain, |_| true);
    if closed > 0 {
        log::info!("[AI-LIVE] draining {closed} live-sync streams");
    }
}

pub fn is_draining() -> bool {
    DRAINING.load(Ordering::Acquire)
}

/// Ends the streams of a login that signed out on any node.
pub fn end_streams_for_login(auth_handle: &str) {
    BUS.sign_out(auth_handle, Instant::now());
}

/// `{prefix}ai_chat.{ns}.u.{hash of org and user}`: the only builder of a user's subject.
pub fn user_subject(org_id: &str, user_id: &str) -> String {
    user_subject_in(&subject_base(), org_id, user_id)
}

/// The canary subject a node answers on.
pub fn hb_subject(node: &str) -> String {
    hb_subject_in(&subject_base(), node)
}

/// A stream's lifetime: 300 s plus up to 60 s, drawn anew for every stream.
pub fn lifetime() -> Duration {
    Duration::from_secs(LIFETIME_BASE_SECS + rand::random_range(0..=LIFETIME_JITTER_SECS))
}

pub fn count_close(reason: &str) {
    metrics::AI_LIVE_STREAM_CLOSES_TOTAL
        .with_label_values(&[reason])
        .inc();
}

pub fn count_reread(trigger: Trigger, moved: bool) {
    let moved = if moved { "true" } else { "false" };
    metrics::AI_LIVE_REREADS_TOTAL
        .with_label_values(&[trigger.label(), moved])
        .inc();
}

/// An event written to a stream: counts it and its publish-to-write latency.
pub fn count_sent(sent_at: i64) {
    metrics::AI_LIVE_EVENTS_TOTAL
        .with_label_values(&["sent"])
        .inc();
    let seconds = (now_micros() - sent_at).max(0) as f64 / 1_000_000.0;
    metrics::AI_LIVE_FANOUT_SECONDS.observe(seconds);
}

fn announce_bump(bumped: Bumped) {
    publish(LiveEvent::from_bump(bumped, now_micros() / 1_000));
}

/// The browser hint of a change, in the shapes `toHint` and `otherHint` accept.
fn hint_of(org: &str, change: Change, at: i64) -> Option<Value> {
    let hint = match change {
        Change::TurnStarted {
            session_id,
            turn_id,
        } => json!({"v": 1, "type": "turn_started", "org": org, "sid": session_id,
                    "turnId": turn_id, "origin": "chat", "at": at}),
        Change::TurnEnded {
            session_id,
            turn_id,
            status,
        } => json!({"v": 1, "type": "turn_ended", "org": org, "sid": session_id,
                    "turnId": turn_id, "status": status, "at": at}),
        // A card is not tied to a turn id on this path; the card id stands in for it.
        Change::ApprovalPending {
            session_id,
            card_id,
        } => json!({"v": 1, "type": "approval_pending", "sid": session_id, "turnId": card_id,
                    "callId": card_id, "at": at}),
        Change::ApprovalResolved {
            session_id,
            card_id,
            approved,
        } => json!({"v": 1, "type": "approval_resolved", "sid": session_id, "callId": card_id,
                    "approved": approved, "at": at}),
        Change::History { session_id, op } => {
            json!({"v": 1, "type": "history_changed", "sid": session_id, "op": op, "at": at})
        }
        Change::List { session_id, reason } => {
            json!({"v": 1, "type": "list_changed", "sid": session_id, "reason": reason, "at": at})
        }
        Change::Quiet => return None,
    };
    Some(hint)
}

async fn run_publisher(mut rx: mpsc::Receiver<LiveEvent>) {
    loop {
        // A failed reconcile retries on its own; waiting for the next write could take hours.
        let next = if OVERFLOWED.load(Ordering::Acquire) {
            tokio::time::timeout(RECONCILE_RETRY, rx.recv()).await
        } else {
            Ok(rx.recv().await)
        };
        let local = config::get_config().common.local_mode;
        let event = match next {
            Ok(Some(event)) => event,
            Ok(None) => return,
            Err(_) => {
                if OVERFLOWED.swap(false, Ordering::AcqRel) {
                    reconcile(local).await;
                }
                continue;
            }
        };
        let sent_at = now_micros();
        // Degraded NATS may not loop a node's own publish back, so local streams get it directly.
        if local || HEALTH.borrow().degraded {
            BUS.deliver(&event, sent_at);
        }
        if !local {
            let subject = user_subject(&event.org, &event.user_id);
            let envelope = Envelope {
                region: region(),
                cluster: config::get_cluster_name(),
                event,
                sent_at,
            };
            let sent = match serde_json::to_vec(&envelope) {
                Ok(payload) => publish_nats(subject, payload).await,
                Err(_) => true,
            };
            if !sent {
                OVERFLOWED.store(true, Ordering::Release);
            }
        }
        if OVERFLOWED.swap(false, Ordering::AcqRel) {
            reconcile(local).await;
        }
    }
}

/// After lost events, every node re-reads its streams' versions.
async fn reconcile(local: bool) {
    if local {
        BUS.reread_all(Trigger::Overflow, REREAD_JITTER_MS);
        return;
    }
    if !publish_nats(reconcile_subject(), Vec::new()).await {
        OVERFLOWED.store(true, Ordering::Release);
    }
}

async fn publish_nats(subject: String, payload: Vec<u8>) -> bool {
    let Ok(client) = infra::db::nats::try_get_nats_client().await else {
        return false;
    };
    let sent = tokio::time::timeout(PUBLISH_TIMEOUT, client.publish(subject, payload.into())).await;
    matches!(sent, Ok(Ok(())))
}

async fn subscribe(sub: &NatsSub, key: TopicKey) -> bool {
    let client = match infra::db::nats::try_get_nats_client().await {
        Ok(client) => client,
        Err(e) => {
            log::warn!("[AI-LIVE] no NATS client for a live-sync subscription: {e}");
            return false;
        }
    };
    let subscriber = match client.subscribe(user_subject(&key.0, &key.1)).await {
        Ok(subscriber) => subscriber,
        Err(e) => {
            log::warn!("[AI-LIVE] cannot subscribe for live sync: {e}");
            return false;
        }
    };
    // Sends the SUB; S11 showed this proves nothing on the server, hence the 2 s re-read.
    let _ = client.flush().await;
    *sub.task.lock() = Some(tokio::spawn(forward(subscriber, key)));
    true
}

async fn forward(mut subscriber: async_nats::Subscriber, (org, user_id): TopicKey) {
    let (region, cluster) = (region(), config::get_cluster_name());
    while let Some(message) = subscriber.next().await {
        let Ok(envelope) = serde_json::from_slice::<Envelope>(&message.payload) else {
            continue;
        };
        // A hash collision or a foreign region costs one dropped message, never a wrong delivery.
        if !envelope.is_for(
            (region.as_str(), cluster.as_str()),
            (org.as_str(), user_id.as_str()),
        ) {
            metrics::AI_LIVE_EVENTS_TOTAL
                .with_label_values(&["dropped"])
                .inc();
            continue;
        }
        BUS.deliver(&envelope.event, envelope.sent_at);
    }
}

async fn supervise_health() {
    loop {
        if let Err(e) = watch_health().await {
            log::warn!("[AI-LIVE] live-sync health watch stopped: {e}; restarting");
        }
        tokio::time::sleep(HEALTH_POLL).await;
    }
}

/// D13: the connects counter, slow consumers, reconciles, and the heartbeat canary.
async fn watch_health() -> anyhow::Result<()> {
    let client = infra::db::nats::try_get_nats_client()
        .await
        .map_err(|e| anyhow::anyhow!("{e}"))?
        .clone();
    let mut heartbeats = client.subscribe(hb_subject(&LOCAL_NODE.uuid)).await?;
    let mut reconciles = client.subscribe(reconcile_subject()).await?;
    let stats = client.statistics();
    let mut connects = stats.connects.load(Ordering::Acquire);
    let mut slow = infra::db::nats::slow_consumer_events();
    let canary = Arc::new(Mutex::new(CanaryState::default()));
    let mut poll = tokio::time::interval(HEALTH_POLL);
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut next_round = Instant::now() + round_delay();
    let mut round: Option<tokio::task::JoinHandle<bool>> = None;
    loop {
        tokio::select! {
            message = heartbeats.next() => {
                let Some(message) = message else {
                    anyhow::bail!("the heartbeat subscription closed");
                };
                if let Some(reply) = message.reply {
                    tokio::spawn(answer_heartbeat(client.clone(), reply));
                }
            }
            message = reconciles.next() => {
                if message.is_none() {
                    anyhow::bail!("the reconcile subscription closed");
                }
                BUS.reread_all(Trigger::Overflow, REREAD_JITTER_MS);
            }
            passed = async { round.as_mut().expect("guarded").await }, if round.is_some() => {
                round = None;
                let changed = canary.lock().finish_round(passed.unwrap_or(false));
                if let Some(degraded) = changed {
                    set_degraded(degraded);
                }
            }
            _ = poll.tick() => {
                let now_connects = stats.connects.load(Ordering::Acquire);
                if now_connects != connects {
                    connects = now_connects;
                    log::info!("[AI-LIVE] NATS reconnected; live streams re-read their versions");
                    BUS.reread_all(Trigger::Reconnect, 0);
                }
                let now_slow = infra::db::nats::slow_consumer_events();
                if now_slow != slow {
                    slow = now_slow;
                    BUS.reread_all(Trigger::SlowConsumer, REREAD_JITTER_MS);
                }
                let now = Instant::now();
                if round.is_none() && now >= next_round && BUS.wants_canary(now) {
                    round = Some(tokio::spawn(run_round(client.clone(), canary.clone())));
                    next_round = now + round_delay();
                }
            }
        }
    }
}

fn set_degraded(degraded: bool) {
    log::warn!("[AI-LIVE] live-sync fan-out degraded: {degraded}");
    metrics::AI_LIVE_DEGRADED.set(i64::from(degraded));
    HEALTH.send_replace(LiveHealth { degraded });
    BUS.reread_all(Trigger::Canary, 0);
}

async fn answer_heartbeat(client: async_nats::Client, reply: async_nats::Subject) {
    let answer = HeartbeatReply {
        node: LOCAL_NODE.uuid.clone(),
        server: client.server_info().server_name,
    };
    if let Ok(payload) = serde_json::to_vec(&answer) {
        let _ = client.publish(reply, payload.into()).await;
    }
}

/// One canary round: the self probe, one route probe per other server, one discovery probe.
async fn run_round(client: async_nats::Client, canary: Arc<Mutex<CanaryState>>) -> bool {
    let own = LOCAL_NODE.uuid.clone();
    let peers: Vec<String> = infra::cluster::get_cached_online_ingester_nodes()
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|node| node.uuid)
        .filter(|uuid| *uuid != own)
        .collect();
    let own_ok = probe(&client, &own, ProbeKind::Own, &canary).await;
    let own_server = client.server_info().server_name;
    let mut pick = |n: usize| rand::random_range(0..n);
    let plan = {
        let mut canary = canary.lock();
        canary.forget_departed(&peers, &own);
        canary.plan(&peers, &own_server, Instant::now(), &mut pick)
    };
    if let Some(peer) = &plan.discovery {
        probe(&client, peer, ProbeKind::Discovery, &canary).await;
    }
    let mut broken = false;
    for (server, peer) in &plan.route {
        if probe(&client, peer, ProbeKind::Route, &canary).await {
            continue;
        }
        let second = canary.lock().confirm_peer(server, peer, &peers, &mut pick);
        let confirmed = match second {
            Some(second) => probe(&client, &second, ProbeKind::Confirm, &canary).await,
            None => false,
        };
        if !confirmed {
            log::warn!("[AI-LIVE] the NATS path to server {server} failed the canary");
            broken = true;
        }
    }
    own_ok && !broken
}

/// A request to `node`'s heartbeat subject; a reply teaches the canary that node's server.
async fn probe(
    client: &async_nats::Client,
    node: &str,
    kind: ProbeKind,
    canary: &Mutex<CanaryState>,
) -> bool {
    // A per-probe inbox unsubscribes on drop; the shared one keeps a timed-out request's entry.
    let request = client.send_request(
        hb_subject(node),
        async_nats::Request::new()
            .payload(Bytes::new())
            .inbox(client.new_inbox())
            .timeout(Some(PROBE_TIMEOUT)),
    );
    let result = match tokio::time::timeout(PROBE_TIMEOUT, request).await {
        Ok(Ok(reply)) => {
            if let Ok(answer) = serde_json::from_slice::<HeartbeatReply>(&reply.payload) {
                canary
                    .lock()
                    .learn(&answer.node, &answer.server, Instant::now());
            }
            "ok"
        }
        Ok(Err(e)) if e.kind() == async_nats::RequestErrorKind::NoResponders => "no_responders",
        _ => "timeout",
    };
    metrics::AI_LIVE_CANARY_PROBES_TOTAL
        .with_label_values(&[kind.label(), result])
        .inc();
    result == "ok"
}

fn round_delay() -> Duration {
    let jitter = rand::random_range(0..=2 * CANARY_JITTER_MS);
    CANARY_ROUND + Duration::from_millis(jitter) - Duration::from_millis(CANARY_JITTER_MS)
}

fn user_subject_in(base: &str, org_id: &str, user_id: &str) -> String {
    format!("{base}.u.{}", short_hash(&[org_id, user_id]))
}

fn hb_subject_in(base: &str, node: &str) -> String {
    format!("{base}.hb.{}", token(node))
}

fn reconcile_subject() -> String {
    format!("{}.reconcile", subject_base())
}

/// `{prefix}ai_chat.{ns}`, `ns` hashing region and cluster so regions sharing NATS never mix.
fn subject_base() -> String {
    let prefix = token(&config::get_config().nats.prefix);
    let (region, cluster) = (region(), config::get_cluster_name());
    let ns = short_hash(&[region.as_str(), cluster.as_str()]);
    format!("{prefix}{SUBJECT_ROOT}.{ns}")
}

fn region() -> String {
    get_o2_config().super_cluster.region.clone()
}

/// The first 16 hex chars of sha256 over `parts` joined by NUL, which no part can contain.
fn short_hash(parts: &[&str]) -> String {
    let mut hasher = Sha256::new();
    for (i, part) in parts.iter().enumerate() {
        if i > 0 {
            hasher.update([0u8]);
        }
        hasher.update(part.as_bytes());
    }
    hasher.finalize()[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// `raw` with every character a subject token forbids replaced by `_`.
fn token(raw: &str) -> String {
    raw.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn leaked_bus() -> &'static Bus {
        Box::leak(Box::new(Bus::default()))
    }

    fn limits() -> Limits {
        Limits {
            max_streams: 10,
            max_per_user: 2,
        }
    }

    fn open_on(bus: &'static Bus, user: &str) -> LiveStream {
        bus.open((user, Some(format!("h-{user}"))), 1, limits(), |_| Ok(()))
            .unwrap()
    }

    fn event(org: &str, user_id: &str, version: i64) -> LiveEvent {
        LiveEvent {
            org: org.into(),
            user_id: user_id.into(),
            version,
            hint: None,
        }
    }

    #[tokio::test]
    async fn the_bus_delivers_only_to_the_streams_of_that_org_and_user() {
        let bus = leaked_bus();
        let mut mine = open_on(bus, "u1");
        let mut other = open_on(bus, "u2");
        assert!(bus.attach(&mine, ("o", "u1"), false).await);
        assert!(bus.attach(&other, ("o", "u2"), false).await);
        bus.deliver(&event("o", "u1", 7), 1);
        bus.deliver(&event("p", "u1", 8), 1);
        let Some(Signal::Event { event: got, .. }) = mine.rx.try_recv().ok() else {
            panic!("no event");
        };
        assert_eq!(got.version, 7);
        assert!(mine.rx.try_recv().is_err());
        assert!(other.rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn a_full_stream_rereads_instead_of_blocking_the_bus() {
        let bus = leaked_bus();
        let stream = open_on(bus, "u1");
        bus.attach(&stream, ("o", "u1"), false).await;
        for version in 0..=STREAM_CHANNEL as i64 {
            bus.deliver(&event("o", "u1", version), 1);
        }
        assert_eq!(
            stream.shared.take_due_reread(Instant::now()),
            Some(Trigger::StreamFull)
        );
        assert_eq!(stream.shared.take_due_reread(Instant::now()), None);
    }

    #[tokio::test]
    async fn dropping_the_last_stream_removes_its_topic() {
        let bus = leaked_bus();
        let first = open_on(bus, "u1");
        let second = open_on(bus, "u1");
        bus.attach(&first, ("o", "u1"), false).await;
        bus.attach(&second, ("o", "u1"), false).await;
        drop(first);
        assert_eq!(bus.state.lock().topics.len(), 1);
        drop(second);
        let state = bus.state.lock();
        assert!(state.topics.is_empty() && state.streams.is_empty());
        assert!(state.per_user.is_empty());
        assert!(state.last_stream_end.is_some());
    }

    #[test]
    fn streams_are_capped_per_user_and_per_node() {
        let bus = leaked_bus();
        let _a = open_on(bus, "u1");
        let _b = open_on(bus, "u1");
        let third = bus.open(("u1", None), 1, limits(), |_| Ok(()));
        assert_eq!(third.err(), Some(Refusal::Cap));
        let full = Limits {
            max_streams: 2,
            max_per_user: 8,
        };
        let other = bus.open(("u2", None), 1, full, |_| Ok(()));
        assert_eq!(other.err(), Some(Refusal::Cap));
    }

    #[test]
    fn a_capped_stream_spends_no_admission_token() {
        let bus = leaked_bus();
        let _a = open_on(bus, "u1");
        let _b = open_on(bus, "u1");
        let mut asked = false;
        let refused = bus.open(("u1", None), 1, limits(), |_| {
            asked = true;
            Ok(())
        });
        assert!(refused.is_err() && !asked);
        let admission = bus.open(("u2", None), 3, limits(), |n| {
            assert_eq!(n, 3);
            Err(4)
        });
        assert_eq!(
            admission.err(),
            Some(Refusal::Admission {
                retry_after_secs: 4
            })
        );
    }

    #[test]
    fn sign_out_closes_only_that_login_and_drain_closes_all() {
        let bus = leaked_bus();
        let a = open_on(bus, "u1");
        let b = open_on(bus, "u2");
        bus.sign_out("h-u1", Instant::now());
        assert_eq!(a.shared.take_bye(), Some((ByeReason::SignedOut, 0)));
        assert_eq!(b.shared.take_bye(), None);
        let late = bus.open(("u1", Some("h-u1".to_string())), 1, limits(), |_| Ok(()));
        assert_eq!(late.err(), Some(Refusal::SignedOut));
        bus.close_where(ByeReason::Drain, |_| true);
        let (reason, retry_ms) = b.shared.take_bye().unwrap();
        assert_eq!(reason, ByeReason::Drain);
        assert!(retry_ms <= DRAIN_RETRY_MAX_MS);
    }

    #[test]
    fn a_reread_keeps_the_earliest_due_time() {
        let shared = StreamShared::default();
        let now = Instant::now();
        shared.request_reread(Trigger::SlowConsumer, now + Duration::from_secs(3));
        shared.request_reread(Trigger::Reconnect, now);
        shared.request_reread(Trigger::Overflow, now + Duration::from_secs(5));
        assert_eq!(shared.next_reread(), Some(now));
        assert_eq!(shared.take_due_reread(now), Some(Trigger::Reconnect));
        assert_eq!(shared.next_reread(), None);
    }

    #[test]
    fn the_bucket_admits_a_burst_then_the_rate() {
        let start = Instant::now();
        let mut bucket = TokenBucket::new(50, start);
        assert!(bucket.take(100, start));
        assert!(!bucket.take(1, start));
        assert!(!bucket.take(50, start + Duration::from_millis(500)));
        assert!(bucket.take(50, start + Duration::from_secs(1)));
        let mut slow = TokenBucket::new(1, start);
        assert!(slow.take(MAX_ORGS_PER_STREAM, start));
        assert!(TokenBucket::new(0, start).take(10_000, start));
    }

    #[test]
    fn wire_messages_are_single_data_lines_of_versioned_json() {
        let hello = Wire::Hello {
            versions: BTreeMap::from([("default".to_string(), 42), ("ops".to_string(), 7)]),
            refused: vec![],
            max_age_s: 331,
            degraded: false,
        };
        let encoded = hello.encode();
        let text = std::str::from_utf8(&encoded).unwrap();
        assert!(
            text.starts_with("data: {") && text.ends_with("}\n\n"),
            "{text}"
        );
        assert_eq!(text.matches('\n').count(), 2);
        let parsed: Value = serde_json::from_str(&text["data: ".len()..]).unwrap();
        assert_eq!(
            parsed,
            json!({"v": 1, "k": "hello", "versions": {"default": 42, "ops": 7},
                   "refused": [], "max_age_s": 331, "degraded": false})
        );
        let decode = |wire: Wire| -> Value {
            let bytes = wire.encode();
            serde_json::from_str(&std::str::from_utf8(&bytes).unwrap()["data: ".len()..]).unwrap()
        };
        assert_eq!(
            decode(Wire::of_event(&event("ops", "u", 8))),
            json!({"v": 1, "k": "version", "org": "ops", "version": 8})
        );
        assert_eq!(
            decode(Wire::health(LiveHealth { degraded: true })),
            json!({"v": 1, "k": "ctl", "state": "degraded"})
        );
        assert_eq!(
            decode(Wire::Bye {
                retry_ms: 0,
                reason: ByeReason::MaxAge.label()
            }),
            json!({"v": 1, "k": "bye", "retry_ms": 0, "reason": "max_age"})
        );
    }

    #[test]
    fn bumps_carry_the_hints_the_browser_validates() {
        let bumped = |change| Bumped {
            org_id: "default".into(),
            user_id: "u".into(),
            version: 43,
            change,
        };
        let started = LiveEvent::from_bump(
            bumped(Change::TurnStarted {
                session_id: "s".into(),
                turn_id: "t".into(),
            }),
            1_764_501_239_000,
        );
        let wire = Wire::of_event(&started).encode();
        let parsed: Value =
            serde_json::from_str(&std::str::from_utf8(&wire).unwrap()["data: ".len()..]).unwrap();
        assert_eq!(
            parsed,
            json!({"v": 1, "k": "chat", "org": "default", "version": 43,
                   "hint": {"v": 1, "type": "turn_started", "org": "default", "sid": "s",
                            "turnId": "t", "origin": "chat", "at": 1_764_501_239_000_i64}})
        );
        let listed = LiveEvent::from_bump(bumped(Change::list("s", "seen")), 5);
        assert_eq!(listed.hint.unwrap()["type"], "list_changed");
        let resolved = LiveEvent::from_bump(
            bumped(Change::ApprovalResolved {
                session_id: "s".into(),
                card_id: "c".into(),
                approved: true,
            }),
            5,
        );
        assert_eq!(
            resolved.hint.unwrap(),
            json!({"v": 1, "type": "approval_resolved", "sid": "s", "callId": "c",
                   "approved": true, "at": 5})
        );
        assert!(
            LiveEvent::from_bump(bumped(Change::Quiet), 5)
                .hint
                .is_none()
        );
    }

    #[test]
    fn subjects_are_hashed_tokens_and_the_envelope_checks_identity() {
        let subject = user_subject_in("o2_ai_chat.0123456789abcdef", "org.with*dots", "user>1");
        let last = subject.rsplit('.').next().unwrap();
        assert_eq!(last.len(), 16);
        assert!(last.chars().all(|c| c.is_ascii_hexdigit()));
        assert!(!subject.contains(['*', '>', ' ']));
        assert_ne!(short_hash(&["a", "bc"]), short_hash(&["ab", "c"]));
        assert_eq!(hb_subject_in("base", "node.1"), "base.hb.node_1");
        let envelope = Envelope {
            region: "r".into(),
            cluster: "c".into(),
            event: event("o", "u", 1),
            sent_at: 0,
        };
        assert!(envelope.is_for(("r", "c"), ("o", "u")));
        assert!(!envelope.is_for(("r2", "c"), ("o", "u")));
        assert!(!envelope.is_for(("r", "c"), ("o", "u2")));
    }

    #[test]
    fn the_lifetime_is_300_to_360_seconds() {
        for _ in 0..100 {
            let secs = lifetime().as_secs();
            assert!((300..=360).contains(&secs), "{secs}");
        }
    }

    fn peers(names: &[&str]) -> Vec<String> {
        names.iter().map(|n| n.to_string()).collect()
    }

    #[test]
    fn the_canary_probes_one_peer_per_other_server_and_one_unknown_peer() {
        let now = Instant::now();
        let mut canary = CanaryState::default();
        canary.learn("a1", "A", now);
        canary.learn("b1", "B", now);
        canary.learn("b2", "B", now);
        canary.learn("c1", "C", now);
        canary.learn("stale", "C", now - SERVER_MAP_TTL - Duration::from_secs(1));
        let all = peers(&["a1", "b1", "b2", "c1", "stale", "new"]);
        let mut first = |_| 0;
        let plan = canary.plan(&all, "A", now, &mut first);
        assert_eq!(
            plan.route,
            vec![
                ("B".to_string(), "b1".to_string()),
                ("C".to_string(), "c1".to_string())
            ]
        );
        assert_eq!(plan.discovery.as_deref(), Some("stale"));
        let gone = canary.plan(&peers(&["b1"]), "A", now, &mut first);
        assert_eq!(gone.route.len(), 1);
        assert_eq!(gone.discovery, None);
    }

    #[test]
    fn a_server_whose_peers_all_went_stale_is_still_probed() {
        let now = Instant::now();
        let mut canary = CanaryState::default();
        let long_ago = now - SERVER_MAP_TTL - Duration::from_secs(1);
        canary.learn("b1", "B", long_ago);
        canary.learn("gone", "C", long_ago);
        canary.forget_departed(&peers(&["b1"]), "own");
        let mut first = |_| 0;
        let plan = canary.plan(&peers(&["b1"]), "A", now, &mut first);
        assert_eq!(plan.route, vec![("B".to_string(), "b1".to_string())]);
        assert_eq!(plan.discovery.as_deref(), Some("b1"));
        assert_eq!(canary.known_server("gone"), None);
    }

    #[test]
    fn a_failed_route_probe_is_confirmed_on_another_peer_of_that_server() {
        let now = Instant::now();
        let mut canary = CanaryState::default();
        canary.learn("b1", "B", now);
        canary.learn("b2", "B", now);
        canary.learn("c1", "C", now);
        let all = peers(&["b1", "b2", "c1"]);
        let mut first = |_| 0;
        assert_eq!(
            canary.confirm_peer("B", "b1", &all, &mut first),
            Some("b2".to_string())
        );
        assert_eq!(canary.confirm_peer("C", "c1", &all, &mut first), None);
    }

    #[test]
    fn the_canary_degrades_on_a_failed_round_and_heals_on_a_passing_one() {
        let mut canary = CanaryState::default();
        assert_eq!(canary.finish_round(true), None);
        assert_eq!(canary.finish_round(false), Some(true));
        assert_eq!(canary.finish_round(false), None);
        assert_eq!(canary.finish_round(true), Some(false));
        assert_eq!(canary.finish_round(true), None);
    }

    #[test]
    fn canary_rounds_linger_after_the_last_stream() {
        let bus = leaked_bus();
        let now = Instant::now();
        assert!(!bus.wants_canary(now));
        let stream = open_on(bus, "u1");
        assert!(bus.wants_canary(now));
        drop(stream);
        assert!(bus.wants_canary(Instant::now()));
        assert!(!bus.wants_canary(Instant::now() + CANARY_LINGER));
    }

    #[test]
    fn the_round_delay_is_five_seconds_give_or_take_half_a_second() {
        for _ in 0..100 {
            let delay = round_delay();
            assert!(delay >= Duration::from_millis(4_500) && delay <= Duration::from_millis(5_500));
        }
    }
}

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
    sync::{
        Arc, LazyLock as Lazy,
        atomic::{AtomicU8, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

pub use async_nats::Event as NatsEvent;
use async_nats::{Client, ServerAddr, jetstream};
use async_trait::async_trait;
use bytes::Bytes;
use config::{
    cluster, get_config, ider,
    utils::{
        base64,
        time::{now_micros, second_micros},
    },
};
use futures::{Stream, StreamExt, TryStreamExt};
use hashbrown::HashMap;
use tokio::{
    sync::{Mutex, Notify, OnceCell, mpsc, watch},
    task::JoinHandle,
};

use crate::{
    coordinator,
    db::{Event, EventData},
    dist_lock,
    errors::*,
};

const SUPER_CLUSTER_PREFIX: &str = "super_cluster_kv_";
/// Equals the first-event watch stop, so a reason is written at most once per org per watch.
pub const INGEST_REJECTION_MAX_AGE_SECS: u64 = 3_600;
/// Life of a running assistant turn's entry without a refresh (PO B63).
const AI_CHAT_ACTIVE_MAX_AGE_SECS: u64 = 30;
// Every watcher recreation leaves a consumer on the server, so a failing one must back off.
const KV_WATCH_BACKOFF_MIN: u64 = 1; // seconds
const KV_WATCH_BACKOFF_MAX: u64 = 30; // seconds
// A watch that cannot be created is replaced by a listing this often (seconds).
const KV_WATCH_POLL_INTERVAL: u64 = 2;
// consecutive errors without a single healthy entry before the watcher is recreated
const KV_WATCH_MAX_ERRORS: usize = 3;
// Even when the watcher is silent the key is re-checked this often (seconds).
const LOCKER_WATCHER_CHECK_TTL: u64 = 1;
const LOCKER_WATCHER_UPDATE_TTL: i64 = 10;
const LOCKER_STATE_LOCKING: u8 = 1;
const LOCKER_STATE_RELEASED: u8 = 2;
const LOCKER_STATE_LOST: u8 = 3;

static NATS_CLIENT: OnceCell<Client> = OnceCell::const_new();
/// Slow-consumer events of the shared client; a subscription's id is private, so only a count.
static SLOW_CONSUMER_EVENTS: AtomicU64 = AtomicU64::new(0);
static LOCAL_LOCKER: Lazy<Mutex<HashMap<String, Arc<Mutex<bool>>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

pub struct NatsDb {
    prefix: String,
}

impl NatsDb {
    pub fn new(prefix: &str) -> Self {
        let prefix = prefix.trim_end_matches('/');
        Self {
            prefix: prefix.to_string(),
        }
    }

    pub fn super_cluster() -> Self {
        Self::new(SUPER_CLUSTER_PREFIX)
    }

    async fn get_key_value(&self, key: &str) -> Result<(String, Bytes)> {
        let (bucket, new_key) = get_bucket_by_key(&self.prefix, key).await?;
        let bucket_name = bucket.name.clone();
        let en_key = key_encode(new_key);
        if let Some(v) = bucket
            .get(&en_key)
            .await
            .map_err(|e| Error::Message(format!("[NATS:get_key_value] bucket.get error: {e}")))?
        {
            return Ok((key.to_string(), v));
        }
        let keys = keys(&bucket, new_key)
            .await
            .map_err(|e| Error::Message(format!("[NATS:get_key_value] bucket.keys error: {e}")))?;
        if keys.is_empty() {
            return Err(Error::from(DbError::KeyNotExists(key.to_string())));
        }
        let key = keys.last().unwrap();
        let en_key = key_encode(key);
        match bucket
            .get(&en_key)
            .await
            .map_err(|e| Error::Message(format!("[NATS:get_key_value] bucket.get error: {e}")))?
        {
            None => Err(Error::from(DbError::KeyNotExists(key.to_string()))),
            Some(v) => {
                let bucket_prefix = "/".to_string() + bucket_name.trim_start_matches(&self.prefix);
                let key = bucket_prefix.to_string() + key;
                Ok((key, v))
            }
        }
    }

    async fn kv_watch(&self, prefix: &str) -> Result<Arc<mpsc::Receiver<Event>>> {
        let (tx, rx) = mpsc::channel(65535);
        let prefix = prefix.to_string();
        let self_prefix = self.prefix.to_string();
        let _task: JoinHandle<Result<()>> = tokio::task::spawn(async move {
            // A recreated watcher resumes after this revision instead of dropping what was
            // published.
            let mut last_revision: u64 = 0;
            let mut backoff = KV_WATCH_BACKOFF_MIN;
            loop {
                if cluster::is_offline() {
                    break;
                }
                let (bucket, new_key) = match get_bucket_by_key(&self_prefix, &prefix).await {
                    Ok(v) => v,
                    Err(e) => {
                        log::error!("[NATS:kv_watch] prefix: {prefix}, get bucket error: {e}");
                        backoff = kv_watch_backoff(backoff).await;
                        continue;
                    }
                };
                let bucket_prefix = "/".to_string() + bucket.name.trim_start_matches(&self_prefix);
                log::debug!(
                    "[NATS:kv_watch] bucket: {}, prefix: {}",
                    bucket.name,
                    prefix
                );
                // if the bucket was recreated, our resume point is meaningless
                if last_revision > bucket.stream.cached_info().state.last_sequence {
                    last_revision = 0;
                }
                let mut entries = match open_watch(&bucket, last_revision).await {
                    Ok(v) => v,
                    Err(e) if js_error_class(&e) == JsErrorClass::Unavailable => {
                        log::error!(
                            "[NATS:kv_watch] prefix: {prefix}, bucket.watch_all unavailable, polling until it opens: {e}"
                        );
                        // A watch that never ran reports changes from the moment it was asked for.
                        if last_revision == 0 {
                            last_revision = bucket.stream.cached_info().state.last_sequence;
                        }
                        let poll = WatchPoll {
                            bucket: &bucket,
                            prefix: &prefix,
                            item_prefix: new_key,
                            bucket_prefix: &bucket_prefix,
                            tx: &tx,
                        };
                        let Some(v) = poll.run(&mut last_revision).await else {
                            break;
                        };
                        log::info!(
                            "[NATS:kv_watch] prefix: {prefix}, watcher opened after polling"
                        );
                        v
                    }
                    Err(e) => {
                        log::error!(
                            "[NATS:kv_watch] prefix: {prefix}, bucket.watch_all error: {e}"
                        );
                        backoff = kv_watch_backoff(backoff).await;
                        continue;
                    }
                };
                // Each recreation leaves a server-side consumer, so only persistent errors recreate
                // it.
                let mut errors = 0;
                loop {
                    match entries.next().await {
                        None => {
                            log::error!("[NATS:kv_watch] prefix: {prefix}, watcher closed");
                            break;
                        }
                        Some(Err(e)) => {
                            errors += 1;
                            if errors >= KV_WATCH_MAX_ERRORS {
                                log::error!(
                                    "[NATS:kv_watch] prefix: {prefix}, get message error: {e}, recreating watcher"
                                );
                                break;
                            }
                            log::warn!("[NATS:kv_watch] prefix: {prefix}, get message error: {e}");
                        }
                        Some(Ok(entry)) => {
                            errors = 0;
                            backoff = KV_WATCH_BACKOFF_MIN;
                            last_revision = entry.revision;
                            let Some(item_key) = key_decode(&entry.key) else {
                                log::warn!(
                                    "[NATS:kv_watch] prefix: {prefix}, skipping undecodable key: \
                                     {}",
                                    entry.key
                                );
                                continue;
                            };
                            if !item_key.starts_with(new_key) {
                                continue;
                            }
                            let new_key = bucket_prefix.to_string() + &item_key;
                            let ret = match entry.operation {
                                jetstream::kv::Operation::Put => {
                                    tx.try_send(Event::Put(EventData {
                                        key: new_key.clone(),
                                        value: Some(entry.value),
                                        start_dt: None,
                                    }))
                                }
                                jetstream::kv::Operation::Delete
                                | jetstream::kv::Operation::Purge => {
                                    tx.try_send(Event::Delete(EventData {
                                        key: new_key.clone(),
                                        value: None,
                                        start_dt: None,
                                    }))
                                }
                            };
                            if let Err(e) = ret {
                                log::warn!(
                                    "[NATS:kv_watch] prefix: {prefix}, key: {new_key}, send error: {e}"
                                );
                            }
                        }
                    }
                }
                // Without a pause a nats disruption becomes a cluster-wide consumer churn storm.
                backoff = kv_watch_backoff(backoff).await;
            }
            Ok(())
        });
        Ok(Arc::new(rx))
    }
}

impl Default for NatsDb {
    fn default() -> Self {
        Self::new(&get_config().nats.prefix)
    }
}

#[async_trait]
impl super::Db for NatsDb {
    async fn create_table(&self) -> Result<()> {
        Ok(())
    }

    async fn stats(&self) -> Result<super::Stats> {
        let client = get_nats_client().await.clone();
        let jetstream = async_nats::jetstream::new(client);
        let mut keys_count = 0;
        let mut bytes_len = 0;
        let mut streams = jetstream.streams();
        while let Some(stream) = streams.try_next().await? {
            keys_count += stream.state.messages;
            bytes_len += stream.state.bytes;
        }
        Ok(super::Stats {
            bytes_len: bytes_len as i64,
            keys_count: keys_count as i64,
        })
    }

    async fn get(&self, key: &str) -> Result<Bytes> {
        let (bucket, new_key) = get_bucket_by_key(&self.prefix, key).await?;
        let key = key_encode(new_key);
        if let Some(v) = bucket
            .get(&key)
            .await
            .map_err(|e| Error::Message(format!("[NATS:get] bucket.get error: {e}")))?
        {
            return Ok(v);
        }
        let keys = keys(&bucket, new_key)
            .await
            .map_err(|e| Error::Message(format!("[NATS:get] bucket.keys error: {e}")))?;
        if keys.is_empty() {
            return Err(Error::from(DbError::KeyNotExists(key.to_string())));
        }
        let key = keys.last().unwrap();
        match bucket
            .get(key)
            .await
            .map_err(|e| Error::Message(format!("[NATS:get] bucket.get error: {e}")))?
        {
            None => Err(Error::from(DbError::KeyNotExists(key.to_string()))),
            Some(v) => Ok(v),
        }
    }

    /// Exact-key lookup, skipping `get`'s costly `start_dt` prefix-scan fallback.
    async fn get_if_exists(&self, key: &str) -> Result<Option<Bytes>> {
        let (bucket, new_key) = get_bucket_by_key(&self.prefix, key).await?;
        bucket
            .get(&key_encode(new_key))
            .await
            .map_err(|e| Error::Message(format!("[NATS:get_if_exists] bucket.get error: {e}")))
    }

    async fn get_with_revision(&self, key: &str) -> Result<Option<(Bytes, u64)>> {
        let (bucket, new_key) = get_bucket_by_key(&self.prefix, key).await?;
        let entry = bucket
            .entry(key_encode(new_key))
            .await
            .map_err(|e| Error::Message(format!("[NATS:get_with_revision] {e}")))?;
        Ok(entry
            .filter(|entry| entry.operation == jetstream::kv::Operation::Put)
            .map(|entry| (entry.value, entry.revision)))
    }

    async fn put_if_revision(
        &self,
        key: &str,
        value: Bytes,
        revision: Option<u64>,
    ) -> Result<bool> {
        let (bucket, new_key) = get_bucket_by_key(&self.prefix, key).await?;
        let key = key_encode(new_key);
        match revision {
            Some(revision) => match bucket.update(&key, value, revision).await {
                Ok(_) => Ok(true),
                Err(error) if error.kind() == jetstream::kv::UpdateErrorKind::WrongLastRevision => {
                    Ok(false)
                }
                Err(error) => Err(Error::Message(format!("[NATS:put_if_revision] {error}"))),
            },
            None => match bucket.create(&key, value).await {
                Ok(_) => Ok(true),
                Err(error) if error.kind() == jetstream::kv::CreateErrorKind::AlreadyExists => {
                    Ok(false)
                }
                Err(error) => Err(Error::Message(format!("[NATS:put_if_revision] {error}"))),
            },
        }
    }

    async fn put(
        &self,
        key: &str,
        value: Bytes,
        need_watch: bool,
        start_dt: Option<i64>,
    ) -> Result<()> {
        let local_key = key.to_string();
        let key = if let Some(start_dt) = start_dt {
            format!("{}/{}", key, start_dt)
        } else {
            key.to_string()
        };
        let (bucket, new_key) = get_bucket_by_key(&self.prefix, &key).await?;
        let encode_key = key_encode(new_key);
        _ = bucket
            .put(&encode_key, value.clone())
            .await
            .map_err(|e| Error::Message(format!("[NATS:put] bucket.put error: {e}")))?;
        if need_watch && !use_kv_watcher(&local_key) {
            coordinator::events::put_event(&local_key, start_dt, Some(value)).await?;
        }
        Ok(())
    }

    async fn get_for_update(
        &self,
        key: &str,
        need_watch: bool,
        start_dt: Option<i64>,
        update_fn: Box<super::UpdateFn>,
    ) -> Result<()> {
        // acquire lock and update
        let lock_key = format!("/meta{key}/{}", start_dt.unwrap_or_default());
        let locker = match dist_lock::lock(&lock_key, 0).await {
            Ok(v) => v,
            Err(e) => {
                return Err(Error::Message(format!(
                    "dist_lock key: {lock_key}, acquire error: {e}"
                )));
            }
        };
        log::info!("Acquired lock for cluster key: {lock_key}");

        // get value and update
        let value = match found_or_missing(self.get_key_value(key).await) {
            Ok(value) => value,
            Err(e) => {
                if let Err(e) = dist_lock::unlock(&locker).await {
                    log::error!("dist_lock unlock err: {e}");
                }
                log::info!("Released lock for cluster key: {lock_key}");
                return Err(e);
            }
        };
        let old_key = value.as_ref().map(|v| v.0.clone());
        let old_value = value.map(|v| v.1);
        let ret = match update_fn(old_value) {
            Err(e) => Err(e),
            Ok(None) => Ok(()),
            Ok(Some((value, new_value))) => {
                if let Some(value) = value
                    && let Err(e) = self.put(&old_key.unwrap(), value, need_watch, None).await
                {
                    if let Err(e) = dist_lock::unlock(&locker).await {
                        log::error!("dist_lock unlock err: {e}");
                    }
                    log::info!("Released lock for cluster key: {lock_key}");
                    return Err(e);
                }
                if let Some((new_key, new_value, new_start_dt)) = new_value
                    && let Err(e) = self
                        .put(&new_key, new_value, need_watch, new_start_dt)
                        .await
                {
                    if let Err(e) = dist_lock::unlock(&locker).await {
                        log::error!("dist_lock unlock err: {e}");
                    }
                    log::info!("Released lock for cluster key: {lock_key}");
                    return Err(e);
                }
                Ok(())
            }
        };

        // release lock
        if let Err(e) = dist_lock::unlock(&locker).await {
            log::error!("dist_lock unlock err: {e}");
        }
        log::info!("Released lock for cluster key: {lock_key}");
        ret
    }

    async fn delete(
        &self,
        key: &str,
        with_prefix: bool,
        need_watch: bool,
        start_dt: Option<i64>,
    ) -> Result<()> {
        let (bucket, new_key) = get_bucket_by_key(&self.prefix, key).await?;
        let with_prefix = if start_dt.is_some() {
            false
        } else {
            with_prefix
        };
        let new_key = if let Some(start_dt) = start_dt {
            format!("{}/{}", new_key, start_dt)
        } else {
            new_key.to_string()
        };
        if !with_prefix {
            let purge_key = key_encode(&new_key);
            bucket
                .purge(purge_key)
                .await
                .map_err(|e| Error::Message(format!("[NATS:delete] bucket.purge error: {e}")))?;
            if need_watch && !use_kv_watcher(key) {
                coordinator::events::delete_event(key, start_dt).await?;
            }
            return Ok(());
        }
        let keys = keys(&bucket, &new_key)
            .await
            .map_err(|e| Error::Message(format!("[NATS:delete] bucket.keys error: {e}")))?;
        for purge_key in keys {
            let encode_key = key_encode(&purge_key);
            bucket
                .purge(encode_key)
                .await
                .map_err(|e| Error::Message(format!("[NATS:delete] bucket.purge error: {e}")))?;
            let event_key = watched_key(&self.prefix, &bucket.name, &purge_key);
            if need_watch && !use_kv_watcher(&event_key) {
                coordinator::events::delete_event(&event_key, start_dt).await?;
            }
        }
        Ok(())
    }

    async fn delete_if_revision(&self, key: &str, revision: u64) -> Result<bool> {
        let (bucket, new_key) = get_bucket_by_key(&self.prefix, key).await?;
        match bucket
            .purge_expect_revision(key_encode(new_key), Some(revision))
            .await
        {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == jetstream::kv::UpdateErrorKind::WrongLastRevision => {
                Ok(false)
            }
            Err(error) => Err(Error::Message(format!("[NATS:delete_if_revision] {error}"))),
        }
    }

    async fn list(&self, prefix: &str) -> Result<HashMap<String, Bytes>> {
        let (bucket, new_key) = get_bucket_by_key(&self.prefix, prefix).await?;
        let bucket_prefix = "/".to_string() + bucket.name.trim_start_matches(&self.prefix);
        let bucket = &bucket;
        let keys = keys(bucket, new_key)
            .await
            .map_err(|e| Error::Message(format!("[NATS:list] bucket.keys error: {e}")))?;
        if keys.is_empty() {
            return Ok(HashMap::new());
        }

        let values = futures::stream::iter(keys)
            .map(|key| async move {
                let encoded_key = key_encode(&key);
                let value = bucket
                    .get(&encoded_key)
                    .await
                    .map_err(|e| Error::Message(format!("[NATS:list] bucket.get error: {e}")))?;
                Ok::<(String, Option<Bytes>), Error>((key, value))
            })
            .buffer_unordered(get_config().limit.cpu_num)
            .try_collect::<Vec<(String, Option<Bytes>)>>()
            .await?;
        let result = values
            .into_iter()
            .filter_map(|(k, v)| v.map(|v| (bucket_prefix.to_string() + &k, v)))
            .collect();
        Ok(result)
    }

    async fn list_keys(&self, prefix: &str) -> Result<Vec<String>> {
        let (bucket, new_key) = get_bucket_by_key(&self.prefix, prefix).await?;
        let bucket_prefix = "/".to_string() + bucket.name.trim_start_matches(&self.prefix);
        let bucket = &bucket;
        let keys = keys(bucket, new_key)
            .await
            .map_err(|e| Error::Message(format!("[NATS:list_keys] bucket.keys error: {e}")))?;
        let keys = keys
            .into_iter()
            .map(|k| bucket_prefix.to_string() + &k)
            .collect();
        Ok(keys)
    }

    async fn list_values(&self, prefix: &str) -> Result<Vec<Bytes>> {
        let (bucket, new_key) = get_bucket_by_key(&self.prefix, prefix).await?;
        let bucket = &bucket;
        let keys = keys(bucket, new_key)
            .await
            .map_err(|e| Error::Message(format!("[NATS:list_values] bucket.keys error: {e}")))?;
        if keys.is_empty() {
            return Ok(vec![]);
        }
        log::debug!("list_values prefix: {prefix}, keys: {keys:?}");

        let values = futures::stream::iter(keys)
            .map(|key| async move {
                let encoded_key = key_encode(&key);
                let value = bucket.get(&encoded_key).await.map_err(|e| {
                    Error::Message(format!("[NATS:list_values] bucket.get error: {e}"))
                })?;
                Ok::<Option<Bytes>, Error>(value)
            })
            .buffer_unordered(get_config().limit.cpu_num)
            .try_collect::<Vec<Option<Bytes>>>()
            .await
            .map_err(|e| Error::Message(e.to_string()))?;
        let result: Vec<Bytes> = values.into_iter().flatten().collect();
        Ok(result)
    }

    async fn list_values_by_start_dt(
        &self,
        prefix: &str,
        start_dt: Option<(i64, i64)>,
    ) -> Result<Vec<(i64, Bytes)>> {
        if start_dt.is_none() || start_dt == Some((0, 0)) {
            let vals = self.list_values(prefix).await?;
            return Ok(vals.into_iter().map(|v| (0, v)).collect());
        }
        let (min_dt, max_dt) = start_dt.unwrap();

        let (bucket, new_key) = get_bucket_by_key(&self.prefix, prefix).await?;
        let bucket = &bucket;
        let keys = keys(bucket, new_key).await.map_err(|e| {
            Error::Message(format!(
                "[NATS:list_values_by_start_dt] bucket.keys error: {e}"
            ))
        })?;
        let keys = keys
            .into_iter()
            .filter(|key| {
                let start_dt = key
                    .split('/')
                    .next_back()
                    .unwrap()
                    .parse::<i64>()
                    .unwrap_or_default();
                start_dt >= min_dt && start_dt <= max_dt
            })
            .collect::<Vec<String>>();
        if keys.is_empty() {
            return Ok(vec![]);
        }

        let values = futures::stream::iter(keys)
            .map(|key| async move {
                let encoded_key = key_encode(&key);
                let start_dt = key
                    .split('/')
                    .next_back()
                    .unwrap()
                    .parse::<i64>()
                    .unwrap_or_default();
                let value = bucket.get(&encoded_key).await.map_err(|e| {
                    Error::Message(format!(
                        "[NATS:list_values_by_start_dt] bucket.get error: {e}"
                    ))
                })?;
                Ok::<Option<(i64, Bytes)>, Error>(value.map(|value| (start_dt, value)))
            })
            .buffer_unordered(get_config().limit.cpu_num)
            .try_collect::<Vec<Option<(i64, Bytes)>>>()
            .await
            .map_err(|e| Error::Message(e.to_string()))?;
        let result = values.into_iter().flatten().collect();
        Ok(result)
    }

    async fn count(&self, prefix: &str) -> Result<i64> {
        let keys = self.list_keys(prefix).await?;
        Ok(keys.len() as i64)
    }

    async fn watch(&self, prefix: &str) -> Result<Arc<mpsc::Receiver<Event>>> {
        if use_kv_watcher(prefix) {
            self.kv_watch(prefix).await
        } else {
            coordinator::events::watch(prefix).await
        }
    }

    async fn close(&self) -> Result<()> {
        Ok(())
    }
    async fn add_start_dt_column(&self) -> Result<()> {
        Ok(())
    }
}

pub(crate) struct Locker {
    pub key: String,
    lock_id: String,
    // 0: init, 1: locking, 2: released, 3: lost to another holder or expired
    state: Arc<AtomicU8>,
    lost: Arc<watch::Sender<bool>>,
    tx: Option<mpsc::Sender<()>>,
    keep_alive: Mutex<Option<JoinHandle<()>>>,
}

impl Locker {
    pub(crate) fn new(key: &str) -> Self {
        Self {
            key: format!("/locker{key}"),
            lock_id: ider::ksuid(),
            state: Arc::new(AtomicU8::new(0)),
            lost: Arc::new(watch::channel(false).0),
            tx: None,
            keep_alive: Mutex::new(None),
        }
    }

    /// Turns `true` once the keep-alive finds the lock taken over or expired.
    pub(crate) fn lost_signal(&self) -> watch::Receiver<bool> {
        self.lost.subscribe()
    }

    /// lock with timeout, 0 means use default timeout, unit: second
    pub(crate) async fn lock(&mut self, timeout: u64) -> Result<()> {
        let cfg = get_config();
        let (bucket, new_key) = get_bucket_by_key(&cfg.nats.prefix, &self.key).await?;
        let timeout = if timeout == 0 {
            cfg.nats.lock_wait_timeout
        } else {
            timeout
        } as i64;
        let now = now_micros();
        let value = Bytes::from(format!(
            "{}:{}:{}",
            self.lock_id,
            cluster::LOCAL_NODE.uuid,
            now + second_micros(LOCKER_WATCHER_UPDATE_TTL)
        ));
        let key = key_encode(new_key);

        // check local global locker
        let mut local_mutex = LOCAL_LOCKER.lock().await;
        let locker = match local_mutex.get(&key) {
            Some(v) => v.clone(),
            None => {
                let locker = Arc::new(Mutex::new(false));
                local_mutex.insert(key.clone(), locker.clone());
                locker
            }
        };
        drop(local_mutex);
        let expiration = now + second_micros(timeout);
        let Ok(_lock_guard) = tokio::time::timeout(remaining(expiration), locker.lock()).await
        else {
            return Err(Error::Message(format!(
                "nats lock for key: {}, acquire timeout in {timeout}s",
                self.key
            )));
        };

        // removes locks that are expired or acquired by nodes that are no longer alive
        _ = check_exist_lock(&bucket, &key, &self.key).await?;

        let mut last_err: Option<String>;
        let mut revision = 0;

        // Always try once, so a deadline spent queueing locally is never reported as acquired.
        loop {
            match bucket.create(&key, value.clone()).await {
                Ok(created) => {
                    self.state.store(LOCKER_STATE_LOCKING, Ordering::SeqCst);
                    revision = created;
                    last_err = None;
                    break;
                }
                Err(err) => {
                    // created error, means the key locked by other thread, wait and retry
                    last_err = Some(err.to_string());
                    if expiration <= now_micros() {
                        break;
                    }
                    // The holder may keep the key far past our timeout, so never wait beyond it.
                    let wait = wait_for_delete(&bucket, &key, &self.key);
                    if let Ok(Err(e)) = tokio::time::timeout(remaining(expiration), wait).await {
                        log::error!("nats wait_for_delete key: {key}, error: {e}");
                    }
                }
            };
        }
        if let Some(err) = last_err {
            if err.contains("key already exists") {
                return Err(Error::Message(format!(
                    "nats lock for key: {}, acquire timeout in {timeout}s",
                    self.key
                )));
            } else {
                return Err(Error::Message(format!(
                    "nats lock for key: {}, error: {err}",
                    self.key
                )));
            }
        }

        self.start_keep_alive(bucket, key, revision).await;
        Ok(())
    }

    /// One attempt that never waits; `false` when another holder has the key.
    pub(crate) async fn try_lock(&mut self) -> Result<bool> {
        let cfg = get_config();
        let (bucket, new_key) = get_bucket_by_key(&cfg.nats.prefix, &self.key).await?;
        let now = now_micros();
        let value = Bytes::from(format!(
            "{}:{}:{}",
            self.lock_id,
            cluster::LOCAL_NODE.uuid,
            now + second_micros(LOCKER_WATCHER_UPDATE_TTL)
        ));
        let key = key_encode(new_key);

        let mut local_mutex = LOCAL_LOCKER.lock().await;
        let locker = local_mutex
            .entry(key.clone())
            .or_insert_with(|| Arc::new(Mutex::new(false)))
            .clone();
        drop(local_mutex);
        let Ok(_lock_guard) = locker.try_lock() else {
            return Ok(false);
        };

        _ = check_exist_lock(&bucket, &key, &self.key).await?;
        let revision = match bucket.create(&key, value).await {
            Ok(revision) => revision,
            Err(err) if err.to_string().contains("key already exists") => return Ok(false),
            Err(err) => {
                return Err(Error::Message(format!(
                    "nats lock for key: {}, error: {err}",
                    self.key
                )));
            }
        };
        self.state.store(LOCKER_STATE_LOCKING, Ordering::SeqCst);
        self.start_keep_alive(bucket, key, revision).await;
        Ok(true)
    }

    async fn start_keep_alive(&mut self, bucket: jetstream::kv::Store, key: String, revision: u64) {
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        self.tx = Some(tx);
        let lock_id = self.lock_id.clone();
        let lock_key = self.key.clone();
        let bucket_key = key;
        let state = self.state.clone();
        let lost = self.lost.clone();
        let handle = tokio::task::spawn(async move {
            let held = HeldLock {
                bucket: &bucket,
                key: &bucket_key,
                orig_key: &lock_key,
                lock_id: &lock_id,
            };
            if let Err(e) = keep_alive_lock(&mut rx, held, revision, &state, &lost).await {
                log::error!("nats keep alive for key: {lock_key}, error: {e}");
            }
        });
        *self.keep_alive.lock().await = Some(handle);
    }

    pub(crate) async fn owned_revision(&self) -> Result<u64> {
        let cfg = get_config();
        let (bucket, new_key) = get_bucket_by_key(&cfg.nats.prefix, &self.key).await?;
        let entry = bucket.entry(key_encode(new_key)).await?;
        let revision = revision_if_held(
            entry
                .as_ref()
                .map(|e| (&e.value[..], e.revision, e.operation)),
            &self.lock_id,
        );
        let live = entry.as_ref().is_some_and(|entry| {
            entry
                .value
                .split(|b| *b == b':')
                .next_back()
                .and_then(|value| std::str::from_utf8(value).ok())
                .and_then(|value| value.parse::<i64>().ok())
                .is_some_and(|expires| expires > now_micros())
        });
        revision
            .filter(|_| live)
            .ok_or_else(|| Error::Message("service signals lease lost".to_string()))
    }

    pub(crate) async fn unlock(&self) -> Result<()> {
        if self.state.load(Ordering::SeqCst) != LOCKER_STATE_LOCKING {
            return Ok(());
        }

        let cfg = get_config();
        let (bucket, new_key) = get_bucket_by_key(&cfg.nats.prefix, &self.key).await?;
        let key = key_encode(new_key);
        self.state.store(LOCKER_STATE_RELEASED, Ordering::SeqCst);
        if let Some(tx) = self.tx.as_ref()
            && let Err(e) = tx.send(()).await
        {
            log::error!("nats unlock sender for key: {}, error: {e}", self.key);
        }

        // An in-flight keep-alive `update` could otherwise land after the purge below.
        let keep_alive = self.keep_alive.lock().await.take();
        if let Some(handle) = keep_alive
            && let Err(e) = handle.await
        {
            log::error!(
                "nats unlock keep alive join for key: {}, error: {e}",
                self.key
            );
        }
        let entry = bucket.entry(&key).await?;
        let Some(revision) = revision_if_held(
            entry
                .as_ref()
                .map(|e| (&e.value[..], e.revision, e.operation)),
            &self.lock_id,
        ) else {
            return Ok(());
        };
        match bucket.purge_expect_revision(&key, Some(revision)).await {
            Ok(()) => Ok(()),
            // Another holder wrote the key since we read it: the lock is theirs now.
            Err(e) if e.kind() == jetstream::kv::UpdateErrorKind::WrongLastRevision => Ok(()),
            Err(e) => {
                log::error!("nats unlock for key: {}, error: {e}", self.key);
                Err(Error::Message("nats unlock error".to_string()))
            }
        }
    }
}

/// A lock this process holds, as the keep-alive task sees it.
struct HeldLock<'a> {
    bucket: &'a jetstream::kv::Store,
    key: &'a str,
    orig_key: &'a str,
    lock_id: &'a str,
}

#[derive(Debug, PartialEq, Eq)]
enum Renewal {
    /// The key now carries this revision.
    Renewed(u64),
    /// A transient failure; try again on the next tick.
    Retry,
    /// Another holder owns the key.
    Lost,
}

/// Pause between retries of a call that waits for JetStream, logging each failure streak once.
pub struct JetStreamRetry {
    what: String,
    secs: u64,
    failing: bool,
}

impl JetStreamRetry {
    pub fn new(what: impl Into<String>) -> Self {
        Self {
            what: what.into(),
            secs: KV_WATCH_BACKOFF_MIN,
            failing: false,
        }
    }

    /// Sleeps the current step; only the first failure of a streak is logged.
    pub async fn failed(&mut self, err: &(dyn std::fmt::Display + Send + Sync)) {
        if !self.failing {
            log::error!("{} failed, retrying: {err}", self.what);
            self.failing = true;
        }
        self.secs = kv_watch_backoff(self.secs).await;
    }

    pub fn succeeded(&mut self) {
        if self.failing {
            log::info!("{} recovered", self.what);
        }
        self.reset();
    }

    /// Ends a failure streak without the recovery line, for a caller that cannot see the success.
    pub fn reset(&mut self) {
        self.failing = false;
        self.secs = KV_WATCH_BACKOFF_MIN;
    }
}

/// Only `Missing` may create a bucket and only `Unavailable` is worth a retry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum JsErrorClass {
    Missing,
    Unavailable,
    Other,
}

/// Stands in for a watch that cannot be created by listing the bucket and diffing the polls.
struct WatchPoll<'a> {
    bucket: &'a jetstream::kv::Store,
    prefix: &'a str,
    item_prefix: &'a str,
    bucket_prefix: &'a str,
    tx: &'a mpsc::Sender<Event>,
}

impl WatchPoll<'_> {
    /// Polls until a watch opens and returns it; `None` when the node goes offline first.
    async fn run(&self, last_revision: &mut u64) -> Option<jetstream::kv::Watch> {
        let resume = AtomicU64::new(*last_revision);
        let watch = tokio::select! {
            watch = self.open_when_possible(&resume) => Some(watch),
            _ = self.poll_until_offline(&resume) => None,
        };
        *last_revision = resume.load(Ordering::Acquire);
        watch
    }

    // A create can hang for the whole request timeout, so it runs beside the polls, not between.
    async fn open_when_possible(&self, resume: &AtomicU64) -> jetstream::kv::Watch {
        let mut backoff = KV_WATCH_BACKOFF_MIN;
        loop {
            backoff = kv_watch_backoff(backoff).await;
            // The resume point is exact, so even an empty bucket is watched from its start.
            let from = resume.load(Ordering::Acquire) + 1;
            if let Ok(watch) = self.bucket.watch_all_from_revision(from).await {
                return watch;
            }
        }
    }

    async fn poll_until_offline(&self, resume: &AtomicU64) {
        let floor = resume.load(Ordering::Acquire);
        let mut snapshot: Option<HashMap<String, u64>> = None;
        let mut failing = false;
        while !cluster::is_offline() {
            match self.poll().await {
                Ok((polled, last_sequence)) => {
                    if failing {
                        log::info!("[NATS:kv_watch] prefix: {}, poll recovered", self.prefix);
                        failing = false;
                    }
                    let (events, live) = poll_diff(snapshot.as_ref(), floor, polled);
                    // The snapshot and the resume point move only past events the receiver took.
                    if !deliver(self.tx, events).await {
                        return;
                    }
                    snapshot = Some(live);
                    resume.store(last_sequence, Ordering::Release);
                }
                Err(e) if !failing => {
                    log::error!("[NATS:kv_watch] prefix: {}, poll error: {e}", self.prefix);
                    failing = true;
                }
                Err(_) => {}
            }
            tokio::time::sleep(Duration::from_secs(KV_WATCH_POLL_INTERVAL)).await;
        }
    }

    /// The keys under the prefix and the bucket's last sequence, read before any key was.
    async fn poll(&self) -> Result<(Vec<PolledKey>, u64)> {
        let (keys, last_sequence) = keys_at(self.bucket, self.item_prefix).await?;
        let mut polled = Vec::with_capacity(keys.len());
        for key in keys {
            // A key whose entry is gone expired after the listing.
            let Some(entry) = self.bucket.entry(key_encode(&key)).await? else {
                continue;
            };
            let live = entry.operation == jetstream::kv::Operation::Put;
            polled.push(PolledKey {
                key: format!("{}{key}", self.bucket_prefix),
                revision: entry.revision,
                value: live.then_some(entry.value),
            });
        }
        Ok((polled, last_sequence))
    }
}

/// One key as a poll read it; `value` is `None` for a delete or purge marker.
struct PolledKey {
    key: String,
    revision: u64,
    value: Option<Bytes>,
}

pub async fn get_nats_client() -> &'static Client {
    NATS_CLIENT
        .get_or_try_init(connect)
        .await
        .unwrap_or_else(|e| panic!("{e}"))
}

/// Like [`get_nats_client`], but reports a failed connect instead of panicking.
pub async fn try_get_nats_client() -> Result<&'static Client> {
    NATS_CLIENT.get_or_try_init(connect).await
}

/// How many slow-consumer events the shared client has reported since start.
pub fn slow_consumer_events() -> u64 {
    SLOW_CONSUMER_EVENTS.load(Ordering::Acquire)
}

/// Whether an error says JetStream could not answer for now, so the call is worth a retry.
pub fn is_unavailable(err: &impl std::fmt::Display) -> bool {
    js_error_class(err) == JsErrorClass::Unavailable
}

pub async fn kv_store(key: &str) -> Result<jetstream::kv::Store> {
    let prefix = get_config().nats.prefix.clone();
    Ok(get_bucket_by_key(&prefix, key).await?.0)
}

pub async fn init() -> Result<()> {
    NATS_CLIENT.get_or_try_init(connect).await?;
    Ok(())
}

pub async fn create_table() -> Result<()> {
    Ok(())
}

async fn get_bucket_by_key<'a>(
    prefix: &'a str,
    key: &'a str,
) -> Result<(jetstream::kv::Store, &'a str)> {
    let cfg = get_config();
    let client = get_nats_client().await.clone();
    let jetstream = jetstream::new(client);
    let key = key.trim_start_matches('/');
    let bucket_name = key.split('/').next().unwrap();
    let mut bucket = jetstream::kv::Config {
        bucket: format!("{prefix}{bucket_name}"),
        num_replicas: cfg.nats.replicas,
        history: cfg.nats.history,
        ..Default::default()
    };
    if let Some(ttl) = bucket_ttl(bucket_name) {
        bucket.max_age = ttl;
        if cfg.nats.v211_support {
            bucket.limit_markers = Some(ttl);
        }
    }
    // An existing bucket created with different parameters would make `create` conflict.
    let kv = match jetstream.get_key_value(&bucket.bucket).await {
        Ok(kv) => kv,
        // Without a meta leader an existing bucket answers "unavailable" and no create can succeed.
        Err(e) if js_error_class(&e) == JsErrorClass::Unavailable => {
            return Err(Error::Message(format!(
                "[NATS:get_bucket_by_key] jetstream kv {bucket_name} unavailable: {e}"
            )));
        }
        Err(_) => jetstream.create_key_value(bucket).await.map_err(|e| {
            Error::Message(format!(
                "[NATS:get_bucket_by_key] create jetstream kv {bucket_name} error: {e}"
            ))
        })?,
    };
    Ok((kv, key.trim_start_matches(bucket_name)))
}

// sleep for the current backoff, then return the next one
async fn kv_watch_backoff(secs: u64) -> u64 {
    tokio::time::sleep(Duration::from_secs(secs)).await;
    next_backoff(secs)
}

fn next_backoff(secs: u64) -> u64 {
    std::cmp::min(secs * 2, KV_WATCH_BACKOFF_MAX)
}

// The client keeps the JetStream code in a different error kind per call; only the text is uniform.
fn js_error_class(err: &impl std::fmt::Display) -> JsErrorClass {
    let text = err.to_string();
    if text.contains("error code 10059)") {
        return JsErrorClass::Missing;
    }
    let unavailable = [
        "error code 10008)",
        "error code 10118)",
        "timed out",
        "no responders",
    ];
    if unavailable.iter().any(|marker| text.contains(marker)) {
        JsErrorClass::Unavailable
    } else {
        JsErrorClass::Other
    }
}

/// Waits for room instead of dropping an event; `false` when the receiver is gone.
async fn deliver(tx: &mpsc::Sender<Event>, events: Vec<Event>) -> bool {
    for event in events {
        if tx.send(event).await.is_err() {
            return false;
        }
    }
    true
}

async fn open_watch(
    bucket: &jetstream::kv::Store,
    last_revision: u64,
) -> std::result::Result<jetstream::kv::Watch, jetstream::kv::WatchError> {
    if last_revision == 0 {
        bucket.watch_all().await
    } else {
        bucket.watch_all_from_revision(last_revision + 1).await
    }
}

/// Events between two polls and the live keys of the new one; a first poll (`prev` is `None`)
/// reports only revisions above `floor`.
fn poll_diff(
    prev: Option<&HashMap<String, u64>>,
    floor: u64,
    polled: Vec<PolledKey>,
) -> (Vec<Event>, HashMap<String, u64>) {
    let event = |key: String, value: Option<Bytes>| {
        let data = EventData {
            key,
            start_dt: None,
            value,
        };
        match data.value {
            Some(_) => Event::Put(data),
            None => Event::Delete(data),
        }
    };
    let mut events = Vec::new();
    let mut live = HashMap::new();
    let mut gone: Vec<&String> = prev.into_iter().flat_map(|prev| prev.keys()).collect();
    gone.sort();
    for item in polled {
        if let Ok(at) = gone.binary_search(&&item.key) {
            gone.remove(at);
        }
        let known = prev.and_then(|prev| prev.get(&item.key)).copied();
        let changed = match (prev, &item.value) {
            (None, _) => item.revision > floor,
            (Some(_), Some(_)) => known != Some(item.revision),
            (Some(_), None) => known.is_some(),
        };
        if item.value.is_some() {
            live.insert(item.key.clone(), item.revision);
        }
        if changed {
            events.push(event(item.key, item.value));
        }
    }
    // A key the listing no longer has expired without leaving a marker.
    events.extend(gone.into_iter().map(|key| event(key.clone(), None)));
    (events, live)
}

async fn connect() -> Result<async_nats::Client> {
    let cfg = get_config();
    if cfg.common.print_key_config {
        log::info!("Nats init get_config(): {:?}", cfg.nats);
    }

    let mut opts = async_nats::ConnectOptions::new()
        .connection_timeout(Duration::from_secs(cfg.nats.connect_timeout))
        .event_callback(|event| async move {
            if let async_nats::Event::SlowConsumer(_) = event {
                SLOW_CONSUMER_EVENTS.fetch_add(1, Ordering::AcqRel);
            }
        });
    if cfg.nats.subscription_capacity > 0 {
        opts = opts.subscription_capacity(cfg.nats.subscription_capacity);
    }
    if !cfg.nats.user.is_empty() {
        opts = opts.user_and_password(cfg.nats.user.to_string(), cfg.nats.password.to_string());
    }
    let addrs = cfg
        .nats
        .addr
        .split(',')
        .map(|a| a.parse())
        .collect::<std::result::Result<Vec<ServerAddr>, _>>()
        .map_err(|e| Error::Message(format!("invalid NATS address {}: {e}", cfg.nats.addr)))?;
    async_nats::connect_with_options(addrs.clone(), opts)
        .await
        .map_err(|e| {
            Error::Message(format!(
                "NATS connect failed for address(es): {addrs:?}, err: {e}"
            ))
        })
}

async fn keys(kv: &jetstream::kv::Store, prefix: &str) -> Result<Vec<String>> {
    Ok(keys_at(kv, prefix).await?.0)
}

// The stream answers its own subject listing, so unlike a consumer it needs no meta leader.
// The last sequence comes from the same reply: every revision up to it is in the listing.
async fn keys_at(kv: &jetstream::kv::Store, prefix: &str) -> Result<(Vec<String>, u64)> {
    let subjects = kv
        .stream
        .info_with_subjects(format!("{}>", kv.prefix))
        .await?;
    let last_sequence = subjects.info.state.last_sequence;
    let subjects = subjects.map_ok(|(subject, _)| subject);
    let keys = collect_keys(subjects, &kv.name, &kv.prefix, prefix).await?;
    Ok((keys, last_sequence))
}

// a stream error must fail the listing: a partial key set would pass for a complete one
async fn collect_keys<E: std::fmt::Display>(
    subjects: impl Stream<Item = std::result::Result<String, E>>,
    bucket: &str,
    kv_prefix: &str,
    prefix: &str,
) -> Result<Vec<String>> {
    let mut subjects = std::pin::pin!(subjects);
    let mut keys = Vec::new();
    while let Some(subject) = subjects
        .try_next()
        .await
        .map_err(|e| Error::Message(format!("[NATS:keys] bucket {bucket}, stream error: {e}")))?
    {
        let key = subject.splitn(2, kv_prefix).last().unwrap().to_string();
        match key_decode(&key) {
            Some(key) if key.starts_with(prefix) => keys.push(key),
            Some(_) => {}
            None => log::warn!("[NATS:keys] bucket {bucket}, skipping undecodable key: {key}"),
        }
    }
    keys.sort();
    keys.dedup();
    Ok(keys)
}

fn remaining(expiration_micros: i64) -> Duration {
    Duration::from_micros((expiration_micros - now_micros()).max(0) as u64)
}

async fn wait_for_delete(bucket: &jetstream::kv::Store, key: &str, orig_key: &str) -> Result<()> {
    let watch_tried = Notify::new();
    // A watch create can hang for the whole request timeout, so the key check runs beside it.
    tokio::select! {
        res = watch_for_delete(bucket, key, orig_key, &watch_tried) => res,
        res = check_until_deleted(bucket, key, orig_key, &watch_tried) => res,
    }
}

async fn watch_for_delete(
    bucket: &jetstream::kv::Store,
    key: &str,
    orig_key: &str,
    watch_tried: &Notify,
) -> Result<()> {
    loop {
        let watcher = open_lock_watch(bucket, key).await;
        watch_tried.notify_one();
        let Some(mut watcher) = watcher? else {
            tokio::time::sleep(Duration::from_secs(KV_WATCH_POLL_INTERVAL)).await;
            continue;
        };
        // NATS watch streams can terminate on their own; the outer loop reconnects when one does.
        while let Some(res) = watcher.next().await {
            match res {
                Ok(entry)
                    if matches!(
                        entry.operation,
                        jetstream::kv::Operation::Delete | jetstream::kv::Operation::Purge
                    ) =>
                {
                    return Ok(());
                }
                Ok(_) => {
                    log::debug!("nats event was not delete, continuing to wait the key: {orig_key}")
                }
                Err(e) => log::error!(
                    "nats got error from key watcher, will wait for next event, key: {orig_key}, error: {e}"
                ),
            }
        }
    }
}

async fn check_until_deleted(
    bucket: &jetstream::kv::Store,
    key: &str,
    orig_key: &str,
    watch_tried: &Notify,
) -> Result<()> {
    let every = Duration::from_secs(LOCKER_WATCHER_CHECK_TTL);
    // The first check follows the first watch attempt, so no release falls between the two.
    let _ = tokio::time::timeout(every, watch_tried.notified()).await;
    let mut ticker = tokio::time::interval(every);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        ticker.tick().await;
        if check_exist_lock(bucket, key, orig_key).await? {
            return Ok(());
        }
    }
}

// `None` while JetStream cannot create the watch: the caller's key check carries the wait.
async fn open_lock_watch(
    bucket: &jetstream::kv::Store,
    key: &str,
) -> Result<Option<jetstream::kv::Watch>> {
    match bucket.watch(key).await {
        Ok(watcher) => Ok(Some(watcher)),
        Err(e) if js_error_class(&e) == JsErrorClass::Unavailable => Ok(None),
        Err(e) => Err(e.into()),
    }
}

async fn check_exist_lock(
    bucket: &jetstream::kv::Store,
    key: &str,
    orig_key: &str,
) -> Result<bool> {
    Ok(match bucket.get(key).await {
        Ok(Some(body)) => {
            log::debug!("nats another process is locking the key: {orig_key}");
            let ret = String::from_utf8_lossy(&body).to_string();
            let ret_parts = ret.split(':').collect::<Vec<_>>();
            let expiration = ret_parts.last().unwrap();
            let expiration = expiration.parse::<i64>().unwrap();
            if expiration < now_micros() {
                if let Err(err) = bucket.purge(&key).await {
                    log::error!("nats purge lock for key: {orig_key}, error: {err}");
                    return Err(Error::Message("nats purge lock error".to_string()));
                };
                true
            } else {
                false
            }
        }
        Ok(None) => true,
        Err(e) => {
            log::error!("nats got error for key: {orig_key}, error: {e}");
            false
        }
    })
}

async fn keep_alive_lock(
    rx: &mut mpsc::Receiver<()>,
    held: HeldLock<'_>,
    mut revision: u64,
    state: &AtomicU8,
    lost: &watch::Sender<bool>,
) -> Result<()> {
    let interval = std::cmp::max(1, LOCKER_WATCHER_UPDATE_TTL as u64 / 3);
    let expires_after = Duration::from_secs(LOCKER_WATCHER_UPDATE_TTL as u64);
    let mut ticker = tokio::time::interval(tokio::time::Duration::from_secs(interval));
    ticker.tick().await; // first tick will be immediate
    let mut renewed_at = Instant::now();
    loop {
        tokio::select! {
            // prefer the stop signal so we never issue an update once unlock began
            biased;
            _ = rx.recv() => {
                break;
            }
            _ = ticker.tick() => {}
        }
        // the lock has been released, stop keeping it alive
        if state.load(Ordering::SeqCst) != LOCKER_STATE_LOCKING {
            break;
        }
        let renewal = match renew_lock(&held, revision).await {
            Renewal::Retry if renewed_at.elapsed() >= expires_after => Renewal::Lost,
            renewal => renewal,
        };
        match renewal {
            Renewal::Renewed(next) => {
                revision = next;
                renewed_at = Instant::now();
                log::debug!("nats keep alive for key: {} updated", held.orig_key);
            }
            Renewal::Retry => {}
            Renewal::Lost => {
                log::error!(
                    "nats keep alive for key: {} lost the lock (taken over or expired); \
                     no longer renewing it",
                    held.orig_key
                );
                mark_lost(state, lost);
                break;
            }
        }
    }

    log::debug!("nats keep alive for key: {} exit", held.orig_key);

    Ok(())
}

/// Record a lost lock, unless `unlock` already released it.
fn mark_lost(state: &AtomicU8, lost: &watch::Sender<bool>) {
    if state
        .compare_exchange(
            LOCKER_STATE_LOCKING,
            LOCKER_STATE_LOST,
            Ordering::SeqCst,
            Ordering::SeqCst,
        )
        .is_ok()
    {
        lost.send_replace(true);
    }
}

/// Extend the lock only at the revision we last wrote, never overwriting another holder's lock.
async fn renew_lock(held: &HeldLock<'_>, revision: u64) -> Renewal {
    let value = Bytes::from(format!(
        "{}:{}:{}",
        held.lock_id,
        cluster::LOCAL_NODE.uuid,
        now_micros() + second_micros(LOCKER_WATCHER_UPDATE_TTL),
    ));
    let err = match held.bucket.update(held.key, value, revision).await {
        Ok(next) => return Renewal::Renewed(next),
        Err(e) => e,
    };
    if err.kind() != jetstream::kv::UpdateErrorKind::WrongLastRevision {
        log::error!("nats keep alive for key: {}, error: {err}", held.orig_key);
        return Renewal::Retry;
    }
    // A timed-out update may still have landed; the key is ours if it carries our lock id.
    match held.bucket.entry(held.key).await {
        Ok(entry) => revision_if_held(
            entry
                .as_ref()
                .map(|e| (&e.value[..], e.revision, e.operation)),
            held.lock_id,
        )
        .map_or(Renewal::Lost, Renewal::Renewed),
        Err(e) => {
            log::error!("nats keep alive for key: {}, error: {e}", held.orig_key);
            Renewal::Retry
        }
    }
}

/// The entry's revision when it is a live value written by `lock_id`'s holder.
fn revision_if_held(
    entry: Option<(&[u8], u64, jetstream::kv::Operation)>,
    lock_id: &str,
) -> Option<u64> {
    let (value, revision, operation) = entry?;
    let owner = value.split(|b| *b == b':').next()?;
    (operation == jetstream::kv::Operation::Put && owner == lock_id.as_bytes()).then_some(revision)
}

#[inline]
pub(crate) fn key_encode(key: &str) -> String {
    base64::encode(key).replace('+', "-").replace('/', "_")
}

/// Inverse of [`key_encode`]; `None` for a plain key an older o2-ai peer wrote to a shared bucket.
#[inline]
fn key_decode(key: &str) -> Option<String> {
    base64::decode(key.replace('-', "+").replace('_', "/")).ok()
}

fn bucket_ttl(bucket_name: &str) -> Option<Duration> {
    let cfg = get_config();
    // Named literally: this layer does not import from the domain modules, whose tests pin these.
    let secs = match bucket_name {
        "locker" | "lockers" => cfg.nats.lock_max_age,
        "ai_session_owners" => cfg.limit.ai_session_owner_ttl as u64,
        // o2-ai replicas heartbeat on the same contract as cluster nodes.
        "nodes" | "clusters" | "ai_replicas" => cfg.limit.node_heartbeat_ttl as u64,
        "ingest_rejection" => INGEST_REJECTION_MAX_AGE_SECS,
        // Running assistant turns; a live turn refreshes its entry well inside this.
        "ai_chat_active" => AI_CHAT_ACTIVE_MAX_AGE_SECS,
        _ => return None,
    };
    Some(Duration::from_secs(secs))
}

/// Whether `get_bucket_by_key` gives `bucket_name` a `max_age`, for the domain modules' tests.
#[cfg(test)]
pub(crate) fn bucket_has_ttl(bucket_name: &str) -> bool {
    bucket_ttl(bucket_name).is_some()
}

/// A missing key reads as `None`; any other read error must not look like one to an updater.
fn found_or_missing(read: Result<(String, Bytes)>) -> Result<Option<(String, Bytes)>> {
    match read {
        Ok(value) => Ok(Some(value)),
        Err(Error::DbError(DbError::KeyNotExists(_))) => Ok(None),
        Err(e) => Err(e),
    }
}

/// The full key watchers filter on, from a key relative to its bucket.
fn watched_key(nats_prefix: &str, bucket_name: &str, relative: &str) -> String {
    format!("/{}{relative}", bucket_name.trim_start_matches(nats_prefix))
}

#[inline]
fn use_kv_watcher(key: &str) -> bool {
    config::NATS_KV_WATCH_MODULES
        .iter()
        .any(|prefix| key.starts_with(prefix))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_collect_keys_fails_on_stream_error() {
        let subject = |key: &str| format!("$KV.nodes.{}", key_encode(key));
        let subjects = futures::stream::iter(vec![
            Ok(subject("/nodes/new")),
            Err("no responders"),
            Ok(subject("/nodes/old")),
        ]);
        let err = collect_keys(subjects, "nodes", "$KV.nodes.", "/nodes/")
            .await
            .unwrap_err();
        assert!(err.to_string().contains("no responders"), "{err}");

        // a paged subject listing arrives unordered and ends by itself
        let subjects = futures::stream::iter(vec![
            Ok::<_, &str>(subject("/nodes/old")),
            Ok(subject("/other/key")),
            Ok(subject("/nodes/new")),
            Ok(subject("/nodes/old")),
        ]);
        let keys = collect_keys(subjects, "nodes", "$KV.nodes.", "/nodes/")
            .await
            .unwrap();
        assert_eq!(keys, ["/nodes/new", "/nodes/old"]);
    }

    #[test]
    fn test_js_error_class_separates_a_missing_bucket_from_an_unreachable_one() {
        use JsErrorClass::*;
        let js = |text: &str, code: u32| {
            format!("failed to get the bucket: {text} (code 503, error code {code})")
        };
        let cases = [
            (js("stream not found", 10059), Missing),
            (
                js("JetStream system temporarily unavailable", 10008),
                Unavailable,
            ),
            (js("jetstream cluster not available", 10118), Unavailable),
            (
                "failed to get the bucket: timed out".to_string(),
                Unavailable,
            ),
            (
                "watch consumer creation failed: no responders".to_string(),
                Unavailable,
            ),
            (
                js(
                    "stream name already in use with a different configuration",
                    10058,
                ),
                Other,
            ),
            ("invalid Key Value Store name".to_string(), Other),
        ];
        for (text, class) in cases {
            assert_eq!(js_error_class(&text), class, "{text}");
            // the super cluster claim reader takes "does not exist" for "no claim"
            assert!(
                class != Unavailable || !text.contains("does not exist"),
                "{text}"
            );
            assert_eq!(is_unavailable(&text), class == Unavailable, "{text}");
        }
    }

    #[test]
    fn test_poll_diff_reports_each_change_once() {
        let polled = |items: &[(&str, u64, bool)]| -> Vec<PolledKey> {
            items
                .iter()
                .map(|(key, revision, live)| PolledKey {
                    key: key.to_string(),
                    revision: *revision,
                    value: live.then(|| Bytes::from(revision.to_string())),
                })
                .collect()
        };
        let prev: HashMap<String, u64> = [("/nodes/a", 3), ("/nodes/b", 4), ("/nodes/c", 5)]
            .into_iter()
            .map(|(key, revision)| (key.to_string(), revision))
            .collect();
        // (name, prev, floor, polled, events as (put, key), live keys after)
        #[allow(clippy::type_complexity)]
        let cases: [(
            &str,
            Option<&HashMap<String, u64>>,
            u64,
            Vec<PolledKey>,
            Vec<(bool, &str)>,
            Vec<&str>,
        ); 4] = [
            (
                "a first poll reports the puts and markers written after the watch was asked for",
                None,
                3,
                polled(&[
                    ("/nodes/a", 3, true),
                    ("/nodes/b", 4, true),
                    ("/nodes/c", 5, false),
                ]),
                vec![(true, "/nodes/b"), (false, "/nodes/c")],
                vec!["/nodes/a", "/nodes/b"],
            ),
            (
                "an unchanged bucket is silent",
                Some(&prev),
                3,
                polled(&[
                    ("/nodes/a", 3, true),
                    ("/nodes/b", 4, true),
                    ("/nodes/c", 5, true),
                ]),
                vec![],
                vec!["/nodes/a", "/nodes/b", "/nodes/c"],
            ),
            (
                "new and changed keys are puts, a marker and an expired key are deletes",
                Some(&prev),
                3,
                polled(&[
                    ("/nodes/a", 7, true),
                    ("/nodes/b", 8, false),
                    ("/nodes/d", 9, true),
                ]),
                vec![
                    (true, "/nodes/a"),
                    (true, "/nodes/d"),
                    (false, "/nodes/b"),
                    (false, "/nodes/c"),
                ],
                vec!["/nodes/a", "/nodes/d"],
            ),
            (
                "a key created and deleted between two polls is no event",
                Some(&prev),
                3,
                polled(&[
                    ("/nodes/a", 3, true),
                    ("/nodes/b", 4, true),
                    ("/nodes/c", 5, true),
                    ("/nodes/e", 9, false),
                ]),
                vec![],
                vec!["/nodes/a", "/nodes/b", "/nodes/c"],
            ),
        ];
        for (name, prev, floor, polled, want_events, want_live) in cases {
            let (events, live) = poll_diff(prev, floor, polled);
            let mut got: Vec<(bool, String)> = events
                .into_iter()
                .map(|event| match event {
                    Event::Put(data) => (data.value.is_some(), data.key),
                    Event::Delete(data) => (data.value.is_some(), data.key),
                    Event::Empty => unreachable!(),
                })
                .collect();
            got.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
            let want: Vec<(bool, String)> = want_events
                .into_iter()
                .map(|(put, key)| (put, key.to_string()))
                .collect();
            assert_eq!(got, want, "{name}");
            let mut live: Vec<String> = live.into_keys().collect();
            live.sort();
            assert_eq!(live, want_live, "{name}");
        }
    }

    #[tokio::test]
    async fn test_deliver_waits_for_a_full_channel() {
        let (tx, mut rx) = mpsc::channel(1);
        let put = |key: &str| {
            Event::Put(EventData {
                key: key.to_string(),
                value: Some(Bytes::new()),
                start_dt: None,
            })
        };
        let events = vec![put("/nodes/a"), put("/nodes/b"), put("/nodes/c")];
        let (delivered, got) = tokio::join!(deliver(&tx, events), async {
            let mut got = Vec::new();
            while got.len() < 3 {
                match rx.recv().await {
                    Some(Event::Put(data)) => got.push(data.key),
                    other => panic!("unexpected event: {other:?}"),
                }
            }
            got
        });
        assert!(delivered);
        assert_eq!(got, ["/nodes/a", "/nodes/b", "/nodes/c"]);
        drop(rx);
        assert!(!deliver(&tx, vec![put("/nodes/d")]).await);
    }

    #[test]
    fn test_next_backoff_doubles_to_the_cap() {
        let steps: Vec<u64> =
            std::iter::successors(Some(KV_WATCH_BACKOFF_MIN), |s| Some(next_backoff(*s)))
                .take(7)
                .collect();
        assert_eq!(steps, [1, 2, 4, 8, 16, 30, 30]);
    }

    #[tokio::test]
    async fn takeover_with_suspended_renewal_rejects_stale_writer() {
        if std::env::var("O2_TEST_NATS_URL").is_err() {
            return;
        }
        let key = format!("/service_signals/takeover_{}", ider::generate());
        let mut a = Locker::new(&key);
        a.lock(1).await.unwrap();
        let old_generation = a.owned_revision().await.unwrap();
        let stale = config::meta::service_identity::AliasRow {
            alias_key: "same-window".into(),
            org_id: "fence".into(),
            canonical: "z-old".into(),
            origin: "learned".into(),
            status: "active".into(),
            updated_at: 300,
            writer_cluster: "same-region".into(),
            fencing_token: old_generation as i64,
            ..Default::default()
        };
        let rename = config::meta::service_identity::AliasRow {
            alias_key: "absent-rename".into(),
            kind: "rename".into(),
            alias: "old".into(),
            canonical: "z".into(),
            ..stale.clone()
        };
        assert_eq!(a.owned_revision().await.unwrap(), old_generation);
        let handle = a.keep_alive.lock().await.take().unwrap();
        handle.abort();
        let _ = handle.await;
        let cfg = get_config();
        let (bucket, new_key) = get_bucket_by_key(&cfg.nats.prefix, &a.key).await.unwrap();
        let encoded = key_encode(new_key);
        // Expiring the stored deadline avoids a wall-clock wait while renewal stays suspended.
        bucket
            .update(
                &encoded,
                Bytes::from(format!("{}:{}:0", a.lock_id, cluster::LOCAL_NODE.uuid)),
                old_generation,
            )
            .await
            .unwrap();
        assert!(a.owned_revision().await.is_err());
        let mut b = Locker::new(&key);
        b.lock(1).await.unwrap();
        let generation = b.owned_revision().await.unwrap();
        assert!(generation > old_generation);
        for conn in
            crate::table::service_versions::sqlite_and_postgres_for_tests("alias_fence_takeover")
                .await
        {
            crate::table::service_versions::create_tables_for_tests(&conn)
                .await
                .unwrap();
            let fresh = config::meta::service_identity::AliasRow {
                canonical: "a-new".into(),
                status: "proposed".into(),
                evidence: Some("later telemetry".into()),
                fencing_token: generation as i64,
                ..stale.clone()
            };
            use crate::table::service_name_aliases::{
                list, put_learned_batch, upsert, upsert_learned,
            };
            put_learned_batch(
                &conn,
                "same-region",
                generation as i64,
                std::slice::from_ref(&fresh),
            )
            .await
            .unwrap();
            assert!(
                put_learned_batch(
                    &conn,
                    "same-region",
                    old_generation as i64,
                    &[rename.clone(), stale.clone()]
                )
                .await
                .is_err()
            );
            assert_eq!(list(&conn, "fence").await.unwrap(), vec![fresh.clone()]);
            assert!(upsert_learned(&conn, &rename).await.unwrap());
            crate::table::service_name_aliases::delete_by_org(&conn, "fence")
                .await
                .unwrap();
            assert!(upsert_learned(&conn, &fresh).await.unwrap());
            assert!(!upsert_learned(&conn, &stale).await.unwrap());
            assert_eq!(list(&conn, "fence").await.unwrap(), vec![fresh.clone()]);
            // The old unfenced conflict ranking lets the paused owner's canonical win the tie.
            assert!(upsert(&conn, &stale).await.unwrap());
            assert_eq!(list(&conn, "fence").await.unwrap()[0].canonical, "z-old");
            crate::table::service_name_aliases::delete_by_org(&conn, "fence")
                .await
                .unwrap();
            assert!(upsert_learned(&conn, &fresh).await.unwrap());
            let older_same_token = config::meta::service_identity::AliasRow {
                updated_at: 299,
                ..fresh.clone()
            };
            assert!(!upsert_learned(&conn, &older_same_token).await.unwrap());
            let newer_token_older_window = config::meta::service_identity::AliasRow {
                fencing_token: generation as i64 + 1,
                updated_at: 298,
                ..fresh
            };
            assert!(
                upsert_learned(&conn, &newer_token_older_window)
                    .await
                    .unwrap()
            );
        }

        assert!(!*a.lost_signal().borrow());
        let mut stale_writes = 0;
        for _ in ["signals", "detail", "pods", "aliases", "offset"] {
            if a.owned_revision().await.is_ok() {
                stale_writes += 1;
            }
        }
        assert_eq!(stale_writes, 0);
        let old_watch_only_writes = usize::from(!*a.lost_signal().borrow());
        assert_eq!(old_watch_only_writes, 1);
        b.unlock().await.unwrap();
        a.unlock().await.unwrap();
        println!(
            "suspended renewal takeover executed; watch-only negative control admitted stale writes"
        );
    }

    #[tokio::test]
    async fn native_revision_cas_refuses_stale_owner_and_handles_missing_key() {
        use crate::db::Db;
        if std::env::var("O2_TEST_NATS_URL").is_err() {
            return;
        }
        let store = NatsDb::new("service_signals_cas_test");
        let key = format!("/service_signals/{}", ider::generate());
        assert!(store.get_with_revision(&key).await.unwrap().is_none());
        assert!(
            store
                .put_if_revision(&key, Bytes::from("100;old"), None)
                .await
                .unwrap()
        );
        let (_, revision) = store.get_with_revision(&key).await.unwrap().unwrap();
        assert!(
            !store
                .put_if_revision(&key, Bytes::from("0;stale"), None)
                .await
                .unwrap()
        );
        assert!(
            store
                .put_if_revision(&key, Bytes::from("200;new"), Some(revision))
                .await
                .unwrap()
        );
        assert!(
            !store
                .put_if_revision(&key, Bytes::from("150;old"), Some(revision))
                .await
                .unwrap()
        );
        let (value, next_revision) = store.get_with_revision(&key).await.unwrap().unwrap();
        assert_eq!(value, Bytes::from("200;new"));
        assert!(next_revision > revision);
        store.delete(&key, false, false, None).await.unwrap();
        assert!(store.get_with_revision(&key).await.unwrap().is_none());
        assert!(
            store
                .put_if_revision(&key, Bytes::from("300;new"), None)
                .await
                .unwrap()
        );
        store.delete(&key, false, false, None).await.unwrap();
        println!("native NATS revision fencing executed");
    }

    #[test]
    fn test_get_for_update_reads_only_a_missing_key_as_none() {
        let found = found_or_missing(Ok(("/k/a/b".to_string(), Bytes::from("v")))).unwrap();
        assert_eq!(found, Some(("/k/a/b".to_string(), Bytes::from("v"))));
        let missing = Err(Error::from(DbError::KeyNotExists("/k/a/b".to_string())));
        assert_eq!(found_or_missing(missing).unwrap(), None);
        let failed = Err(Error::Message("bucket.get error".to_string()));
        assert!(
            found_or_missing(failed).is_err(),
            "a failed read reached the updater as a missing key"
        );
    }

    #[test]
    fn test_prefix_delete_events_carry_the_full_key() {
        assert_eq!(
            watched_key("o2_", "o2_function", "/t1/f1"),
            "/function/t1/f1"
        );
        assert_eq!(
            watched_key("", "metrics_leader", "/t1/c1"),
            "/metrics_leader/t1/c1"
        );
    }

    #[test]
    fn test_use_kv_watcher() {
        assert!(!use_kv_watcher("/super_cluster_kv_nodes/"));
        assert!(!use_kv_watcher("/super_cluster_kv_clusters/"));
        assert!(!use_kv_watcher("/other_prefix/"));
        assert!(use_kv_watcher("/nodes/"));
        assert!(use_kv_watcher("/user_sessions/"));
    }

    #[test]
    fn test_bucket_ttl_pins_ai_chat_active_to_three_refreshes() {
        assert_eq!(
            bucket_ttl("ai_chat_active"),
            Some(Duration::from_secs(AI_CHAT_ACTIVE_MAX_AGE_SECS))
        );
        assert_eq!(AI_CHAT_ACTIVE_MAX_AGE_SECS, 30);
    }

    #[test]
    fn test_bucket_ttl_pins_ingest_rejection_to_one_hour() {
        let cfg = get_config();
        assert_eq!(
            bucket_ttl("ingest_rejection"),
            Some(Duration::from_secs(3_600))
        );
        assert_eq!(
            bucket_ttl("nodes"),
            Some(Duration::from_secs(cfg.limit.node_heartbeat_ttl as u64))
        );
        assert_eq!(
            bucket_ttl("lockers"),
            Some(Duration::from_secs(cfg.nats.lock_max_age))
        );
        assert_eq!(bucket_ttl("schema"), None);
        assert_eq!(bucket_ttl("organization"), None);
    }

    #[test]
    fn test_key_decode_returns_none_for_garbage() {
        let encoded = key_encode("/compact/delete/org/logs/stream");
        assert_eq!(
            key_decode(&encoded).as_deref(),
            Some("/compact/delete/org/logs/stream")
        );
        // a malformed key that came off the wire must not panic
        assert_eq!(key_decode("!!not-base64!!"), None);
    }

    #[test]
    fn test_key_encode_simple() {
        let key = "test_key";
        let encoded = key_encode(key);
        assert!(!encoded.contains('/'));
        assert!(!encoded.contains('+'));
    }

    #[test]
    fn test_key_encode_decode_roundtrip() {
        let keys = vec![
            "simple_key",
            "key/with/slashes",
            "key+with+plus",
            "key with spaces",
            "/leading/slash",
            "trailing/slash/",
            "key_with_underscores",
            "key-with-dashes",
            "123456789",
            "special!@#$%^&*()",
        ];

        for key in keys {
            let encoded = key_encode(key);
            let decoded = key_decode(&encoded).expect("we just encoded it");
            assert_eq!(
                decoded, key,
                "Failed roundtrip for key: '{}', encoded: '{}', decoded: '{}'",
                key, encoded, decoded
            );
        }
    }

    #[test]
    fn test_key_decode_rejects_a_plain_key_instead_of_panicking() {
        // A plain key left by an older o2-ai peer must be skipped, not panic.
        assert_eq!(key_decode("not base64 at all!"), None);
        assert_eq!(key_decode("ai_replicas/o2ai-0"), None);
    }

    #[test]
    fn test_key_encode_empty_string() {
        let key = "";
        let encoded = key_encode(key);
        let decoded = key_decode(&encoded).expect("we just encoded it");
        assert_eq!(decoded, key);
    }

    #[test]
    fn test_key_encode_unicode() {
        let keys = vec!["你好世界", "🎉🎊", "Ñoño", "Café"];

        for key in keys {
            let encoded = key_encode(key);
            let decoded = key_decode(&encoded).expect("we just encoded it");
            assert_eq!(decoded, key, "Failed roundtrip for unicode key: '{}'", key);
        }
    }

    #[test]
    fn test_key_encode_no_url_unsafe_chars() {
        let key = "test/key+value";
        let encoded = key_encode(key);

        // Ensure no URL-unsafe characters
        assert!(!encoded.contains('/'), "Encoded key contains '/'");
        assert!(!encoded.contains('+'), "Encoded key contains '+'");
    }

    #[test]
    fn test_nats_db_new() {
        let db = NatsDb::new("test_prefix");
        assert_eq!(db.prefix, "test_prefix");
    }

    #[test]
    fn test_nats_db_new_removes_trailing_slash() {
        let db = NatsDb::new("test_prefix/");
        assert_eq!(db.prefix, "test_prefix");
    }

    #[test]
    fn test_nats_db_new_multiple_trailing_slashes() {
        // trim_end_matches removes all matching chars from the end
        let db = NatsDb::new("test_prefix///");
        assert_eq!(db.prefix, "test_prefix");
    }

    #[test]
    fn test_nats_db_super_cluster() {
        let db = NatsDb::super_cluster();
        assert_eq!(db.prefix, SUPER_CLUSTER_PREFIX.trim_end_matches('/'));
    }

    #[test]
    fn test_locker_new() {
        let locker = Locker::new("/test/key");
        assert_eq!(locker.key, "/locker/test/key");
        assert!(!locker.lock_id.is_empty());
        assert_eq!(locker.state.load(Ordering::SeqCst), 0);
        assert!(locker.tx.is_none());
    }

    #[test]
    fn test_locker_new_without_leading_slash() {
        let locker = Locker::new("test/key");
        assert_eq!(locker.key, "/lockertest/key");
    }

    #[test]
    fn test_locker_state_init() {
        let locker = Locker::new("/test");
        // Initial state should be 0 (init)
        assert_eq!(locker.state.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn test_locker_unique_lock_ids() {
        let locker1 = Locker::new("/key1");
        let locker2 = Locker::new("/key2");

        // Each locker should have a unique lock_id
        assert_ne!(locker1.lock_id, locker2.lock_id);
    }

    #[test]
    fn test_renewal_keeps_a_lock_still_written_by_us() {
        let ours = format!("{}:node-1:123", "lock-a");
        assert_eq!(
            revision_if_held(
                Some((ours.as_bytes(), 7, jetstream::kv::Operation::Put)),
                "lock-a"
            ),
            Some(7)
        );
    }

    #[test]
    fn test_renewal_gives_up_a_lock_taken_by_another_holder() {
        let theirs = "lock-b:node-2:456";
        assert_eq!(
            revision_if_held(
                Some((theirs.as_bytes(), 9, jetstream::kv::Operation::Put)),
                "lock-a"
            ),
            None
        );
        // A prefix of another id is not ours either.
        assert_eq!(
            revision_if_held(
                Some((b"lock-ab:node-2:456", 9, jetstream::kv::Operation::Put)),
                "lock-a"
            ),
            None
        );
    }

    #[test]
    fn test_renewal_gives_up_a_purged_or_missing_lock() {
        assert_eq!(revision_if_held(None, "lock-a"), None);
        assert_eq!(
            revision_if_held(
                Some((b"lock-a:node-1:1", 4, jetstream::kv::Operation::Purge)),
                "lock-a"
            ),
            None
        );
        assert_eq!(
            revision_if_held(
                Some((b"lock-a:node-1:1", 4, jetstream::kv::Operation::Delete)),
                "lock-a"
            ),
            None
        );
    }

    #[test]
    fn test_unlock_of_a_lost_lock_is_a_no_op() {
        let locker = Locker::new("/lost");
        locker.state.store(LOCKER_STATE_LOST, Ordering::SeqCst);
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        assert!(rt.block_on(locker.unlock()).is_ok());
    }

    #[test]
    fn test_a_lost_lock_is_signalled_to_its_holder() {
        let locker = Locker::new("/lost-signal");
        let mut signal = locker.lost_signal();
        assert!(!*signal.borrow_and_update());
        locker.state.store(LOCKER_STATE_LOCKING, Ordering::SeqCst);
        mark_lost(&locker.state, &locker.lost);
        assert!(signal.has_changed().unwrap());
        assert!(*signal.borrow_and_update());
        assert_eq!(locker.state.load(Ordering::SeqCst), LOCKER_STATE_LOST);
    }

    #[test]
    fn test_a_released_lock_is_never_reported_lost() {
        let locker = Locker::new("/released");
        let signal = locker.lost_signal();
        locker.state.store(LOCKER_STATE_RELEASED, Ordering::SeqCst);
        mark_lost(&locker.state, &locker.lost);
        assert!(!*signal.borrow());
        assert_eq!(locker.state.load(Ordering::SeqCst), LOCKER_STATE_RELEASED);
    }

    #[test]
    fn test_key_decode_handles_url_safe_chars() {
        // Test that decode properly reverses the URL-safe encoding
        let original = "test/key+value";
        let encoded = key_encode(original);

        // Verify the encoding doesn't contain original unsafe chars
        assert!(!encoded.contains('/'));
        assert!(!encoded.contains('+'));

        let decoded = key_decode(&encoded).expect("we just encoded it");
        assert_eq!(decoded, original);
    }

    #[test]
    fn test_key_encode_consistent() {
        let key = "consistent_key";
        let encoded1 = key_encode(key);
        let encoded2 = key_encode(key);

        // Same input should always produce same output
        assert_eq!(encoded1, encoded2);
    }

    #[test]
    fn test_key_encode_different_keys() {
        let encoded1 = key_encode("key1");
        let encoded2 = key_encode("key2");

        // Different inputs should produce different outputs
        assert_ne!(encoded1, encoded2);
    }

    #[test]
    fn test_super_cluster_prefix() {
        assert_eq!(SUPER_CLUSTER_PREFIX, "super_cluster_kv_");
    }

    #[test]
    fn test_locker_constants() {
        assert_eq!(LOCKER_WATCHER_CHECK_TTL, 1);
        assert_eq!(LOCKER_WATCHER_UPDATE_TTL, 10);
    }

    #[test]
    fn test_key_encode_long_string() {
        let long_key = "a".repeat(1000);
        let encoded = key_encode(&long_key);
        let decoded = key_decode(&encoded).expect("we just encoded it");
        assert_eq!(decoded, long_key);
    }

    #[test]
    fn test_nats_db_slash_only_prefix() {
        let db = NatsDb::new("/");
        assert_eq!(db.prefix, "");
    }

    #[test]
    fn test_key_encode_base64_padding() {
        // Test various lengths to ensure base64 padding is handled correctly
        let keys = vec!["a", "ab", "abc", "abcd", "abcde"];

        for key in keys {
            let encoded = key_encode(key);
            let decoded = key_decode(&encoded).expect("we just encoded it");
            assert_eq!(decoded, key, "Failed for key of length: {}", key.len());
        }
    }
}

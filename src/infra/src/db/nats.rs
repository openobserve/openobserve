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
    sync::{Mutex, OnceCell, mpsc, watch},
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
// consecutive errors without a single healthy entry before the watcher is recreated
const KV_WATCH_MAX_ERRORS: usize = 3;
// how long a key listing waits for the next entry before asking whether one is left
const KEYS_STALL_CHECK: Duration = Duration::from_secs(1);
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
                let entries = if last_revision == 0 {
                    bucket.watch_all().await
                } else {
                    bucket.watch_all_from_revision(last_revision + 1).await
                };
                let mut entries = match entries {
                    Ok(v) => v,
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
        let expiration = now_micros() + second_micros(timeout);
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
            // The waits above can outlast the lock's own expiry, so each attempt sets a new one.
            let value = Bytes::from(format!(
                "{}:{}:{}",
                self.lock_id,
                cluster::LOCAL_NODE.uuid,
                now_micros() + second_micros(LOCKER_WATCHER_UPDATE_TTL)
            ));
            match bucket.create(&key, value).await {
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
        held_on_leader(&bucket, &key_encode(new_key), &self.lock_id)
            .await?
            .filter(|(_, value)| {
                value
                    .split(|b| *b == b':')
                    .next_back()
                    .and_then(|value| std::str::from_utf8(value).ok())
                    .and_then(|value| value.parse::<i64>().ok())
                    .is_some_and(|expires| expires > now_micros())
            })
            .map(|(revision, _)| revision)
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
        let Some((revision, _)) = held_on_leader(&bucket, &key, &self.lock_id).await? else {
            return Ok(());
        };
        match bucket.purge_expect_revision(&key, Some(revision)).await {
            Ok(()) => Ok(()),
            // A takeover, or our own late renewal, which expires by itself.
            Err(e) if is_revision_conflict(&e) => Ok(()),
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
    std::cmp::min(secs * 2, KV_WATCH_BACKOFF_MAX)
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
    let mut consumer = kv
        .stream
        .create_consumer(jetstream::consumer::push::OrderedConfig {
            deliver_subject: ider::ksuid(),
            description: Some("kv history consumer".to_string()),
            headers_only: true,
            replay_policy: jetstream::consumer::ReplayPolicy::Instant,
            // We only need to know the latest state for each key, not the whole history
            deliver_policy: jetstream::consumer::DeliverPolicy::All,
            ..Default::default()
        })
        .await?;

    if let Ok(info) = consumer.info().await
        && info.num_pending == 0
    {
        return Ok(Vec::new());
    }
    read_keys(kv, consumer, prefix).await
}

async fn read_keys(
    kv: &jetstream::kv::Store,
    consumer: jetstream::consumer::Consumer<jetstream::consumer::push::OrderedConfig>,
    prefix: &str,
) -> Result<Vec<String>> {
    let messages = consumer.messages().await?.map(|message| {
        let message = message.map_err(|e| e.to_string())?;
        let info = message.info().map_err(|e| e.to_string())?;
        let subject = message.subject.to_string();
        Ok::<_, String>((subject, info.stream_sequence, info.pending))
    });
    let has_more = |sequence| has_entry_after(kv, sequence);
    collect_keys(messages, has_more, &kv.name, &kv.prefix, prefix).await
}

/// Asks the stream, not the consumer: a reconnect replaces the consumer under a name we never see.
async fn has_entry_after(kv: &jetstream::kv::Store, sequence: u64) -> Result<bool> {
    let subjects = format!("{}>", kv.prefix);
    match kv
        .stream
        .get_first_raw_message_by_subject(&subjects, sequence + 1)
        .await
    {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == jetstream::stream::RawMessageErrorKind::NoMessageFound => Ok(false),
        Err(e) => Err(Error::Message(format!(
            "[NATS:keys] bucket {}, check for remaining entries error: {e}",
            kv.name
        ))),
    }
}

// a stream error must fail the listing: a partial key set would pass for a complete one
async fn collect_keys<E: std::fmt::Display, F: Future<Output = Result<bool>>>(
    messages: impl Stream<Item = std::result::Result<(String, u64, u64), E>>,
    has_more: impl Fn(u64) -> F,
    bucket: &str,
    kv_prefix: &str,
    prefix: &str,
) -> Result<Vec<String>> {
    let mut messages = std::pin::pin!(messages);
    let mut keys = Vec::new();
    let mut last_sequence = 0;
    loop {
        let Ok(next) = tokio::time::timeout(KEYS_STALL_CHECK, messages.try_next()).await else {
            // entries that expire or are purged before delivery never arrive, not even the last one
            if has_more(last_sequence).await? {
                continue;
            }
            break;
        };
        // the stream only ends on its own when the subscription closes, so the listing is partial
        let Some((subject, sequence, pending)) = next.map_err(|e| {
            Error::Message(format!("[NATS:keys] bucket {bucket}, stream error: {e}"))
        })?
        else {
            return Err(Error::Message(format!(
                "[NATS:keys] bucket {bucket}, stream ended before the last key"
            )));
        };
        let key = subject.splitn(2, kv_prefix).last().unwrap().to_string();
        match key_decode(&key) {
            Some(key) if key.starts_with(prefix) => keys.push(key),
            Some(_) => {}
            None => log::warn!("[NATS:keys] bucket {bucket}, skipping undecodable key: {key}"),
        }
        if pending == 0 {
            break;
        }
        last_sequence = sequence;
    }
    keys.sort();
    keys.dedup();
    Ok(keys)
}

fn remaining(expiration_micros: i64) -> Duration {
    Duration::from_micros((expiration_micros - now_micros()).max(0) as u64)
}

async fn wait_for_delete(bucket: &jetstream::kv::Store, key: &str, orig_key: &str) -> Result<()> {
    let mut ticker =
        tokio::time::interval(tokio::time::Duration::from_secs(LOCKER_WATCHER_CHECK_TTL));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut watcher = bucket.watch(key).await?;
    let mut stream_exited = false;
    loop {
        // NATS watch streams can terminate on their own; reconnect when one does.
        if stream_exited {
            stream_exited = false;
            watcher = bucket.watch(key).await?;
        }
        tokio::select! {
            _ = ticker.tick() => {
                if check_exist_lock(bucket, key, orig_key).await? {
                    return Ok(());
                }
            }
            res = watcher.next() => {
                match res {
                    Some(r) => {
                        match r {
                            Ok(entry) => {
                                 // If it was a delete, return now
                                if matches!(entry.operation, jetstream::kv::Operation::Delete | jetstream::kv::Operation::Purge) {
                                     return Ok(());
                                }
                                log::debug!("nats event was not delete, continuing to wait the key: {orig_key}");
                             }
                            Err(e) => {
                                log::error!("nats got error from key watcher, will wait for next event, key: {orig_key}, error: {e}");
                             }
                        }
                    }
                    None => {
                        stream_exited = true;
                     }
                }
            }
        }
    }
}

async fn check_exist_lock(
    bucket: &jetstream::kv::Store,
    key: &str,
    orig_key: &str,
) -> Result<bool> {
    Ok(match bucket.entry(key).await {
        Ok(Some(entry)) if entry.operation == jetstream::kv::Operation::Put => {
            log::debug!("nats another process is locking the key: {orig_key}");
            let ret = String::from_utf8_lossy(&entry.value).to_string();
            let ret_parts = ret.split(':').collect::<Vec<_>>();
            let expiration = ret_parts.last().unwrap();
            let expiration = expiration.parse::<i64>().unwrap();
            if expiration < now_micros() {
                match bucket
                    .purge_expect_revision(key, Some(entry.revision))
                    .await
                {
                    Ok(()) => true,
                    // The key changed since the read, so it may hold the next holder's lock.
                    Err(err) if is_revision_conflict(&err) => false,
                    Err(err) => {
                        log::error!("nats purge lock for key: {orig_key}, error: {err}");
                        return Err(Error::Message("nats purge lock error".to_string()));
                    }
                }
            } else {
                false
            }
        }
        Ok(_) => true,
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

/// Revision and value of `lock_id`'s lock, from the stream leader: other replicas can lag behind.
async fn held_on_leader(
    bucket: &jetstream::kv::Store,
    key: &str,
    lock_id: &str,
) -> Result<Option<(u64, Bytes)>> {
    let subject = format!("{}{key}", bucket.prefix);
    let message = match bucket
        .stream
        .get_last_raw_message_by_subject(&subject)
        .await
    {
        Ok(message) => message,
        Err(e) if e.kind() == jetstream::stream::LastRawMessageErrorKind::NoMessageFound => {
            return Ok(None);
        }
        Err(e) => return Err(Error::Message(e.to_string())),
    };
    // A delete or purge marker has an empty value, which no lock id matches.
    let entry = (
        &message.payload[..],
        message.sequence,
        jetstream::kv::Operation::Put,
    );
    Ok(revision_if_held(Some(entry), lock_id).map(|revision| (revision, message.payload)))
}

/// NATS answers 10164, not 10071, while the other write is still being replicated, and async-nats
/// reports that one as `Other`.
fn is_revision_conflict(err: &jetstream::kv::UpdateError) -> bool {
    err.kind() == jetstream::kv::UpdateErrorKind::WrongLastRevision
        || std::iter::successors(std::error::Error::source(err), |e| e.source())
            .filter_map(|e| e.downcast_ref::<jetstream::Error>())
            .any(|e| e.error_code() == jetstream::ErrorCode::STREAM_WRONG_LAST_SEQUENCE_CONSTANT)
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
    use crate::table::service_name_aliases::{list, put_learned_batch, upsert, upsert_learned};

    /// The shared client dies with the runtime that opened it, so no test may open it on its own.
    static CLIENT_RUNTIME: Lazy<tokio::runtime::Runtime> =
        Lazy::new(|| tokio::runtime::Runtime::new().unwrap());

    /// Connects the shared client to `O2_TEST_NATS_URL`; false when the variable is not set.
    async fn live_nats() -> bool {
        let Ok(url) = std::env::var("O2_TEST_NATS_URL") else {
            return false;
        };
        let connected = CLIENT_RUNTIME.spawn(async {
            NATS_CLIENT
                .get_or_try_init(|| async_nats::connect(url))
                .await
                .map(|_| ())
        });
        connected
            .await
            .unwrap()
            .expect("connect to O2_TEST_NATS_URL");
        true
    }

    #[tokio::test]
    async fn test_collect_keys_fails_on_stream_error() {
        let subject = |key: &str| format!("$KV.nodes.{}", key_encode(key));
        let has_more = |_| async { Ok(true) };
        let messages = futures::stream::iter(vec![
            Ok((subject("/nodes/new"), 1, 1)),
            Err("consumer deleted"),
            Ok((subject("/nodes/old"), 2, 0)),
        ]);
        let err = collect_keys(messages, has_more, "nodes", "$KV.nodes.", "/nodes/")
            .await
            .unwrap_err();
        assert!(err.to_string().contains("consumer deleted"), "{err}");

        let messages = futures::stream::iter(vec![Ok::<_, &str>((subject("/nodes/new"), 1, 1))]);
        let err = collect_keys(messages, has_more, "nodes", "$KV.nodes.", "/nodes/")
            .await
            .unwrap_err();
        assert!(err.to_string().contains("before the last key"), "{err}");

        let messages = futures::stream::iter(vec![
            Ok::<_, &str>((subject("/nodes/new"), 1, 1)),
            Ok((subject("/nodes/old"), 2, 0)),
        ]);
        let keys = collect_keys(messages, has_more, "nodes", "$KV.nodes.", "/nodes/")
            .await
            .unwrap();
        assert_eq!(keys, ["/nodes/new", "/nodes/old"]);
    }

    #[tokio::test(start_paused = true)]
    async fn test_collect_keys_when_the_remaining_entries_expire() {
        let subject = |key: &str| format!("$KV.nodes.{}", key_encode(key));
        let stalled = || {
            futures::stream::iter(vec![Ok::<_, &str>((subject("/nodes/new"), 7, 1))])
                .chain(futures::stream::pending())
        };
        let checks = AtomicU64::new(0);
        let expires_on_third_check = |sequence| {
            assert_eq!(sequence, 7);
            let check = checks.fetch_add(1, Ordering::Relaxed);
            async move { Ok(check < 2) }
        };
        let listing = collect_keys(
            stalled(),
            expires_on_third_check,
            "nodes",
            "$KV.nodes.",
            "/nodes/",
        );
        let keys = tokio::time::timeout(Duration::from_secs(3600), listing)
            .await
            .expect("the listing hangs")
            .unwrap();
        assert_eq!(keys, ["/nodes/new"]);
        assert_eq!(checks.load(Ordering::Relaxed), 3);

        let failing = |_| async { Err(Error::Message("no leader".to_string())) };
        let err = collect_keys(stalled(), failing, "nodes", "$KV.nodes.", "/nodes/")
            .await
            .unwrap_err();
        assert!(err.to_string().contains("no leader"), "{err}");
    }

    #[tokio::test]
    async fn native_keys_listing_ends_when_the_remaining_entries_are_gone() {
        let Ok(url) = std::env::var("O2_TEST_NATS_URL") else {
            return;
        };
        let jetstream = jetstream::new(async_nats::connect(url).await.unwrap());
        let bucket = format!("o2_test_keys_{}", ider::generate());
        let kv = jetstream
            .create_key_value(jetstream::kv::Config {
                bucket: bucket.clone(),
                max_age: Duration::from_secs(2),
                ..Default::default()
            })
            .await
            .unwrap();
        for key in ["/a", "/b"] {
            kv.put(key_encode(key), "v".into()).await.unwrap();
        }
        assert_eq!(keys(&kv, "/").await.unwrap(), ["/a", "/b"]);

        let consumer = kv
            .stream
            .create_consumer(jetstream::consumer::push::OrderedConfig {
                deliver_subject: ider::ksuid(),
                headers_only: true,
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(consumer.cached_info().num_pending, 2);
        let expiry = async {
            while kv.stream.get_info().await.unwrap().state.messages > 0 {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(30), expiry)
            .await
            .expect("the entries never expire");
        let listing = read_keys(&kv, consumer, "/");
        let listed = tokio::time::timeout(Duration::from_secs(30), listing).await;
        jetstream.delete_key_value(&bucket).await.unwrap();
        assert!(listed.expect("the listing hangs").unwrap().is_empty());
    }

    #[tokio::test]
    async fn takeover_with_suspended_renewal_rejects_stale_writer() {
        if !live_nats().await {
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
    async fn native_lock_taken_after_a_wait_is_not_short_lived() {
        if !live_nats().await {
            return;
        }
        let mut waiter = Locker::new(&format!("/late_expiry/{}", ider::generate()));
        let cfg = get_config();
        let (bucket, new_key) = get_bucket_by_key(&cfg.nats.prefix, &waiter.key)
            .await
            .unwrap();
        let encoded = key_encode(new_key);
        let holder_expires = now_micros() + second_micros(3);
        let holder = Bytes::from(format!("another-holder:node:{holder_expires}"));
        bucket.create(&encoded, holder).await.unwrap();

        waiter.lock(30).await.unwrap();
        let subject = format!("{}{encoded}", bucket.prefix);
        let stored = bucket
            .stream
            .get_last_raw_message_by_subject(&subject)
            .await
            .unwrap();
        let value = std::str::from_utf8(&stored.payload).unwrap();
        let expires: i64 = value.rsplit(':').next().unwrap().parse().unwrap();
        let left = expires - now_micros();
        waiter.unlock().await.unwrap();
        assert!(
            left > second_micros(LOCKER_WATCHER_UPDATE_TTL - 1),
            "the lock was created with only {left} us left"
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn native_expired_lock_goes_to_one_waiter() {
        if !live_nats().await {
            return;
        }
        let cfg = get_config();
        let mut doubled = 0;
        for _ in 0..100 {
            let key = format!("/locker/one_winner/{}", ider::generate());
            let (bucket, new_key) = get_bucket_by_key(&cfg.nats.prefix, &key).await.unwrap();
            let encoded = key_encode(new_key);
            bucket.create(&encoded, "dead:node:0".into()).await.unwrap();
            let waiters = (0..6u64).map(|i| {
                let (bucket, encoded, key) = (bucket.clone(), encoded.clone(), key.clone());
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_micros(i * 2500)).await;
                    check_exist_lock(&bucket, &encoded, &key).await.unwrap();
                    let live = now_micros() + second_micros(LOCKER_WATCHER_UPDATE_TTL);
                    let value = Bytes::from(format!("waiter-{i}:node:{live}"));
                    bucket.create(&encoded, value).await.is_ok()
                })
            });
            let won = futures::future::join_all(waiters).await;
            let winners = won.into_iter().filter(|w| *w.as_ref().unwrap()).count();
            doubled += usize::from(winners > 1);
        }
        assert_eq!(doubled, 0, "an expired lock went to more than one waiter");
    }

    #[tokio::test]
    async fn native_revision_cas_refuses_stale_owner_and_handles_missing_key() {
        use crate::db::Db;
        if !live_nats().await {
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
    fn test_both_wrong_last_sequence_codes_are_revision_conflicts() {
        use async_nats::jetstream::{
            context::{PublishError, PublishErrorKind},
            kv::{UpdateError, UpdateErrorKind},
        };
        for (code, kind, conflict) in [
            (10071, PublishErrorKind::WrongLastSequence, true),
            (10164, PublishErrorKind::Other, true),
            (10077, PublishErrorKind::Other, false),
        ] {
            let answer = format!(r#"{{"code":400,"err_code":{code}}}"#);
            let answer: jetstream::Error = serde_json::from_str(&answer).unwrap();
            let err = UpdateError::from(PublishError::with_source(kind, answer));
            assert_eq!(is_revision_conflict(&err), conflict, "{code}");
            if code == 10164 {
                assert_eq!(err.kind(), UpdateErrorKind::Other);
            }
        }
        assert!(!is_revision_conflict(&UpdateErrorKind::TimedOut.into()));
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

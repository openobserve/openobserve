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
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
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
use parking_lot::RwLock;
use tokio::{
    sync::{Mutex, OnceCell, mpsc, watch},
    task::JoinHandle,
    time::Instant,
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
/// Life of a lock without a renewal.
const LOCK_LEASE_SECS: i64 = 10;
const LOCK_RENEW_INTERVAL: Duration = Duration::from_secs(3);
/// Longest pause between two attempts of a waiter; a release message ends it early.
const LOCK_RETRY_INTERVAL: Duration = Duration::from_secs(1);
const LOCK_REREAD_INTERVAL: Duration = Duration::from_millis(5);

static NATS_CLIENT: OnceCell<Client> = OnceCell::const_new();
/// Slow-consumer events of the shared client; a subscription's id is private, so only a count.
static SLOW_CONSUMER_EVENTS: AtomicU64 = AtomicU64::new(0);
static LOCAL_LOCKER: Lazy<parking_lot::Mutex<HashMap<String, Arc<Mutex<()>>>>> =
    Lazy::new(Default::default);
/// Resolved again after an attempt to take a lock failed on it.
static LOCKER_BUCKET: RwLock<Option<jetstream::kv::Store>> = RwLock::new(None);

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
    bucket_key: String,
    lock_id: String,
    lost: watch::Sender<bool>,
    /// Dropping it releases the lock just like `unlock` does.
    released: watch::Sender<bool>,
    /// Fed by the keep-alive, which closes it once the key is purged or lost.
    lease: Option<watch::Receiver<Lease>>,
}

impl Locker {
    pub(crate) fn new(key: &str) -> Self {
        // Without the slash the first path segment would name another bucket.
        let slash = if key.starts_with('/') { "" } else { "/" };
        let key = format!("{slash}{key}");
        Self {
            key: format!("/locker{key}"),
            bucket_key: key_encode(&key),
            lock_id: ider::ksuid(),
            lost: watch::channel(false).0,
            released: watch::channel(false).0,
            lease: None,
        }
    }

    /// Turns `true` once the lock is found taken over by another holder or expired.
    pub(crate) fn lost_signal(&self) -> watch::Receiver<bool> {
        self.lost.subscribe()
    }

    /// lock with timeout, 0 means use default timeout, unit: second
    pub(crate) async fn lock(&mut self, timeout: u64) -> Result<()> {
        let cfg = get_config();
        let timeout = if timeout == 0 {
            cfg.nats.lock_wait_timeout
        } else {
            timeout
        };
        let deadline = Instant::now() + Duration::from_secs(timeout);
        let timed_out = format!(
            "nats lock for key: {}, acquire timeout in {timeout}s",
            self.key
        );
        let queue = local_queue(&self.bucket_key);
        let Ok(_turn) = tokio::time::timeout_at(deadline, queue.lock_owned()).await else {
            return Err(Error::Message(timed_out));
        };
        // A turn that is ready when the timer fires wins, so it can come after the deadline.
        if Instant::now() >= deadline {
            return Err(Error::Message(timed_out));
        }
        let subject = format!("$KV.{}locker.{}", cfg.nats.prefix, self.bucket_key);
        let mut writes = None;
        let mut purged = 0;
        let mut purged_at = Instant::now();
        loop {
            let (failure, held) = match self.attempt().await {
                Ok(Attempt::Acquired) => return Ok(()),
                Ok(Attempt::Held(revision)) => (Error::Message(timed_out.clone()), revision),
                Err(e) => {
                    log::warn!("{e}");
                    (e, None)
                }
            };
            if let Some(writes) = &mut writes {
                let pause = pause_after(held, purged, purged_at.elapsed());
                let until = deadline.min(Instant::now() + pause);
                if let Ok(revision) = tokio::time::timeout_at(until, next_purge(writes)).await {
                    purged = revision;
                    purged_at = Instant::now();
                }
            } else {
                // Not a KV watch, which would leave a consumer on the server for every wait.
                let subscribed = get_nats_client().await.subscribe(subject.clone()).await;
                writes = Some(subscribed.map_err(|e| self.error(e))?);
            }
            if Instant::now() >= deadline {
                return Err(failure);
            }
        }
    }

    /// One attempt that never waits; `false` when another holder has the key.
    pub(crate) async fn try_lock(&mut self) -> Result<bool> {
        let Ok(_turn) = local_queue(&self.bucket_key).try_lock_owned() else {
            return Ok(false);
        };
        Ok(self.attempt().await? == Attempt::Acquired)
    }

    /// Answers from what the keep-alive last wrote, without asking NATS.
    pub(crate) fn owned_revision(&self) -> Result<u64> {
        let ended = *self.released.borrow() || *self.lost.borrow();
        self.lease
            .as_ref()
            .map(|lease| *lease.borrow())
            .filter(|lease| !ended && lease.expires > now_micros())
            .map(|lease| lease.revision)
            .ok_or_else(|| Error::LockLost(self.key.clone()))
    }

    /// Returns once the key is purged; the release goes on when the caller stops waiting for it.
    pub(crate) async fn unlock(&self) -> Result<()> {
        self.released.send_replace(true);
        if let Some(mut lease) = self.lease.clone() {
            while lease.changed().await.is_ok() {}
        }
        Ok(())
    }

    /// Writes the lock only over the revision that was read as free.
    async fn attempt(&mut self) -> Result<Attempt> {
        let attempt = self.read_and_write().await;
        if attempt.is_err() {
            *LOCKER_BUCKET.write() = None;
        }
        attempt
    }

    async fn read_and_write(&mut self) -> Result<Attempt> {
        let bucket = locker_bucket().await.map_err(|e| self.error(e))?;
        let entry = bucket
            .entry(&self.bucket_key)
            .await
            .map_err(|e| self.error(e))?;
        let revision = match entry {
            Some(entry) if is_live(entry.operation, &entry.value, now_micros()) => {
                return Ok(Attempt::Held(Some(entry.revision)));
            }
            Some(entry) => entry.revision,
            None => 0,
        };
        let (value, expires) = new_lock_value(&self.lock_id);
        match bucket.update(&self.bucket_key, value, revision).await {
            Ok(revision) => {
                self.keep_alive(bucket, Lease { revision, expires });
                Ok(Attempt::Acquired)
            }
            Err(e) if is_revision_conflict(&e) => Ok(Attempt::Held(None)),
            Err(e) => Err(self.error(e)),
        }
    }

    fn keep_alive(&mut self, bucket: jetstream::kv::Store, lease: Lease) {
        let (sender, receiver) = watch::channel(lease);
        self.lease = Some(receiver);
        let keep_alive = KeepAlive {
            bucket,
            key: self.key.clone(),
            bucket_key: self.bucket_key.clone(),
            lock_id: self.lock_id.clone(),
            lost: self.lost.clone(),
            released: self.released.subscribe(),
            lease: sender,
        };
        tokio::spawn(keep_alive.run());
    }

    fn error(&self, e: impl std::fmt::Display) -> Error {
        Error::Message(format!("nats lock for key: {}, error: {e}", self.key))
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Attempt {
    Acquired,
    /// Another holder has the key, at this revision unless it won the race for our write.
    Held(Option<u64>),
}

/// What the holder last wrote: the key's revision and when the lock ends, in Unix micros.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Lease {
    revision: u64,
    expires: i64,
}

/// Owns a taken lock: renews it until it is released, and then purges it, or until it is lost.
struct KeepAlive {
    bucket: jetstream::kv::Store,
    key: String,
    bucket_key: String,
    lock_id: String,
    lost: watch::Sender<bool>,
    released: watch::Receiver<bool>,
    lease: watch::Sender<Lease>,
}

impl KeepAlive {
    async fn run(mut self) {
        let first = Instant::now() + LOCK_RENEW_INTERVAL;
        let mut ticker = tokio::time::interval_at(first, LOCK_RENEW_INTERVAL);
        loop {
            let expires = self.lease.borrow().expires;
            tokio::select! {
                biased;
                // Also ends when the `Locker` is dropped, which closes the channel.
                _ = self.released.changed() => return self.purge().await,
                _ = tokio::time::sleep(remaining(expires)) => break,
                _ = ticker.tick() => {}
            }
            match tokio::time::timeout(remaining(expires), self.renew()).await {
                Ok(Ok(Some(lease))) => {
                    self.lease.send_replace(lease);
                }
                Ok(Ok(None)) | Err(_) => break,
                Ok(Err(e)) => log::error!("nats keep alive for key: {}, error: {e}", self.key),
            }
        }
        // The lock can end while a release already waits for the renewal above.
        if let Ok(false) = self.released.has_changed() {
            log::error!(
                "nats keep alive for key: {} lost the lock (taken over or expired)",
                self.key
            );
            self.lost.send_replace(true);
        }
    }

    /// The renewed lease, or `None` when another holder has the key.
    async fn renew(&self) -> Result<Option<Lease>> {
        let (value, expires) = new_lock_value(&self.lock_id);
        let revision = self.lease.borrow().revision;
        match self.bucket.update(&self.bucket_key, value, revision).await {
            Ok(revision) => Ok(Some(Lease { revision, expires })),
            // A renewal that timed out may have landed, and then the key is still ours.
            Err(e) if is_revision_conflict(&e) => self.lease_on_leader().await,
            Err(e) => Err(Error::Message(e.to_string())),
        }
    }

    /// Asks the stream leader: other replicas can lag behind the write that caused the conflict.
    async fn lease_on_leader(&self) -> Result<Option<Lease>> {
        let subject = format!("{}{}", self.bucket.prefix, self.bucket_key);
        let stream = &self.bucket.stream;
        match stream.get_last_raw_message_by_subject(&subject).await {
            Ok(last) => Ok(own_lease(&self.lock_id, &last.payload, last.sequence)),
            Err(e) if e.kind() == jetstream::stream::LastRawMessageErrorKind::NoMessageFound => {
                Ok(None)
            }
            Err(e) => Err(Error::Message(e.to_string())),
        }
    }

    async fn purge(&self) {
        let revision = self.lease.borrow().revision;
        let purge = self
            .bucket
            .purge_expect_revision(&self.bucket_key, Some(revision));
        match purge.await {
            Err(e) if !is_revision_conflict(&e) => {
                log::error!("nats unlock for key: {}, error: {e}", self.key);
            }
            _ => {}
        }
    }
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

/// The queue of this process's tasks for one key, so only one of them asks NATS at a time.
fn local_queue(key: &str) -> Arc<Mutex<()>> {
    let mut queues = LOCAL_LOCKER.lock();
    // Only the map refers to a queue that nobody holds or waits in.
    queues.retain(|_, queue| Arc::strong_count(queue) > 1);
    queues.entry(key.to_string()).or_default().clone()
}

async fn locker_bucket() -> Result<jetstream::kv::Store> {
    if let Some(bucket) = LOCKER_BUCKET.read().clone() {
        return Ok(bucket);
    }
    let bucket = kv_store("/locker").await?;
    *LOCKER_BUCKET.write() = Some(bucket.clone());
    Ok(bucket)
}

/// A lock value that ends one lease from now, and when that is.
fn new_lock_value(lock_id: &str) -> (Bytes, i64) {
    let expires = now_micros() + second_micros(LOCK_LEASE_SECS);
    let value = format!("{lock_id}:{}:{expires}", cluster::LOCAL_NODE.uuid);
    (value.into(), expires)
}

fn lock_expiry(value: &[u8]) -> Option<i64> {
    let expires = value.rsplit(|b| *b == b':').next()?;
    std::str::from_utf8(expires).ok()?.parse().ok()
}

/// Whether somebody holds the key; a marker, an expired or an unreadable value is free to take.
fn is_live(operation: jetstream::kv::Operation, value: &[u8], now: i64) -> bool {
    operation == jetstream::kv::Operation::Put
        && lock_expiry(value).is_some_and(|expires| expires >= now)
}

/// The lease in `value` when `lock_id`'s holder wrote it; the empty value of a marker has none.
fn own_lease(lock_id: &str, value: &[u8], revision: u64) -> Option<Lease> {
    let owner = value.split(|b| *b == b':').next()?;
    let expires = lock_expiry(value)?;
    (owner == lock_id.as_bytes()).then_some(Lease { revision, expires })
}

/// A purge is announced before it is replicated, so a read can still show the lock it removed.
fn pause_after(held: Option<u64>, purged: u64, since_purge: Duration) -> Duration {
    let stale = held.is_some_and(|revision| revision <= purged);
    if stale && since_purge < LOCK_RETRY_INTERVAL {
        LOCK_REREAD_INTERVAL
    } else {
        LOCK_RETRY_INTERVAL
    }
}

/// The revision that the key's next purge removes. Never returns once the subscription ended.
async fn next_purge(writes: &mut async_nats::Subscriber) -> u64 {
    while let Some(message) = writes.next().await {
        if let Some(revision) = message.headers.as_ref().and_then(purged_revision) {
            return revision;
        }
    }
    std::future::pending().await
}

/// `None` for any other write than a purge, 0 for a purge that does not name a revision.
fn purged_revision(headers: &async_nats::HeaderMap) -> Option<u64> {
    let operation = headers.get("KV-Operation")?;
    let revision = headers
        .get(async_nats::header::NATS_EXPECTED_LAST_SUBJECT_SEQUENCE)
        .and_then(|revision| revision.as_str().parse().ok());
    (operation.as_str() == "PURGE").then(|| revision.unwrap_or(0))
}

/// NATS answers 10164, not 10071, while the other write is still being replicated, and async-nats
/// reports that one as `Other`.
fn is_revision_conflict(err: &jetstream::kv::UpdateError) -> bool {
    err.kind() == jetstream::kv::UpdateErrorKind::WrongLastRevision
        || std::iter::successors(std::error::Error::source(err), |e| e.source())
            .filter_map(|e| e.downcast_ref::<jetstream::Error>())
            .any(|e| e.error_code() == jetstream::ErrorCode::STREAM_WRONG_LAST_SEQUENCE_CONSTANT)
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
    use crate::{
        dist_lock::LockExt,
        table::service_name_aliases::{
            claim_fence, list, put_learned_batch, upsert, upsert_learned,
        },
    };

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
        // A new bucket on a cluster refuses requests until its replicas are up, and `lock` retries.
        let mut ready = Locker::new(&format!("/ready/{}", ider::generate()));
        ready.lock(20).await.unwrap();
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
        // Nothing renews this lock, so it ends for its holder and for the next one alike.
        let expires = now_micros() + second_micros(1);
        let (bucket, encoded) = stored_at(&a).await;
        let value = Bytes::from(format!(
            "{}:{}:{expires}",
            a.lock_id,
            cluster::LOCAL_NODE.uuid
        ));
        let revision = bucket.update(&encoded, value, 0).await.unwrap();
        a.lease = Some(watch::channel(Lease { revision, expires }).1);
        let old_generation = a.owned_revision().unwrap();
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
        assert_eq!(a.owned_revision().unwrap(), old_generation);
        tokio::time::sleep(remaining(expires)).await;
        assert!(a.owned_revision().is_err());
        let mut b = Locker::new(&key);
        b.lock(5).await.unwrap();
        let generation = b.owned_revision().unwrap();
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
            if a.owned_revision().is_ok() {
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
    async fn native_a_rolling_upgrade_refuses_neither_token_source() {
        if !live_nats().await {
            return;
        }
        let key = format!("/service_signals/upgrade_{}", ider::generate());
        for conn in
            crate::table::service_versions::sqlite_and_postgres_for_tests("alias_fence_upgrade")
                .await
        {
            crate::table::service_versions::create_tables_for_tests(&conn)
                .await
                .unwrap();
            let mut last = 0;
            // A node before the upgrade writes the lock's revision, a node after it claims a token.
            for upgraded in [
                false, true, true, true, true, true, false, true, false, false, true,
            ] {
                let mut lock = Locker::new(&key);
                lock.lock(5).await.unwrap();
                let token = if upgraded {
                    claim_fence(&conn, "region").await.unwrap()
                } else {
                    i64::try_from(lock.owned_revision().unwrap()).unwrap()
                };
                put_learned_batch(&conn, "region", token, &[])
                    .await
                    .unwrap();
                assert!(token > last);
                let late = put_learned_batch(&conn, "region", last, &[]).await;
                assert!(late.is_err());
                last = token;
                lock.unlock().await.unwrap();
            }
        }
    }

    #[tokio::test]
    async fn native_lock_taken_after_a_wait_is_not_short_lived() {
        if !live_nats().await {
            return;
        }
        let mut waiter = Locker::new(&format!("/late_expiry/{}", ider::generate()));
        let (bucket, encoded) = stored_at(&waiter).await;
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
            left > second_micros(LOCK_LEASE_SECS - 1),
            "the lock was created with only {left} us left"
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn native_expired_lock_goes_to_one_waiter() {
        if !live_nats().await {
            return;
        }
        let mut wrong = 0;
        for _ in 0..100 {
            let key = format!("/one_winner/{}", ider::generate());
            let (bucket, encoded) = stored_at(&Locker::new(&key)).await;
            bucket.create(&encoded, "dead:node:0".into()).await.unwrap();
            let waiters = (0..6u64).map(|i| {
                let mut waiter = Locker::new(&key);
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_micros(i * 2500)).await;
                    let attempt = waiter.attempt().await.unwrap();
                    (attempt == Attempt::Acquired).then_some(waiter)
                })
            });
            let won = futures::future::join_all(waiters).await;
            let winners = won.iter().filter(|w| w.as_ref().unwrap().is_some()).count();
            wrong += usize::from(winners != 1);
        }
        assert_eq!(wrong, 0, "an expired lock did not go to exactly one waiter");
    }

    /// The bucket and the encoded key a lock is stored under.
    async fn stored_at(lock: &Locker) -> (jetstream::kv::Store, String) {
        let prefix = get_config().nats.prefix.clone();
        let (bucket, key) = get_bucket_by_key(&prefix, &lock.key).await.unwrap();
        (bucket, key_encode(key))
    }

    /// A lock that is held for a minute, with the sender its keep-alive would have.
    fn leased(key: &str) -> (Locker, watch::Sender<Lease>) {
        let (revision, expires) = (7, now_micros() + second_micros(60));
        let (sender, lease) = watch::channel(Lease { revision, expires });
        let mut locker = Locker::new(key);
        locker.lease = Some(lease);
        (locker, sender)
    }

    async fn count_messages(messages: &mut async_nats::Subscriber) -> usize {
        let quiet = Duration::from_millis(300);
        let mut count = 0;
        while let Ok(Some(_)) = tokio::time::timeout(quiet, messages.next()).await {
            count += 1;
        }
        count
    }

    #[tokio::test]
    async fn native_lock_and_unlock_are_one_read_and_two_writes() {
        if !live_nats().await {
            return;
        }
        let key = format!("/round_trips/{}", ider::generate());
        let mut lock = Locker::new(&key);
        lock.lock(5).await.unwrap();
        lock.unlock().await.unwrap();

        let (bucket, encoded) = stored_at(&lock).await;
        let subject = format!("{}{encoded}", bucket.prefix);
        let client = get_nats_client().await;
        let reads = format!("$JS.API.DIRECT.GET.{}.{subject}", bucket.stream_name);
        let mut reads = client.subscribe(reads).await.unwrap();
        let mut writes = client.subscribe(subject).await.unwrap();
        client.flush().await.unwrap();
        let mut lock = Locker::new(&key);
        lock.lock(5).await.unwrap();
        lock.unlock().await.unwrap();
        let sent = (
            count_messages(&mut reads).await,
            count_messages(&mut writes).await,
        );
        assert_eq!(sent, (1, 2));
    }

    #[tokio::test]
    async fn native_every_handoff_is_quick_and_leaves_no_consumer() {
        if !live_nats().await {
            return;
        }
        // One handoff after the other: many at once hide how often a read is stale.
        let lanes = (0..4).map(|_| async {
            let key = format!("/handoff/{}", ider::generate());
            let mut slowest = Duration::ZERO;
            for _ in 0..10 {
                let (mut holder, mut waiter) = (Locker::new(&key), Locker::new(&key));
                holder.lock(5).await.unwrap();
                let release = async {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    let released = Instant::now();
                    holder.unlock().await.unwrap();
                    released
                };
                let (taken, released) = tokio::join!(waiter.lock(20), release);
                taken.unwrap();
                slowest = slowest.max(released.elapsed());
                waiter.unlock().await.unwrap();
            }
            slowest
        });
        let slowest = futures::future::join_all(lanes).await.into_iter().max();
        assert!(slowest.unwrap() < Duration::from_millis(500), "{slowest:?}");

        let (bucket, _) = stored_at(&Locker::new("/any")).await;
        let state = bucket.stream.get_info().await.unwrap().state;
        assert_eq!(state.consumer_count, 0);
    }

    #[tokio::test]
    async fn native_a_dropped_lock_is_released() {
        if !live_nats().await {
            return;
        }
        let key = format!("/dropped/{}", ider::generate());
        let mut dropped = Locker::new(&key);
        dropped.lock(5).await.unwrap();
        let lost = dropped.lost_signal();
        drop(dropped);
        let mut next = Locker::new(&key);
        next.lock(3).await.unwrap();
        assert!(!*lost.borrow());

        // Nobody waits for this `unlock`, which must release the key all the same.
        let _ = tokio::time::timeout(Duration::ZERO, next.unlock()).await;
        let mut last = Locker::new(&key);
        last.lock(3).await.unwrap();
        last.unlock().await.unwrap();
    }

    #[tokio::test]
    async fn native_a_held_lock_outlives_its_first_lease_and_refuses_others() {
        if !live_nats().await {
            return;
        }
        let key = format!("/held/{}", ider::generate());
        let (mut holder, mut other) = (Locker::new(&key), Locker::new(&key));
        assert!(holder.try_lock().await.unwrap());
        let first = holder.owned_revision().unwrap();
        tokio::time::sleep(Duration::from_secs(LOCK_LEASE_SECS as u64 + 1)).await;
        assert!(holder.owned_revision().unwrap() > first);
        assert!(!other.try_lock().await.unwrap());
        let err = other.lock(1).await.unwrap_err().to_string();
        let expected = format!("nats lock for key: /locker{key}, acquire timeout in 1s");
        assert!(err.contains(&expected), "{err}");
        holder.unlock().await.unwrap();
        assert!(holder.owned_revision().is_err());
        assert!(!*holder.lost_signal().borrow());
    }

    #[tokio::test]
    async fn native_a_conflicting_renewal_keeps_only_our_own_lock() {
        if !live_nats().await {
            return;
        }
        for (ours, kept) in [(true, true), (false, false)] {
            let mut holder = Locker::new(&format!("/conflict/{}", ider::generate()));
            holder.lock(5).await.unwrap();
            let revision = holder.owned_revision().unwrap();
            let (bucket, encoded) = stored_at(&holder).await;
            // Ours stands for a renewal that landed although its answer never came back.
            let writer = if ours { &holder.lock_id } else { "another" };
            let (value, _) = new_lock_value(writer);
            let next = bucket.update(&encoded, value, revision).await.unwrap();
            tokio::time::sleep(LOCK_RENEW_INTERVAL + Duration::from_millis(500)).await;
            assert_eq!(holder.owned_revision().ok(), kept.then_some(next));
            assert_eq!(*holder.lost_signal().borrow(), !kept);
            holder.unlock().await.unwrap();
            let mut next = Locker::new(&holder.key["/locker".len()..]);
            assert_eq!(next.lock(1).await.is_ok(), kept);
        }
    }

    /// A bucket whose writes reach the server but are never answered.
    async fn silent_bucket(lock: &Locker) -> (jetstream::kv::Store, async_nats::Subscriber) {
        let (mut bucket, _) = stored_at(lock).await;
        bucket.prefix = format!("o2_test_silent.{}.", ider::generate());
        let client = get_nats_client().await;
        let subject = format!("{}>", bucket.prefix);
        (bucket, client.subscribe(subject).await.unwrap())
    }

    #[tokio::test]
    async fn native_a_lock_is_lost_at_its_expiry_when_nats_is_silent() {
        if !live_nats().await {
            return;
        }
        let mut holder = Locker::new("/silent/lost");
        let (bucket, _silent) = silent_bucket(&holder).await;
        let expires = now_micros() + second_micros(4);
        holder.keep_alive(
            bucket,
            Lease {
                revision: 1,
                expires,
            },
        );
        let mut lost = holder.lost_signal();
        let signal = lost.wait_for(|lost| *lost);
        let signal = tokio::time::timeout(Duration::from_secs(8), signal).await;
        signal.expect("never lost").unwrap();
        let late = now_micros() - expires;
        assert!((0..300_000).contains(&late), "{late} us after the expiry");
        assert!(holder.owned_revision().is_err());
    }

    #[tokio::test]
    async fn native_unlock_is_ok_when_nats_is_silent() {
        if !live_nats().await {
            return;
        }
        let mut holder = Locker::new("/silent/unlock");
        let (bucket, _silent) = silent_bucket(&holder).await;
        let (_, expires) = new_lock_value(&holder.lock_id);
        holder.keep_alive(
            bucket,
            Lease {
                revision: 1,
                expires,
            },
        );
        assert!(holder.unlock().await.is_ok());
        assert!(!*holder.lost_signal().borrow());
    }

    #[tokio::test]
    async fn native_unlock_during_a_renewal_leaves_the_key_free() {
        if !live_nats().await {
            return;
        }
        let holders = (0..40u64).map(|i| async move {
            let mut holder = Locker::new(&format!("/renewing/{}", ider::generate()));
            holder.lock(5).await.unwrap();
            let taken = Instant::now();
            let offset = Duration::from_micros(i * 100);
            tokio::time::sleep_until(taken + LOCK_RENEW_INTERVAL + offset).await;
            holder.unlock().await.unwrap();
            let (bucket, encoded) = stored_at(&holder).await;
            let subject = format!("{}{encoded}", bucket.prefix);
            let last = bucket.stream.get_last_raw_message_by_subject(&subject);
            last.await.unwrap().payload.is_empty()
        });
        let freed = futures::future::join_all(holders).await;
        assert!(freed.iter().all(|freed| *freed), "{freed:?}");
    }

    #[tokio::test]
    async fn native_a_failing_nats_request_is_retried_until_the_deadline() {
        if !live_nats().await {
            return;
        }
        let mut lock = Locker::new("/failing");
        // The client refuses this key, which stands for any request that fails right away.
        lock.bucket_key = "not*valid".to_string();
        assert!(lock.try_lock().await.is_err());
        let start = Instant::now();
        let err = lock.lock(2).await.unwrap_err().to_string();
        assert!(start.elapsed() >= Duration::from_secs(2));
        assert!(
            err.contains("nats lock for key: /locker/failing, error: "),
            "{err}"
        );
    }

    #[tokio::test]
    async fn native_run_ends_when_another_node_has_the_key() {
        if !live_nats().await {
            return;
        }
        for stolen in [false, true] {
            let key = format!("/run/{}", ider::generate());
            let mut holder = Locker::new(&key);
            holder.lock(5).await.unwrap();
            let revision = holder.owned_revision().unwrap();
            let (bucket, encoded) = stored_at(&holder).await;
            let lock = Some(dist_lock::Locker::from(holder));
            let work = async {
                if stolen {
                    let (value, _) = new_lock_value("another");
                    bucket.update(&encoded, value, revision).await.unwrap();
                    tokio::time::sleep(LOCK_RENEW_INTERVAL * 2).await;
                }
                Ok(())
            };
            let result: Result<()> = lock.run(work).await;
            assert_eq!(matches!(result, Err(Error::LockLost(_))), stolen);
            assert_eq!(result.is_ok(), !stolen);
            // The key of a finished run is free at once, and the other node's lock is left alone.
            assert_eq!(Locker::new(&key).lock(1).await.is_ok(), !stolen);
        }
    }

    #[tokio::test]
    async fn native_a_first_attempt_that_fails_late_is_the_only_one() {
        if !live_nats().await {
            return;
        }
        let key = format!("/late/{}", ider::generate());
        let mut holder = Locker::new(&key);
        holder.lock(5).await.unwrap();
        let (bucket, encoded) = stored_at(&holder).await;
        let subject = format!("{}{encoded}", bucket.prefix);
        let client = get_nats_client().await;
        let reads = format!("$JS.API.DIRECT.GET.{}.{subject}", bucket.stream_name);
        let mut reads = client.subscribe(reads).await.unwrap();
        client.flush().await.unwrap();

        let mut late = Locker::new(&key);
        let mut late_lock = std::pin::pin!(late.lock(1));
        tokio::select! {
            biased;
            _ = reads.next() => {}
            _ = &mut late_lock => panic!("the key is held"),
        }
        // Not polled meanwhile, the attempt sees the answer to its read only after the deadline.
        tokio::time::sleep(Duration::from_millis(100)).await;
        holder.unlock().await.unwrap();
        tokio::time::sleep(Duration::from_secs(1)).await;
        let result = late_lock.await.map_err(|e| e.to_string());
        let reads = count_messages(&mut reads).await;
        assert!(
            result
                .as_ref()
                .is_err_and(|e| e.contains("acquire timeout in 1s")),
            "{result:?}"
        );
        assert_eq!(reads, 0, "a second attempt started");
        holder.lock(1).await.unwrap();
    }

    #[tokio::test]
    async fn native_a_wait_that_reaches_the_deadline_ends_without_another_attempt() {
        if !live_nats().await {
            return;
        }
        let mut waiter = Locker::new(&format!("/deadline/{}", ider::generate()));
        let (bucket, encoded) = stored_at(&waiter).await;
        // Free at the deadline, but not yet at the attempts before it.
        let expires = now_micros() + 500_000;
        let held = format!("another-holder:node:{expires}");
        bucket.create(&encoded, held.into()).await.unwrap();
        let err = waiter.lock(1).await.map_err(|e| e.to_string());
        assert!(
            err.as_ref()
                .is_err_and(|e| e.contains("acquire timeout in 1s")),
            "{err:?}"
        );
        assert!(waiter.try_lock().await.unwrap());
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
        assert_eq!(locker.bucket_key, key_encode("/test/key"));
        assert!(!locker.lock_id.is_empty());
        assert!(locker.lease.is_none());
    }

    #[test]
    fn test_locker_new_adds_the_missing_slash() {
        let locker = Locker::new("test/key");
        assert_eq!(locker.key, "/locker/test/key");
        assert_eq!(locker.bucket_key, Locker::new("/test/key").bucket_key);
    }

    #[test]
    fn test_a_lock_is_live_until_it_is_removed_or_expires() {
        use jetstream::kv::Operation;
        for (operation, value, live) in [
            (Operation::Put, "id:node:1001", true),
            (Operation::Put, "id:node:1000", true),
            (Operation::Put, "id:node:999", false),
            (Operation::Put, "id:node:", false),
            (Operation::Put, "garbage", false),
            (Operation::Put, "", false),
            (Operation::Purge, "id:node:1001", false),
            (Operation::Delete, "id:node:1001", false),
        ] {
            let found = is_live(operation, value.as_bytes(), 1000);
            assert_eq!(found, live, "{operation:?} {value}");
        }
    }

    #[test]
    fn test_a_lease_is_ours_only_under_our_lock_id() {
        let ours = Lease {
            revision: 7,
            expires: 123,
        };
        for (value, lease) in [
            ("lock-a:node-1:123", Some(ours)),
            ("lock-b:node-2:123", None),
            ("lock-ab:node-2:123", None),
            ("lock-a:node-1:garbage", None),
            ("", None),
        ] {
            assert_eq!(own_lease("lock-a", value.as_bytes(), 7), lease, "{value}");
        }
    }

    #[test]
    fn test_only_a_purge_message_names_a_removed_revision() {
        let sequence = async_nats::header::NATS_EXPECTED_LAST_SUBJECT_SEQUENCE.as_ref();
        for (headers, revision) in [
            (vec![(sequence, "7")], None),
            (vec![("KV-Operation", "DEL"), (sequence, "7")], None),
            (vec![("KV-Operation", "PURGE"), (sequence, "7")], Some(7)),
            (vec![("KV-Operation", "PURGE")], Some(0)),
        ] {
            let mut map = async_nats::HeaderMap::new();
            headers
                .iter()
                .for_each(|(name, value)| map.insert(*name, *value));
            assert_eq!(purged_revision(&map), revision, "{headers:?}");
        }
    }

    #[test]
    fn test_only_a_stale_read_after_a_purge_is_repeated_soon() {
        let soon = Duration::from_millis(20);
        for (held, purged, since_purge, pause) in [
            (Some(7), 7, soon, LOCK_REREAD_INTERVAL),
            (Some(6), 7, soon, LOCK_REREAD_INTERVAL),
            (Some(8), 7, soon, LOCK_RETRY_INTERVAL),
            (Some(7), 7, LOCK_RETRY_INTERVAL, LOCK_RETRY_INTERVAL),
            (Some(7), 0, soon, LOCK_RETRY_INTERVAL),
            (None, 7, soon, LOCK_RETRY_INTERVAL),
        ] {
            let found = pause_after(held, purged, since_purge);
            assert_eq!(found, pause, "{held:?} {purged} {since_purge:?}");
        }
    }

    #[tokio::test]
    async fn test_owned_revision_ends_with_the_lease() {
        let later = now_micros() + second_micros(60);
        for (expires, released, lost, owned) in [
            (Some(later), false, false, true),
            (Some(later), true, false, false),
            (Some(later), false, true, false),
            (Some(now_micros() - 1), false, false, false),
            (None, false, false, false),
        ] {
            let mut lock = Locker::new("/owned");
            let revision = 7;
            lock.lease = expires.map(|expires| watch::channel(Lease { revision, expires }).1);
            lock.released.send_replace(released);
            lock.lost.send_replace(lost);
            let found = lock.owned_revision();
            let case = format!("{expires:?} {released} {lost}");
            assert_eq!(matches!(found, Err(Error::LockLost(_))), !owned, "{case}");
            assert_eq!(found.ok(), owned.then_some(7), "{case}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn test_a_turn_that_comes_after_the_deadline_starts_no_attempt() {
        let mut lock = Locker::new("/late-turn");
        let turn = local_queue(&lock.bucket_key).lock_owned().await;
        let mut waiter = std::pin::pin!(lock.lock(1));
        tokio::select! {
            biased;
            _ = &mut waiter => panic!("the turn is taken"),
            _ = std::future::ready(()) => {}
        }
        drop(turn);
        tokio::time::advance(Duration::from_millis(1100)).await;
        // An attempt would panic here, as the unit tests have no NATS.
        let error = waiter.await.unwrap_err().to_string();
        assert!(error.contains("acquire timeout in 1s"), "{error}");
    }

    #[tokio::test]
    async fn test_run_gives_the_result_of_the_work_and_releases_the_lock() {
        for expected in [Ok(7), Err("the job failed")] {
            let (locker, _) = leased("/run/done");
            let (lost, released) = (locker.lost_signal(), locker.released.subscribe());
            let lock = Some(dist_lock::Locker::from(locker));
            let work = async {
                tokio::task::yield_now().await;
                assert_eq!(lock.as_ref().unwrap().key(), "/locker/run/done");
                assert!(!*released.borrow());
                expected.map_err(|e| anyhow::anyhow!(e))
            };
            let result = lock.run(work).await.map_err(|e| e.to_string());
            assert_eq!(result, expected.map_err(str::to_string));
            assert!(*released.borrow() && !*lost.borrow());
        }
        let local_mode: Option<dist_lock::Locker> = None;
        let failed = local_mode.run(async { Err::<(), _>(Error::Unknown) }).await;
        assert!(matches!(failed, Err(Error::Unknown)));
    }

    #[tokio::test]
    async fn test_run_stops_the_work_once_the_lock_is_lost() {
        for lost_before in [true, false] {
            let (locker, _) = leased("/run/lost");
            let (lost, released) = (locker.lost.clone(), locker.released.subscribe());
            let (started, mut finished) = (AtomicU64::new(0), false);
            let lock = Some(dist_lock::Locker::from(locker));
            if lost_before {
                lost.send_replace(true);
            }
            let work = async {
                started.fetch_add(1, Ordering::SeqCst);
                lost.send_replace(true);
                tokio::time::sleep(Duration::from_millis(50)).await;
                finished = true;
                anyhow::Ok(())
            };
            let error = lock.run(work).await.unwrap_err();
            let key = "/locker/run/lost";
            assert!(matches!(error.downcast_ref(), Some(Error::LockLost(k)) if k == key));
            assert_eq!(started.load(Ordering::SeqCst), u64::from(!lost_before));
            assert!(!finished && *released.borrow());
        }
    }

    #[tokio::test]
    async fn test_run_resumes_no_work_once_the_lease_is_over() {
        let (locker, lease) = leased("/run/expired");
        let (lost, mut resumed) = (locker.lost_signal(), false);
        let lock = Some(dist_lock::Locker::from(locker));
        let work = async {
            // The release waits for this sender to go, so `run` has to drop the work first.
            let lease = lease;
            lease.send_modify(|lease| lease.expires = now_micros() - 1);
            tokio::task::yield_now().await;
            resumed = true;
            anyhow::Ok(())
        };
        let run = tokio::time::timeout(Duration::from_secs(5), lock.run(work));
        let error = run.await.expect("released").unwrap_err();
        assert!(matches!(error.downcast_ref(), Some(Error::LockLost(_))));
        assert!(!resumed && !*lost.borrow());
    }

    #[tokio::test]
    async fn test_a_local_queue_lives_as_long_as_it_is_used() {
        let exists = |key: &str| LOCAL_LOCKER.lock().contains_key(key);
        let held = local_queue("queue-held").lock_owned().await;
        let waiting = local_queue("queue-held");
        assert!(waiting.clone().try_lock_owned().is_err());
        drop(local_queue("queue-idle"));
        drop(local_queue("queue-other"));
        assert!(exists("queue-held"));
        assert!(!exists("queue-idle"));
        drop((held, waiting));
        drop(local_queue("queue-other"));
        assert!(!exists("queue-held"));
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

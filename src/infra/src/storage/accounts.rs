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
    ops::Range,
    sync::{
        Arc, LazyLock as Lazy,
        atomic::{AtomicBool, Ordering},
    },
};

use arc_swap::ArcSwap;
use async_trait::async_trait;
use bytes::Bytes;
use config::{get_config, is_local_disk_storage, utils::hash::Sum64};
use futures::{TryStreamExt, stream::BoxStream};
use hashbrown::{HashMap, HashSet};
use object_store::{
    GetOptions, GetRange, GetResult, ListResult, MultipartUpload, ObjectMeta, ObjectStore,
    ObjectStoreExt as ObjStoreExt, PutMultipartOptions, PutOptions, PutPayload, PutResult, Result,
    path::Path,
};
use tokio::sync::Mutex;

use crate::storage::{ObjectStoreExt, get_stream_from_file, remote::StorageConfig};

const DEFAULT_ACCOUNT: &str = "default";

static ADD_ACCOUNT_LOCK: Lazy<Arc<Mutex<()>>> = Lazy::new(|| Arc::new(Mutex::new(())));

// The reason accounts has the type like this is
// 1. arc swap so we can add a new store dynamically and swap the whole map with new map with store
//    added
//  also, arcswap has better read perf compared to rwlock or mutex, and this is read on a very hot
// path,  the write/swap itself should be very rare op, so arcswap is preferable
// 2. Because, we need to duplicate the list, we need to clone the existing object, but ObjectStore
//    trait does
//  not provide Clone, so instead we wrap it up in Arc, so we can clone it
pub struct StorageClientFactory {
    accounts: ArcSwap<HashMap<String, Arc<Account>>>,
    stream_strategy: StreamStrategy,
    only_default: bool,
    // Recorded in file_list instead of "" once ZO_S3_ACCOUNTS is set, so the configured name is
    // used.
    default_account: Option<String>,
}

impl Default for StorageClientFactory {
    fn default() -> Self {
        Self::new()
    }
}

/// Returns the default object store based on the configuration.
/// It creates a remote object store with multiple accounts.
pub(crate) fn default() -> Box<dyn ObjectStoreExt> {
    Box::<StorageClientFactory>::default()
}

/// StorageClientFactory is a factory for creating storage clients.
/// It is used to manage multiple storage clients for different accounts.
impl StorageClientFactory {
    pub fn new() -> Self {
        let cfg = get_config();
        Self::new_with_config(&cfg.s3, is_local_disk_storage())
    }

    pub fn new_with_config(config: &config::S3, local_mode: bool) -> Self {
        let (stream_strategy, accounts) = parse_storage_config(config);
        let mut temp: HashMap<String, Arc<Account>> = HashMap::with_capacity(accounts.len());
        let mut only_default = accounts.len() == 1;
        let default_account = (!local_mode).then(|| first_account_name(config)).flatten();

        if local_mode {
            std::fs::create_dir_all(&get_config().common.data_stream_dir)
                .expect("create stream data dir success");
            temp.insert(
                DEFAULT_ACCOUNT.to_string(),
                Arc::new(Account::new(Box::<super::local::Local>::default())),
            );
            // local storage only has one account
            only_default = true;
        } else {
            for (name, config) in accounts {
                let client = Box::new(super::remote::Remote::new(config));
                temp.insert(name, Arc::new(Account::new(client)));
            }
            // The first account is the default one; share its client so both names use one pool.
            if let Some(name) = &default_account
                && let Some(default) = temp.get(DEFAULT_ACCOUNT).cloned()
            {
                temp.insert(name.clone(), default);
            }
        }

        Self {
            accounts: ArcSwap::from_pointee(temp),
            only_default,
            stream_strategy,
            default_account,
        }
    }

    // here we use external locking to make sure the account is added correctly
    // ObjectStore trait does not implement clone itself, so we wrap it up in
    // arc so we can clone it.
    // arcswap allows atomic swapping, but does not let us atomically mutate the values
    // which means we need to swap with a complete new value. Without a lock,
    // there is a chance that two concurrent add requests from two different orgs
    // would clone the existing, add their own store, and whichever one swaps the last wins,
    // effectively erasing one org's storage.
    // Additionally adding a org level account is a very rare event, so we can take the cost
    // of a full on lock, and basically guarantee that even with concurrent requests,
    // both of the new stores will get added properly.
    pub async fn add_account(&self, key: String, acc: Box<dyn ObjectStore>) {
        let lock = ADD_ACCOUNT_LOCK.clone();
        let lock = lock.lock().await;
        let r = self.accounts.load_full();
        let mut temp = HashMap::with_capacity(r.len() + 1);
        for (k, v) in r.iter() {
            temp.insert(k.clone(), v.clone());
        }
        temp.insert(key, Arc::new(Account::new(acc)));
        self.accounts.swap(Arc::new(temp));
        drop(lock);
    }

    /// Drops the account; the default account is never removed.
    pub async fn remove_account(&self, key: &str) {
        if key == DEFAULT_ACCOUNT {
            return;
        }
        let lock = ADD_ACCOUNT_LOCK.clone();
        let lock = lock.lock().await;
        let r = self.accounts.load_full();
        if r.contains_key(key) {
            let temp: HashMap<String, Arc<Account>> = r
                .iter()
                .filter(|(k, _)| k.as_str() != key)
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            self.accounts.swap(Arc::new(temp));
        }
        drop(lock);
    }

    /// Get the account name for the path by the given strategy.
    pub fn get_name_by_path(&self, org_id: &str, path: &Path) -> Option<String> {
        // org level storage will override any other strategy, so check that first
        // if found, return that account name else continue with flow for other strategies
        if crate::table::org_storage_providers::routes_to_org(org_id, path.as_ref()) {
            return Some(super::get_org_storage_key(org_id));
        }

        if self.only_default {
            return self.default_account.clone();
        }
        let name = match &self.stream_strategy {
            StreamStrategy::Default => None,
            StreamStrategy::FileHash(account_names) => {
                let file = path.to_string();
                let mut h = config::utils::hash::gxhash::new();
                let v = h.sum64(&file);
                let account_name = account_names[v as usize % account_names.len()].clone();
                Some(account_name)
            }
            StreamStrategy::StreamHash(account_names) => get_stream_from_file(path).map(|stream| {
                let mut h = config::utils::hash::gxhash::new();
                let v = h.sum64(&stream);
                account_names[v as usize % account_names.len()].clone()
            }),
            StreamStrategy::Stream(stream_map) => get_stream_from_file(path)
                .and_then(|stream| stream_map.get(&stream).map(|s| s.to_string())),
        };
        name.or_else(|| self.default_account.clone())
    }

    /// Get the client for the given name.
    /// If the name is not found, return the default client; an org's own account never does.
    fn get_client_by_name(&self, name: &str) -> Arc<Account> {
        if !name.is_empty()
            && let Some(client) = self.accounts.load().get(name).cloned()
        {
            return client;
        }
        if let Some(org_id) = org_of_account(name) {
            return Arc::new(Account::new(Box::new(UnavailableStore::new(org_id))));
        }
        self.accounts
            .load()
            .get(DEFAULT_ACCOUNT)
            .cloned()
            .expect("default object store account not found")
    }

    /// Suffix GET that falls back to HEAD + bounded range on stores rejecting suffix ranges.
    async fn get_suffix_opts(
        &self,
        account: &str,
        location: &Path,
        options: GetOptions,
        n: u64,
    ) -> Result<GetResult> {
        let acc = self.get_client_by_name(account);
        if !acc.suffix_unsupported.load(Ordering::Relaxed) {
            match acc.client.get_opts(location, options.clone()).await {
                Err(object_store::Error::NotSupported { source }) => {
                    log::info!(
                        "[STORAGE] account `{account}` rejects suffix ranges ({source}), \
                         falling back to HEAD + bounded range"
                    );
                    acc.suffix_unsupported.store(true, Ordering::Relaxed);
                }
                res => return res,
            }
        }
        let size = acc.client.head(location).await?.size;
        let range = GetRange::Bounded(size.saturating_sub(n)..size);
        acc.client
            .get_opts(
                location,
                GetOptions {
                    range: Some(range),
                    ..options
                },
            )
            .await
    }
}

struct Account {
    client: Box<dyn ObjectStore>,
    // Set once the store rejects a suffix range (Azure); later suffix GETs go HEAD + bounded.
    suffix_unsupported: AtomicBool,
}

impl Account {
    fn new(client: Box<dyn ObjectStore>) -> Self {
        Self {
            client,
            suffix_unsupported: AtomicBool::new(false),
        }
    }
}

/// The account of an org whose own storage cannot be built: every call fails, so nothing of
/// the org is read from or written to node storage.
#[derive(Debug)]
pub struct UnavailableStore {
    org_id: String,
}

impl UnavailableStore {
    pub fn new(org_id: &str) -> Self {
        Self {
            org_id: org_id.to_string(),
        }
    }

    fn error(&self) -> object_store::Error {
        object_store::Error::Generic {
            store: "org_storage",
            source: format!("org storage unavailable for org {}", self.org_id).into(),
        }
    }
}

impl std::fmt::Display for UnavailableStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "UnavailableStore({})", self.org_id)
    }
}

#[async_trait]
impl ObjectStore for UnavailableStore {
    async fn put_opts(&self, _: &Path, _: PutPayload, _: PutOptions) -> Result<PutResult> {
        Err(self.error())
    }

    async fn put_multipart_opts(
        &self,
        _: &Path,
        _: PutMultipartOptions,
    ) -> Result<Box<dyn MultipartUpload>> {
        Err(self.error())
    }

    async fn get_opts(&self, _: &Path, _: GetOptions) -> Result<GetResult> {
        Err(self.error())
    }

    fn delete_stream(
        &self,
        _: BoxStream<'static, Result<Path>>,
    ) -> BoxStream<'static, Result<Path>> {
        Box::pin(futures::stream::once(std::future::ready(Err(self.error()))))
    }

    fn list(&self, _: Option<&Path>) -> BoxStream<'static, Result<ObjectMeta>> {
        Box::pin(futures::stream::once(std::future::ready(Err(self.error()))))
    }

    async fn list_with_delimiter(&self, _: Option<&Path>) -> Result<ListResult> {
        Err(self.error())
    }

    async fn copy_opts(&self, _: &Path, _: &Path, _: object_store::CopyOptions) -> Result<()> {
        Err(self.error())
    }
}

/// Forgets an org's own storage account on this node, so its paths fall back to the default.
pub async fn remove_account(org_id: &str) {
    // The provider cache goes first: while it holds the org, paths route to the org's account.
    crate::table::org_storage_providers::remove_from_cache(org_id);
    super::MULTI_ACCOUNTS
        .remove_account(&super::get_org_storage_key(org_id))
        .await;
}

pub fn parse_storage_config(
    config: &config::S3,
) -> (StreamStrategy, HashMap<String, StorageConfig>) {
    // check account based on ZO_S3_ACCOUNTS
    let account_names = config
        .accounts
        .split(",")
        .map(|s| s.trim().to_string())
        .collect::<Vec<String>>();
    let account_num = account_names.len();
    let mut accounts = HashMap::with_capacity(account_num);

    // check multi accounts config
    let providers = config.provider.split(",").collect::<Vec<&str>>();
    let server_urls = config.server_url.split(",").collect::<Vec<&str>>();
    let region_names = config.region_name.split(",").collect::<Vec<&str>>();
    let access_keys = config.access_key.split(",").collect::<Vec<&str>>();
    let secret_keys = config.secret_key.split(",").collect::<Vec<&str>>();
    let bucket_names = config.bucket_name.split(",").collect::<Vec<&str>>();
    let bucket_prefixes = config.bucket_prefix.split(",").collect::<Vec<&str>>();
    if (!config.provider.is_empty() && providers.len() != account_num)
        || (!config.server_url.is_empty() && server_urls.len() != account_num)
        || (!config.region_name.is_empty() && region_names.len() != account_num)
        || (!config.access_key.is_empty() && access_keys.len() != account_num)
        || (!config.secret_key.is_empty() && secret_keys.len() != account_num)
        || (!config.bucket_name.is_empty() && bucket_names.len() != account_num)
        || (!config.bucket_prefix.is_empty() && bucket_prefixes.len() != account_num)
    {
        panic!("Invalid multi object store accounts config");
    }

    // add accounts
    for (i, name) in account_names.iter().enumerate() {
        if i == 0 {
            // the first we will use as default account
            accounts.insert(
                DEFAULT_ACCOUNT.to_string(),
                StorageConfig {
                    name: DEFAULT_ACCOUNT.to_string(),
                    provider: get_value_by_idx(&providers, i),
                    server_url: get_value_by_idx(&server_urls, i),
                    region_name: get_value_by_idx(&region_names, i),
                    access_key: get_value_by_idx(&access_keys, i),
                    secret_key: get_value_by_idx(&secret_keys, i),
                    bucket_name: get_value_by_idx(&bucket_names, i),
                    bucket_prefix: get_value_by_idx(&bucket_prefixes, i),
                },
            );
        }
        accounts.insert(
            name.to_string(),
            StorageConfig {
                name: name.to_string(),
                provider: get_value_by_idx(&providers, i),
                server_url: get_value_by_idx(&server_urls, i),
                region_name: get_value_by_idx(&region_names, i),
                access_key: get_value_by_idx(&access_keys, i),
                secret_key: get_value_by_idx(&secret_keys, i),
                bucket_name: get_value_by_idx(&bucket_names, i),
                bucket_prefix: get_value_by_idx(&bucket_prefixes, i),
            },
        );
    }

    // parse stream strategy
    let stream_strategy = StreamStrategy::new(&config.stream_strategy, account_names);

    (stream_strategy, accounts)
}

impl std::fmt::Debug for StorageClientFactory {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("storage for StorageClientFactory")
    }
}

impl std::fmt::Display for StorageClientFactory {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("storage for StorageClientFactory")
    }
}

fn first_account_name(config: &config::S3) -> Option<String> {
    config
        .accounts
        .split(',')
        .next()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string)
}

/// The org of an org's own account name (`{org}:default`), which never resolves to another
/// account.
fn org_of_account(name: &str) -> Option<&str> {
    name.strip_suffix(":default").filter(|org| !org.is_empty())
}

fn get_value_by_idx(values: &[&str], index: usize) -> String {
    if values.is_empty() || index >= values.len() {
        "".to_string()
    } else {
        values[index].to_string()
    }
}

#[derive(Debug)]
pub enum StreamStrategy {
    Default,
    FileHash(Vec<String>),           // account name list
    StreamHash(Vec<String>),         // account name list
    Stream(HashMap<String, String>), // stream name -> account name
}

impl StreamStrategy {
    pub fn new(strategy: &str, account_names: Vec<String>) -> Self {
        match strategy.to_lowercase().as_str() {
            "" => Self::Default,
            "file_hash" => Self::FileHash(account_names),
            "stream_hash" => Self::StreamHash(account_names),
            _ => {
                let account_set = account_names.iter().collect::<HashSet<&String>>();
                let mut stream_map = HashMap::new();
                for part in strategy.split(",") {
                    let pos = part
                        .rfind(":")
                        .expect("invalid value of ZO_S3_STREAM_STRATEGY");
                    if pos == 0 || part.len() <= pos + 1 {
                        panic!("invalid value of ZO_S3_STREAM_STRATEGY");
                    }
                    let stream_name = part[0..pos].to_string();
                    let account_name = part[pos + 1..].to_string();
                    if !account_set.contains(&account_name) {
                        panic!("invalid value of ZO_S3_STREAM_STRATEGY");
                    }
                    stream_map.insert(stream_name, account_name);
                }
                Self::Stream(stream_map)
            }
        }
    }
}

#[async_trait]
impl ObjectStoreExt for StorageClientFactory {
    fn get_account(&self, org_id: &str, file: &str) -> Option<String> {
        self.get_name_by_path(org_id, &file.into())
    }

    async fn add_account(&self, key: String, acc: Box<dyn ObjectStore>) {
        self.add_account(key, acc).await;
    }

    async fn remove_account(&self, key: &str) {
        self.remove_account(key).await;
    }

    fn has_account(&self, name: &str) -> bool {
        name.is_empty() || self.accounts.load().contains_key(name)
    }

    async fn put(&self, account: &str, location: &Path, payload: PutPayload) -> Result<PutResult> {
        self.get_client_by_name(account)
            .client
            .put(location, payload)
            .await
    }

    async fn put_opts(
        &self,
        account: &str,
        location: &Path,
        payload: PutPayload,
        opts: PutOptions,
    ) -> Result<PutResult> {
        self.get_client_by_name(account)
            .client
            .put_opts(location, payload, opts)
            .await
    }

    async fn put_multipart(
        &self,
        account: &str,
        location: &Path,
    ) -> Result<Box<dyn MultipartUpload>> {
        self.get_client_by_name(account)
            .client
            .put_multipart(location)
            .await
    }

    async fn put_multipart_opts(
        &self,
        account: &str,
        location: &Path,
        opts: PutMultipartOptions,
    ) -> Result<Box<dyn MultipartUpload>> {
        self.get_client_by_name(account)
            .client
            .put_multipart_opts(location, opts)
            .await
    }

    async fn get(&self, account: &str, location: &Path) -> Result<GetResult> {
        self.get_client_by_name(account).client.get(location).await
    }

    async fn get_opts(
        &self,
        account: &str,
        location: &Path,
        options: GetOptions,
    ) -> Result<GetResult> {
        if let Some(GetRange::Suffix(n)) = options.range {
            return self.get_suffix_opts(account, location, options, n).await;
        }
        self.get_client_by_name(account)
            .client
            .get_opts(location, options)
            .await
    }

    async fn get_range(&self, account: &str, location: &Path, range: Range<u64>) -> Result<Bytes> {
        self.get_client_by_name(account)
            .client
            .get_range(location, range)
            .await
    }

    async fn get_ranges(
        &self,
        account: &str,
        location: &Path,
        ranges: &[Range<u64>],
    ) -> Result<Vec<Bytes>> {
        self.get_client_by_name(account)
            .client
            .get_ranges(location, ranges)
            .await
    }

    async fn head(&self, account: &str, location: &Path) -> Result<ObjectMeta> {
        self.get_client_by_name(account).client.head(location).await
    }

    async fn delete(&self, account: &str, location: &Path) -> Result<()> {
        self.get_client_by_name(account)
            .client
            .delete(location)
            .await
    }

    async fn delete_stream(
        &self,
        account: &str,
        locations: BoxStream<'static, Result<Path>>,
    ) -> Result<Vec<Path>> {
        self.get_client_by_name(account)
            .client
            .delete_stream(locations)
            .try_collect::<Vec<Path>>()
            .await
    }

    fn list(&self, account: &str, prefix: Option<&Path>) -> BoxStream<'static, Result<ObjectMeta>> {
        self.get_client_by_name(account).client.list(prefix)
    }

    fn list_with_offset(
        &self,
        account: &str,
        prefix: Option<&Path>,
        offset: &Path,
    ) -> BoxStream<'static, Result<ObjectMeta>> {
        self.get_client_by_name(account)
            .client
            .list_with_offset(prefix, offset)
    }

    async fn list_with_delimiter(
        &self,
        account: &str,
        prefix: Option<&Path>,
    ) -> Result<ListResult> {
        self.get_client_by_name(account)
            .client
            .list_with_delimiter(prefix)
            .await
    }

    async fn copy(&self, account: &str, from: &Path, to: &Path) -> Result<()> {
        self.get_client_by_name(account).client.copy(from, to).await
    }

    async fn rename(&self, account: &str, from: &Path, to: &Path) -> Result<()> {
        self.get_client_by_name(account)
            .client
            .rename(from, to)
            .await
    }

    async fn copy_if_not_exists(&self, account: &str, from: &Path, to: &Path) -> Result<()> {
        self.get_client_by_name(account)
            .client
            .copy_if_not_exists(from, to)
            .await
    }

    async fn rename_if_not_exists(&self, account: &str, from: &Path, to: &Path) -> Result<()> {
        self.get_client_by_name(account)
            .client
            .rename_if_not_exists(from, to)
            .await
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicUsize;

    use config::S3;
    use object_store::{CopyOptions, memory::InMemory};

    use super::*;

    const DATA_FILE: &str = "files/acme/logs/stream1/2026/12/11/00/a.parquet";

    #[derive(Debug)]
    struct RejectSuffixStore {
        inner: InMemory,
        suffix_calls: Arc<AtomicUsize>,
    }

    impl std::fmt::Display for RejectSuffixStore {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("reject-suffix")
        }
    }

    #[async_trait]
    impl ObjectStore for RejectSuffixStore {
        async fn get_opts(&self, location: &Path, options: GetOptions) -> Result<GetResult> {
            if matches!(options.range, Some(GetRange::Suffix(_))) {
                self.suffix_calls.fetch_add(1, Ordering::Relaxed);
                return Err(object_store::Error::NotSupported {
                    source: "suffix range requests".into(),
                });
            }
            self.inner.get_opts(location, options).await
        }

        async fn put_opts(
            &self,
            location: &Path,
            payload: PutPayload,
            options: PutOptions,
        ) -> Result<PutResult> {
            self.inner.put_opts(location, payload, options).await
        }

        async fn put_multipart_opts(
            &self,
            location: &Path,
            options: PutMultipartOptions,
        ) -> Result<Box<dyn MultipartUpload>> {
            self.inner.put_multipart_opts(location, options).await
        }

        fn delete_stream(
            &self,
            locations: BoxStream<'static, Result<Path>>,
        ) -> BoxStream<'static, Result<Path>> {
            self.inner.delete_stream(locations)
        }

        fn list(&self, prefix: Option<&Path>) -> BoxStream<'static, Result<ObjectMeta>> {
            self.inner.list(prefix)
        }

        async fn list_with_delimiter(&self, prefix: Option<&Path>) -> Result<ListResult> {
            self.inner.list_with_delimiter(prefix).await
        }

        async fn copy_opts(&self, from: &Path, to: &Path, options: CopyOptions) -> Result<()> {
            self.inner.copy_opts(from, to, options).await
        }
    }

    async fn reject_suffix_store(location: &Path) -> (Box<dyn ObjectStore>, Arc<AtomicUsize>) {
        let inner = InMemory::new();
        inner
            .put_opts(
                location,
                Bytes::from_static(b"0123456789abcdef").into(),
                PutOptions::default(),
            )
            .await
            .unwrap();
        let suffix_calls = Arc::new(AtomicUsize::new(0));
        let store = RejectSuffixStore {
            inner,
            suffix_calls: Arc::clone(&suffix_calls),
        };
        (Box::new(store), suffix_calls)
    }

    fn suffix(n: u64) -> GetOptions {
        GetOptions {
            range: Some(GetRange::Suffix(n)),
            ..Default::default()
        }
    }

    fn base_s3_config() -> S3 {
        S3 {
            accounts: "default".to_string(),
            provider: "aws".to_string(),
            server_url: "https://s3.amazonaws.com".to_string(),
            region_name: "us-east-1".to_string(),
            access_key: "AKIA...".to_string(),
            secret_key: "SECRET".to_string(),
            bucket_name: "mybucket".to_string(),
            bucket_prefix: "".to_string(),
            stream_strategy: "".to_string(),
            ..Default::default()
        }
    }

    fn two_accounts(strategy: &str) -> S3 {
        S3 {
            accounts: "acc1,acc2".to_string(),
            provider: "aws,aws".to_string(),
            server_url: "url1,url2".to_string(),
            region_name: "r1,r2".to_string(),
            access_key: "k1,k2".to_string(),
            secret_key: "s1,s2".to_string(),
            bucket_name: "b1,b2".to_string(),
            bucket_prefix: "p1,p2".to_string(),
            stream_strategy: strategy.to_string(),
            ..Default::default()
        }
    }

    fn account_for(factory: &StorageClientFactory, file: &str) -> Option<String> {
        factory.get_name_by_path("acme", &file.into())
    }

    #[test]
    fn bloom_routing_preserves_path_hash_for_orgs_without_a_provider() {
        let factory = StorageClientFactory::new_with_config(&two_accounts("file_hash"), false);
        let org = "bloom_route_test";
        let path = Path::from("files/bloom_route_test/bloom/test_logs/2026/05/08/14/42.bf");
        let hashed = factory.get_name_by_path(org, &path);
        assert!(matches!(hashed.as_deref(), Some("acc1" | "acc2")));
        crate::table::org_storage_providers::use_node_storage(org);
        let during = factory.get_name_by_path(org, &path);
        crate::table::org_storage_providers::remove_from_cache(org);
        assert_eq!(during, Some(crate::storage::org_account(org)));
        assert_eq!(factory.get_name_by_path(org, &path), hashed);
    }

    #[tokio::test]
    async fn an_org_account_never_falls_back_to_node_storage() {
        let factory = StorageClientFactory::new_with_config(&base_s3_config(), true);
        let node = InMemory::new();
        let path = Path::from(DATA_FILE);
        node.put(&path, Bytes::from_static(b"node").into())
            .await
            .unwrap();
        factory
            .add_account(DEFAULT_ACCOUNT.to_string(), Box::new(node))
            .await;
        let unavailable = |r: Result<GetResult>| {
            r.err()
                .is_some_and(|e| e.to_string().contains("org storage unavailable"))
        };

        assert!(
            unavailable(ObjectStoreExt::get(&factory, "acme:default", &path).await),
            "a missing org account read node storage"
        );
        let put = ObjectStoreExt::put(
            &factory,
            "acme:default",
            &Path::from("files/acme/new.parquet"),
            Bytes::from_static(b"x").into(),
        )
        .await;
        assert!(put.is_err(), "a write of an org without an account landed");
        let landed = ObjectStoreExt::head(
            &factory,
            DEFAULT_ACCOUNT,
            &Path::from("files/acme/new.parquet"),
        )
        .await;
        assert!(landed.is_err(), "the org's write landed in node storage");

        factory
            .add_account(
                "acme:default".to_string(),
                Box::new(UnavailableStore::new("acme")),
            )
            .await;
        assert!(unavailable(
            ObjectStoreExt::get(&factory, "acme:default", &path).await
        ));
        assert!(ObjectStoreExt::get(&factory, "", &path).await.is_ok());
        assert!(ObjectStoreExt::get(&factory, "gone", &path).await.is_ok());
    }

    #[test]
    fn test_storage_client_factory_local_mode_default() {
        let config = base_s3_config();
        let factory = StorageClientFactory::new_with_config(&config, true);
        assert!(factory.only_default);
        assert_eq!(factory.accounts.load().len(), 1);
        assert!(factory.accounts.load().contains_key("default"));
        assert!(matches!(factory.stream_strategy, StreamStrategy::Default));
    }

    #[test]
    fn test_storage_client_factory_multiple_account_local_mode_strategy() {
        let mut config = base_s3_config();
        config.accounts = "acc1,acc2".to_string();
        config.provider = "aws,aws".to_string();
        config.server_url = "url1,url2".to_string();
        config.region_name = "r1,r2".to_string();
        config.access_key = "k1,k2".to_string();
        config.secret_key = "s1,s2".to_string();
        config.bucket_name = "b1,b2".to_string();
        config.bucket_prefix = "p1,p2".to_string();

        let factory = StorageClientFactory::new_with_config(&config, true);
        assert!(factory.only_default);
        assert_eq!(factory.accounts.load().len(), 1); // includes "default" 
    }

    #[test]
    fn test_storage_client_factory_single_account_default() {
        let config = base_s3_config();
        let factory = StorageClientFactory::new_with_config(&config, false);
        assert!(factory.only_default);
        assert_eq!(factory.accounts.load().len(), 1);
        assert!(factory.accounts.load().contains_key("default"));
        assert!(matches!(factory.stream_strategy, StreamStrategy::Default));
    }

    #[test]
    fn test_storage_client_factory_multiple_accounts_file_hash_strategy() {
        let mut config = base_s3_config();
        config.accounts = "acc1,acc2".to_string();
        config.provider = "aws,aws".to_string();
        config.server_url = "url1,url2".to_string();
        config.region_name = "r1,r2".to_string();
        config.access_key = "k1,k2".to_string();
        config.secret_key = "s1,s2".to_string();
        config.bucket_name = "b1,b2".to_string();
        config.bucket_prefix = "p1,p2".to_string();
        config.stream_strategy = "file_hash".to_string();

        let factory = StorageClientFactory::new_with_config(&config, false);
        assert!(!factory.only_default);
        assert_eq!(factory.accounts.load().len(), 3); // includes "default"
        assert!(matches!(
            factory.stream_strategy,
            StreamStrategy::FileHash(_)
        ));
    }

    #[test]
    fn test_storage_client_factory_multiple_accounts_stream_hash_strategy() {
        let mut config = base_s3_config();
        config.accounts = "acc1,acc2".to_string();
        config.provider = "aws,aws".to_string();
        config.server_url = "url1,url2".to_string();
        config.region_name = "r1,r2".to_string();
        config.access_key = "k1,k2".to_string();
        config.secret_key = "s1,s2".to_string();
        config.bucket_name = "b1,b2".to_string();
        config.bucket_prefix = "p1,p2".to_string();
        config.stream_strategy = "stream_hash".to_string();

        let factory = StorageClientFactory::new_with_config(&config, false);
        assert!(!factory.only_default);
        assert_eq!(factory.accounts.load().len(), 3); // includes "default"
        assert!(matches!(
            factory.stream_strategy,
            StreamStrategy::StreamHash(_)
        ));
    }

    #[test]
    fn test_storage_client_factory_multiple_accounts_stream_strategy() {
        let mut config = base_s3_config();
        config.accounts = "acc1,acc2".to_string();
        config.provider = "aws,aws".to_string();
        config.server_url = "url1,url2".to_string();
        config.region_name = "r1,r2".to_string();
        config.access_key = "k1,k2".to_string();
        config.secret_key = "s1,s2".to_string();
        config.bucket_name = "b1,b2".to_string();
        config.bucket_prefix = "p1,p2".to_string();
        config.stream_strategy = "stream1:acc1,stream2:acc2".to_string();

        let factory = StorageClientFactory::new_with_config(&config, false);
        assert!(!factory.only_default);
        assert_eq!(factory.accounts.load().len(), 3); // includes "default"
        match &factory.stream_strategy {
            StreamStrategy::Stream(map) => {
                assert_eq!(map.get("stream1").unwrap(), "acc1");
                assert_eq!(map.get("stream2").unwrap(), "acc2");
            }
            _ => panic!("Expected StreamStrategy::Stream"),
        }
    }

    #[test]
    #[should_panic(expected = "Invalid multi object store accounts config")]
    fn test_storage_client_factory_invalid_multi_account_config() {
        let mut config = base_s3_config();
        config.accounts = "acc1,acc2".to_string();
        config.provider = "aws".to_string(); // Only one provider, should panic
        StorageClientFactory::new_with_config(&config, false);
    }

    #[test]
    #[should_panic(expected = "invalid value of ZO_S3_STREAM_STRATEGY")]
    fn test_storage_client_factory_invalid_stream_strategy() {
        let mut config = base_s3_config();
        config.accounts = "acc1,acc2".to_string();
        config.provider = "aws,aws".to_string();
        config.server_url = "url1,url2".to_string();
        config.region_name = "r1,r2".to_string();
        config.access_key = "k1,k2".to_string();
        config.secret_key = "s1,s2".to_string();
        config.bucket_name = "b1,b2".to_string();
        config.bucket_prefix = "p1,p2".to_string();
        config.stream_strategy = "stream1:acc3".to_string(); // acc3 does not exist
        StorageClientFactory::new_with_config(&config, false);
    }

    #[test]
    fn test_get_value_by_idx_normal() {
        let vals = ["a", "b", "c"];
        assert_eq!(get_value_by_idx(&vals, 0), "a");
        assert_eq!(get_value_by_idx(&vals, 1), "b");
        assert_eq!(get_value_by_idx(&vals, 2), "c");
    }

    #[test]
    fn test_get_value_by_idx_empty_slice() {
        assert_eq!(get_value_by_idx(&[], 0), "");
    }

    #[test]
    fn test_get_value_by_idx_index_out_of_bounds() {
        let vals = ["x"];
        assert_eq!(get_value_by_idx(&vals, 5), "");
    }

    #[test]
    fn test_storage_client_factory_debug_and_display() {
        let config = base_s3_config();
        let factory = StorageClientFactory::new_with_config(&config, true);
        assert_eq!(format!("{factory}"), "storage for StorageClientFactory");
        assert_eq!(format!("{factory:?}"), "storage for StorageClientFactory");
    }

    #[tokio::test]
    async fn test_suffix_falls_back_to_bounded_range_when_unsupported() {
        let factory = StorageClientFactory::new_with_config(&base_s3_config(), true);
        let location = Path::from("files/o/logs/s/f.bin");
        let (store, suffix_calls) = reject_suffix_store(&location).await;
        factory.add_account("azure".to_string(), store).await;

        for (n, want) in [(4, &b"cdef"[..]), (100, &b"0123456789abcdef"[..])] {
            let res = factory
                .get_opts("azure", &location, suffix(n))
                .await
                .unwrap();
            assert_eq!(res.bytes().await.unwrap(), want);
        }
        assert_eq!(suffix_calls.load(Ordering::Relaxed), 1);

        let (store, suffix_calls) = reject_suffix_store(&location).await;
        factory.add_account("azure".to_string(), store).await;
        factory
            .get_opts("azure", &location, suffix(4))
            .await
            .unwrap();
        assert_eq!(
            suffix_calls.load(Ordering::Relaxed),
            1,
            "re-adding an account must retry suffix ranges on the new store"
        );
    }

    #[tokio::test]
    async fn test_remove_account_drops_only_that_account() {
        let factory = StorageClientFactory::new_with_config(&base_s3_config(), true);
        factory
            .add_account("acme:default".to_string(), Box::new(InMemory::new()))
            .await;
        factory
            .add_account("acme_prod:default".to_string(), Box::new(InMemory::new()))
            .await;

        factory.remove_account("acme:default").await;
        factory.remove_account(DEFAULT_ACCOUNT).await;

        let accounts = factory.accounts.load();
        assert!(!accounts.contains_key("acme:default"));
        assert!(accounts.contains_key("acme_prod:default"));
        assert!(
            accounts.contains_key(DEFAULT_ACCOUNT),
            "default must survive"
        );
    }

    #[tokio::test]
    async fn test_has_account_knows_only_loaded_accounts() {
        let factory = StorageClientFactory::new_with_config(&base_s3_config(), true);
        factory
            .add_account("acme:default".to_string(), Box::new(InMemory::new()))
            .await;

        assert!(ObjectStoreExt::has_account(&factory, ""));
        assert!(ObjectStoreExt::has_account(&factory, DEFAULT_ACCOUNT));
        assert!(ObjectStoreExt::has_account(&factory, "acme:default"));
        factory.remove_account("acme:default").await;
        assert!(!ObjectStoreExt::has_account(&factory, "acme:default"));
    }

    #[test]
    fn test_unconfigured_accounts_record_empty_account() {
        let mut config = base_s3_config();
        config.accounts = "".to_string();
        let factory = StorageClientFactory::new_with_config(&config, false);
        assert_eq!(account_for(&factory, DATA_FILE), None);
    }

    #[test]
    fn test_single_configured_account_is_recorded_by_name() {
        let mut config = base_s3_config();
        config.accounts = " acc1 ".to_string();
        let factory = StorageClientFactory::new_with_config(&config, false);
        assert_eq!(account_for(&factory, DATA_FILE).as_deref(), Some("acc1"));
        assert_eq!(
            account_for(&factory, "o2_test/check.txt").as_deref(),
            Some("acc1")
        );

        config.accounts = "default".to_string();
        let factory = StorageClientFactory::new_with_config(&config, false);
        assert_eq!(account_for(&factory, DATA_FILE).as_deref(), Some("default"));
    }

    #[test]
    fn test_first_account_shares_the_default_client() {
        let factory = StorageClientFactory::new_with_config(&two_accounts(""), false);
        let accounts = factory.accounts.load();
        assert!(Arc::ptr_eq(&accounts["acc1"], &accounts[DEFAULT_ACCOUNT]));
        assert!(!Arc::ptr_eq(&accounts["acc2"], &accounts[DEFAULT_ACCOUNT]));
    }

    #[test]
    fn test_unrouted_paths_fall_back_to_first_account() {
        let factory = StorageClientFactory::new_with_config(&two_accounts(""), false);
        assert_eq!(account_for(&factory, DATA_FILE).as_deref(), Some("acc1"));

        let factory = StorageClientFactory::new_with_config(&two_accounts("stream_hash"), false);
        assert_eq!(
            account_for(&factory, "o2_test/check.txt").as_deref(),
            Some("acc1")
        );

        let factory = StorageClientFactory::new_with_config(&two_accounts("stream1:acc2"), false);
        assert_eq!(account_for(&factory, DATA_FILE).as_deref(), Some("acc2"));
        let other = "files/acme/logs/stream9/2026/12/11/00/a.parquet";
        assert_eq!(account_for(&factory, other).as_deref(), Some("acc1"));
    }

    #[test]
    fn test_local_mode_records_empty_account_even_when_configured() {
        let factory = StorageClientFactory::new_with_config(&two_accounts("file_hash"), true);
        assert_eq!(account_for(&factory, DATA_FILE), None);
    }
}

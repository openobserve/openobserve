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

#![cfg(feature = "enterprise")]

mod aws_role_utils;
mod checks;
mod db;
mod gcp_utils;
mod utils;
pub mod watch;

use std::{collections::HashMap, sync::LazyLock};

pub use checks::{StorageProviderPolicy, enforce_checks, validate_fields};
use config::meta::secret_refs::mentions_secrets;
pub use db::get_for_org;
use infra::{
    storage::accounts::UnavailableStore,
    table::org_storage_providers::{
        AwsCredentials, AwsRoleArn, AzureCredentials, GcpServiceAccount, OrgStorageProvider,
        ProviderType,
    },
};
use o2_enterprise::enterprise::secret_refs::org_storage as refs;
use object_store::ObjectStore;
use utils::{get_aws, get_azure, get_with_refs, test_provider};

const BUILD_CONCURRENCY: usize = 16;

static INSTALLS: LazyLock<tokio::sync::Mutex<Installs>> = LazyLock::new(Default::default);

/// What this node installed per org; every install takes its lock and checks the org's last
/// change, so one from a read made before a watch event or save never replaces what that installed.
#[derive(Default)]
struct Installs {
    /// `updated_at` of the row installed per org; none once deleted.
    held: HashMap<String, i64>,
    /// The last watch event, save or delete per org. Its handler installs the row it read from the
    /// database, so an install from an earlier read yields to it.
    changes: HashMap<String, Change>,
    seq: u64,
    /// Orgs serving an `UnavailableStore`, with the `updated_at` of the row whose build failed.
    unavailable: HashMap<String, i64>,
}

impl Installs {
    fn mark(&mut self, org_id: &str, deleted: bool) -> Change {
        self.seq += 1;
        let change = Change {
            seq: self.seq,
            deleted,
        };
        self.changes.insert(org_id.to_string(), change);
        change
    }

    /// Whether the org's last change is still `seen`, read before the caller's database read.
    fn unchanged(&self, org_id: &str, seen: Option<Change>) -> bool {
        self.changes.get(org_id).copied() == seen
    }

    /// Settles `built` for `row` and records it as held; the caller adds the account.
    fn install(
        &mut self,
        row: &OrgStorageProvider,
        built: Result<Box<dyn ObjectStore>, anyhow::Error>,
    ) -> Box<dyn ObjectStore> {
        self.held.insert(row.org_id.clone(), row.updated_at);
        self.settle(row, built)
    }

    /// The store to install for `row`; a failed build gives one that fails every call, retried by
    /// [`recover_unavailable`].
    fn settle(
        &mut self,
        row: &OrgStorageProvider,
        built: Result<Box<dyn ObjectStore>, anyhow::Error>,
    ) -> Box<dyn ObjectStore> {
        match built {
            Ok(store) => {
                self.unavailable.remove(&row.org_id);
                store
            }
            Err(e) => {
                log::error!(
                    "[org_storage] org {}: its storage provider cannot be built, so its reads and writes fail: {e}",
                    row.org_id
                );
                self.unavailable.insert(row.org_id.clone(), row.updated_at);
                Box::new(UnavailableStore::new(&row.org_id))
            }
        }
    }

    fn forget(&mut self, org_id: &str) {
        self.mark(org_id, true);
        self.held.remove(org_id);
        self.unavailable.remove(org_id);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Change {
    seq: u64,
    deleted: bool,
}

pub(crate) async fn get_provider(
    provider: &OrgStorageProvider,
) -> Result<Box<dyn ObjectStore>, anyhow::Error> {
    if let Some(store) = get_with_refs(provider).await? {
        return Ok(store);
    }
    let (org_id, data) = (provider.org_id.as_str(), provider.data.as_str());
    let ret: Box<dyn ObjectStore> = match provider.provider_type {
        ProviderType::AwsCredentials => {
            let creds: AwsCredentials = serde_json::from_str(data)?;
            let store = get_aws(creds)?;
            Box::new(store)
        }
        ProviderType::AwsRoleArn => {
            let creds: AwsRoleArn = serde_json::from_str(data)?;
            let store = aws_role_utils::get_aws_from_role(org_id, creds).await?;
            Box::new(store)
        }
        ProviderType::GcpServiceAccount => {
            let creds: GcpServiceAccount = serde_json::from_str(data)?;
            let store = gcp_utils::get_gcp_from_service_account(org_id, creds).await?;
            Box::new(store)
        }
        ProviderType::AzureCredentials => {
            let creds: AzureCredentials = serde_json::from_str(data)?;
            let store = get_azure(creds)?;
            Box::new(store)
        }
    };
    Ok(ret)
}

/// Installs one account per row of
/// [`list_all_rows`](infra::table::org_storage_providers::list_all_rows), never node storage.
pub async fn load(rows: Vec<OrgStorageProvider>) -> Result<(), anyhow::Error> {
    load_with(rows, build).await;
    Ok(())
}

/// Installs the database's row for each org whose row differs from this node's, so a save whose
/// announce failed or lost a commit race still reaches it. Returns the orgs installed.
pub async fn install_newer(rows: &[OrgStorageProvider]) -> Vec<String> {
    install_newer_with(rows, read_primary, build).await
}

/// The watch's install of the org's row as the database now holds it, so the last commit wins
/// whatever its `updated_at`; a failed build installs an `UnavailableStore`. Returns whether it was
/// installed.
pub(crate) async fn install_announced(provider: OrgStorageProvider) -> bool {
    install_announced_with(provider, read_primary, build).await
}

/// The watch's delete; also drops an account that an install from an older read put back after
/// the watch removed it.
pub(crate) async fn forget(org_id: &str) {
    let mut installs = INSTALLS.lock().await;
    installs.forget(org_id);
    infra::storage::accounts::remove_account(org_id).await;
}

/// Rebuilds and caches each org left on an `UnavailableStore` from its unchanged row, so a failure
/// heals without a restart; a changed row is the watch's to rebuild. Returns the orgs recovered.
pub async fn recover_unavailable() -> Vec<String> {
    recover_with(read_primary, build, |row, store| async move {
        infra::storage::add_account(&row.org_id, store).await;
        db::update_cached_entry(row).await;
    })
    .await
}

/// The org's provider config with no part of any stored key.
pub async fn get_redacted_config(
    org_id: &str,
) -> Result<Option<OrgStorageProvider>, anyhow::Error> {
    let mut provider = db::get_for_org(org_id).await?;
    if let Some(config) = provider.as_mut() {
        config.data = config.provider_type.redact(&config.data)?;
    }
    Ok(provider)
}

/// Saves the org's provider on `user`'s request once a test write through it succeeds. A key
/// ref needs the caller's use right, checked before the test and again in the write's transaction.
pub async fn set_storage(
    org_id: &str,
    user: &str,
    provider_data: OrgStorageProvider,
) -> Result<(), anyhow::Error> {
    refs::validate_unsaved(org_id, user, &provider_data).await?;
    let provider = get_provider(&provider_data).await?;

    test_provider(&provider).await?;

    let (seen, before) = {
        let mut installs = INSTALLS.lock().await;
        let before = installs.changes.get(org_id).copied();
        (installs.mark(org_id, false), before)
    };
    if let Err(e) = save(user, &provider_data).await {
        let mut installs = INSTALLS.lock().await;
        if installs.unchanged(org_id, Some(seen)) {
            match before {
                Some(change) => installs.changes.insert(org_id.to_string(), change),
                None => installs.changes.remove(org_id),
            };
        }
        return Err(e);
    }
    let mut installs = INSTALLS.lock().await;
    // a later change owns the install; this save's own announce re-reads the row that won
    if !installs.unchanged(org_id, Some(seen)) {
        return Ok(());
    }
    let store = installs.install(&provider_data, Ok(provider));
    infra::storage::add_account(org_id, store).await;
    db::update_cached_entry(provider_data).await;
    Ok(())
}

pub async fn validate_provider(provider: &OrgStorageProvider) -> Result<(), anyhow::Error> {
    let provider = get_provider(provider).await?;
    test_provider(&provider).await?;
    Ok(())
}

/// `new` over the stored `existing` config; a blank or masked key keeps the stored one.
pub fn merge_configs(
    provider_type: ProviderType,
    existing: &str,
    new: &str,
) -> Result<String, anyhow::Error> {
    Ok(provider_type.merge(existing, new)?)
}

/// Routes each org of `rows` to its own account before its build lands, so an early write never
/// reaches node storage. An org changed since boot keeps a newer route; a deleted one gets none.
async fn prime(rows: &[OrgStorageProvider]) {
    let installs = INSTALLS.lock().await;
    let unrouted: Vec<OrgStorageProvider> = rows
        .iter()
        .filter(|row| match installs.changes.get(&row.org_id) {
            None => true,
            Some(change) => {
                !change.deleted
                    && infra::table::org_storage_providers::get_for_org_from_cache(&row.org_id)
                        .is_none()
            }
        })
        .cloned()
        .collect();
    infra::table::org_storage_providers::prime_cache_with(&unrouted);
}

/// A build that panics is skipped, not returned: the org stays routed to its own missing account,
/// so its calls fail closed, and one org never stops every other org's install.
async fn load_with<B, BF>(rows: Vec<OrgStorageProvider>, build: B)
where
    B: Fn(OrgStorageProvider) -> BF + Clone + Send + 'static,
    BF: Future<Output = Result<Box<dyn ObjectStore>, anyhow::Error>> + Send + 'static,
{
    prime(&rows).await;
    // a build may resolve refs, one store fetch each; boot waits for the slowest, not the sum
    let gate = std::sync::Arc::new(tokio::sync::Semaphore::new(BUILD_CONCURRENCY));
    let mut builds = tokio::task::JoinSet::new();
    let mut orgs = HashMap::new();
    for row in rows {
        let (gate, build) = (gate.clone(), build.clone());
        let org_id = row.org_id.clone();
        let task = builds.spawn(async move {
            let _permit = gate.acquire_owned().await;
            let built = build(row.clone()).await;
            install_read(row, None, built).await;
        });
        orgs.insert(task.id(), org_id);
    }
    while let Some(built) = builds.join_next().await {
        if let Err(e) = built {
            let org = orgs.get(&e.id()).map_or("unknown", String::as_str);
            log::error!("[org_storage] org {org}: its storage provider build did not finish: {e}");
        }
    }
}

/// Installs a row read while the org's last change was `seen`; a later event, save or delete
/// installs its own read, so this one yields to it.
async fn install_read(
    row: OrgStorageProvider,
    seen: Option<Change>,
    built: Result<Box<dyn ObjectStore>, anyhow::Error>,
) -> bool {
    let mut installs = INSTALLS.lock().await;
    if !installs.unchanged(&row.org_id, seen) {
        return false;
    }
    let store = installs.install(&row, built);
    log::info!("[org_storage] adding storage for org {}", row.org_id);
    infra::storage::add_account(&row.org_id, store).await;
    db::update_cached_entry(row).await;
    true
}

/// Marks the org changed before reading its row, so an install from an earlier read yields, then
/// installs the row read unless a later change landed during the build.
async fn install_announced_with<R, RF, B, BF>(
    announced: OrgStorageProvider,
    read: R,
    build: B,
) -> bool
where
    R: FnOnce(String) -> RF,
    RF: Future<Output = Result<Option<OrgStorageProvider>, infra::errors::Error>>,
    B: FnOnce(OrgStorageProvider) -> BF,
    BF: Future<Output = Result<Box<dyn ObjectStore>, anyhow::Error>>,
{
    let org_id = announced.org_id.clone();
    let seen = INSTALLS.lock().await.mark(&org_id, false);
    let row = match read(org_id.clone()).await {
        Ok(Some(row)) => row,
        Ok(None) => {
            log::warn!("[org_storage] org {org_id}: announced provider is no longer stored");
            return false;
        }
        Err(e) => {
            // the storage check installs the stored row if this one has since been replaced
            log::warn!(
                "[org_storage] org {org_id}: provider re-read failed, using the announced row: {e}"
            );
            announced
        }
    };
    let built = build(row.clone()).await;
    install_read(row, Some(seen), built).await
}

async fn install_newer_with<R, RF, B, BF>(
    rows: &[OrgStorageProvider],
    read: R,
    build: B,
) -> Vec<String>
where
    R: Fn(String) -> RF,
    RF: Future<Output = Result<Option<OrgStorageProvider>, infra::errors::Error>>,
    B: Fn(OrgStorageProvider) -> BF,
    BF: Future<Output = Result<Box<dyn ObjectStore>, anyhow::Error>>,
{
    let mut installed = Vec::new();
    for listed in rows {
        let org_id = &listed.org_id;
        let seen = {
            let installs = INSTALLS.lock().await;
            if installs.held.get(org_id) == Some(&listed.updated_at) {
                continue;
            }
            installs.changes.get(org_id).copied()
        };
        // the list may predate a delete or save; only a read after `seen` is the database's row
        let row = match read(org_id.clone()).await {
            Ok(Some(row)) => row,
            Ok(None) => continue,
            Err(e) => {
                log::warn!("[org_storage] org {org_id}: provider re-read failed: {e}");
                continue;
            }
        };
        if INSTALLS.lock().await.held.get(org_id) == Some(&row.updated_at) {
            continue;
        }
        let built = build(row.clone()).await;
        if install_read(row, seen, built).await {
            installed.push(org_id.clone());
        }
    }
    installed
}

/// Installs only while the org still waits on the same row and nothing changed it, under the lock
/// every install and the watch's delete take, so a newer build or a delete is never replaced.
async fn recover_with<R, RF, B, BF, I, IF>(read: R, build: B, install: I) -> Vec<String>
where
    R: Fn(String) -> RF,
    RF: Future<Output = Result<Option<OrgStorageProvider>, infra::errors::Error>>,
    B: Fn(OrgStorageProvider) -> BF,
    BF: Future<Output = Result<Box<dyn ObjectStore>, anyhow::Error>>,
    I: Fn(OrgStorageProvider, Box<dyn ObjectStore>) -> IF,
    IF: Future<Output = ()>,
{
    let waiting: Vec<(String, i64, Option<Change>)> = {
        let installs = INSTALLS.lock().await;
        installs
            .unavailable
            .iter()
            .map(|(org, at)| (org.clone(), *at, installs.changes.get(org).copied()))
            .collect()
    };
    let mut recovered = Vec::new();
    for (org, failed_at, seen) in waiting {
        let row = match read(org.clone()).await {
            Ok(Some(row)) if row.updated_at == failed_at => row,
            Ok(Some(_)) => continue,
            Ok(None) => {
                let mut installs = INSTALLS.lock().await;
                if installs.unavailable.get(&org) == Some(&failed_at) {
                    installs.unavailable.remove(&org);
                }
                continue;
            }
            Err(e) => {
                log::warn!("[org_storage] org {org}: provider re-read failed: {e}");
                continue;
            }
        };
        let store = match build(row.clone()).await {
            Ok(store) => store,
            Err(e) => {
                log::warn!("[org_storage] org {org}: storage provider still cannot be built: {e}");
                continue;
            }
        };
        let mut installs = INSTALLS.lock().await;
        if installs.unchanged(&org, seen) && installs.unavailable.get(&org) == Some(&failed_at) {
            install(row, store).await;
            installs.unavailable.remove(&org);
            installs.held.insert(org.clone(), failed_at);
            log::info!("[org_storage] org {org}: storage provider recovered");
            recovered.push(org);
        }
    }
    recovered
}

async fn read_primary(org_id: String) -> Result<Option<OrgStorageProvider>, infra::errors::Error> {
    let conn = infra::db::get_orm_client_rw().await;
    infra::table::org_storage_providers::get_on(conn, &org_id).await
}

async fn build(row: OrgStorageProvider) -> Result<Box<dyn ObjectStore>, anyhow::Error> {
    get_provider(&row).await
}

/// Commits the row and tells the other nodes; an announce failure is only logged.
async fn save(user: &str, provider_data: &OrgStorageProvider) -> Result<(), anyhow::Error> {
    if mentions_secrets(&provider_data.data) {
        refs::save(user, provider_data).await?;
        db::announce(provider_data).await;
        Ok(())
    } else {
        db::add(provider_data.clone()).await
    }
}

#[cfg(test)]
mod tests {
    use std::{
        future::{Ready, ready},
        sync::Mutex,
    };

    use infra::table::org_storage_providers::ProviderType;
    use object_store::memory::InMemory;

    use super::*;

    fn row(org: &str, updated_at: i64) -> OrgStorageProvider {
        OrgStorageProvider {
            org_id: org.to_string(),
            provider_type: ProviderType::AwsCredentials,
            created_at: 1,
            updated_at,
            data: String::new(),
        }
    }

    fn in_memory() -> Result<Box<dyn ObjectStore>, anyhow::Error> {
        Ok(Box::new(InMemory::new()))
    }

    fn stored(
        at: i64,
    ) -> impl Fn(String) -> Ready<Result<Option<OrgStorageProvider>, infra::errors::Error>> {
        move |org| ready(Ok(Some(row(&org, at))))
    }

    fn cached(org: &str) -> Option<i64> {
        infra::table::org_storage_providers::get_for_org_from_cache(org).map(|row| row.updated_at)
    }

    #[tokio::test]
    async fn a_failed_build_heals_from_its_unchanged_row_without_a_restart() {
        let org = format!("osp_recover_{}", config::ider::ksuid());
        INSTALLS.lock().await.unavailable.insert(org.clone(), 7);
        let installed = Mutex::new(Vec::new());
        let install = |row: OrgStorageProvider, _: Box<dyn ObjectStore>| {
            installed.lock().unwrap().push((row.org_id, row.updated_at));
            ready(())
        };
        let ours = |orgs: Vec<String>| orgs.contains(&org);
        let built = || ready(Ok(Box::new(InMemory::new()) as Box<dyn ObjectStore>));

        let still_down = recover_with(
            |o| ready(Ok(Some(row(&o, 7)))),
            |_| ready(Err(anyhow::anyhow!("backend blip"))),
            install,
        )
        .await;
        assert!(!ours(still_down));
        let changed = recover_with(|o| ready(Ok(Some(row(&o, 8)))), |_| built(), install).await;
        assert!(!ours(changed), "a changed row is the watch's to rebuild");
        assert!(INSTALLS.lock().await.unavailable.contains_key(&org));

        let healed = recover_with(|o| ready(Ok(Some(row(&o, 7)))), |_| built(), install).await;
        assert!(ours(healed));
        assert!(
            installed.lock().unwrap().contains(&(org.clone(), 7)),
            "the re-read row must reach the install, which caches it"
        );
        assert!(!INSTALLS.lock().await.unavailable.contains_key(&org));
    }

    #[tokio::test]
    async fn failing_or_unreadable_credentials_fail_closed_instead_of_using_node_storage() {
        use infra::table::org_storage_providers::AzureCredentials;
        let undecodable_key = serde_json::to_string(&AzureCredentials {
            bucket_name: "b".to_string(),
            server_url: String::new(),
            storage_account: "acct".to_string(),
            secret_key: "not base64 !".to_string(),
        })
        .unwrap();
        let failing = OrgStorageProvider {
            provider_type: ProviderType::AzureCredentials,
            data: undecodable_key,
            ..row(&format!("osp_failing_{}", config::ider::ksuid()), 3)
        };
        let unreadable = row(&format!("osp_unreadable_{}", config::ider::ksuid()), 4);

        for provider in [failing, unreadable] {
            let stored = provider.clone();
            assert!(
                install_announced_with(provider.clone(), |_| ready(Ok(Some(stored))), build).await
            );

            assert!(infra::storage::has_account(&infra::storage::org_account(
                &provider.org_id
            )));
            assert_eq!(
                INSTALLS.lock().await.unavailable.get(&provider.org_id),
                Some(&provider.updated_at),
                "the recover loop must retry this org"
            );
        }
    }

    #[tokio::test]
    async fn a_panicking_build_skips_its_org_and_installs_the_others() {
        let good = format!("osp_load_good_{}", config::ider::ksuid());
        let bad = format!("osp_load_bad_{}", config::ider::ksuid());
        let bad_build = bad.clone();
        load_with(vec![row(&bad, 3), row(&good, 3)], move |row| {
            let panics = row.org_id == bad_build;
            async move {
                assert!(!panics, "build of {} panicked", row.org_id);
                Ok(Box::new(InMemory::new()) as Box<dyn ObjectStore>)
            }
        })
        .await;

        assert!(infra::storage::has_account(&infra::storage::org_account(
            &good
        )));
        assert!(!infra::storage::has_account(&infra::storage::org_account(
            &bad
        )));
        assert!(
            infra::table::org_storage_providers::get_for_org_from_cache(&bad).is_some(),
            "the panicked org stays routed to its own account, never the default"
        );
        assert!(
            !INSTALLS.lock().await.held.contains_key(&bad),
            "the 30-minute check retries it"
        );
    }

    #[tokio::test]
    async fn a_delete_during_recovery_is_never_undone_by_the_recovered_build() {
        let org = format!("osp_recover_deleted_{}", config::ider::ksuid());
        INSTALLS.lock().await.unavailable.insert(org.clone(), 7);
        let installed = Mutex::new(Vec::new());

        let recovered = recover_with(
            |o| ready(Ok(Some(row(&o, 7)))),
            |row| async move {
                INSTALLS.lock().await.forget(&row.org_id);
                Ok(Box::new(InMemory::new()) as Box<dyn ObjectStore>)
            },
            |row: OrgStorageProvider, _: Box<dyn ObjectStore>| {
                installed.lock().unwrap().push(row.org_id);
                ready(())
            },
        )
        .await;

        assert!(!recovered.contains(&org));
        assert!(!installed.lock().unwrap().contains(&org));
    }

    #[tokio::test]
    async fn an_install_from_an_older_read_never_replaces_the_watch_row_or_delete() {
        let announced = format!("osp_announced_{}", config::ider::ksuid());
        let deleted = format!("osp_deleted_{}", config::ider::ksuid());

        assert!(
            install_announced_with(row(&announced, 9), stored(9), |_| ready(in_memory())).await
        );
        INSTALLS.lock().await.forget(&deleted);
        prime(&[row(&announced, 5), row(&deleted, 5)]).await;

        assert!(!install_read(row(&announced, 5), None, in_memory()).await);
        assert!(!install_read(row(&deleted, 5), None, in_memory()).await);
        let caught_up = install_newer_with(
            &[row(&announced, 9), row(&deleted, 5)],
            |o: String| ready(Ok((o != deleted).then(|| row(&o, 9)))),
            |_| ready(in_memory()),
        )
        .await;
        assert!(caught_up.is_empty());
        assert_eq!(
            cached(&announced),
            Some(9),
            "startup must not route by its older row"
        );
        assert_eq!(
            cached(&deleted),
            None,
            "a deleted org is never routed again"
        );
    }

    #[tokio::test]
    async fn a_delete_during_the_storage_check_read_is_never_undone() {
        let org = format!("osp_check_deleted_{}", config::ider::ksuid());

        let caught_up = install_newer_with(
            &[row(&org, 5)],
            |o: String| async move {
                INSTALLS.lock().await.forget(&o);
                Ok(Some(row(&o, 5)))
            },
            |_| ready(in_memory()),
        )
        .await;

        assert!(caught_up.is_empty());
        assert!(!INSTALLS.lock().await.held.contains_key(&org));
    }

    #[tokio::test]
    async fn a_change_during_the_watch_build_owns_the_install() {
        let org = format!("osp_watch_race_{}", config::ider::ksuid());
        let org_later = org.clone();

        let installed = install_announced_with(row(&org, 5), stored(5), |_| async move {
            assert!(
                install_announced_with(row(&org_later, 9), stored(9), |_| ready(in_memory())).await
            );
            in_memory()
        })
        .await;

        assert!(
            !installed,
            "the earlier read must not replace the later one"
        );
        assert_eq!(INSTALLS.lock().await.held.get(&org), Some(&9));
        assert_eq!(cached(&org), Some(9));
    }

    #[tokio::test]
    async fn the_row_committed_last_wins_even_with_an_older_updated_at() {
        let watched = format!("osp_last_watched_{}", config::ider::ksuid());
        let checked = format!("osp_last_checked_{}", config::ider::ksuid());
        let late = format!("osp_last_late_{}", config::ider::ksuid());
        for org in [&watched, &checked, &late] {
            assert!(install_announced_with(row(org, 9), stored(9), |_| ready(in_memory())).await);
        }

        // 5 commits after 9: its announce installs it, a lost one is caught by the storage check,
        // and 9's announce arriving after 5's commit re-reads 5
        assert!(install_announced_with(row(&watched, 5), stored(5), |_| ready(in_memory())).await);
        let caught_up =
            install_newer_with(&[row(&checked, 5)], stored(5), |_| ready(in_memory())).await;
        assert_eq!(caught_up, vec![checked.clone()]);
        assert!(install_announced_with(row(&late, 9), stored(5), |_| ready(in_memory())).await);

        for org in [&watched, &checked, &late] {
            assert_eq!(INSTALLS.lock().await.held.get(org), Some(&5), "{org}");
            assert_eq!(cached(org), Some(5), "{org}");
        }
        assert!(
            install_newer_with(&[row(&checked, 5)], stored(5), |_| ready(in_memory()))
                .await
                .is_empty()
        );
    }

    #[tokio::test]
    async fn startup_routes_an_org_whose_watch_build_is_still_running() {
        let org = format!("osp_boot_watch_{}", config::ider::ksuid());
        let account = infra::storage::org_account(&org);
        let (release, released) = tokio::sync::oneshot::channel::<()>();

        let watch = install_announced_with(row(&org, 9), stored(9), |_| async move {
            let _ = released.await;
            in_memory()
        });
        let boot = async {
            while !INSTALLS.lock().await.changes.contains_key(&org) {
                tokio::task::yield_now().await;
            }
            load_with(vec![row(&org, 9)], |_| async { in_memory() }).await;
            let seen = (cached(&org), infra::storage::has_account(&account));
            release.send(()).unwrap();
            seen
        };
        let (installed, (routed, installed_by_boot)) = tokio::join!(watch, boot);

        assert_eq!(
            routed,
            Some(9),
            "the load must route the org before it returns"
        );
        assert!(!installed_by_boot, "the watch installs the org it marked");
        assert!(installed);
        assert!(infra::storage::has_account(&account));
    }
}

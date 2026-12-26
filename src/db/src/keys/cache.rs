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
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

use ::openobserve_cipher::registry::REGISTRY;
use hashbrown::{HashMap, HashSet};
use infra::table::cipher::{self, CipherEntry, ListFilter};
use o2_enterprise::enterprise::cipher::{
    CipherData, CipherError, Key, REBUILD_EVERY, secret_refs::holds_ref,
};

const LIST_RETRY_EVERY: Duration = Duration::from_secs(60);

/// The keys the rebuild builds again: a ref login's last good build, or a change whose build hit
/// an outage. An outage keeps the old build only for a while after this instant.
static LAST_GOOD: LazyLock<Mutex<HashMap<String, Instant>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Keys changed or deleted since the running rebuild listed the keys; it never installs over them.
static CHANGED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

pub async fn cache() -> Result<(), anyhow::Error> {
    log::info!("retrieving and caching cipher keys in memory");
    load_keys(user_keys, LIST_RETRY_EVERY).await;
    tokio::task::spawn(rebuild_ref_keys());
    log::info!("successfully cached cipher keys in memory");
    Ok(())
}

/// Puts a built key in the registry, or removes the key after a failed build; a key the rebuild
/// tracks keeps its last build through an outage of at most 15 minutes.
pub(super) fn install(name: String, built: Result<Key, CipherError>, login_ref: bool) {
    let mut last_good = LAST_GOOD.lock().unwrap();
    match built {
        Ok(key) => {
            if login_ref {
                last_good.insert(name.clone(), Instant::now());
            } else {
                last_good.remove(&name);
            }
            REGISTRY.write().add_key(name, Box::new(key));
        }
        Err(e) => {
            let since = last_good.get(&name).map(Instant::elapsed);
            if since.is_some_and(|since| e.keeps_built_key(since)) {
                log::warn!("cipher key {name} kept its last build after a failed rebuild: {e}");
                return;
            }
            log::error!("cipher key {name} is unavailable: {e}");
            // an outage past the grace keeps the marker, so the rebuild retries the key
            if since.is_none() || !e.keeps_built_key(Duration::ZERO) {
                last_good.remove(&name);
            }
            REGISTRY.write().remove_key(&name);
        }
    }
}

/// Install a watched key or invalidate it if the stored definition is malformed.
pub(super) async fn apply_put(org: &str, name: &str, item: &str) {
    let kname = format!("{org}:{name}");
    let cd: CipherData = match serde_json::from_str(item) {
        Ok(cd) => cd,
        Err(e) => {
            log::error!("cipher key {kname} is corrupt: {e}");
            forget(&kname);
            return;
        }
    };
    let built = cd.build_key(org, name).await;
    install_changed(kname, built, holds_ref(&cd));
}

/// [`install`] for a watched put: an outage keeps the old build, and the rebuild retries the key,
/// for at most 15 minutes.
fn install_changed(name: String, built: Result<Key, CipherError>, login_ref: bool) {
    changed(&name);
    if let Err(e) = &built
        && e.keeps_built_key(Duration::ZERO)
    {
        LAST_GOOD
            .lock()
            .unwrap()
            .entry(name.clone())
            .or_insert_with(Instant::now);
    }
    install(name, built, login_ref);
}

/// Mark the key changed before eviction so an older rebuild cannot put it back.
pub(super) fn forget(name: &str) {
    changed(name);
    LAST_GOOD.lock().unwrap().remove(name);
    REGISTRY.write().remove_key(name);
}

/// Called before the registry changes for a watched put or delete of `name`.
fn changed(name: &str) {
    CHANGED.lock().unwrap().insert(name.to_owned());
}

/// Starts a rebuild pass before it lists the keys; only one pass runs at a time.
fn start_rebuild() {
    CHANGED.lock().unwrap().clear();
}

fn is_tracked(name: &str) -> bool {
    LAST_GOOD.lock().unwrap().contains_key(name)
}

/// Installs every key, retrying the list until it answers; a key the watch changed meanwhile keeps
/// the watch's build.
async fn load_keys<L, LF>(list: L, retry_every: Duration)
where
    L: Fn() -> LF,
    LF: Future<Output = Result<Vec<CipherEntry>, anyhow::Error>>,
{
    let entries = loop {
        start_rebuild();
        match list().await {
            Ok(entries) => break entries,
            Err(e) => {
                log::error!(
                    "listing cipher keys failed, retrying in {}s: {e}",
                    retry_every.as_secs()
                );
                tokio::time::sleep(retry_every).await;
            }
        }
    };
    for entry in entries {
        let name = format!("{}:{}", entry.org, entry.name);
        let data = match serde_json::from_str::<CipherData>(&entry.data) {
            Ok(data) => data,
            Err(e) => {
                log::warn!("cipher key {name} cannot be read: {e}");
                continue;
            }
        };
        match data.build_key(&entry.org, &entry.name).await {
            Ok(key) => install_rebuilt(name, Ok(key), holds_ref(&data)),
            // the other keys stay usable; a query of this one fails "key unavailable"
            Err(e) => log::warn!("error in retrieving key {name}  : {e}"),
        }
    }
}

/// [`install`] for a rebuild pass; a change since the pass started wins.
fn install_rebuilt(name: String, built: Result<Key, CipherError>, login_ref: bool) {
    let changed = CHANGED.lock().unwrap();
    if changed.contains(&name) {
        return;
    }
    install(name, built, login_ref);
}

/// Every 5 minutes, rebuilds each key whose login is a ref, so a rotated or revoked login shows,
/// and each key whose change hit an outage.
async fn rebuild_ref_keys() {
    let mut interval = tokio::time::interval(REBUILD_EVERY);
    interval.tick().await;
    loop {
        interval.tick().await;
        start_rebuild();
        let entries = match user_keys().await {
            Ok(entries) => entries,
            Err(e) => {
                log::error!("listing cipher keys for their rebuild failed: {e}");
                continue;
            }
        };
        for entry in entries {
            let Ok(data) = serde_json::from_str::<CipherData>(&entry.data) else {
                continue;
            };
            let name = format!("{}:{}", entry.org, entry.name);
            let login_ref = holds_ref(&data);
            if login_ref || is_tracked(&name) {
                let built = data.build_key(&entry.org, &entry.name).await;
                install_rebuilt(name, built, login_ref);
            }
        }
    }
}

async fn user_keys() -> Result<Vec<CipherEntry>, anyhow::Error> {
    let filter = ListFilter {
        org: None,
        kind: Some(cipher::EntryKind::CipherKey),
        name: None,
        is_system: false,
    };
    Ok(cipher::list_filtered(filter, None).await?)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use o2_enterprise::enterprise::cipher::{
        algorithm::Algorithm, mechanism::Mechanism, store::Store,
    };

    use super::*;

    /// Tests that clear CHANGED take this, so a clear never lands inside another test's pass.
    static PASS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    fn outage() -> Result<Key, CipherError> {
        Err(CipherError::NetworkError("gateway down".into()))
    }

    fn local_entry(org: &str, name: &str) -> CipherEntry {
        let data = CipherData {
            store: Store::Local(format!("{}AA==", "AAAA".repeat(21))),
            mechanism: Mechanism::Plain {
                algorithm: Algorithm::Aes256Siv,
            },
        };
        CipherEntry {
            org: org.to_owned(),
            created_at: 0,
            created_by: String::new(),
            name: name.to_owned(),
            data: serde_json::to_string(&data).unwrap(),
            kind: cipher::EntryKind::CipherKey,
            is_system: false,
        }
    }

    #[test]
    fn a_rebuild_never_installs_over_a_change_seen_after_it_started() {
        let _pass = PASS.blocking_lock();
        let name = "gen_org:deleted_key";
        let stamp = Instant::now();
        LAST_GOOD.lock().unwrap().insert(name.to_owned(), stamp);
        start_rebuild();
        changed(name);
        let failed = Err(CipherError::AuthenticationError("revoked".into()));
        install_rebuilt(name.to_owned(), failed, true);
        assert_eq!(LAST_GOOD.lock().unwrap().get(name), Some(&stamp));

        start_rebuild();
        let failed = Err(CipherError::AuthenticationError("revoked".into()));
        install_rebuilt(name.to_owned(), failed, true);
        assert!(!is_tracked(name), "the next pass sees the key again");
        assert!(
            !CHANGED.lock().unwrap().contains(name),
            "a pass prunes CHANGED"
        );
    }

    #[tokio::test]
    async fn the_first_load_retries_its_list_and_never_resurrects_a_key_deleted_meanwhile() {
        let _pass = PASS.lock().await;
        let attempts = AtomicUsize::new(0);
        let list = || {
            let attempt = attempts.fetch_add(1, Ordering::SeqCst);
            async move {
                if attempt == 0 {
                    return Err(anyhow::anyhow!("meta store down"));
                }
                forget("first_load_org:deleted_key");
                Ok(vec![
                    local_entry("first_load_org", "deleted_key"),
                    local_entry("first_load_org", "kept_key"),
                ])
            }
        };

        load_keys(list, Duration::from_millis(1)).await;

        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        let registry = REGISTRY.read();
        assert!(registry.get_key("first_load_org:kept_key").is_some());
        assert!(registry.get_key("first_load_org:deleted_key").is_none());
    }

    #[tokio::test]
    async fn a_malformed_put_prevents_a_stale_rebuild_from_restoring_the_key() {
        let _pass = PASS.lock().await;
        let name = "corrupt_org:watched_key";
        let row = local_entry("corrupt_org", "watched_key");
        apply_put(&row.org, &row.name, &row.data).await;
        assert!(REGISTRY.read().get_key(name).is_some());
        LAST_GOOD
            .lock()
            .unwrap()
            .insert(name.to_owned(), Instant::now());

        start_rebuild();
        let data: CipherData = serde_json::from_str(&row.data).unwrap();
        let built = data.build_key(&row.org, &row.name).await.unwrap();
        apply_put(&row.org, &row.name, "{").await;
        assert!(REGISTRY.read().get_key(name).is_none());
        install_rebuilt(name.to_owned(), Ok(built), true);

        assert!(REGISTRY.read().get_key(name).is_none());
        assert!(!is_tracked(name));
    }

    #[test]
    fn a_changed_key_whose_build_hits_an_outage_is_kept_and_retried() {
        let name = "watch_org:static_key";
        install_changed(name.to_owned(), outage(), false);
        let since = *LAST_GOOD.lock().unwrap().get(name).unwrap();
        assert!(is_tracked(name), "the rebuild retries it");

        install_changed(name.to_owned(), outage(), false);
        assert_eq!(LAST_GOOD.lock().unwrap().get(name), Some(&since));

        let refused = Err(CipherError::AuthenticationError("bad login".into()));
        install_changed(name.to_owned(), refused, false);
        assert!(!is_tracked(name), "a refused login drops the key");
    }

    #[test]
    fn an_outage_past_the_grace_drops_the_build_but_the_rebuild_still_retries_the_key() {
        let name = "grace_org:static_key";
        let expired = Instant::now()
            .checked_sub(Duration::from_secs(16 * 60))
            .expect("the clock runs longer than the grace");
        LAST_GOOD.lock().unwrap().insert(name.to_owned(), expired);

        install(name.to_owned(), outage(), false);

        assert!(REGISTRY.read().get_key(name).is_none());
        assert!(
            is_tracked(name),
            "the rebuild must retry it once the backend is back"
        );
    }
}

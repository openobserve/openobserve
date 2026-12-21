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
    time::Instant,
};

use ::openobserve_cipher::registry::REGISTRY;
use hashbrown::HashMap;
use infra::table::cipher::{self, CipherEntry, ListFilter};
use o2_enterprise::enterprise::cipher::{
    CipherData, CipherError, Key, REBUILD_EVERY, secret_refs::holds_ref,
};

/// When each key whose login is a ref was last built; an outage keeps it only for a while.
static LAST_GOOD: LazyLock<Mutex<HashMap<String, Instant>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Bumped by each watched change or delete of a key, so a rebuild that read the key before it
/// never installs over it.
static GENERATIONS: LazyLock<Mutex<HashMap<String, u64>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub async fn cache() -> Result<(), anyhow::Error> {
    log::info!("retrieving and caching cipher keys in memory");
    for entry in user_keys().await? {
        let data: CipherData = serde_json::from_str(&entry.data)?;
        let name = format!("{}:{}", entry.org, entry.name);
        match data.build_key(&entry.org, &entry.name).await {
            Ok(key) => install(name, Ok(key), holds_ref(&data)),
            // the other keys stay usable; a query of this one fails "key unavailable"
            Err(e) => log::warn!("error in retrieving key {name}  : {e}"),
        }
    }
    tokio::task::spawn(rebuild_ref_keys());
    log::info!("successfully cached cipher keys in memory");
    Ok(())
}

/// Puts a built key in the registry, or removes the key after a failed build; a key whose login
/// is a ref keeps its last build through an outage of at most 15 minutes.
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
            if login_ref && since.is_some_and(|since| e.keeps_built_key(since)) {
                log::warn!("cipher key {name} kept its last build after a failed rebuild: {e}");
                return;
            }
            log::error!("cipher key {name} is unavailable: {e}");
            last_good.remove(&name);
            REGISTRY.write().remove_key(&name);
        }
    }
}

pub(super) fn forget(name: &str) {
    changed(name);
    LAST_GOOD.lock().unwrap().remove(name);
}

/// Called before the registry changes for a watched put or delete of `name`.
pub(super) fn changed(name: &str) {
    *GENERATIONS
        .lock()
        .unwrap()
        .entry(name.to_owned())
        .or_default() += 1;
}

fn generation(name: &str) -> u64 {
    GENERATIONS.lock().unwrap().get(name).copied().unwrap_or(0)
}

/// [`install`] for a rebuild that read `name` at generation `seen`; a later change wins.
fn install_rebuilt(name: String, built: Result<Key, CipherError>, seen: u64) {
    let generations = GENERATIONS.lock().unwrap();
    if generations.get(&name).copied().unwrap_or(0) != seen {
        return;
    }
    install(name, built, true);
}

/// Every 5 minutes, rebuilds each key whose login is a ref, so a rotated or revoked login shows.
async fn rebuild_ref_keys() {
    let mut interval = tokio::time::interval(REBUILD_EVERY);
    interval.tick().await;
    loop {
        interval.tick().await;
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
            if holds_ref(&data) {
                let name = format!("{}:{}", entry.org, entry.name);
                let seen = generation(&name);
                let built = data.build_key(&entry.org, &entry.name).await;
                install_rebuilt(name, built, seen);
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
    use super::*;

    #[test]
    fn a_rebuild_that_read_a_key_before_its_delete_changes_nothing() {
        let name = "gen_org:deleted_key";
        let stamp = Instant::now();
        LAST_GOOD.lock().unwrap().insert(name.to_owned(), stamp);
        let seen = generation(name);
        changed(name);
        let failed = Err(CipherError::AuthenticationError("revoked".into()));
        install_rebuilt(name.to_owned(), failed, seen);
        assert_eq!(LAST_GOOD.lock().unwrap().get(name), Some(&stamp));
    }
}

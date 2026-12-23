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

use std::time::Duration;

use config::meta::self_reporting::error::{ErrorData, ErrorSource, OrgStorageError};

const CHECK_JOB_INTERVAL_MIN: u64 = 30;
const RECOVER_INTERVAL_SECS: u64 = 60;

pub async fn run() -> Result<(), anyhow::Error> {
    log::info!("setting up org level storages");
    load_until_done(
        load_providers,
        Duration::from_secs(RECOVER_INTERVAL_SECS),
        || {
            tokio::task::spawn(super::files::run());
        },
    )
    .await;
    tokio::task::spawn(test_storage_validity());
    tokio::task::spawn(recover_unavailable_storage());
    log::info!("successfully spawned storage config test job");
    Ok(())
}

/// Retries the startup load, so a DB outage at boot does not leave the orgs' own storage unloaded.
async fn load_until_done<L, LF>(load: L, every: Duration, start_files: impl FnOnce())
where
    L: Fn() -> LF,
    LF: Future<Output = Result<(), anyhow::Error>>,
{
    // Give healthy BYOB routes the first upload without blocking all WAL flushes on a DB outage.
    let mut result = load().await;
    start_files();
    while let Err(e) = result {
        log::error!(
            "[org_storage] loading the org storage providers failed, retrying in {}s: {e}",
            every.as_secs()
        );
        tokio::time::sleep(every).await;
        result = load().await;
    }
}

async fn load_providers() -> Result<(), anyhow::Error> {
    // One read feeds the cache and the accounts, so a flapping decrypt cannot make them disagree.
    let rows = infra::table::org_storage_providers::list_all_rows().await?;
    openobserve_org_storage::load(rows).await?;
    log::info!("successfully setup all storage providers");
    Ok(())
}

async fn recover_unavailable_storage() {
    let mut interval =
        tokio::time::interval(tokio::time::Duration::from_secs(RECOVER_INTERVAL_SECS));
    interval.tick().await;
    loop {
        interval.tick().await;
        openobserve_org_storage::recover_unavailable().await;
    }
}

async fn test_storage_validity() {
    let mut interval =
        tokio::time::interval(tokio::time::Duration::from_mins(CHECK_JOB_INTERVAL_MIN));

    log::info!("starting storage test job");
    // we skip the first tick, as on startup, we anyways validate the providers,
    // so we can skip the first half hour anc continue from next
    interval.tick().await;
    loop {
        interval.tick().await;
        let mut providers = match infra::table::org_storage_providers::list_all_rows().await {
            Ok(v) => v,
            Err(e) => {
                log::error!(
                    "error while listing org storage provider for check job, skipping iteration : {e}"
                );
                continue;
            }
        };
        for org in openobserve_org_storage::install_newer(&providers).await {
            log::info!("[org_storage] org {org}: installed a provider newer than this node's");
        }
        providers.retain(|provider| !provider.data.is_empty());

        for provider in providers {
            log::info!(
                "checking storage provider validity for org {}",
                provider.org_id
            );
            let result = openobserve_org_storage::validate_provider(&provider).await;
            openobserve_org_storage::set_provider_validity(&provider, result.is_ok()).await;
            if let Err(e) = result {
                log::error!(
                    "error when validating provider for org {}: {e}",
                    provider.org_id
                );
                usage_reporting::publish_error(ErrorData {
                    _timestamp: chrono::Utc::now().timestamp_micros(),
                    stream_params: Default::default(),
                    error_source: ErrorSource::OrgStorage(OrgStorageError {
                        org_id: provider.org_id.clone(),
                        error: e.to_string(),
                    }),
                })
                .await;
            } else {
                log::info!(
                    "successfully validated org storage config for org {}",
                    provider.org_id
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;

    #[tokio::test]
    async fn files_start_once_after_the_first_attempt_even_if_storage_needs_retries() {
        for failures in [0, 2] {
            let attempts = Cell::new(0);
            let started = Cell::new(false);
            let load = || async {
                let attempt = attempts.get();
                assert_eq!(started.get(), attempt > 0);
                attempts.set(attempt + 1);
                if attempt < failures {
                    Err(anyhow::anyhow!("meta store down"))
                } else {
                    Ok(())
                }
            };

            load_until_done(load, Duration::from_millis(1), || {
                assert_eq!(attempts.get(), 1);
                assert!(!started.replace(true));
            })
            .await;

            assert!(started.get());
            assert_eq!(attempts.get(), failures + 1);
        }
    }
}

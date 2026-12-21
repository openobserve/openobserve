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

use config::meta::self_reporting::error::{ErrorData, ErrorSource, OrgStorageError};

const CHECK_JOB_INTERVAL_MIN: u64 = 30;
const RECOVER_INTERVAL_SECS: u64 = 60;

pub async fn run() -> Result<(), anyhow::Error> {
    log::info!("setting up org level storages");

    // One read feeds the cache and the accounts, so a flapping decrypt cannot make them disagree.
    let rows = match infra::table::org_storage_providers::list_all_rows().await {
        Ok(rows) => rows,
        Err(e) => {
            log::error!(
                "Error in setting up infra level org storage info cache : {e}. Aborting infra level storage setup"
            );
            return Err(e.into());
        }
    };
    infra::table::org_storage_providers::prime_cache_with(&rows);

    let providers = match openobserve_org_storage::get_provider_list(rows).await {
        Ok(v) => v,
        Err(e) => {
            log::error!("Error in setting up org level storage providers : {e}");
            return Err(e);
        }
    };

    for (org, provider) in providers {
        log::info!("adding storage for org {org}");
        infra::storage::add_account(&org, provider).await;
        log::info!("successfully added storage provider for org {org}");
    }
    log::info!("successfully setup all storage providers");
    tokio::task::spawn(test_storage_validity());
    tokio::task::spawn(recover_unavailable_storage());
    log::info!("successfully spawned storage config test job");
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
        let providers = match infra::table::org_storage_providers::list_all().await {
            Ok(v) => v,
            Err(e) => {
                log::error!(
                    "error while listing org storage provider for check job, skipping iteration : {e}"
                );
                continue;
            }
        };

        for provider in providers {
            log::info!(
                "checking storage provider validity for org {}",
                provider.org_id
            );
            if let Err(e) = openobserve_org_storage::validate_provider(&provider).await {
                // The org keeps routing to its own storage: its data never lands in node storage.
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

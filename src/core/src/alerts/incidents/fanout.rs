// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

#[path = "fanout/autoresolve.rs"]
mod autoresolve;
#[path = "fanout/stream.rs"]
mod stream;

use std::time::Duration;

#[cfg(not(feature = "enterprise"))]
use common::meta::incidents_v2::incidents_v2_enabled as v2_enabled;
use config::{ider, meta::alerts::incidents::Consumer};
use infra::{
    db::{clock_micros, get_orm_client_rw},
    table::{
        entity::incident_activity::Model,
        incident_activity::{self, Lease},
    },
};
use sea_orm::DatabaseConnection;
use tokio::time::{Instant, MissedTickBehavior, interval_at};

#[cfg(feature = "enterprise")]
use super::housekeeping::v2_enabled;

const RENEW_AFTER: Duration = Duration::from_secs(30);
const BATCH_SIZE: u64 = 500;

struct DeliveryError {
    message: String,
    retry_after_us: Option<i64>,
}

pub(super) fn install() {
    incident_activity::install_gate(v2_enabled);
    incident_activity::install_nudge(nudge);
}

#[cfg(any(feature = "enterprise", test))]
pub(super) async fn sweep(org: &str) -> anyhow::Result<()> {
    if let Err(error @ crate::ingestion::feature_writer::WriterTokenError::Store(_)) =
        stream::provision(org).await
    {
        log::warn!("[INCIDENT FANOUT] Could not provision token for {org}: {error}");
    }
    let db = get_orm_client_rw().await;
    for cursor in incident_activity::due(db, org, clock_micros(db).await?).await? {
        if let Some(consumer) = Consumer::ALL
            .into_iter()
            .find(|consumer| consumer.as_str() == cursor.consumer)
        {
            drive_and_log(org, &cursor.incident_id, consumer).await;
        }
    }
    Ok(())
}

pub(super) fn nudge(org: &str, incident: &str) {
    if v2_enabled() {
        let (org, incident) = (org.to_owned(), incident.to_owned());
        tokio::spawn(async move {
            for consumer in Consumer::ALL {
                drive_and_log(&org, &incident, consumer).await;
            }
        });
    }
}

async fn drive_and_log(org: &str, incident: &str, consumer: Consumer) {
    if let Err(error) = drive(org, incident, consumer).await {
        log::warn!(
            "[INCIDENT FANOUT] {org}/{incident}/{}: {error:#}",
            consumer.as_str()
        );
    }
}

async fn drive(org: &str, incident: &str, consumer: Consumer) -> anyhow::Result<()> {
    let db = get_orm_client_rw().await;
    let owner = ider::uuid();
    let lease = Lease {
        org,
        incident,
        consumer,
        owner: &owner,
    };
    while let Some(n) = incident_activity::claim(db, &lease, clock_micros(db).await?).await? {
        let rows = incident_activity::after(db, org, incident, n, BATCH_SIZE).await?;
        let Some(last) = rows.last() else {
            incident_activity::release(db, &lease, clock_micros(db).await?).await?;
            break;
        };
        if !incident_activity::renew(db, &lease, clock_micros(db).await?).await? {
            break;
        }
        let Some(result) = deliver_with_lease(db, &lease, &rows).await? else {
            break;
        };
        let now = clock_micros(db).await?;
        if let Err(error) = result {
            incident_activity::fail(db, &lease, now, error.retry_after_us, &error.message).await?;
            break;
        }
        if !incident_activity::advance(db, &lease, last.n, now).await? {
            break;
        }
    }
    Ok(())
}

async fn deliver_with_lease(
    db: &DatabaseConnection,
    lease: &Lease<'_>,
    rows: &[Model],
) -> anyhow::Result<Option<Result<(), DeliveryError>>> {
    let mut renew = interval_at(Instant::now() + RENEW_AFTER, RENEW_AFTER);
    renew.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let send = deliver(lease.consumer, lease.org, rows);
    tokio::pin!(send);
    loop {
        tokio::select! {
            biased;
            _ = renew.tick() => {
                if !incident_activity::renew(db, lease, clock_micros(db).await?).await? {
                    return Ok(None);
                }
            }
            result = &mut send => return Ok(Some(result)),
        }
    }
}

async fn deliver(consumer: Consumer, org: &str, rows: &[Model]) -> Result<(), DeliveryError> {
    match consumer {
        Consumer::Stream => stream::send(org, rows).await,
        Consumer::AutoResolve => autoresolve::send(get_orm_client_rw().await, org, rows).await,
    }
    .map_err(|error| DeliveryError {
        message: error.to_string(),
        retry_after_us: None,
    })
}

#[cfg(test)]
mod tests {
    use config::meta::alerts::incidents::INCIDENT_EVENTS_STREAM;

    use super::*;
    use crate::ingestion::feature_writer::{SYSTEM_CREATOR, tests::meta_store};

    #[tokio::test]
    async fn sweep_provisions_the_token_once_and_leaves_it_disabled() {
        install();
        if !matches!(
            config::get_config().common.meta_store.as_str().into(),
            config::meta::meta_store::MetaStore::PostgreSQL,
        ) {
            return;
        }
        meta_store().await;
        let org = config::ider::uuid();
        let get_token =
            || infra::table::org_ingestion_tokens::get_by_name_rw(&org, INCIDENT_EVENTS_STREAM);
        assert!(get_token().await.unwrap().is_none());

        sweep(&org).await.unwrap();
        let first = get_token().await.unwrap().unwrap();
        assert_eq!(first.created_by, SYSTEM_CREATOR);
        assert!(first.enabled);
        crate::ingestion_tokens::set_enabled_token(&org, INCIDENT_EVENTS_STREAM, false)
            .await
            .unwrap();

        sweep(&org).await.unwrap();
        let disabled = get_token().await.unwrap().unwrap();
        assert!(!disabled.enabled);
        assert_eq!(disabled.id, first.id);
        assert_eq!(disabled.token, first.token);
    }
}

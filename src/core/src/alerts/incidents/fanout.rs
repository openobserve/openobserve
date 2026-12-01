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
#[path = "fanout/chat.rs"]
mod chat;
#[path = "fanout/grading.rs"]
mod grading;
#[path = "fanout/status_page.rs"]
mod status_page;
#[path = "fanout/stream.rs"]
mod stream;

#[cfg(feature = "enterprise")]
use std::collections::BTreeMap;
use std::{future::Future, time::Duration};

#[cfg(not(feature = "enterprise"))]
use common::meta::incidents_v2::incidents_v2_enabled as v2_enabled;
use config::{
    ider,
    meta::alerts::{incident_chat::ChatProvider, incidents::Consumer},
};
#[cfg(feature = "enterprise")]
use infra::table::rca_run_grades;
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
pub(super) use self::chat::sweep_archive;
#[cfg(feature = "enterprise")]
use super::housekeeping::v2_enabled;
use super::workflows;

const RENEW_AFTER: Duration = Duration::from_secs(30);
const BATCH_SIZE: u64 = 500;
#[cfg(feature = "enterprise")]
const RECONCILE_LIMIT: i64 = 100;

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

#[cfg(feature = "enterprise")]
pub(super) async fn reconcile_grades(org: &str) -> anyhow::Result<()> {
    let db = get_orm_client_rw().await;
    let mut by_incident = BTreeMap::<_, Vec<_>>::new();
    for run in rca_run_grades::ungraded_confirmed(db, org, RECONCILE_LIMIT).await? {
        by_incident
            .entry(run.incident_id)
            .or_default()
            .push(run.run_id);
    }
    for (incident, runs) in by_incident {
        if let Err(error) = reconcile_incident(db, org, &incident, &runs).await {
            log::warn!("[INCIDENT GRADING] reconciliation for {org}/{incident}: {error:#}");
        }
    }
    Ok(())
}

#[cfg(feature = "enterprise")]
async fn reconcile_incident(
    db: &DatabaseConnection,
    org: &str,
    incident: &str,
    runs: &[String],
) -> anyhow::Result<()> {
    let owner = ider::uuid();
    let lease = Lease {
        org,
        incident,
        consumer: Consumer::Grading,
        owner: &owner,
    };
    let now = clock_micros(db).await?;
    incident_activity::ensure_grading_cursor(db, org, incident, now).await?;
    if incident_activity::claim(db, &lease, now).await?.is_none() {
        return Ok(());
    }
    let grade = grading::grade_runs(db, org, incident, Some(runs));
    let Some(result) = with_lease(db, &lease, grade).await? else {
        return Ok(());
    };
    let now = clock_micros(db).await?;
    match result {
        Ok(()) => {
            incident_activity::release(db, &lease, now).await?;
            Ok(())
        }
        Err(error) => {
            incident_activity::fail(db, &lease, now, None, &error.to_string()).await?;
            Err(error)
        }
    }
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
        let delivery = deliver(db, &lease, &rows);
        let Some(result) = with_lease(db, &lease, delivery).await? else {
            break;
        };
        let now = clock_micros(db).await?;
        let run_ids = match result {
            Ok(run_ids) => run_ids,
            Err(error) => {
                incident_activity::fail(db, &lease, now, error.retry_after_us, &error.message)
                    .await?;
                break;
            }
        };
        if !incident_activity::advance(db, &lease, last.n, now).await? {
            break;
        }
        workflows::executor::nudge(run_ids);
    }
    Ok(())
}

async fn with_lease<T>(
    db: &DatabaseConnection,
    lease: &Lease<'_>,
    send: impl Future<Output = T>,
) -> anyhow::Result<Option<T>> {
    let mut renew = interval_at(Instant::now() + RENEW_AFTER, RENEW_AFTER);
    renew.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let renew_until_lost = async {
        loop {
            renew.tick().await;
            if !incident_activity::renew(db, lease, clock_micros(db).await?).await? {
                return Ok::<(), anyhow::Error>(());
            }
        }
    };
    tokio::pin!(send);
    tokio::select! {
        biased;
        renewal = renew_until_lost => {
            #[cfg(feature = "enterprise")]
            if matches!(lease.consumer, Consumer::ChatSlack | Consumer::AutoResolve) {
                // A canceled request could apply after the next incident lock holder's edit.
                let _ = send.as_mut().await;
            }
            renewal.map(|()| None)
        }
        result = &mut send => Ok(Some(result)),
    }
}

async fn deliver(
    db: &DatabaseConnection,
    lease: &Lease<'_>,
    rows: &[Model],
) -> Result<Vec<String>, DeliveryError> {
    let result = match lease.consumer {
        Consumer::Stream => stream::send(lease.org, rows).await,
        Consumer::AutoResolve => {
            return autoresolve::send(db, lease.org, rows)
                .await
                .map(|()| Vec::new())
                .map_err(autoresolve_delivery_error);
        }
        Consumer::Grading => grading::deliver(db, lease.org, lease.incident, rows).await,
        Consumer::StatusPage => status_page::send(lease.org, rows).await,
        Consumer::ChatSlack => {
            chat::deliver(db, lease.org, ChatProvider::Slack, rows).await?;
            return Ok(Vec::new());
        }
        Consumer::Workflows => {
            return workflows::consumer::enqueue(db, lease.org, rows)
                .await
                .map_err(delivery_error);
        }
        Consumer::ChatTeams => {
            return chat::deliver(db, lease.org, ChatProvider::Teams, rows).await;
        }
    };
    result.map(|()| Vec::new()).map_err(delivery_error)
}

fn delivery_error(error: anyhow::Error) -> DeliveryError {
    DeliveryError {
        message: error.to_string(),
        retry_after_us: None,
    }
}

fn autoresolve_delivery_error(error: anyhow::Error) -> DeliveryError {
    #[cfg(feature = "enterprise")]
    let retry_after_us =
        match error.downcast_ref::<o2_enterprise::enterprise::slack::client::SlackCallError>() {
            Some(o2_enterprise::enterprise::slack::client::SlackCallError::RateLimited {
                retry_after_secs,
            }) => Some(
                i64::try_from(*retry_after_secs)
                    .unwrap_or(i64::MAX)
                    .saturating_mul(1_000_000),
            ),
            _ => None,
        };
    #[cfg(not(feature = "enterprise"))]
    let retry_after_us = None;
    DeliveryError {
        message: error.to_string(),
        retry_after_us,
    }
}

#[cfg(test)]
mod tests {
    use config::meta::alerts::incidents::INCIDENT_EVENTS_STREAM;

    use super::*;
    use crate::ingestion::feature_writer::{SYSTEM_CREATOR, tests::meta_store};

    #[cfg(feature = "enterprise")]
    #[test]
    fn autoresolve_keeps_slacks_rate_limit_delay_on_the_cursor_error() {
        use o2_enterprise::enterprise::slack::client::SlackCallError;

        let error = anyhow::Error::from(SlackCallError::RateLimited {
            retry_after_secs: 7,
        })
        .context("editing Slack");
        let delivery = autoresolve_delivery_error(error);
        assert_eq!(delivery.retry_after_us, Some(7_000_000));
        assert_eq!(delivery.message, "editing Slack");
    }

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

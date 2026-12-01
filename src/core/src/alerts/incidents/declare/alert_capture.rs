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

use std::future::Future;

use common::meta::incidents_v2::incidents_v2_enabled;
use config::{
    meta::{
        alerts::{
            QueryType,
            alert::Alert,
            incidents::{ContextKind, ContextOrigin, ContextSource, ContextTarget, ResultSummary},
        },
        oncall::{MICROS_PER_MINUTE, SignalClass},
        stream::StreamType,
    },
    utils::time::now_micros,
};
use infra::{
    db::get_orm_client_rw,
    table::{alert_incidents, entity::alert_incidents::Model, incident_contexts},
};
use sea_orm::TransactionTrait;
use tokio::task::JoinHandle;

use super::{
    Attachment,
    capture::{self, CAPTURE_TIMEOUT, CaptureMode},
    insert_context,
};
use crate::alerts::{build_sql, incidents::SYSTEM_USER_EMAIL};

pub(in crate::alerts::incidents) trait CaptureRuntime:
    Send + Sync + 'static
{
    fn capture(
        &self,
        org: &str,
        user: &str,
        source: &ContextSource,
    ) -> impl Future<Output = anyhow::Result<ResultSummary>> + Send;
}

pub(in crate::alerts::incidents) struct Live;

impl CaptureRuntime for Live {
    async fn capture(
        &self,
        org: &str,
        user: &str,
        source: &ContextSource,
    ) -> anyhow::Result<ResultSummary> {
        capture::capture(org, user, source, CaptureMode::Alert).await
    }
}

enum AlertQuery {
    Sql(String),
    Promql(String),
}

pub(in crate::alerts::incidents) fn spawn(
    incident: &Model,
    alert: &Alert,
    fired_at: i64,
    runtime: impl CaptureRuntime,
) -> Option<JoinHandle<()>> {
    if !incidents_v2_enabled() || incident.archived_at.is_some() {
        return None;
    }
    let (org, id) = (incident.org_id.clone(), incident.id.clone());
    let alert = alert.clone();
    Some(tokio::spawn(async move {
        let result = tokio::time::timeout(
            CAPTURE_TIMEOUT,
            capture_and_store(&org, &id, &alert, fired_at, &runtime),
        )
        .await
        .map_err(anyhow::Error::from)
        .flatten();
        if let Err(error) = result {
            log::warn!("[incidents] Alert capture for {org}/{id} failed: {error:#}");
        }
    }))
}

async fn capture_and_store(
    org: &str,
    id: &str,
    alert: &Alert,
    fired_at: i64,
    runtime: &impl CaptureRuntime,
) -> anyhow::Result<()> {
    let Some(source) = context_source(alert, fired_at).await? else {
        return Ok(());
    };
    if incident_contexts::has_alert_capture(get_orm_client_rw().await, org, id).await? {
        return Ok(());
    }
    let owner = alert
        .owner
        .as_deref()
        .filter(|owner| !owner.trim().is_empty());
    let summary = runtime
        .capture(org, owner.unwrap_or(SYSTEM_USER_EMAIL), &source)
        .await?;
    // Keep only counts (D94), so no row values outlive a later tightening of the viewer's read
    // policy.
    let counts = ResultSummary {
        rows: summary.rows,
        buckets: summary.buckets,
        message: summary.message,
        ..Default::default()
    };
    store(org, id, owner.unwrap_or("system"), &source, &counts).await
}

async fn store(
    org: &str,
    id: &str,
    author: &str,
    source: &ContextSource,
    summary: &ResultSummary,
) -> anyhow::Result<()> {
    let db = get_orm_client_rw().await;
    let txn = db.begin().await?;
    let incident = alert_incidents::get_locked(&txn, org, id)
        .await?
        .ok_or_else(|| anyhow::anyhow!("incident no longer exists"))?;
    alert_incidents::ArchivedIncident::check(&incident)?;
    if incident_contexts::has_alert_capture(&txn, org, id).await? {
        txn.rollback().await?;
        return Ok(());
    }
    let attachment = Attachment {
        source,
        role: incident_contexts::ALERT_ROLE,
        author,
        note: None,
        key: None,
        summary: Some(summary),
        now: now_micros(),
    };
    insert_context(&txn, &incident, attachment).await?;
    txn.commit().await?;
    Ok(())
}

async fn context_source(alert: &Alert, fired_at: i64) -> anyhow::Result<Option<ContextSource>> {
    let (kind, signal) = match alert.stream_type {
        StreamType::Logs => (ContextKind::Logs, SignalClass::Logs),
        StreamType::Metrics => (ContextKind::Metrics, SignalClass::Metrics),
        StreamType::Traces => (ContextKind::Traces, SignalClass::Traces),
        _ => return Ok(None),
    };
    let (sql, promql, function) = match alert_query(alert).await? {
        Some(AlertQuery::Sql(sql)) => (Some(sql), None, alert.query_condition.vrl_function.clone()),
        Some(AlertQuery::Promql(promql)) => (None, Some(promql), None),
        None => return Ok(None),
    };
    let period = alert
        .trigger_condition
        .period
        .saturating_mul(MICROS_PER_MINUTE);
    let start = fired_at.saturating_sub(period);
    anyhow::ensure!(
        start >= 0 && start < fired_at,
        "invalid alert evaluation window"
    );
    let target = ContextTarget {
        signal,
        streams: (!alert.stream_name.is_empty())
            .then(|| alert.stream_name.clone())
            .into_iter()
            .collect(),
        stream_type: Some(alert.stream_type),
        sql,
        promql,
        filter: None,
        function,
        start_us: start,
        end_us: fired_at,
        fingerprint: None,
    };
    let alert_id = alert.id.map(|id| id.to_string());
    let route = alert_id
        .as_ref()
        .map_or_else(|| "/alerts".to_owned(), |id| format!("/alerts/detail/{id}"));
    Ok(Some(ContextSource {
        kind,
        title: alert.name.clone(),
        target,
        origin: ContextOrigin {
            route,
            alert_id,
            ..Default::default()
        },
    }))
}

async fn alert_query(alert: &Alert) -> anyhow::Result<Option<AlertQuery>> {
    let query = &alert.query_condition;
    let nonempty = |text: &Option<String>| {
        text.as_ref()
            .filter(|text| !text.trim().is_empty())
            .cloned()
    };
    Ok(match query.query_type {
        QueryType::SQL => nonempty(&query.sql).map(AlertQuery::Sql),
        QueryType::PromQL => nonempty(&query.promql).map(AlertQuery::Promql),
        QueryType::Custom if !alert.is_real_time && !alert.stream_name.is_empty() => {
            let Some(conditions) = &query.conditions else {
                return Ok(None);
            };
            let sql = build_sql(
                &alert.org_id,
                &alert.stream_name,
                alert.stream_type,
                query,
                conditions,
            )
            .await?;
            Some(AlertQuery::Sql(sql))
        }
        QueryType::Custom | QueryType::Slo => None,
    })
}

#[cfg(test)]
mod tests {
    use svix_ksuid::{Ksuid, KsuidLike};

    use super::*;

    #[tokio::test]
    async fn gaps_b4_alert_capture_builds_context_from_first_firing() {
        let alert_id = Ksuid::new(None, None);
        let sql = "SELECT * FROM orders WHERE status >= 500";
        let promql = "rate(http_requests_total[1m])";
        let fired_at = 1_800_000_000_000_000;
        for (stream_type, query_type, kind, signal, stream, expected_sql, expected_promql) in [
            (
                StreamType::Logs,
                QueryType::SQL,
                ContextKind::Logs,
                SignalClass::Logs,
                "orders",
                Some(sql),
                None,
            ),
            (
                StreamType::Traces,
                QueryType::SQL,
                ContextKind::Traces,
                SignalClass::Traces,
                "orders",
                Some(sql),
                None,
            ),
            (
                StreamType::Metrics,
                QueryType::PromQL,
                ContextKind::Metrics,
                SignalClass::Metrics,
                "http_requests_total",
                None,
                Some(promql),
            ),
        ] {
            let mut alert = Alert::default();
            alert.id = Some(alert_id);
            alert.name = "Orders errors".to_owned();
            alert.stream_type = stream_type;
            alert.stream_name = stream.to_owned();
            alert.trigger_condition.period = 7;
            alert.trigger_condition.frequency = 30;
            alert.query_condition.query_type = query_type;
            alert.query_condition.sql = Some(sql.to_owned());
            alert.query_condition.promql = Some(promql.to_owned());
            let source = context_source(&alert, fired_at).await.unwrap().unwrap();
            assert_eq!(source.kind, kind);
            assert_eq!(source.title, alert.name);
            assert_eq!(source.target.signal, signal);
            assert_eq!(source.target.stream_type(), stream_type);
            assert_eq!(source.target.streams, [stream]);
            assert_eq!(source.target.sql.as_deref(), expected_sql);
            assert_eq!(source.target.promql.as_deref(), expected_promql);
            assert_eq!(source.target.start_us, fired_at - 7 * MICROS_PER_MINUTE);
            assert_eq!(source.target.end_us, fired_at);
            assert_eq!(source.origin.route, format!("/alerts/detail/{alert_id}"));
            assert_eq!(source.origin.alert_id, Some(alert_id.to_string()));
        }
    }

    #[tokio::test]
    async fn gaps_b4_alert_capture_skips_alerts_without_queries() {
        let mut alert = Alert::default();
        alert.name = "Composite".to_owned();
        assert!(
            context_source(&alert, MICROS_PER_MINUTE)
                .await
                .unwrap()
                .is_none()
        );
    }
}

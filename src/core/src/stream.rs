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

//! Temporary orchestration for deleting resources owned by other core services.

use std::{future::Future, io::Error};

use axum::{
    Json, http,
    response::{IntoResponse, Response},
};
use common::meta::http::{ERROR_HEADER, HttpResponse as MetaHttpResponse, error_header_value};
#[cfg(feature = "enterprise")]
use config::meta::audit::{ChangeAction, ObjectType};
use config::meta::{
    pipeline::PipelineDependencyItem,
    stream::{StreamParams, StreamType},
};

#[tracing::instrument(skip(cleanup_enrichment_table_resources))]
pub async fn delete_stream<E, EFut>(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    del_related_feature_resources: bool,
    cleanup_enrichment_table_resources: E,
) -> Result<Response, Error>
where
    E: FnOnce(String, String, StreamType) -> EFut,
    EFut: Future<Output = ()>,
{
    if stream_type == StreamType::EnrichmentTables
        && let Some(refusal) = enrichment_table_delete_refusal(org_id, stream_name).await
    {
        return Ok(refusal);
    }
    ::stream::delete_stream_with_cleanup(
        org_id,
        stream_name,
        stream_type,
        del_related_feature_resources,
        cleanup_related_resources,
        cleanup_enrichment_table_resources,
    )
    .await
}

async fn cleanup_related_resources(
    org_id: String,
    stream_name: String,
    stream_type: StreamType,
) -> Result<(), Response> {
    // Preflight and remove the complete alert set before touching pipelines.
    // `delete_many_for_cascade` holds the organization graph lock and checks
    // every target before deleting the first, so a referenced sibling leaves
    // the entire stream-level cleanup untouched.
    let alerts =
        db::alerts::alert::list_fully_decoded(&org_id, Some(stream_type), Some(&stream_name))
            .await
            .map_err(|error| alert_cleanup_error(error.into()))?;
    // Its setup moves it to the other attached streams, or removes it with the last one.
    let alert_ids = alerts
        .iter()
        .filter(|alert| !crate::alerts::alert::is_vulnerabilities_detection(alert))
        .filter_map(|alert| alert.id)
        .collect::<Vec<_>>();
    let client = infra::db::get_orm_client_rw().await;
    crate::alerts::alert::delete_many_for_cascade(client, &org_id, &alert_ids)
        .await
        .map_err(alert_cleanup_error)?;
    #[cfg(feature = "enterprise")]
    let reason = format!("deleted with stream {stream_type}/{stream_name}");
    #[cfg(feature = "enterprise")]
    for alert_id in &alert_ids {
        audit::record_change(audit::Change {
            reason: Some(reason.clone()),
            ..audit::Change::new(
                &org_id,
                ObjectType::Alert,
                &alert_id.to_string(),
                ChangeAction::Delete,
            )
        });
    }

    for pipeline in
        crate::pipeline::db::get_by_stream(&StreamParams::new(&org_id, &stream_name, stream_type))
            .await
    {
        if let Err(e) = crate::pipeline::db::delete(&pipeline.id).await {
            return Err((
                http::StatusCode::INTERNAL_SERVER_ERROR,
                [(
                    ERROR_HEADER,
                    error_header_value(&format!("failed to delete stream: {e}")),
                )],
                Json(MetaHttpResponse::error(
                    http::StatusCode::INTERNAL_SERVER_ERROR,
                    format!(
                        "Error: failed to delete the associated pipeline \"{}\": {e}",
                        pipeline.name
                    ),
                )),
            )
                .into_response());
        }
        #[cfg(feature = "enterprise")]
        audit::record_change(audit::Change {
            reason: Some(reason.clone()),
            ..audit::Change::new(
                &org_id,
                ObjectType::Pipeline,
                &pipeline.id,
                ChangeAction::Delete,
            )
        });
    }

    Ok(())
}

/// The 409 refusing a delete of an enrichment table that pipelines read, if any read it.
async fn enrichment_table_delete_refusal(org_id: &str, table_name: &str) -> Option<Response> {
    // As for functions: an unreadable pipeline list must not block a delete.
    let readers = crate::pipeline::db::enrichment_table_readers(org_id, table_name)
        .await
        .unwrap_or_default();
    let message = enrichment_table_in_use(table_name, &readers)?;
    Some(
        (
            http::StatusCode::CONFLICT,
            Json(MetaHttpResponse::error(http::StatusCode::CONFLICT, message)),
        )
            .into_response(),
    )
}

/// Why an enrichment table the given pipelines read cannot be deleted, if any read it. [pure]
fn enrichment_table_in_use(table_name: &str, readers: &[PipelineDependencyItem]) -> Option<String> {
    if readers.is_empty() {
        return None;
    }
    let pipelines = serde_json::to_string(readers).unwrap_or_else(|_| "[]".to_string());
    Some(format!(
        "Enrichment table '{table_name}' is read by {} pipeline(s). Please remove it from these pipelines first: {pipelines}",
        readers.len()
    ))
}

fn alert_cleanup_error(error: crate::alerts::alert::AlertError) -> Response {
    use crate::alerts::alert::AlertError;
    match error {
        AlertError::AlertReferencedByComposites { parents } => (
            http::StatusCode::CONFLICT,
            Json(serde_json::json!({
                "code": "child_referenced",
                "message": "one or more stream alerts are referenced by composite alerts",
                "references": [],
                "hidden_reference_count": parents.len(),
            })),
        )
            .into_response(),
        AlertError::CompositeGraphLockUnavailable(_) => (
            http::StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({
                "code": "composite_graph_lock_unavailable",
                "message": "composite graph lock is temporarily unavailable",
            })),
        )
            .into_response(),
        other => (
            http::StatusCode::INTERNAL_SERVER_ERROR,
            [(ERROR_HEADER, "failed to delete stream alerts")],
            Json(MetaHttpResponse::error(
                http::StatusCode::INTERNAL_SERVER_ERROR,
                format!("failed to delete stream alerts: {other}"),
            )),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_table_read_by_pipelines_is_refused_naming_them() {
        assert_eq!(enrichment_table_in_use("geo", &[]), None);
        let readers = [PipelineDependencyItem {
            id: "p1".to_string(),
            name: "enrich_logs".to_string(),
        }];
        let message = enrichment_table_in_use("geo", &readers).expect("refused");
        assert!(message.contains("'geo'"), "{message}");
        assert!(message.contains("1 pipeline(s)"), "{message}");
        assert!(message.contains("enrich_logs"), "{message}");
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_stream_delete_records_each_alert_it_takes_with_it() {
        static ONCE: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return;
        }
        ONCE.get_or_init(|| async {
            infra::db_init().await.expect("meta store");
            infra::table::migrate().await.expect("migrations");
        })
        .await;
        let org = format!("stream_cascade_{}", config::utils::time::now_micros());
        crate::alerts::alert::create_default_alerts_folder(&org)
            .await
            .unwrap();
        let mut alert = config::meta::alerts::alert::Alert::default();
        alert.name = "on_checkout".into();
        alert.stream_name = "checkout".into();
        let conn = infra::db::get_orm_client_rw().await;
        let mut builtin =
            o2_enterprise::enterprise::security::vuln::detection("checkout", "".into());
        builtin.template = None;
        db::alerts::alert::create(conn, &org, "default", builtin, false)
            .await
            .unwrap();
        let stored = db::alerts::alert::create(conn, &org, "default", alert, false)
            .await
            .unwrap();
        let id = stored.id.unwrap().to_string();

        let capture = audit::capture_changes();
        let deleted = (id.as_str(), "deleted with stream logs/checkout");
        for (stream, want) in [("other", vec![]), ("checkout", vec![deleted])] {
            let cleaned = cleanup_related_resources(org.clone(), stream.into(), StreamType::Logs);
            assert!(cleaned.await.is_ok(), "{stream}");
            let rows: Vec<_> = capture.take().into_iter().map(|row| row.v2).collect();
            let got: Vec<_> = rows
                .iter()
                .filter(|row| row.action == Some(ChangeAction::Delete))
                .filter_map(|row| Some((row.object_id.as_deref()?, row.reason.as_deref()?)))
                .collect();
            assert_eq!(got, want, "{stream}");
        }
    }
}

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

#[cfg(feature = "enterprise")]
mod audit_reporting;
#[cfg(feature = "cloud")]
pub mod cloud_events;
#[cfg(feature = "enterprise")]
mod eval_stream_settings;
#[cfg(feature = "enterprise")]
pub mod evaluator_schema;
mod ingestion;
#[cfg(feature = "enterprise")]
pub mod llm_experiment_schema;
#[cfg(feature = "enterprise")]
pub mod llm_scores_schema;
#[cfg(feature = "enterprise")]
pub mod llm_scores_writer;
pub(crate) mod persistence;
pub mod redaction_schema;
pub mod search;
pub mod triggers_schema;
mod usage_schema;

#[cfg(feature = "cloud")]
pub use ingestion::ingest_data_retention_usages;
pub use usage_reporting::redaction_evidence;

/// Write records into an internal stream through the same path self-reporting
/// uses: directly on an ingester, over gRPC to one otherwise. Returns once the
/// ingester has accepted the batch. Used by server-side chat persistence.
pub async fn ingest_internal_logs(
    values: Vec<config::utils::json::Value>,
    stream: config::meta::stream::StreamParams,
) -> anyhow::Result<()> {
    ingestion::ingest_reporting_data(values, stream).await
}

#[cfg(feature = "enterprise")]
pub struct CoreAuditPublisher;

#[cfg(feature = "enterprise")]
#[async_trait::async_trait]
impl audit::AuditPublisher for CoreAuditPublisher {
    async fn publish(
        &self,
        request: proto::cluster_rpc::IngestionRequest,
        pending: audit::Pending,
    ) -> Result<proto::cluster_rpc::IngestionResponse, anyhow::Error> {
        audit_reporting::publish(request, pending).await
    }

    async fn wait_for_pending(&self) {
        audit_reporting::wait_for_remote_posts().await;
    }
}

#[cfg(feature = "enterprise")]
pub struct CoreAuditGeoEnricher;

#[cfg(feature = "enterprise")]
#[async_trait::async_trait]
impl o2_enterprise::enterprise::common::auditor::AuditRowEnricher for CoreAuditGeoEnricher {
    async fn enrich(&self, rows: &mut [config::utils::json::Value]) {
        audit_reporting::add_geo_info(rows).await;
    }
}

#[cfg(all(test, feature = "cloud"))]
mod tests {
    use o2_enterprise::enterprise::metering::billing_exempt::BILLING_EXEMPT_STREAMS;

    use crate::{
        db_monitoring::rollup::O2_DB_STATS_STREAM,
        service_identity::signals::aggregator::VERDICTS,
        traces::service_graph::v4::{
            PROCESSED_TIMESTAMP_STREAM,
            writer::{
                M_AGENT_INSTANCES, M_CLIENT_SECONDS, M_REQUEST_FAILED_TOTAL, M_REQUEST_TOTAL,
                M_SERVER_FAILED_TOTAL, M_SERVER_SECONDS, M_UNRESOLVED_TOTAL,
            },
        },
    };

    #[test]
    fn billing_exempt_streams_cover_o2_writer_streams() {
        let histograms = [M_CLIENT_SECONDS, M_SERVER_SECONDS]
            .into_iter()
            .flat_map(|metric| ["bucket", "sum", "count"].map(|part| format!("{metric}_{part}")));
        let streams = [
            M_REQUEST_TOTAL,
            M_REQUEST_FAILED_TOTAL,
            M_SERVER_FAILED_TOTAL,
            M_UNRESOLVED_TOTAL,
            M_AGENT_INSTANCES,
            PROCESSED_TIMESTAMP_STREAM,
            O2_DB_STATS_STREAM,
            VERDICTS,
        ]
        .map(str::to_string)
        .into_iter()
        .chain(histograms);
        for stream in streams {
            assert!(
                BILLING_EXEMPT_STREAMS.contains(&stream.as_str()),
                "{stream}"
            );
        }
    }
}

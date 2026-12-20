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

//! The server's side of the incident membership check: agent credentials, AI quota, service graph,
//! semantic groups.

use config::meta::{correlation::FieldAlias, promql::value::InstantValue};
use o2_enterprise::enterprise::{
    ai::client::AiCaller,
    alerts::{
        incident_map::nodes::TypedEdge,
        incident_membership::{MembershipProvider, evidence::GraphEdge},
    },
};
use promql_service::search::CallerKind;

use crate::traces::service_graph::v4::read::{
    Fetched, count, edge_kinds_from, edge_pairs_from, instant, instant_fetched, q_edge_failures,
    q_edge_kinds, q_edge_pairs, scalar_sum,
};

const GRAPH_RANGE_SECS: i64 = 86_400;

/// Registered once at startup with `incident_membership::set_provider`.
pub struct ServerProvider;

#[async_trait::async_trait]
impl MembershipProvider for ServerProvider {
    async fn agent_auth(&self, org_id: &str) -> anyhow::Result<AiCaller> {
        let (email, token) = crate::organization::get_sre_agent_credentials(org_id).await?;
        let auth = crate::auth::build_basic_auth_header(&email, &token);
        Ok(AiCaller::system(org_id, email, auth))
    }

    #[cfg(feature = "cloud")]
    async fn ai_quota(&self, org_id: &str) -> Result<(), String> {
        let usage = crate::trial_quota::AiUsageContext {
            user_email: super::incidents::SYSTEM_USER_EMAIL.to_string(),
            ..Default::default()
        };
        let feature = crate::trial_quota::TrialQuotaFeature::IncidentReAnalysis;
        crate::trial_quota::authorize_ai_usage(org_id, feature, &usage)
            .await
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    #[cfg(not(feature = "cloud"))]
    async fn ai_quota(&self, _org_id: &str) -> Result<(), String> {
        Ok(())
    }

    async fn graph_edges(&self, org_id: &str, at: i64) -> anyhow::Result<Vec<GraphEdge>> {
        Ok(
            graph_edges_fetched(org_id, (at, CallerKind::Interactive), 0, false)
                .await?
                .value,
        )
    }

    async fn edge_failures(
        &self,
        org_id: &str,
        edge: &GraphEdge,
        since: i64,
        until: i64,
    ) -> anyhow::Result<f64> {
        let range_secs = ((until - since) / 1_000_000).max(60);
        let scope = [
            edge.env.as_str(),
            edge.stream.as_str(),
            edge.client.as_str(),
            edge.server.as_str(),
        ];
        let query = q_edge_failures(scope, range_secs).map_err(anyhow::Error::msg)?;
        let rows = instant(org_id, &query, until).await?;
        Ok(count(scalar_sum(&rows)))
    }

    async fn semantic_groups(&self, org_id: &str) -> Vec<FieldAlias> {
        crate::db::system_settings::get_semantic_field_groups(org_id).await
    }
}

/// The edges that carried calls in the last 24 hours, with the engine's warnings; a
/// `timeout_secs` of 0 is the engine's default. `v4_only` is as in [q_edge_pairs].
pub async fn graph_edges_fetched(
    org_id: &str,
    (at, kind): (i64, CallerKind),
    timeout_secs: i64,
    v4_only: bool,
) -> anyhow::Result<Fetched<Vec<GraphEdge>>> {
    let query = q_edge_pairs(GRAPH_RANGE_SECS, v4_only);
    let rows = instant_fetched(org_id, &query, (at, kind), timeout_secs).await?;
    let value = edge_pairs_from(&rows.value)
        .into_iter()
        .map(|[env, stream, client, server]| GraphEdge {
            env,
            stream,
            client,
            server,
        })
        .collect();
    Ok(Fetched {
        value,
        warnings: rows.warnings,
    })
}

/// The linker's read of [graph_edges_fetched]: v4 series only, each with its end types.
pub async fn typed_edges_fetched(
    org_id: &str,
    (at, kind): (i64, CallerKind),
    timeout_secs: i64,
) -> anyhow::Result<Fetched<Vec<TypedEdge>>> {
    let query = q_edge_kinds(GRAPH_RANGE_SECS);
    let rows = instant_fetched(org_id, &query, (at, kind), timeout_secs).await?;
    Ok(Fetched {
        value: typed_edges_of(&rows.value),
        warnings: rows.warnings,
    })
}

fn typed_edges_of(rows: &[InstantValue]) -> Vec<TypedEdge> {
    edge_kinds_from(rows)
        .into_iter()
        .map(
            |[env, stream, client, client_type, server, connection_type]| TypedEdge {
                edge: GraphEdge {
                    env,
                    stream,
                    client,
                    server,
                },
                client_type,
                connection_type,
            },
        )
        .collect()
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use config::meta::promql::value::{Label, Sample};

    use super::*;

    fn row(client: &str, connection_type: &str, value: f64) -> InstantValue {
        let labels = [
            ("agent_env", "prod"),
            ("trace_stream", "traces"),
            ("client", client),
            ("client_type", "queue"),
            ("server", "orders"),
            ("connection_type", connection_type),
        ];
        InstantValue {
            labels: labels
                .iter()
                .map(|(k, v)| Arc::new(Label::new(*k, *v)))
                .collect(),
            sample: Sample {
                timestamp: 0,
                value,
            },
        }
    }

    #[test]
    fn typed_rows_keep_their_types_and_the_membership_rows_are_unchanged() {
        let rows = [
            row("checkout", "database", 3.0),
            row("checkout", "", 2.0),
            row("billing", "database", 1.0),
            row("idle", "database", 0.0),
        ];
        let typed = typed_edges_of(&rows);
        assert_eq!(typed.len(), 3);
        assert_eq!(typed[0].client_type, "queue");
        assert_eq!(typed[0].connection_type, "database");
        let clients: Vec<&str> = typed.iter().map(|t| t.edge.client.as_str()).collect();
        assert_eq!(clients, ["checkout", "checkout", "billing"]);
        let edge = &typed[0].edge;
        let want = ("prod", "traces", "orders");
        assert_eq!(
            (
                edge.env.as_str(),
                edge.stream.as_str(),
                edge.server.as_str()
            ),
            want
        );
        let four = edge_pairs_from(&rows);
        assert_eq!(four.len(), 3);
        assert_eq!(
            four[0],
            ["prod", "traces", "checkout", "orders"].map(str::to_string)
        );
    }
}

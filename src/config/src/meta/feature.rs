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

use serde::Serialize;
use strum::{EnumIter, EnumString, IntoEnumIterator, IntoStaticStr};

use super::stream::StreamType;

/// Product features as tags; the snake_case name is the gate-definition and license key.
#[derive(
    Clone,
    Copy,
    Debug,
    PartialEq,
    Eq,
    Hash,
    EnumString,
    IntoStaticStr,
    Serialize,
    EnumIter,
    utoipa::ToSchema,
)]
#[strum(serialize_all = "snake_case")]
#[serde(rename_all = "snake_case")]
#[repr(u64)]
pub enum Feature {
    AiObservability,
    AiAssistant,
    Oncall,
    Incidents,
    Logs,
    Metrics,
    Traces,
    Rum,
    ProductAnalytics,
    Synthetics,
    DbMonitoring,
    Correlation,
    Dashboards,
    Reports,
    Alerts,
    Pipelines,
    AiToolsets,
    Mcp,
    Ratelimit,
    AnomalyDetection,
    ContinuousProfiling,
    KubernetesMonitoring,
    HostMonitoring,
    Sso,
    Rbac,
    AuditTrail,
    QueryManagement,
    SuperCluster,
    Byob,
    Security,
    Autoresolve,
    AiFactory,
    SecretStore,
    TelemetryAdvisor,
}

impl Feature {
    /// Key of this feature in the entitlement set.
    #[inline]
    pub const fn index(self) -> u64 {
        self as u64
    }

    pub fn all() -> impl Iterator<Item = Feature> {
        <Self as IntoEnumIterator>::iter()
    }

    /// The signal feature reading a stream of `stream_type` needs; enrichment tables need none.
    pub const fn of_stream_type(stream_type: StreamType) -> Option<Feature> {
        // Types no signal owns hold log-derived data, so reading them needs Logs.
        match stream_type {
            StreamType::Metrics => Some(Feature::Metrics),
            StreamType::Traces => Some(Feature::Traces),
            StreamType::Profiles => Some(Feature::ContinuousProfiling),
            StreamType::EnrichmentTables => None,
            StreamType::Logs
            | StreamType::ServiceGraph
            | StreamType::Filelist
            | StreamType::Metadata
            | StreamType::Index => Some(Feature::Logs),
        }
    }

    /// Product name; `infra` has no access to the definition, so a parity test pins these to it.
    pub const fn display_name(self) -> &'static str {
        match self {
            Feature::AiObservability => "AI Observability",
            Feature::AiAssistant => "AI Assistant",
            Feature::Oncall => "On-Call",
            Feature::Incidents => "Incidents",
            Feature::Logs => "Logs",
            Feature::Metrics => "Metrics",
            Feature::Traces => "Traces",
            Feature::Rum => "Real User Monitoring",
            Feature::ProductAnalytics => "Product Analytics",
            Feature::Synthetics => "Synthetics",
            Feature::DbMonitoring => "Database Monitoring",
            Feature::Correlation => "Correlation",
            Feature::Dashboards => "Dashboards",
            Feature::Reports => "Reports",
            Feature::Alerts => "Alerts",
            Feature::Pipelines => "Pipelines",
            Feature::AiToolsets => "Autobot Integrations",
            Feature::Mcp => "MCP Server",
            Feature::Ratelimit => "Rate Limiting",
            Feature::AnomalyDetection => "Anomaly Detection",
            Feature::ContinuousProfiling => "Continuous Profiling",
            Feature::KubernetesMonitoring => "Kubernetes Monitoring",
            Feature::HostMonitoring => "Host Monitoring",
            Feature::Sso => "Single Sign-On",
            Feature::Rbac => "Role-Based Access Control",
            Feature::AuditTrail => "Audit Trail",
            Feature::QueryManagement => "Query Management",
            Feature::SuperCluster => "Super Cluster",
            Feature::Byob => "Bring Your Own Bucket",
            Feature::Security => "Security (SIEM)",
            Feature::Autoresolve => "AutoResolve",
            Feature::AiFactory => "AI Factory",
            Feature::SecretStore => "Secret Store",
            Feature::TelemetryAdvisor => "Telemetry Advisor",
        }
    }
}

#[derive(Clone, Copy, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum FeatureState {
    Enabled,
    Locked,
    Hidden,
}

#[cfg(test)]
mod tests {
    use std::{collections::HashSet, str::FromStr};

    use super::*;

    #[test]
    fn each_stream_type_needs_its_signal_and_enrichment_tables_none() {
        for (stream_type, expected) in [
            (StreamType::Logs, Some(Feature::Logs)),
            (StreamType::Metrics, Some(Feature::Metrics)),
            (StreamType::Traces, Some(Feature::Traces)),
            (StreamType::Profiles, Some(Feature::ContinuousProfiling)),
            (StreamType::EnrichmentTables, None),
            (StreamType::ServiceGraph, Some(Feature::Logs)),
            (StreamType::Metadata, Some(Feature::Logs)),
            (StreamType::Index, Some(Feature::Logs)),
            (StreamType::Filelist, Some(Feature::Logs)),
        ] {
            assert_eq!(
                Feature::of_stream_type(stream_type),
                expected,
                "{stream_type:?}"
            );
        }
    }

    #[test]
    fn keys_round_trip() {
        for (key, f) in [
            ("ai_assistant", Feature::AiAssistant),
            ("oncall", Feature::Oncall),
            ("product_analytics", Feature::ProductAnalytics),
            ("correlation", Feature::Correlation),
            ("rbac", Feature::Rbac),
            ("byob", Feature::Byob),
            ("security", Feature::Security),
            ("ai_factory", Feature::AiFactory),
            ("secret_store", Feature::SecretStore),
            ("telemetry_advisor", Feature::TelemetryAdvisor),
        ] {
            assert_eq!(Feature::from_str(key).unwrap(), f);
            assert_eq!(<&str>::from(f), key);
        }
        assert!(Feature::from_str("ai").is_err());
        assert!(Feature::from_str("all").is_err());
        assert!(Feature::from_str("rum_source_maps").is_err());
        assert!(Feature::from_str("downtimes").is_err());
        assert!(Feature::from_str("workflows").is_err());
    }

    #[test]
    fn indices_are_unique() {
        let indices: HashSet<u64> = Feature::all().map(Feature::index).collect();
        assert_eq!(indices.len(), Feature::all().count());
        assert_eq!(Feature::all().count(), 34);
        assert_eq!(Feature::SecretStore.index(), 32);
    }
}

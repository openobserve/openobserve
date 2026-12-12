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

#![allow(clippy::large_unopt_stack_frames)]

use config::{get_config, meta::stream::StreamType};
#[cfg(feature = "enterprise")]
use o2_ratelimit::dataresource::default_rules::OpenapiInfo;
use openobserve_api_ingest::request::{clusters, logs, metrics, rum};
use openobserve_api_management::request::{
    gen_ai, kv, rum_analytics, service_accounts, service_identity, service_streams,
    service_versions, short_url, status, stream, synthetics,
};
use openobserve_api_pipelines::request::{enrichment_table, functions, pipeline, pipelines};
use openobserve_api_search::search::patterns;
use openobserve_mcp::tools::{McpExtension, ToolClass};
use utoipa::{
    Modify, OpenApi,
    openapi::security::{Http, HttpAuthScheme, SecurityScheme},
};

use crate::{
    common::meta,
    handler::http::request::{mcp, ratelimit},
};

// The assistant never changes these from chat (IAM, billing, org-wide access, its own policy).
const MCP_OPT_OUT_TAGS: [&str; 12] = [
    "Roles",
    "Groups",
    "Users",
    "ServiceAccounts",
    "Billings",
    "Marketing",
    "AWS Marketplace",
    "Azure Marketplace",
    "Organizations",
    "AI",
    "Domain Management",
    "GenAI Settings",
];
const MCP_OPT_OUT_SEGMENTS: [&str; 4] = ["billings", "billing_group", "quota", "retention"];
const MCP_OPT_OUT_CATEGORIES: [&str; 2] = ["authorization", "users"];

// Each part builds in its own small frame: the derive of the whole spec needed megabytes of stack.
const API_DOC_PARTS: &[fn() -> utoipa::openapi::OpenApi] = &[
    part::<ApiDocInfo>,
    part::<CoreSchemas>,
    part::<AlertSchemas>,
    part::<FolderOrgSchemas>,
    part::<ServiceFleetSchemas>,
    part::<CorePaths>,
    part::<SearchDashboardPaths>,
    part::<AlertPaths>,
    part::<PipelineAuthzPaths>,
    part::<SecretIdentityPaths>,
    part::<SloFleetPaths>,
    part::<SlackSyntheticsRumPaths>,
    part::<BulkSettingsPaths>,
    part::<StatusPagePaths>,
];
#[cfg(feature = "enterprise")]
const ENTERPRISE_DOC_PARTS: &[fn() -> utoipa::openapi::OpenApi] = &[
    part::<EnterpriseExperimentApiDoc>,
    part::<EnterpriseSecurityPaths>,
    part::<EnterpriseLlmEvalPaths>,
    part::<EnterpriseOpsPaths>,
    part::<EnterpriseAiPaths>,
    part::<EnterpriseDatasetPaths>,
    part::<EnterpriseOnCallPaths>,
    part::<EnterpriseAutoPaths>,
];

pub struct ApiDoc;

impl OpenApi for ApiDoc {
    fn openapi() -> utoipa::openapi::OpenApi {
        let mut openapi = assemble(API_DOC_PARTS);
        SecurityAddon.modify(&mut openapi);
        openapi
    }
}

#[derive(OpenApi)]
#[openapi(
    tags(
        (name = "Meta", description = "Meta details about the OpenObserve state itself. e.g. healthz"),
        (name = "Auth", description = "User login authentication"),
        (name = "Logs", description = "Logs data ingestion operations"),
        (name = "Dashboards", description = "Dashboard operations"),
        (name = "Search", description = "Search/Query operations"),
        (name = "Saved Views", description = "Collection of saved search views for easy retrieval"),
        (name = "Query History", description = "The caller's own query history"),
        (name = "Alerts", description = "Alerts retrieval & management operations"),
        (name = "Incidents", description = "Alert incident correlation & management operations"),
        (name = "AI", description = "AI agent chat analysis and SRE agent operations (enterprise)"),
        (name = "Functions", description = "Functions retrieval & management operations"),
        (name = "Organizations", description = "Organizations retrieval & management operations"),
        (name = "Streams", description = "Stream retrieval & management operations"),
        (name = "Users", description = "Users retrieval & management operations"),
        (name = "KV", description = "Key Value retrieval & management operations"),
        (name = "Product Analytics", description = "RUM Product Analytics named events and saved funnels"),
        (name = "Metrics", description = "Metrics data ingestion operations"),
        (name = "Traces", description = "Traces data ingestion operations"),
        (name = "Service Versions", description = "Service identity, versions, deploys and verdicts"),
        (name = "Profiles", description = "Profiles query and discovery operations"),
        (name = "Clusters", description = "Super cluster operations"),
        (name = "Short Url", description = "Short Url Service"),
        (name = "Ratelimit", description = "Ratelimit operations"),
        (name = "Patterns", description = "Log pattern extraction operations (enterprise)"),
        (name = "Service Streams", description = "Multi-signal correlation across logs, traces, and metrics (enterprise)"),
        (name = "Synthetics", description = "Synthetic monitoring — uptime and browser checks (enterprise)"),
        (name = "Slack", description = "Slack app install, workspace connections and settings (enterprise)"),
        (name = "Downtimes", description = "Scheduled windows that keep evaluating alerts, anomaly detections, synthetics checks and SLOs but notify nobody (enterprise)"),
        (name = "Fleet", description = "Fleet Manager: OpAMP collector inventory (enterprise)"),
        (name = "Announcements", description = "Operator-authored announcement banners shown across organizations (enterprise)"),
        (name = "Alert Calibration", description = "Per-org alert calibration settings and on-demand runs (enterprise)"),
        (name = "Anomaly Detection", description = "Anomaly detection configs, model training and detection history (enterprise)"),
        (name = "Workflows", description = "Workflow authoring, drafts, runs and run history (enterprise)"),
        (name = "Security", description = "Security sources, OCSF packs, detections, cases and investigation (enterprise)"),
        (name = "AWS Marketplace", description = "AWS Marketplace subscription linking (cloud)"),
        (name = "AnnotationQueues", description = "Annotation queues for human review of LLM traces (enterprise)"),
        (name = "Annotations", description = "Annotations on traces and spans (enterprise)"),
        (name = "Azure Marketplace", description = "Azure Marketplace subscription linking (cloud)"),
        (name = "Billings", description = "Subscriptions, invoices and billing groups (cloud)"),
        (name = "Datasets", description = "LLM evaluation datasets (enterprise)"),
        (name = "Discovery", description = "Discovery of LLM evaluation entities (enterprise)"),
        (name = "Domain Management", description = "Allowed email domains for sign-in (enterprise)"),
        (name = "EvalJobs", description = "Online evaluation jobs (enterprise)"),
        (name = "Experiments", description = "LLM evaluation experiments (enterprise)"),
        (name = "GenAI Settings", description = "GenAI agent mapping, the agent list and AI data health"),
        (name = "Groups", description = "User group management"),
        (name = "LLM", description = "LLM model pricing definitions"),
        (name = "License", description = "License management (enterprise)"),
        (name = "MCP", description = "Model Context Protocol server"),
        (name = "OnCall", description = "On-call teams, schedules, routing and pages (enterprise)"),
        (name = "Pipelines", description = "Pipeline management"),
        (name = "Providers", description = "LLM provider configuration (enterprise)"),
        (name = "Public Dashboards", description = "Public links to dashboards"),
        (name = "RePattern", description = "Regular expression patterns for sensitive data redaction (enterprise)"),
        (name = "Reports", description = "Report management"),
        (name = "Resources", description = "Resources available for role permissions"),
        (name = "Roles", description = "Role management"),
        (name = "Sample Data", description = "Sample data state for the onboarding tour"),
        (name = "ScoreConfigs", description = "Score configurations for LLM evaluation (enterprise)"),
        (name = "Scorers", description = "LLM evaluation scorers (enterprise)"),
        (name = "ServiceAccounts", description = "Service account management"),
        (name = "Sourcemaps", description = "Source map upload and stack trace translation"),
        (name = "Starter Packs", description = "Catalog of installable Starter Packs (enterprise)"),
        (name = "Status Pages", description = "Public status pages, notices and custom domains"),
        (name = "Templates", description = "Alert notification templates"),
        (name = "SLOs", description = "Service level objectives and their alert previews"),
        (name = "Folders", description = "Folders that group dashboards, alerts and other resources"),
        (name = "GenAI Settings", description = "Gen-AI agent registry and agent mapping settings"),
        (name = "Ingestion", description = "Ingestion diagnostics such as recently rejected records"),
        (name = "Search Jobs", description = "Asynchronous search jobs and their results"),
        (name = "Rum", description = "Real user monitoring data ingestion"),
        (name = "Playground", description = "LLM playground runs, scores and shared snapshots (enterprise)"),
        (name = "Prompts", description = "Versioned LLM prompts and their labels (enterprise)"),
        (name = "RemoteTasks", description = "Remote tasks, their drafts, secrets and signing keys (enterprise)"),
    ),
    info(
        description = "OpenObserve API documents [https://openobserve.ai/docs/](https://openobserve.ai/docs/)",
        contact(name = "OpenObserve", email = "hello@zinclabs.io", url = "https://openobserve.ai/"),
    ),
)]
struct ApiDocInfo;

#[derive(OpenApi)]
#[openapi(components(schemas(
    meta::http::HttpResponse,
    StreamType,
    meta::stream::Stream,
    meta::stream::StreamDeleteFields,
    meta::stream::StreamCreate,
    meta::stream::ListStream,
    config::meta::stream::StreamField,
    config::meta::stream::StreamSettings,
    config::meta::stream::StreamPartition,
    config::meta::stream::StreamPartitionType,
    config::meta::stream::StreamStats,
    config::meta::stream::UpdateStreamSettings,
    config::meta::stream::SecuritySourceSetting,
    config::meta::gen_ai::GenAiAgentMappingConfig,
    config::meta::gen_ai::HarnessStripRequest,
    config::meta::gen_ai::HarnessStripResponse,
    config::meta::gen_ai::HarnessStripped,
    gen_ai::GenAiAgentListItem,
    gen_ai::GenAiAgentListResponse,
    openobserve_core::sample_data::SampleDataStatus,
    openobserve_core::sample_data::SampleDataState,
    openobserve_core::sample_data::PutSampleDataRequest,
    openobserve_api_management::request::gen_ai_health::DataHealthResponse,
    openobserve_api_management::request::gen_ai_health::HealthCheck,
    openobserve_api_management::request::gen_ai_health::ModelUsage,
    openobserve_api_management::request::gen_ai_health::CheckId,
    openobserve_api_management::request::gen_ai_health::CheckStatus,
    openobserve_api_management::request::model_pricing::UnpricedModelsResponse,
    openobserve_api_management::request::model_pricing::UnpricedModel,
    openobserve_api_management::request::model_pricing::UnpricedModelMatch,
    openobserve_api_management::request::gen_ai_health::UnpricedModelRow,
    config::meta::model_pricing::CostStatus,
    config::meta::model_pricing::PricingSource,
    config::meta::model_pricing::PricingTierDefinition,
    config::meta::dashboards::Dashboard,
    config::meta::dashboards::v1::AxisItem,
    config::meta::dashboards::v1::Dashboard,
    config::meta::dashboards::v1::AggregationFunc,
    config::meta::dashboards::v1::Layout,
    config::meta::dashboards::v1::Panel,
    config::meta::dashboards::v1::PanelConfig,
    config::meta::dashboards::v1::PanelFields,
    config::meta::dashboards::v1::PanelFilter,
    config::meta::dashboards::v1::Variables,
    config::meta::dashboards::v1::QueryData,
    config::meta::dashboards::v1::CustomFieldsOption,
    config::meta::dashboards::v1::VariableList,
    config::meta::alerts::alert::Alert,
    config::meta::alerts::Aggregation,
    config::meta::alerts::AggFunction,
    config::meta::alerts::Condition,
    config::meta::alerts::CompareHistoricData,
    config::meta::alerts::FrequencyType,
    config::meta::alerts::Operator,
    config::meta::alerts::QueryType,
    config::meta::alerts::QueryCondition,
    config::meta::alerts::TriggerCondition,
    config::meta::destinations::HTTPType,
    config::meta::timed_annotations::TimedAnnotation,
    config::meta::timed_annotations::TimedAnnotationReq,
    config::meta::timed_annotations::TimedAnnotationDelete,
    config::meta::timed_annotations::TimedAnnotationUpdate,
)))]
struct CoreSchemas;

#[derive(OpenApi)]
#[openapi(components(schemas(
    // Enrichment Tables
    config::meta::enrichment_table::EnrichmentTableStatus,
    config::meta::enrichment_table::EnrichmentTableUrlJob,
    enrichment_table::EnrichmentTableUrlRequest,
    // Dashboards
    openobserve_api_management::models::dashboards::DashboardRequestBody,
    openobserve_api_management::models::dashboards::DashboardResponseBody,
    openobserve_api_management::models::dashboards::ListDashboardsResponseBody,
    openobserve_api_management::models::dashboards::ListDashboardsResponseBodyItem,
    openobserve_api_management::models::dashboards::MoveDashboardRequestBody,
    openobserve_api_management::models::dashboards::MoveDashboardsRequestBody,
    // Destinations
    openobserve_api_management::models::destinations::Destination,
    openobserve_api_management::models::destinations::DestinationType,
    openobserve_api_management::models::destinations::Template,
    openobserve_api_management::models::destinations::DestinationUseResponse,
    openobserve_api_management::models::destinations::DestinationConsumerKind,
    openobserve_api_management::models::destinations::SlackAppFields,
    config::meta::destinations::SlackAppTarget,
    config::meta::destinations::MentionRule,
    config::meta::destinations::AutoInvestigate,
    // Alerts
    openobserve_api_management::models::alerts::requests::CreateAlertRequestBody,
    openobserve_api_management::models::alerts::requests::UpdateAlertRequestBody,
    openobserve_api_management::models::alerts::requests::MoveAlertsRequestBody,
    openobserve_api_management::models::alerts::responses::GetAlertResponseBody,
    openobserve_api_management::models::alerts::responses::ListAlertsResponseBody,
    openobserve_api_management::models::alerts::responses::ListAlertsResponseBodyItem,
    openobserve_api_management::request::alerts::AlertTagCount,
    openobserve_api_management::models::alerts::responses::EnableAlertResponseBody,
    config::meta::alerts::ack::AckRequest,
    config::meta::alerts::auto_investigate::DecisionsResponse,
    config::meta::alerts::auto_investigate::DecisionRow,
    config::meta::alerts::auto_investigate::ReasonCode,
    config::meta::alerts::auto_investigate::MarkLookup,
    config::meta::alerts::auto_investigate::BudgetCheck,
    config::meta::alerts::level::AlertLevel,
    config::meta::alerts::ack::AckResponse,
    config::meta::alerts::ack::ProblemAckRequest,
    config::meta::alerts::ack::UnackRequest,
    config::meta::alerts::ack::UnackResponse,
    config::meta::alerts::ack::AckListResponse,
    config::meta::alerts::ack::AckView,
    config::meta::alerts::ack::AckSource,
    config::meta::alerts::ack::AckConflict,
    config::meta::alerts::ack::ActRefusal,
    config::meta::alerts::ack::AlertAckSummary,
    config::meta::downtimes::AlertMuteRequest,
    config::meta::alerts::lease::LeaseKind,
    config::meta::alerts::lease::LeaseState,
    config::meta::alerts::lease::LeaseView,
    config::meta::alerts::lease::LeaseSpec,
    config::meta::alerts::lease::CreatesIncidentRequest,
    config::meta::alerts::lease::CreatesIncidentResponse,
    config::meta::alerts::lease::LeaseExtendRequest,
    config::meta::alerts::lease::LeaseConflict,
    config::meta::downtimes::AlertMuteResponse,
    config::meta::downtimes::AlertMuteExtendRequest,
    config::meta::downtimes::AlertMuteExtendResponse,
    config::meta::downtimes::AlertMuteConflict,
    config::meta::downtimes::AlertGroupRef,
    config::meta::downtimes::EndOnClear,
    config::meta::downtimes::MuteSource,
    openobserve_api_management::models::alerts::responses::AlertIncidentLink,
    openobserve_api_management::models::alerts::Alert,
    openobserve_api_management::models::alerts::TriggerCondition,
    openobserve_api_management::models::alerts::CompareHistoricData,
    openobserve_api_management::models::alerts::FrequencyType,
    openobserve_api_management::models::alerts::QueryCondition,
    openobserve_api_management::models::alerts::Aggregation,
    openobserve_api_management::models::alerts::AggFunction,
    openobserve_api_management::models::alerts::QueryType,
    openobserve_api_management::models::alerts::Condition,
    openobserve_api_management::models::alerts::Operator,
    // Incidents
    openobserve_api_management::request::alerts::incidents::ListIncidentsQuery,
    openobserve_api_management::request::alerts::incidents::ListIncidentsResponse,
    openobserve_api_management::request::alerts::incidents::UpdatePayload,
    openobserve_api_management::request::alerts::incidents::IncidentSeverity,
    openobserve_api_management::request::alerts::incidents::IncidentStatus,
    config::meta::alerts::incidents::Incident,
    openobserve_api_management::request::alerts::incidents::RcaStartedResponse,
    openobserve_api_management::request::alerts::incidents::CancelRcaResponse,
    openobserve_api_management::request::alerts::incidents::ListRcaRunsQuery,
    openobserve_api_management::request::alerts::incidents::RcaThreadQuery,
    openobserve_api_management::request::alerts::incidents::TriggerRcaBody,
    openobserve_api_management::request::alerts::incidents::SteerRequestBody,
    config::meta::alerts::rca_steering::SteerRecord,
    config::meta::alerts::rca_steering::SteerKind,
    config::meta::alerts::rca_steering::SteerStatus,
    config::meta::alerts::rca_steering::SteerAction,
    config::meta::alerts::rca_steering::SteerStatusReason,
    config::meta::alerts::rca_runs::RcaSummary,
    config::meta::alerts::rca_runs::RcaDetailFields,
    config::meta::alerts::rca_runs::RunSummaryFields,
    config::meta::alerts::rca_runs::PreviousResult,
    config::meta::alerts::rca_runs::RcaRun,
    config::meta::alerts::rca_runs::RcaRunItem,
    config::meta::alerts::rca_runs::ListRcaRunsResponse,
    openobserve_api_management::request::alerts::rca_runs_org::OrgRcaRun,
    openobserve_api_management::request::alerts::rca_runs_org::OrgRcaRunsResponse,
    config::meta::alerts::rca_runs::RunError,
    config::meta::alerts::rca_runs::RunStats,
    config::meta::alerts::rca_runs::RunState,
    config::meta::oncall::rca_run::RcaRunSummary,
    config::meta::oncall::rca_run::SummaryCard,
    config::meta::oncall::rca_run::SummaryCause,
    config::meta::oncall::rca_run::SummaryTimelineEntry,
    config::meta::oncall::rca_run::SummaryHypothesis,
    config::meta::oncall::rca_run::EvidenceEntry,
    config::meta::oncall::rca_run::Citation,
    config::meta::oncall::rca_run::EvidenceTarget,
    config::meta::oncall::rca_run::LeadingEntry,
    config::meta::oncall::rca_run::BlindSpot,
    config::meta::oncall::confidence::UnverifiedCitation,
    config::meta::alerts::rca_runs::RunTrigger,
    config::meta::alerts::rca_runs::RunMode,
    config::meta::alerts::rca_runs::RunSubjectType,
    config::meta::downtimes::Downtime,
    config::meta::downtimes::DowntimeRequest,
    config::meta::downtimes::DowntimeListItem,
    config::meta::downtimes::DowntimeDetail,
    config::meta::downtimes::ListDowntimesResponse,
    config::meta::downtimes::PreviewRequest,
    config::meta::downtimes::PreviewResponse,
    config::meta::downtimes::ResourcesRequest,
    config::meta::downtimes::ResourcesResponse,
    config::meta::downtimes::ValuesRequest,
    config::meta::downtimes::ValuesResponse,
    config::meta::downtimes::ValueSuggestion,
    config::meta::downtimes::MoveDowntimesRequest,
    config::meta::downtimes::CreateDowntimeResponse,
    config::meta::downtimes::ExtendDowntimeRequest,
    config::meta::downtimes::ExtendDowntimeResponse,
    config::meta::downtimes::DowntimeTarget,
    config::meta::downtimes::TargetFolders,
    config::meta::downtimes::DimensionCondition,
    config::meta::downtimes::LogicalOp,
    config::meta::downtimes::PairOperator,
    config::meta::downtimes::TargetModule,
    config::meta::downtimes::DowntimeSchedule,
    config::meta::downtimes::Repeat,
    config::meta::downtimes::DowntimeStatus,
    config::meta::downtimes::DowntimeWindow,
    config::meta::downtimes::ResourceValue,
    config::meta::downtimes::SloCorrectionMode,
    config::meta::downtimes::IncidentMode,
    config::meta::downtimes::PreviewMatch,
    config::meta::downtimes::ActiveDowntime,
    config::meta::downtimes::CorrectionRef,
    config::meta::downtimes::DowntimeStatusCounts,
    config::meta::downtimes::AffectedItems,
    config::meta::downtimes::DowntimeNotifications,
    config::meta::downtimes::NotificationEvents,
    config::meta::downtimes::NotificationEvent,
    config::meta::downtimes::DowntimeNotificationLogEntry,
    config::meta::downtimes::DowntimeNotificationTemplate,
    config::meta::alerts::incidents::IncidentWithAlerts,
    config::meta::alerts::incidents::IncidentAlert,
    config::meta::alerts::incidents::IncidentStats,
    config::meta::alerts::incidents::CorrelationReason,
    config::meta::alerts::incidents::AlertNode,
    config::meta::alerts::incidents::AlertEdge,
    config::meta::alerts::incidents::EdgeType,
)))]
struct AlertSchemas;

#[derive(OpenApi)]
#[openapi(components(schemas(
    // Folders
    openobserve_api_management::models::folders::CreateFolderRequestBody,
    openobserve_api_management::models::folders::CreateFolderResponseBody,
    openobserve_api_management::models::folders::GetFolderResponseBody,
    openobserve_api_management::models::folders::ListFoldersResponseBody,
    openobserve_api_management::models::folders::UpdateFolderRequestBody,
    openobserve_api_management::models::folders::FolderType,
    config::meta::function::Transform,
    config::meta::function::FunctionList,
    config::meta::function::StreamOrder,
    config::meta::function::TestVRLRequest,
    config::meta::sql::OrderBy,
    config::meta::search::Query,
    config::meta::search::Request,
    config::meta::search::RequestEncoding,
    config::meta::search::Response,
    config::meta::search::ResponseTook,
    config::meta::search::SearchEventType,
    config::meta::search::SearchEventContext,
    config::meta::search::SearchHistoryRequest,
    config::meta::search::CancelQueryResponse,
    config::meta::search::QueryStatusResponse,
    config::meta::search::QueryStatus,
    config::meta::search::QueryInfo,
    config::meta::search::ScanStats,
    config::meta::short_url::ShortenUrlRequest,
    config::meta::short_url::ShortenUrlResponse,
    config::meta::user::UserRole,
    ingestion_common::RecordStatus,
    ingestion_common::StreamStatus,
    ingestion_common::IngestionResponse,
    meta::ingest_rejections::RecentRejections,
    meta::ingest_rejections::IngestRejection,
    meta::ingest_rejections::RejectionReason,
    meta::loki::LokiPushResponse,
    meta::loki::LokiPushRequest,
    meta::loki::LokiStream,
    meta::loki::LokiEntry,
    meta::saved_view::View,
    meta::saved_view::ViewWithoutData,
    meta::saved_view::ViewsWithoutData,
    meta::saved_view::CreateViewRequest,
    meta::saved_view::DeleteViewResponse,
    meta::saved_view::CreateViewResponse,
    meta::saved_view::UpdateViewRequest,
    openobserve_api_management::request::query_history::QueryHistoryRequest,
    openobserve_api_management::request::query_history::QueryHistoryStarRequest,
    openobserve_api_management::request::query_history::QueryHistoryEntry,
    openobserve_api_management::request::query_history::QueryHistoryCountResponse,
    openobserve_api_management::request::query_history::QueryHistoryListResponse,
    openobserve_api_management::request::query_history::QueryHistoryClearResponse,
    meta::user::UpdateUser,
    meta::user::UpdateUserRole,
    meta::user::UserRoleRequest,
    meta::user::PostUserRequest,
    meta::user::UserOrgRole,
    meta::user::UserList,
    meta::user::UserResponse,
    meta::user::SignInResponse,
    meta::user::SignInUser,
    meta::organization::OrgSummary,
    meta::organization::StreamSummary,
    meta::organization::PipelineSummary,
    meta::organization::AlertSummary,
    meta::organization::OrganizationResponse,
    meta::organization::OrgDetails,
    meta::organization::OrgUser,
    meta::organization::IngestionPasscode,
    meta::organization::PasscodeResponse,
    meta::organization::Organization,
    meta::organization::OrgRenameBody,
    meta::organization::OrganizationSetting,
    meta::organization::OrganizationSettingResponse,
    config::meta::stream::DataRetentionDefaults,
    meta::organization::RumIngestionResponse,
    meta::organization::RumIngestionToken,
    openobserve_api_management::request::organization::assume_service_account::AssumeServiceAccountRequest,
    openobserve_api_management::request::organization::assume_service_account::AssumeServiceAccountResponse,
    status::HealthzResponse,
    ingestion_common::BulkResponse,
    ingestion_common::BulkResponseItem,
    ingestion_common::ShardResponse,
    ingestion_common::BulkResponseError,
    config::meta::promql::Metadata,
    config::meta::promql::MetricType,
)))]
struct FolderOrgSchemas;

#[derive(OpenApi)]
#[openapi(components(schemas(
    // Service Streams (enterprise)
    service_streams::CorrelationRequest,
    config::meta::service_streams::CorrelationResponse,
    config::meta::service_streams::DimensionAnalytics,
    config::meta::service_streams::DimensionAnalyticsSummary,
    config::meta::service_streams::CardinalityClass,
    config::meta::service_streams::RelatedStreams,
    config::meta::service_streams::SkippedStream,
    config::meta::service_streams::StreamInfo,
    config::meta::correlation::IdentitySet,
    config::meta::correlation::ServiceIdentityConfig,
    config::meta::correlation::FieldAlias,
    // Backfill
    pipelines::backfill::BackfillRequest,
    pipelines::backfill::BackfillResponse,
    openobserve_core::alerts::backfill::BackfillJobStatus,
    // Synthetics
    config::meta::synthetics::Synthetic,
    config::meta::synthetics::SyntheticType,
    config::meta::synthetics::SyntheticStatus,
    config::meta::synthetics::SyntheticFrequency,
    config::meta::synthetics::SyntheticFrequencyType,
    config::meta::synthetics::SyntheticAuth,
    config::meta::fleet::Collector,
    config::meta::fleet::CollectorList,
    config::meta::fleet::CollectorDetail,
    config::meta::fleet::CollectorStatus,
    config::meta::fleet::CollectorAssignment,
    config::meta::fleet::DeliveryEvidence,
    config::meta::fleet::CollectorEvent,
    config::meta::fleet::RenameCollectorRequest,
    config::meta::fleet::RestartQueued,
    config::meta::fleet::Redelivered,
    config::meta::fleet::CollectorHealth,
    config::meta::fleet::ComponentHealth,
    config::meta::fleet::FleetSummary,
    config::meta::fleet::StatusCounts,
    config::meta::fleet::VersionCount,
    config::meta::fleet::EnrollmentToken,
    config::meta::fleet::TokenList,
    config::meta::fleet::CreateTokenRequest,
    config::meta::fleet::CreatedToken,
    config::meta::fleet::CollectorFleet,
    config::meta::fleet::Fleet,
    config::meta::fleet::FleetList,
    config::meta::fleet::FleetState,
    config::meta::fleet::FleetVersion,
    config::meta::fleet::FleetRollout,
    config::meta::fleet::FleetSettings,
    config::meta::fleet::GateSettings,
    config::meta::fleet::Settings,
    config::meta::fleet::CreateFleetRequest,
    config::meta::fleet::RenameFleetRequest,
    config::meta::fleet::References,
    config::meta::fleet::FleetConfig,
    config::meta::fleet::FleetConfigList,
    config::meta::fleet::ConfigDraft,
    config::meta::fleet::VersionState,
    config::meta::fleet::ConfigVersionSummary,
    config::meta::fleet::FleetConfigDetail,
    config::meta::fleet::CreateConfigRequest,
    config::meta::fleet::SaveDraftRequest,
    config::meta::fleet::DraftSaved,
    config::meta::fleet::PublishRequest,
    config::meta::fleet::Published,
    config::meta::fleet::ConfigVersion,
    config::meta::fleet::ValidateRequest,
    config::meta::fleet::ValidationResult,
    config::meta::fleet::IssueSeverity,
    config::meta::fleet::ConfigIssue,
    config::meta::fleet::ValidationFailed,
    config::meta::fleet::AuditEvent,
    config::meta::fleet::AuditList,
    config::meta::fleet::AuditModule,
    config::meta::fleet::DeliveryState,
    config::meta::fleet::RolloutStart,
    config::meta::fleet::Batching,
    config::meta::fleet::SetDesiredRequest,
    config::meta::fleet::PlanPreview,
    config::meta::fleet::RolloutStatus,
    config::meta::fleet::HaltClass,
    config::meta::fleet::HaltExit,
    config::meta::fleet::RolloutHalt,
    config::meta::fleet::PhaseStatus,
    config::meta::fleet::GateResult,
    config::meta::fleet::RolloutPhase,
    config::meta::fleet::MemberState,
    config::meta::fleet::RolloutMember,
    config::meta::fleet::RolloutEvent,
    config::meta::fleet::Rollout,
    config::meta::fleet::RolloutList,
    config::meta::fleet::SkipRequest,
    config::meta::fleet::FlowWindow,
    config::meta::fleet::FlowSignal,
    config::meta::fleet::FlowIssueKind,
    config::meta::fleet::FlowIssue,
    config::meta::fleet::FlowDestination,
    config::meta::fleet::PipelineReceiver,
    config::meta::fleet::PipelineExporter,
    config::meta::fleet::Pipeline,
    config::meta::fleet::PipelineFleet,
    config::meta::fleet::PipelinesResponse,
    config::meta::synthetics::SyntheticVariable,
    config::meta::synthetics::SyntheticListItem,
    config::meta::synthetics::SyntheticListResponse,
    // RUM Product Analytics
    openobserve_core::rum_pa::NamedEvent,
    openobserve_core::rum_pa::Rule,
    openobserve_core::rum_pa::ViewOp,
    openobserve_core::rum_pa::SavedFunnel,
    openobserve_core::rum_pa::FunnelDef,
    openobserve_core::rum_pa::FunnelRef,
    openobserve_core::rum_pa::CreateNamedEvent,
    openobserve_core::rum_pa::UpdateNamedEvent,
    openobserve_core::rum_pa::CreateFunnel,
    openobserve_core::rum_pa::UpdateFunnel,
    openobserve_core::rum_pa::NamedEventList,
    openobserve_core::rum_pa::SavedFunnelList,
    openobserve_core::rum_pa::FunnelRefList,
    openobserve_core::rum_pa::NamedEventRef,
    openobserve_core::rum_pa::NamedEventRefList,
    openobserve_core::rum_pa::Current,
    openobserve_core::rum_pa::RumPaErrorBody,
    openobserve_core::rum_pa::MatchOp,
    openobserve_core::rum_pa::SessionField,
    openobserve_core::rum_pa::SessionRule,
    openobserve_core::rum_pa::FunnelFilter,
    openobserve_core::rum_pa::FilterField,
    openobserve_core::rum_pa::PageOp,
    openobserve_core::rum_pa::PageRule,
    openobserve_core::rum_pa::PutAppSettings,
    openobserve_core::rum_pa::BuiltinBots,
    openobserve_core::rum_pa::AppSettings,
)))]
struct ServiceFleetSchemas;

#[derive(OpenApi)]
#[openapi(paths(
    status::healthz,
    openobserve_api_management::request::resources::search,
    openobserve_api_management::request::users::list,
    openobserve_api_management::request::users::save,
    openobserve_api_management::request::users::update,
    openobserve_api_management::request::users::delete,
    openobserve_api_management::request::users::add_user_to_org,
    openobserve_api_management::request::organization::org::organizations,
    openobserve_api_management::request::organization::org::create_org,
    openobserve_api_management::request::organization::org::rename_org,
    openobserve_api_management::request::organization::assume_service_account::assume_service_account,
    openobserve_api_management::request::organization::org::org_summary,
    openobserve_api_management::request::organization::org::org_overview,
    openobserve_api_management::request::organization::org::get_user_passcode,
    openobserve_api_management::request::organization::org::update_user_passcode,
    openobserve_api_management::request::organization::org::get_user_rumtoken,
    openobserve_api_management::request::organization::org::update_user_rumtoken,
    openobserve_api_management::request::organization::org::create_user_rumtoken,
    openobserve_api_management::request::organization::settings::get,
    openobserve_api_management::request::organization::settings::create,
    openobserve_api_management::request::organization::system_settings::get_setting,
    openobserve_api_management::request::organization::system_settings::list_settings,
    openobserve_api_management::request::organization::system_settings::set_org_setting,
    openobserve_api_management::request::organization::system_settings::set_user_setting,
    openobserve_api_management::request::organization::system_settings::delete_org_setting,
    openobserve_api_management::request::organization::system_settings::delete_user_setting,
    openobserve_api_management::request::announcements::get_announcements,
    openobserve_api_management::request::announcements::get_announcements_config,
    openobserve_api_management::request::announcements::set_announcements_config,
    stream::list,
    stream::schema,
    stream::create,
    stream::update_settings,
    stream::delete_fields,
    stream::delete,
    logs::ingest::bulk,
    logs::ingest::multi,
    logs::ingest::json,
    logs::loki::loki_push,
    openobserve_api_search::traces::traces_write,
    openobserve_api_search::traces::get_latest_traces,
    openobserve_api_search::traces::session::get_latest_sessions,
    openobserve_api_search::traces::session::get_session_details,
    openobserve_api_search::traces::user::get_latest_users,
    openobserve_api_search::traces::details::get_trace_details,
    openobserve_api_search::traces::time_index::get_trace_time_range,
    openobserve_api_search::traces::time_index::get_org_trace_time_range,
    openobserve_api_search::traces::dag::get_trace_dag,
    openobserve_api_search::rum::lookup::lookup,
    openobserve_api_search::profiles::meta::get_profiles_meta,
    openobserve_api_search::profiles::tag_values::get_profiles_tag_values,
    openobserve_api_search::profiles::series::profiles_series_get,
    openobserve_api_search::profiles::series::profiles_series,
    openobserve_api_search::profiles::merge::merge_profiles_get,
    openobserve_api_search::profiles::merge::merge_profiles,
    openobserve_api_search::profiles::diff::diff_profiles,
    metrics::ingest::json,
    openobserve_api_search::promql::remote_write,
    openobserve_api_search::promql::query_get,
    openobserve_api_search::promql::query_range_get,
    openobserve_api_search::promql::query_exemplars_get,
    openobserve_api_search::promql::metadata,
    openobserve_api_search::promql::series_get,
    openobserve_api_search::promql::labels_get,
    openobserve_api_search::promql::label_values,
    openobserve_api_search::promql::format_query_get,
    openobserve_api_search::promql::parse_tree,
    enrichment_table::save_enrichment_table,
    enrichment_table::save_enrichment_table_from_url,
    rum::ingest::log,
    rum::ingest::data,
    rum::ingest::sessionreplay,
    openobserve_api_management::request::ingest_rejections::recent_rejections,
    openobserve_api_management::request::security::get_security_access,
))]
struct CorePaths;

#[derive(OpenApi)]
#[openapi(paths(
    openobserve_api_search::search::search,
    openobserve_api_search::search::query_functions::list,
    openobserve_api_search::search::around_v1,
    openobserve_api_search::search::around_v2,
    openobserve_api_search::search::values,
    openobserve_api_search::search::search_history,
    openobserve_api_search::search::saved_view::create_view,
    openobserve_api_search::search::saved_view::delete_view,
    openobserve_api_search::search::saved_view::get_view,
    openobserve_api_search::search::saved_view::get_views,
    openobserve_api_search::search::saved_view::update_view,
    openobserve_api_management::request::query_history::record,
    openobserve_api_management::request::query_history::list,
    openobserve_api_management::request::query_history::clear,
    openobserve_api_management::request::query_history::star,
    openobserve_api_management::request::query_history::delete,
    openobserve_api_management::request::folders::delete_folder,
    openobserve_api_management::request::folders::create_folder,
    openobserve_api_management::request::folders::list_folders,
    openobserve_api_management::request::folders::get_folder,
    openobserve_api_management::request::folders::get_folder_by_name,
    openobserve_api_management::request::folders::update_folder,
    functions::list_functions,
    functions::update_function,
    functions::save_function,
    functions::delete_function,
    functions::list_pipeline_dependencies,
    functions::test_function,
    openobserve_api_management::request::dashboards::create_dashboard,
    openobserve_api_management::request::dashboards::update_dashboard,
    openobserve_api_management::request::dashboards::list_dashboards,
    openobserve_api_management::request::dashboards::get_dashboard,
    openobserve_api_management::request::dashboards::delete_dashboard,
    openobserve_api_management::request::dashboards::move_dashboard,
    openobserve_api_management::request::dashboards::move_dashboards,
    openobserve_api_management::request::dashboards::add_panel,
    openobserve_api_management::request::dashboards::update_panel,
    openobserve_api_management::request::dashboards::delete_panel,
    openobserve_api_management::request::dashboards::timed_annotations::create_annotations,
    openobserve_api_management::request::dashboards::timed_annotations::get_annotations,
    openobserve_api_management::request::dashboards::timed_annotations::delete_annotations,
    openobserve_api_management::request::dashboards::timed_annotations::update_annotations,
    openobserve_api_management::request::dashboards::timed_annotations::delete_annotation_panels,
    openobserve_api_management::request::sample_data::get,
    openobserve_api_management::request::sample_data::put,
    openobserve_api_management::request::sample_data::delete,
))]
struct SearchDashboardPaths;

#[derive(OpenApi)]
#[openapi(paths(
    openobserve_api_management::request::alerts::create_alert,
    openobserve_api_management::request::alerts::validate_composite_alert,
    openobserve_api_management::request::alerts::get_composite_references,
    openobserve_api_management::request::alerts::get_composite_timeline,
    openobserve_api_management::request::alerts::get_alert,
    openobserve_api_management::request::alerts::export_alert,
    openobserve_api_management::request::alerts::update_alert,
    openobserve_api_management::request::alerts::delete_alert,
    openobserve_api_management::request::alerts::list_alerts,
    openobserve_api_management::request::alerts::enable_alert,
    openobserve_api_management::request::alerts::ack::ack_alert,
    openobserve_api_management::request::alerts::ack::unack_alert,
    openobserve_api_management::request::alerts::ack::ack_incident,
    openobserve_api_management::request::alerts::ack::unack_incident,
    openobserve_api_management::request::alerts::ack::list_alert_acks,
    openobserve_api_management::request::alerts::mute::mute_alert,
    openobserve_api_management::request::alerts::leases::list_org_alert_leases,
    openobserve_api_management::request::alerts::leases::list_alert_leases,
    openobserve_api_management::request::alerts::leases::set_alert_creates_incident,
    openobserve_api_management::request::alerts::leases::end_alert_lease,
    openobserve_api_management::request::alerts::leases::extend_alert_lease,
    openobserve_api_management::request::alerts::leases::keep_alert_lease,
    openobserve_api_management::request::alerts::mute::extend_alert_mute,
    openobserve_api_management::request::alerts::mute::cancel_alert_mute,
    openobserve_api_management::request::alerts::enable_alert_bulk,
    openobserve_api_management::request::alerts::trigger_alert,
    openobserve_api_management::request::alerts::retrain_alert,
    openobserve_api_management::request::alerts::clone_alert,
    openobserve_api_management::request::alerts::generate_sql,
    openobserve_api_management::request::alerts::move_alerts,
    openobserve_api_management::request::alerts::list_alert_tags,
    openobserve_api_management::request::alerts::history::get_alert_history,
    openobserve_api_management::request::alerts::auto_investigate::list_auto_investigate_decisions,
    openobserve_api_management::request::alerts::rca_runs_org::list_org_rca_runs,
    openobserve_api_management::request::alerts::incidents::list_incidents,
    openobserve_api_management::request::alerts::incidents::create_incident,
    openobserve_api_management::request::alerts::incidents::get_incident,
    openobserve_api_management::request::alerts::incidents::update_incident,
    openobserve_api_management::request::alerts::incidents::get_incident_stats,
    openobserve_api_management::request::alerts::incidents::trigger_incident_rca,
    openobserve_api_management::request::alerts::incidents::cancel_incident_rca,
    openobserve_api_management::request::alerts::incidents::list_incident_rca_runs,
    openobserve_api_management::request::alerts::incidents::get_incident_rca_run,
    openobserve_api_management::request::alerts::incidents::get_incident_rca_thread,
    openobserve_api_management::request::alerts::incidents::steer_incident_rca_run,
    openobserve_api_management::request::alerts::incidents::get_incident_rca_steering,
    openobserve_api_management::request::alerts::incidents::resume_incident_rca_run,
    openobserve_api_management::request::alerts::incidents::get_incident_rca_summary,
    openobserve_api_management::request::alerts::incidents::get_incident_rca_live_stream,
    openobserve_api_management::request::alerts::templates::list_templates,
    openobserve_api_management::request::alerts::templates::get_template,
    openobserve_api_management::request::alerts::templates::save_template,
    openobserve_api_management::request::alerts::templates::update_template,
    openobserve_api_management::request::alerts::templates::delete_template,
    openobserve_api_management::request::alerts::templates::get_system_templates,
    openobserve_api_management::request::alerts::destinations::list_destinations,
    openobserve_api_management::request::alerts::destinations::get_destination,
    openobserve_api_management::request::alerts::destinations::save_destination,
    openobserve_api_management::request::alerts::destinations::update_destination,
    openobserve_api_management::request::alerts::destinations::delete_destination,
    openobserve_api_management::request::alerts::destinations::jira_setup,
    kv::get,
    kv::set,
    kv::delete,
    kv::list,
    clusters::list_clusters,
    short_url::shorten,
    short_url::retrieve,
    ratelimit::list_module_ratelimit,
    ratelimit::list_role_ratelimit,
    ratelimit::update_ratelimit,
    service_accounts::list,
    service_accounts::save,
    service_accounts::update,
    service_accounts::delete,
    mcp::handle_mcp_post,
    mcp::handle_mcp_get,
    mcp::handle_mcp_delete,
    mcp::oauth_authorization_server_metadata,
))]
struct AlertPaths;

#[derive(OpenApi)]
#[openapi(paths(
    pipeline::save_pipeline,
    pipeline::list_pipelines,
    pipeline::get_pipeline,
    pipeline::list_streams_with_pipeline,
    pipeline::delete_pipeline,
    pipeline::update_pipeline,
    pipeline::enable_pipeline,
    pipeline::enable_pipeline_bulk,
    pipelines::history::get_pipeline_history,
    pipelines::backfill::create_backfill,
    pipelines::backfill::list_backfills,
    pipelines::backfill::get_backfill,
    pipelines::backfill::enable_backfill,
    pipelines::backfill::update_backfill,
    pipelines::backfill::delete_backfill,
    openobserve_api_management::request::dashboards::reports::create_report,
    openobserve_api_management::request::dashboards::reports::update_report,
    openobserve_api_management::request::dashboards::reports::list_reports,
    openobserve_api_management::request::dashboards::reports::get_report,
    openobserve_api_management::request::dashboards::reports::delete_report,
    openobserve_api_management::request::dashboards::reports::enable_report,
    openobserve_api_management::request::dashboards::reports::trigger_report,
    openobserve_api_management::request::dashboards::reports::create_report_v2,
    openobserve_api_management::request::dashboards::reports::list_reports_v2,
    openobserve_api_management::request::dashboards::reports::get_report_v2,
    openobserve_api_management::request::dashboards::reports::update_report_v2,
    openobserve_api_management::request::dashboards::reports::delete_report_v2,
    openobserve_api_management::request::dashboards::reports::delete_report_bulk_v2,
    openobserve_api_management::request::dashboards::reports::enable_report_v2,
    openobserve_api_management::request::dashboards::reports::trigger_report_v2,
    openobserve_api_management::request::dashboards::reports::move_reports,
    openobserve_api_management::request::dashboards::reports_history::get_report_history,
    openobserve_api_management::request::authz::fga::create_role,
    openobserve_api_management::request::authz::fga::delete_role,
    openobserve_api_management::request::authz::fga::delete_role_bulk,
    openobserve_api_management::request::authz::fga::get_roles,
    openobserve_api_management::request::authz::fga::update_role,
    openobserve_api_management::request::authz::fga::get_role_permissions,
    openobserve_api_management::request::authz::fga::get_all_role_permissions,
    openobserve_api_management::request::authz::fga::get_roles_for_user,
    openobserve_api_management::request::authz::fga::get_roles_for_all_users,
    openobserve_api_management::request::authz::fga::get_users_with_role,
    openobserve_api_management::request::authz::fga::create_group,
    openobserve_api_management::request::authz::fga::update_group,
    openobserve_api_management::request::authz::fga::get_groups_for_user,
    openobserve_api_management::request::authz::fga::get_groups,
    openobserve_api_management::request::authz::fga::get_group_details,
    openobserve_api_management::request::authz::fga::delete_group,
    openobserve_api_management::request::authz::fga::delete_group_bulk,
    openobserve_api_search::search::search_job::submit_job,
    openobserve_api_search::search::search_job::list_status,
    openobserve_api_search::search::search_job::get_status,
    openobserve_api_search::search::search_job::cancel_job,
    openobserve_api_search::search::search_job::get_job_result,
    openobserve_api_search::search::search_job::delete_job,
    openobserve_api_search::search::search_job::retry_job,
    openobserve_api_search::search::search_stream::search_stream,
    openobserve_api_search::search::search_stream::values_stream,
    patterns::extract_patterns,
    openobserve_core::traces::service_graph::api::get_current_topology,
    openobserve_api_management::request::db_monitoring::handler::get_dbm_databases,
    openobserve_api_management::request::db_monitoring::handler::get_dbm_queries,
    openobserve_api_management::request::db_monitoring::handler::get_dbm_query_history,
    openobserve_api_management::request::db_monitoring::handler::get_dbm_query_endpoints,
    openobserve_api_management::request::db_monitoring::handler::get_dbm_samples,
    openobserve_api_management::request::db_monitoring::handler::get_dbm_activity,
    openobserve_api_management::request::db_monitoring::handler::get_dbm_query_insights,
    openobserve_api_management::request::db_monitoring::handler::get_dbm_query_plans,
    openobserve_api_management::request::db_monitoring::handler::get_dbm_query_server_metrics,
    openobserve_api_management::request::db_monitoring::handler::get_dbm_server_queries,
    openobserve_api_management::request::db_monitoring::handler::get_dbm_server_samples,
    openobserve_api_management::request::db_monitoring::handler::get_dbm_instances,
    openobserve_api_management::request::db_monitoring::handler::get_dbm_instance_metrics,
    openobserve_api_management::request::db_monitoring::handler::get_dbm_badges,
    service_versions::list,
    service_versions::deploys,
    service_versions::verdicts,
    service_versions::services,
    service_versions::compare,
    service_versions::delete,
))]
struct PipelineAuthzPaths;

#[derive(OpenApi)]
#[openapi(paths(
    service_identity::envs,
    service_identity::unresolved,
    service_identity::overrides,
    service_identity::put_override,
    service_identity::delete_override,
    service_identity::list_aliases,
    service_identity::create_alias,
    service_identity::update_alias,
    service_identity::delete_alias,
    service_identity::bulk_aliases,
    service_identity::undo_aliases,
    service_streams::list_services,
    service_streams::get_dimension_analytics,
    service_streams::correlate_streams,
    service_streams::get_identity_config,
    service_streams::save_identity_config,
    service_streams::reset_services,
    gen_ai::clear_agent_registry,
    gen_ai::get_agent_mapping,
    gen_ai::list_scored_agents,
    gen_ai::save_agent_mapping,
    gen_ai::strip_harness_text,
    openobserve_api_management::request::gen_ai_health::get_data_health,
    openobserve_api_management::request::model_pricing::list_unpriced,
    openobserve_api_management::request::alerts::deduplication::get_semantic_groups,
    openobserve_api_management::request::alerts::deduplication::preview_semantic_groups_diff,
    openobserve_api_management::request::alerts::deduplication::save_semantic_groups,
    openobserve_api_management::request::starter_packs::get_catalog,
    openobserve_api_management::request::metrics_usage::get_metric_usage,
    openobserve_api_management::request::metrics_usage::get_org_metric_usage,
    openobserve_api_management::request::sso_bindings::list,
    openobserve_api_management::request::sso_bindings::seed,
    openobserve_api_management::request::sso_bindings::allow,
    openobserve_api_management::request::sso_bindings::remap,
    openobserve_api_management::request::sso_bindings::republish,
    openobserve_api_management::request::sso_bindings::update,
    openobserve_api_management::request::sign_in_methods::list,
    openobserve_api_management::request::sign_in_methods::retire,
    openobserve_api_management::request::sign_in_methods::restore,
    openobserve_api_management::request::sign_in_methods::allow_again,
    openobserve_api_management::request::sign_in_methods::refused,
    openobserve_api_management::request::sign_in_methods::allow,
))]
struct SecretIdentityPaths;

#[derive(OpenApi)]
#[openapi(paths(
    openobserve_api_management::request::slos::list_slos,
    openobserve_api_management::request::slos::get_slo,
    openobserve_api_management::request::slos::create_slo,
    openobserve_api_management::request::slos::update_slo,
    openobserve_api_management::request::slos::delete_slo,
    openobserve_api_management::request::slos::enable_slo,
    openobserve_api_management::request::slos::get_slo_groups,
    openobserve_api_management::request::slos::move_slos,
    openobserve_api_management::request::slos::list_slo_eligible_alerts,
    openobserve_api_management::request::slos::preview_alert_sli,
    openobserve_api_management::request::downtimes::list_downtimes,
    openobserve_api_management::request::downtimes::create_downtime,
    openobserve_api_management::request::downtimes::preview_downtime,
    openobserve_api_management::request::downtimes::downtime_resources,
    openobserve_api_management::request::downtimes::downtime_values,
    openobserve_api_management::request::downtimes::get_downtime,
    openobserve_api_management::request::downtimes::update_downtime,
    openobserve_api_management::request::downtimes::cancel_downtime,
    openobserve_api_management::request::downtimes::extend_downtime,
    openobserve_api_management::request::downtimes::test_downtime,
    openobserve_api_management::request::downtimes::move_downtimes,
    openobserve_api_management::request::downtimes::delete_downtime,
    openobserve_api_management::request::fleet::list_collectors,
    openobserve_api_management::request::fleet::get_collector,
    openobserve_api_management::request::fleet::rename_collector,
    openobserve_api_management::request::fleet::delete_collector,
    openobserve_api_management::request::fleet::restart_collector,
    openobserve_api_management::request::fleet::redeliver_collector,
    openobserve_api_management::request::fleet::list_fleets,
    openobserve_api_management::request::fleet::create_fleet,
    openobserve_api_management::request::fleet::get_fleet,
    openobserve_api_management::request::fleet::rename_fleet,
    openobserve_api_management::request::fleet::delete_fleet,
    openobserve_api_management::request::fleet::get_fleet_settings,
    openobserve_api_management::request::fleet::put_fleet_settings,
    openobserve_api_management::request::fleet::set_desired,
    openobserve_api_management::request::fleet::preview_desired,
    openobserve_api_management::request::fleet::list_tokens,
    openobserve_api_management::request::fleet::create_token,
    openobserve_api_management::request::fleet::revoke_token,
    openobserve_api_management::request::fleet::list_configs,
    openobserve_api_management::request::fleet::create_config,
    openobserve_api_management::request::fleet::get_config,
    openobserve_api_management::request::fleet::delete_config,
    openobserve_api_management::request::fleet::save_config_draft,
    openobserve_api_management::request::fleet::publish_config_version,
    openobserve_api_management::request::fleet::get_config_version,
    openobserve_api_management::request::fleet::validate_config,
    openobserve_api_management::request::fleet::list_rollouts,
    openobserve_api_management::request::fleet::get_rollout,
    openobserve_api_management::request::fleet::resume_rollout,
    openobserve_api_management::request::fleet::skip_rollout,
    openobserve_api_management::request::fleet::rollback_rollout,
    openobserve_api_management::request::fleet::summary,
    openobserve_api_management::request::fleet::get_pipelines,
    openobserve_api_management::request::fleet::list_audit,
    openobserve_api_management::request::fleet::get_settings,
    openobserve_api_management::request::fleet::update_settings,
))]
struct SloFleetPaths;

#[derive(OpenApi)]
#[openapi(paths(
    openobserve_api_management::request::slack::installations::install_start,
    openobserve_api_management::request::slack::installations::install_exchange,
    openobserve_api_management::request::slack::installations::prerequisites,
    openobserve_api_management::request::slack::installations::connectivity,
    openobserve_api_management::request::slack::installations::manifest,
    openobserve_api_management::request::slack::installations::create_installation,
    openobserve_api_management::request::slack::installations::install_url,
    openobserve_api_management::request::slack::installations::update_credentials,
    openobserve_api_management::request::slack::installations::list_installations,
    openobserve_api_management::request::slack::installations::test_installation,
    openobserve_api_management::request::slack::installations::connection_start,
    openobserve_api_management::request::slack::installations::connection_confirm,
    openobserve_api_management::request::slack::installations::connect,
    openobserve_api_management::request::slack::installations::disconnect,
    openobserve_api_management::request::slack::installations::uninstall,
    openobserve_api_management::request::slack::installations::get_org_access,
    openobserve_api_management::request::slack::installations::put_org_access,
    openobserve_api_management::request::slack::settings::get_linking,
    openobserve_api_management::request::slack::settings::put_linking,
    openobserve_api_management::request::slack::settings::link_matches,
    openobserve_api_management::request::slack::settings::link_all,
    openobserve_api_management::request::slack::settings::channels,
    openobserve_api_management::request::slack::settings::channel_defaults,
    openobserve_api_management::request::slack::settings::get_channel_default,
    openobserve_api_management::request::slack::settings::put_channel_default,
    openobserve_api_management::request::slack::settings::delete_channel_default,
    openobserve_api_management::request::slack::settings::get_help_contact,
    openobserve_api_management::request::slack::settings::put_help_contact,
    openobserve_api_management::request::slack::settings::oncall_unlinked,
    openobserve_api_management::request::slack::settings::remind_oncall_unlinked,
    openobserve_api_management::request::slack::links::start,
    openobserve_api_management::request::slack::links::confirm,
    openobserve_api_management::request::slack::links::resend,
    openobserve_api_management::request::slack::links::links_me,
    openobserve_api_management::request::slack::links::delete_link,
    openobserve_api_management::request::slack::links::list_links,
    synthetics::list_synthetics,
    synthetics::create_synthetic,
    synthetics::get_synthetic,
    synthetics::update_synthetic,
    synthetics::delete_synthetic,
    synthetics::move_synthetics,
    synthetics::set_synthetic_enabled,
    synthetics::run_synthetic_now,
    synthetics::get_referenced_by,
    synthetics::list_locations,
    synthetics::list_synthetics_variables,
    synthetics::create_synthetics_variable,
    synthetics::update_synthetics_variable,
    synthetics::delete_synthetics_variable,
    synthetics::list_synthetics_environments,
    synthetics::create_synthetics_environment,
    synthetics::update_synthetics_environment,
    synthetics::delete_synthetics_environment,
    synthetics::list_synthetics_environment_variables,
    synthetics::create_synthetics_environment_variable,
    synthetics::update_synthetics_environment_variable,
    synthetics::delete_synthetics_environment_variable,
    synthetics::duplicate_synthetics_environment,
    synthetics::resync_synthetics_environments,
    synthetics::get_synthetic_resolved_variables,
    synthetics::promote_synthetic_variable,
    synthetics::promote_environment_variable,
    synthetics::split_synthetics_variable,
    synthetics::list_runs,
    synthetics::get_run_detail,
    synthetics::job_resolve,
    synthetics::job_lease,
    synthetics::job_ack,
    rum_analytics::list_named_events,
    rum_analytics::create_named_event,
    rum_analytics::get_named_event,
    rum_analytics::update_named_event,
    rum_analytics::delete_named_event,
    rum_analytics::deleted_event_names,
    rum_analytics::named_event_funnels,
    rum_analytics::list_funnels,
    rum_analytics::create_funnel,
    rum_analytics::get_funnel,
    rum_analytics::update_funnel,
    rum_analytics::delete_funnel,
    rum_analytics::get_app_settings,
    rum_analytics::put_app_settings,
))]
struct SlackSyntheticsRumPaths;

#[derive(OpenApi)]
#[openapi(paths(
    openobserve_api_ingest::request::logs::ingest::handle_gcp_request,
    openobserve_api_ingest::request::logs::ingest::handle_kinesis_request,
    openobserve_api_ingest::request::logs::ingest::hec,
    openobserve_api_ingest::request::logs::ingest::otlp_logs_write,
    openobserve_api_ingest::request::metrics::ingest::otlp_metrics_write,
    openobserve_api_ingest::request::profiles::ingest::otlp_profiles_write,
    openobserve_api_management::request::alerts::delete_alert_bulk,
    openobserve_api_management::request::alerts::destinations::delete_destination_bulk,
    openobserve_api_management::request::alerts::destinations::list_prebuilt_destinations,
    openobserve_api_management::request::alerts::destinations::test_destination,
    openobserve_api_management::request::alerts::destinations::test_send,
    openobserve_api_management::request::alerts::external_events::ingest_events,
    openobserve_api_management::request::alerts::external_events::ingest_events_url_token,
    openobserve_api_management::request::alerts::incident_integrations::create_integration,
    openobserve_api_management::request::alerts::incident_integrations::delete_integration,
    openobserve_api_management::request::alerts::incident_integrations::list_integration_senders,
    openobserve_api_management::request::alerts::incident_integrations::list_integrations,
    openobserve_api_management::request::alerts::incident_integrations::rotate_integration_token,
    openobserve_api_management::request::alerts::incident_integrations::set_integration_enabled,
    openobserve_api_management::request::alerts::incident_integrations::update_integration,
    openobserve_api_management::request::alerts::incidents::get_external_alert_payload,
    openobserve_api_management::request::alerts::incidents::get_incident_events,
    openobserve_api_management::request::alerts::incidents::post_incident_comment,
    openobserve_api_management::request::alerts::list_alert_group_transitions,
    openobserve_api_management::request::alerts::list_alert_groups,
    openobserve_api_management::request::alerts::templates::delete_template_bulk,
    openobserve_api_management::request::alerts::templates::preview_template,
    openobserve_api_management::request::authz::fga::get_resources,
    openobserve_api_management::request::dashboards::delete_dashboard_bulk,
    openobserve_api_management::request::dashboards::reports::delete_report_bulk,
    openobserve_api_management::request::model_pricing::create,
    openobserve_api_management::request::model_pricing::delete,
    openobserve_api_management::request::model_pricing::get,
    openobserve_api_management::request::model_pricing::get_built_in,
    openobserve_api_management::request::model_pricing::list,
    openobserve_api_management::request::model_pricing::refresh_built_in,
    openobserve_api_management::request::model_pricing::test_model_match,
    openobserve_api_management::request::model_pricing::update,
    openobserve_api_management::request::organization::ingestion_tokens::create_ingestion_token,
    openobserve_api_management::request::organization::ingestion_tokens::enable_disable_ingestion_token,
    openobserve_api_management::request::organization::ingestion_tokens::list_ingestion_tokens,
    openobserve_api_management::request::organization::org::block_org,
    openobserve_api_management::request::organization::org::cluster_info,
    openobserve_api_management::request::organization::org::list_org_cleanup_tasks,
    openobserve_api_management::request::organization::org::node_list,
    openobserve_api_management::request::organization::org::resurrect_org_deletion,
    openobserve_api_management::request::organization::org::retry_org_cleanup,
    openobserve_api_management::request::organization::org::unblock_org,
    openobserve_api_management::request::organization::settings::delete_logo,
    openobserve_api_management::request::organization::settings::delete_logo_text,
    openobserve_api_management::request::organization::settings::set_logo_text,
    openobserve_api_management::request::organization::settings::upload_logo,
    openobserve_api_management::request::public_dashboards::admin::create,
    openobserve_api_management::request::public_dashboards::admin::delete,
    openobserve_api_management::request::public_dashboards::admin::get,
    openobserve_api_management::request::public_dashboards::admin::list,
    openobserve_api_management::request::public_dashboards::admin::list_org,
    openobserve_api_management::request::public_dashboards::admin::pause,
    openobserve_api_management::request::public_dashboards::admin::refresh,
    openobserve_api_management::request::public_dashboards::admin::resume,
    openobserve_api_management::request::public_dashboards::admin::take_over,
    openobserve_api_management::request::public_dashboards::admin::update,
    openobserve_api_management::request::public_dashboards::settings::get,
    openobserve_api_management::request::public_dashboards::settings::put,
    openobserve_api_management::request::public_dashboards::status::batch,
    openobserve_api_management::request::public_dashboards::status::link,
    openobserve_api_management::request::service_accounts::delete_bulk,
    openobserve_api_management::request::sourcemaps::delete,
    openobserve_api_management::request::sourcemaps::list,
    openobserve_api_management::request::sourcemaps::list_values,
    openobserve_api_management::request::sourcemaps::translate_stacktrace,
    openobserve_api_management::request::sourcemaps::upload_maps,
    openobserve_api_management::request::status::zo_config,
))]
struct BulkSettingsPaths;

#[derive(OpenApi)]
#[openapi(paths(
    openobserve_api_management::request::status_pages::admin::add_notice_update,
    openobserve_api_management::request::status_pages::admin::create_domain,
    openobserve_api_management::request::status_pages::admin::create_notice,
    openobserve_api_management::request::status_pages::admin::create_page,
    openobserve_api_management::request::status_pages::admin::delete_domain,
    openobserve_api_management::request::status_pages::admin::delete_notice,
    openobserve_api_management::request::status_pages::admin::delete_page,
    openobserve_api_management::request::status_pages::admin::get_page,
    openobserve_api_management::request::status_pages::admin::list_domains,
    openobserve_api_management::request::status_pages::admin::list_notice_updates,
    openobserve_api_management::request::status_pages::admin::list_page_notices,
    openobserve_api_management::request::status_pages::admin::list_pages,
    openobserve_api_management::request::status_pages::admin::mark_false_positive,
    openobserve_api_management::request::status_pages::admin::undo_false_positive,
    openobserve_api_management::request::status_pages::admin::preview,
    openobserve_api_management::request::status_pages::admin::check_domain,
    openobserve_api_management::request::status_pages::admin::release_shadowed,
    openobserve_api_management::request::status_pages::admin::installation_status,
    openobserve_api_management::request::status_pages::admin::installation_check,
    openobserve_api_management::request::status_pages::admin::installation_reset_key_check,
    openobserve_api_management::request::status_pages::admin::installation_recheck_epoch,
    openobserve_api_management::request::status_pages::admin::rotate_slug,
    openobserve_api_management::request::status_pages::admin::set_components,
    openobserve_api_management::request::status_pages::admin::update_notice,
    openobserve_api_management::request::status_pages::admin::update_page,
    openobserve_api_management::request::status_pages::admin::verify_domain,
    openobserve_api_management::request::status_pages::public::badge,
    openobserve_api_management::request::status_pages::public::feed,
    openobserve_api_management::request::status_pages::public::snapshot,
    openobserve_api_management::request::stream::delete_stream_cache,
    openobserve_api_management::request::stream::delete_stream_data_by_time_range,
    openobserve_api_management::request::stream::get_delete_stream_data_status,
    openobserve_api_management::request::stream::update_fields,
    openobserve_api_management::request::synthetics::create_agent_token,
    openobserve_api_management::request::synthetics::create_location,
    openobserve_api_management::request::synthetics::delete_location,
    openobserve_api_management::request::synthetics::delete_synthetics_bulk,
    openobserve_api_management::request::synthetics::get_artifact,
    openobserve_api_management::request::synthetics::get_location,
    openobserve_api_management::request::synthetics::list_agent_tokens,
    openobserve_api_management::request::synthetics::presign_artifacts,
    openobserve_api_management::request::synthetics::rotate_agent_token,
    openobserve_api_management::request::synthetics::set_agent_token_enabled,
    openobserve_api_management::request::synthetics::update_location,
    openobserve_api_management::request::users::authentication,
    openobserve_api_management::request::users::decline_invitation,
    openobserve_api_management::request::users::delete_bulk,
    openobserve_api_management::request::users::get_presigned_url,
    openobserve_api_management::request::users::list_invitations,
    openobserve_api_management::request::users::list_roles,
    openobserve_api_pipelines::request::enrichment_table::get_all_enrichment_table_statuses,
    openobserve_api_pipelines::request::functions::delete_function_bulk,
    openobserve_api_pipelines::request::pipeline::delete_pipeline_bulk,
    openobserve_api_search::promql::format_query_post,
    openobserve_api_search::promql::labels_post,
    openobserve_api_search::promql::query_exemplars_post,
    openobserve_api_search::promql::query_post,
    openobserve_api_search::promql::query_range_post,
    openobserve_api_search::promql::series_post,
    openobserve_api_search::search::multi_streams::around_multi,
    openobserve_api_search::search::multi_streams::search_multi,
    openobserve_api_search::search::multi_streams::search_multi_stream,
    openobserve_api_search::search::result_schema,
    openobserve_api_search::traces::get_latest_traces_stream,
))]
struct StatusPagePaths;

#[cfg(feature = "enterprise")]
#[derive(OpenApi)]
#[openapi(tags(
    (name = "AutoObserve", description = "Monitoring coverage, suggestions and entity marks from the AutoObserve engine (enterprise)"),
    (name = "AutoResolve", description = "Runs that plan changes through registered MCP connections and make them after a person approves (enterprise)"),
    (name = "AI Factory", description = "Power, GPU, workload and tenant views of an AI factory, and their settings (enterprise)"),
    (name = "Secrets", description = "Org secrets and the backends they point into; values are write-only and never returned (enterprise)"),
))]
#[openapi(components(schemas(
    openobserve_api_management::models::experiments::ExperimentResultRowSortBody,
    o2_enterprise::enterprise::ai::toolsets::ToolsetResponse,
    o2_enterprise::enterprise::ai::toolsets::ToolsetListResponse,
    o2_enterprise::enterprise::ai::toolsets::ToolsetStatus,
    o2_enterprise::enterprise::ai::toolsets::ToolsetState,
    o2_enterprise::enterprise::ai::toolsets::ToolsetKind,
    openobserve_api_management::request::ai::toolsets::ToolsetPatch,
    openobserve_api_management::request::ai::toolsets::ToolsetTestResult,
    openobserve_api_management::request::ai::toolsets::ToolsetTestError,
    openobserve_api_management::request::ai::toolsets::OAuthStartResponse,
    openobserve_api_management::request::ai::toolsets::OAuthExchangeRequest,
    openobserve_api_management::request::ai::toolsets::OAuthExchangeResponse,
    openobserve_api_management::request::ai::toolsets::OAuthDisconnectResponse,
    openobserve_api_management::request::ai::toolsets::OAuthRedirectUri,
    openobserve_api_management::request::ai::toolsets::SharedAppDeleteResponse,
    o2_enterprise::enterprise::ai::toolsets::shared_app::SharedAppInput,
    o2_enterprise::enterprise::ai::toolsets::shared_app::SharedAppView,
    o2_enterprise::enterprise::ai::toolsets::shared_app::SharedAppsView,
    o2_enterprise::enterprise::ai::toolsets::shared_app::SharedAppsSettings,
    o2_enterprise::enterprise::ai::toolsets::shared_app::AvailableSharedApps,
    openobserve_api_management::request::ai::settings::SettingsView,
    openobserve_api_management::request::ai::settings::Enforced,
    openobserve_api_management::request::ai::settings::MemberSettingsView,
    openobserve_api_management::request::ai::settings::SettingsUpdate,
    common::meta::organization::AiPermissionTier,
    common::meta::organization::AiDataSharingLevel,
    openobserve_api_management::request::ai::grants::GrantView,
    openobserve_api_management::request::ai::activity::ActivityPage,
    openobserve_api_management::request::ai::activity::ActivityRow,
    openobserve_api_management::request::ai::activity::Target,
    openobserve_api_management::request::ai::activity::Approval,
    openobserve_api_management::request::ai::activity::ActionResult,
    openobserve_api_management::request::ai::activity::Undo,
    openobserve_api_management::request::ai::activity::UndoResponse,
    openobserve_api_management::request::ai::access_requests::AccessRequestBody,
    openobserve_api_management::request::ai::access_requests::AccessRequestAccepted,
    o2_enterprise::enterprise::password_policy::lockout::LockoutState,
    openobserve_api_management::request::users::UserDetailsResponse,
    openobserve_api_management::request::alerts::incidents::RcaResumedResponse,
    openobserve_core::alerts::rca_resume::ResumeStep,
)))]
struct EnterpriseExperimentApiDoc;

#[cfg(feature = "enterprise")]
#[derive(OpenApi)]
#[openapi(paths(
    openobserve_api_management::request::security::cases::get_case_settings,
    openobserve_api_management::request::security::cases::update_case_settings,
    openobserve_api_management::request::security::cases::lookup_cases,
    openobserve_api_management::request::security::cases::promote_to_case,
    openobserve_api_management::request::security::cases::escalate_case,
    openobserve_api_management::request::security::triage::search_cases,
    openobserve_api_management::request::security::triage::bulk_update,
    openobserve_api_management::request::security::triage::merge_cases,
    openobserve_api_management::request::security::tuning::list_exceptions,
    openobserve_api_management::request::security::tuning::create_exception,
    openobserve_api_management::request::security::tuning::update_exception,
    openobserve_api_management::request::security::tuning::delete_exception,
    openobserve_api_management::request::security::tuning::list_allowlists,
    openobserve_api_management::request::security::tuning::put_allowlist,
    openobserve_api_management::request::security::tuning::delete_allowlist,
    openobserve_api_management::request::security::tuning::list_suppressions,
    openobserve_api_management::request::security::tuning::create_suppression,
    openobserve_api_management::request::security::tuning::delete_suppression,
    openobserve_api_management::request::security::audit::list_security_audit,
    openobserve_api_management::request::security::investigate::list_entities,
    openobserve_api_management::request::security::investigate::get_entity_graph,
    openobserve_api_management::request::security::investigate::get_entity_detail,
    openobserve_api_management::request::security::investigate::score_users,
    openobserve_api_management::request::security::investigate::search_events,
    openobserve_api_management::request::security::intel::sweep,
    openobserve_api_management::request::security::intel::sightings,
    openobserve_api_management::request::security::intel::validate,
    openobserve_api_management::request::security::list_ocsf_packs,
    openobserve_api_management::request::security::sources::list_sources,
    openobserve_api_management::request::security::sources::list_source_types,
    openobserve_api_management::request::security::sources::match_source,
    openobserve_api_management::request::security::sources::classify_sources,
    openobserve_api_management::request::security::sources::attach_pack,
    openobserve_api_management::request::security::sources::detach_pack,
    openobserve_api_management::request::security::sources::set_inclusion,
    openobserve_api_management::request::security::sources::set_source_type,
    openobserve_api_management::request::security::sources::get_source_schema,
    openobserve_api_management::request::security::sigma::get_catalog,
    openobserve_api_management::request::security::sigma::compile,
    openobserve_api_management::request::security::sigma::get_mitre_coverage,
    openobserve_api_management::request::security::sigma::get_detection_evidence,
    openobserve_api_management::request::slack::insights::get_insights_settings,
    openobserve_api_management::request::slack::insights::put_insights_settings,
    openobserve_api_management::request::security::detections::update_detection,
    openobserve_api_management::request::security::detections::preview_detection,
))]
struct EnterpriseSecurityPaths;

#[cfg(feature = "enterprise")]
#[derive(OpenApi)]
#[openapi(paths(
    openobserve_api_management::request::prompts::list_prompts,
    openobserve_api_management::request::prompts::create_prompt,
    openobserve_api_management::request::prompts::match_prompts,
    openobserve_api_management::request::prompts::resolve_prompt,
    openobserve_api_management::request::prompts::get_prompt_settings,
    openobserve_api_management::request::prompts::update_prompt_settings,
    openobserve_api_management::request::prompts::update_prompt_secret,
    openobserve_api_management::request::prompts::get_prompt,
    openobserve_api_management::request::prompts::update_prompt,
    openobserve_api_management::request::prompts::archive_prompt,
    openobserve_api_management::request::prompts::list_prompt_versions,
    openobserve_api_management::request::prompts::create_prompt_version,
    openobserve_api_management::request::prompts::get_prompt_version,
    openobserve_api_management::request::prompts::list_prompt_activity,
    openobserve_api_management::request::prompts::move_prompt_label,
    openobserve_api_management::request::prompts::delete_prompt_label,
    openobserve_api_management::request::experiments::preview_experiment,
    openobserve_api_management::request::experiments::create_experiment,
    openobserve_api_management::request::experiments::list_experiments,
    openobserve_api_management::request::experiments::compare_experiments,
    openobserve_api_management::request::experiments::get_experiment,
    openobserve_api_management::request::experiments::list_experiment_result_rows,
    openobserve_api_management::request::experiments::get_experiment_row,
    openobserve_api_management::request::experiments::retry_experiment_slot,
    openobserve_api_management::request::experiments::cancel_experiment,
    openobserve_api_management::request::experiments::retry_experiment,
    openobserve_api_management::request::experiments::clone_experiment,
    openobserve_api_management::request::experiments::delete_experiment,
    openobserve_api_management::request::experiments::set_experiment_baseline,
    openobserve_api_management::request::experiments::clear_experiment_baseline,
    openobserve_api_management::request::playground::share_playground_snapshot,
    openobserve_api_management::request::playground::get_playground_snapshot,
    openobserve_api_management::request::playground::run_playground_cell,
    openobserve_api_management::request::playground::score_playground_cell,
    openobserve_api_management::request::remote_tasks::list_remote_tasks,
    openobserve_api_management::request::remote_tasks::create_remote_task,
    openobserve_api_management::request::remote_tasks::test_remote_task,
    openobserve_api_management::request::remote_tasks::get_remote_task,
    openobserve_api_management::request::remote_tasks::list_remote_task_versions,
    openobserve_api_management::request::remote_tasks::get_remote_task_stats,
    openobserve_api_management::request::remote_tasks::save_remote_task_draft,
    openobserve_api_management::request::remote_tasks::get_remote_task_draft,
    openobserve_api_management::request::remote_tasks::discard_remote_task_draft,
    openobserve_api_management::request::remote_tasks::publish_remote_task,
    openobserve_api_management::request::remote_tasks::delete_remote_task,
    openobserve_api_management::request::remote_tasks::test_run_remote_task,
    openobserve_api_management::request::remote_tasks::replace_remote_task_auth_secret,
    openobserve_api_management::request::remote_tasks::revoke_remote_task_auth_secret,
    openobserve_api_management::request::remote_tasks::replace_remote_task_header_secret,
    openobserve_api_management::request::remote_tasks::revoke_remote_task_header_secret,
    openobserve_api_management::request::remote_tasks::get_remote_task_signing_status,
    openobserve_api_management::request::remote_tasks::rotate_remote_task_signing_secret,
    openobserve_api_management::request::remote_tasks::test_remote_task_signing_candidate,
    openobserve_api_management::request::remote_tasks::activate_remote_task_signing_candidate,
    openobserve_api_management::request::remote_tasks::end_remote_task_signing_grace,
    openobserve_api_management::request::remote_tasks::revoke_remote_task_signing_secret,
))]
struct EnterpriseLlmEvalPaths;

#[cfg(feature = "enterprise")]
#[derive(OpenApi)]
#[openapi(paths(
    openobserve_api_management::request::users::get,
    openobserve_api_management::request::organization::password_policy::get_policy,
    openobserve_api_management::request::organization::password_policy::set_policy,
    openobserve_api_management::request::organization::password_policy::get_password_complexity,
    openobserve_api_management::request::alert_calibration::config::get_alert_calibration_config,
    openobserve_api_management::request::alert_calibration::config::update_alert_calibration_config,
    openobserve_api_management::request::alert_calibration::digests::run_alert_calibration,
    openobserve_api_management::request::alert_calibration::digests::get_status,
    openobserve_api_management::request::alert_calibration::digests::list_runs,
    openobserve_api_management::request::alert_calibration::digests::list_runs_for_alert,
    openobserve_api_management::request::alert_calibration::digests::get_run_records,
    openobserve_api_management::request::alert_calibration::digests::count_findings_by_rule,
    openobserve_api_management::request::alert_calibration::dismissals::list_dismissals,
    openobserve_api_management::request::alert_calibration::dismissals::dismiss_finding,
    openobserve_api_management::request::alert_calibration::dismissals::reopen_dismissal,
    openobserve_api_management::request::db_monitoring::handler::get_dbm_deadlocks,
    openobserve_api_management::request::db_monitoring::handler::get_dbm_blocking,
    openobserve_api_management::request::db_monitoring::handler::get_dbm_table_health,
    openobserve_api_management::request::ai_factory::handler::get_overview,
    openobserve_api_management::request::ai_factory::handler::get_attribution,
    openobserve_api_management::request::ai_factory::handler::get_racks,
    openobserve_api_management::request::ai_factory::handler::get_rack,
    openobserve_api_management::request::ai_factory::handler::get_host,
    openobserve_api_management::request::ai_factory::handler::get_gpu,
    openobserve_api_management::request::ai_factory::handler::get_workloads,
    openobserve_api_management::request::ai_factory::handler::get_workload,
    openobserve_api_management::request::ai_factory::handler::get_tenants,
    openobserve_api_management::request::ai_factory::handler::get_tenant,
    openobserve_api_management::request::ai_factory::handler::get_incident_impact,
    openobserve_api_management::request::ai_factory::settings::get_ai_factory_settings,
    openobserve_api_management::request::ai_factory::settings::put_ai_factory_settings,
    openobserve_api_management::request::ai_factory::dashboards::get_ai_factory_dashboard,
    openobserve_api_management::request::anomaly_detection::list_configs,
    openobserve_api_management::request::anomaly_detection::get_config,
    openobserve_api_management::request::anomaly_detection::create_config,
    openobserve_api_management::request::anomaly_detection::update_config,
    openobserve_api_management::request::anomaly_detection::delete_config,
    openobserve_api_management::request::anomaly_detection::train_model,
    openobserve_api_management::request::anomaly_detection::cancel_training,
    openobserve_api_management::request::anomaly_detection::detect_anomalies,
    openobserve_api_management::request::anomaly_detection::get_detection_history,
    openobserve_api_management::request::anomaly_detection::get_explore,
    openobserve_api_management::request::alerts::history::get_all_anomaly_history,
    openobserve_api_management::request::alerts::history_summary::get_alert_history_summary,
    openobserve_api_management::request::workflows::save_workflow,
    openobserve_api_management::request::workflows::list_workflows,
    openobserve_api_management::request::workflows::move_workflows,
    openobserve_api_management::request::workflows::delete_workflows,
    openobserve_api_management::request::workflows::update_workflows,
    openobserve_api_management::request::workflows::test_workflow,
    openobserve_api_management::request::workflows::trigger_workflow,
    openobserve_api_management::request::workflows::get_workflow_errors,
    openobserve_api_management::request::workflows::retry_workflow,
    openobserve_api_management::request::workflows::enable_workflow,
    openobserve_api_management::request::workflows::get_workflow_history,
    openobserve_api_management::request::workflows::promote_draft,
))]
struct EnterpriseOpsPaths;

#[cfg(feature = "enterprise")]
#[derive(OpenApi)]
#[openapi(paths(
    crate::handler::http::request::ratelimit::api_modules,
    openobserve_api_management::request::ai::access_requests::create_access_request,
    openobserve_api_management::request::ai::activity::list_activity,
    openobserve_api_management::request::ai::activity::undo_action,
    openobserve_api_management::request::ai::branch::branch,
    openobserve_api_management::request::ai::handoff::handoff_summary,
    openobserve_api_management::request::ai::seeded::create_seeded,
    openobserve_api_management::request::ai::capabilities::get_capabilities,
    openobserve_api_management::request::ai::capabilities::test_capabilities,
    openobserve_api_management::request::ai::events::events,
    crate::handler::http::request::mcp_oauth::admin::list_my_grants,
    crate::handler::http::request::mcp_oauth::admin::revoke_my_grant,
    crate::handler::http::request::mcp_oauth::admin::narrow_my_grant,
    crate::handler::http::request::mcp_oauth::admin::list_grants,
    crate::handler::http::request::mcp_oauth::admin::revoke_all_grants,
    crate::handler::http::request::mcp_oauth::admin::revoke_grant,
    crate::handler::http::request::mcp_oauth::admin::narrow_grant,
    crate::handler::http::request::mcp_oauth::admin::revoke_user_grants,
    crate::handler::http::request::mcp_oauth::admin::get_policy,
    crate::handler::http::request::mcp_oauth::admin::put_policy,
    crate::handler::http::request::mcp_oauth::admin::get_blocked_domains,
    crate::handler::http::request::mcp_oauth::admin::put_blocked_domains,
    openobserve_api_management::request::ai::chat::cancel,
    openobserve_api_management::request::ai::chat::steer,
    openobserve_api_management::request::ai::chat::chat,
    openobserve_api_management::request::ai::chat::chat_stream,
    openobserve_api_management::request::ai::chat::confirm_action,
    openobserve_api_management::request::ai::chat::feedback,
    openobserve_api_management::request::ai::chats::delete,
    openobserve_api_management::request::ai::chats::delete_all,
    openobserve_api_management::request::ai::chats::get,
    openobserve_api_management::request::ai::chats::import,
    openobserve_api_management::request::ai::chats::list,
    openobserve_api_management::request::ai::chats::rename,
    openobserve_api_management::request::ai::memory::accept_org_memory_revision,
    openobserve_api_management::request::ai::memory::resync_memory,
    openobserve_api_management::request::ai::memory::accept_pending_memory_edits,
    openobserve_api_management::request::ai::memory::accept_toolset_memory_revision,
    openobserve_api_management::request::ai::memory::agent_edits,
    openobserve_api_management::request::ai::memory::delete_my_memory,
    openobserve_api_management::request::ai::memory::discard_org_memory_revision,
    openobserve_api_management::request::ai::memory::discard_pending_memory_edits,
    openobserve_api_management::request::ai::memory::discard_toolset_memory_revision,
    openobserve_api_management::request::ai::memory::get_my_memory,
    openobserve_api_management::request::ai::memory::get_my_memory_revision,
    openobserve_api_management::request::ai::memory::get_org_memory,
    openobserve_api_management::request::ai::memory::get_org_memory_revision,
    openobserve_api_management::request::ai::memory::get_toolset_memory,
    openobserve_api_management::request::ai::memory::get_toolset_memory_revision,
    openobserve_api_management::request::ai::memory::list_my_memory_revisions,
    openobserve_api_management::request::ai::memory::list_org_memory_revisions,
    openobserve_api_management::request::ai::memory::list_pending_memory_edits,
    openobserve_api_management::request::ai::memory::list_toolset_memory_revisions,
    openobserve_api_management::request::ai::memory::revert_my_memory,
    openobserve_api_management::request::ai::memory::revert_org_memory,
    openobserve_api_management::request::ai::memory::revert_toolset_memory,
    openobserve_api_management::request::ai::memory::update_my_memory,
    openobserve_api_management::request::ai::memory::update_org_memory,
    openobserve_api_management::request::ai::memory::update_toolset_memory,
    openobserve_api_management::request::ai::chats::stream_turn,
    openobserve_api_management::request::ai::grants::delete_grant,
    openobserve_api_management::request::ai::grants::list_grants,
    openobserve_api_management::request::ai::settings::get_settings,
    openobserve_api_management::request::ai::settings::put_settings,
    openobserve_api_management::request::ai::shares::create,
    openobserve_api_management::request::ai::shares::fork,
    openobserve_api_management::request::ai::shares::get_shared,
    openobserve_api_management::request::ai::shares::list_for_chat,
    openobserve_api_management::request::ai::shares::list_mine,
    openobserve_api_management::request::ai::shares::revoke,
    openobserve_api_management::request::ai::shares::update,
    openobserve_api_management::request::ai::toolsets::create,
    openobserve_api_management::request::ai::toolsets::delete,
    openobserve_api_management::request::ai::toolsets::discover,
    openobserve_api_management::request::ai::toolsets::resync,
    openobserve_api_management::request::ai::toolsets::prebuilt,
    openobserve_api_management::request::ai::toolsets::get,
    openobserve_api_management::request::ai::toolsets::list,
    openobserve_api_management::request::ai::toolsets::list_for_agent,
    openobserve_api_management::request::ai::toolsets::patch,
    openobserve_api_management::request::ai::toolsets::test,
    openobserve_api_management::request::ai::toolsets::oauth_start,
    openobserve_api_management::request::ai::toolsets::oauth_exchange,
    openobserve_api_management::request::ai::toolsets::oauth_disconnect,
    openobserve_api_management::request::ai::toolsets::oauth_redirect_uri,
    openobserve_api_management::request::ai::toolsets::shared_apps,
    openobserve_api_management::request::ai::toolsets::save_shared_app,
    openobserve_api_management::request::ai::toolsets::delete_shared_app,
    openobserve_api_management::request::ai::toolsets::shared_apps_settings,
    openobserve_api_management::request::ai::toolsets::available_shared_apps,
    openobserve_api_management::request::ai::toolsets::update,
))]
struct EnterpriseAiPaths;

#[cfg(feature = "enterprise")]
#[derive(OpenApi)]
#[openapi(paths(
    openobserve_api_management::request::annotation_queues::archive_annotation_queue_items,
    openobserve_api_management::request::annotation_queues::clear_annotation_queue_items,
    openobserve_api_management::request::annotation_queues::create_annotation_queue,
    openobserve_api_management::request::annotation_queues::delete_annotation_queue,
    openobserve_api_management::request::annotation_queues::enqueue_annotation_queue_item,
    openobserve_api_management::request::annotation_queues::get_annotation_queue,
    openobserve_api_management::request::annotation_queues::get_annotation_queue_item,
    openobserve_api_management::request::annotation_queues::list_annotation_queue_item_reviews,
    openobserve_api_management::request::annotation_queues::list_annotation_queue_items,
    openobserve_api_management::request::annotation_queues::list_annotation_queues,
    openobserve_api_management::request::annotation_queues::review_annotation_queue_item,
    openobserve_api_management::request::annotation_queues::update_annotation_queue,
    openobserve_api_management::request::annotations::annotate_target,
    openobserve_api_management::request::datasets::create_dataset,
    openobserve_api_management::request::datasets::delete_dataset,
    openobserve_api_management::request::datasets::delete_dataset_item,
    openobserve_api_management::request::datasets::get_dataset,
    openobserve_api_management::request::datasets::get_dataset_item_versions,
    openobserve_api_management::request::datasets::get_dataset_snapshot_rows,
    openobserve_api_management::request::datasets::import_dataset_items,
    openobserve_api_management::request::datasets::list_dataset_items,
    openobserve_api_management::request::datasets::list_datasets,
    openobserve_api_management::request::datasets::push_annotation_queue_item_to_dataset,
    openobserve_api_management::request::datasets::push_dataset_item,
    openobserve_api_management::request::datasets::update_dataset,
    openobserve_api_management::request::datasets::update_dataset_item,
    openobserve_api_management::request::datasets::upsert_dataset_items,
    openobserve_api_management::request::discovery::list_discovery_items,
    openobserve_api_management::request::domain_management::get_domain_management_config,
    openobserve_api_management::request::domain_management::set_domain_management_config,
    openobserve_api_management::request::eval_jobs::activate_eval_job,
    openobserve_api_management::request::eval_jobs::archive_eval_job,
    openobserve_api_management::request::eval_jobs::create_eval_job,
    openobserve_api_management::request::eval_jobs::delete_eval_job,
    openobserve_api_management::request::eval_jobs::get_eval_job,
    openobserve_api_management::request::eval_jobs::list_eval_jobs,
    openobserve_api_management::request::eval_jobs::manual_eval_job,
    openobserve_api_management::request::eval_jobs::pause_eval_job,
    openobserve_api_management::request::eval_jobs::resume_eval_job,
    openobserve_api_management::request::eval_jobs::update_eval_job,
    openobserve_api_management::request::experiments::finalize_experiment,
    openobserve_api_management::request::experiments::list_experiment_slots,
    openobserve_api_management::request::experiments::submit_experiment_records,
    openobserve_api_management::request::license::get_license_info,
    openobserve_api_management::request::license::refresh_license_limits,
    openobserve_api_management::request::license::rotate_license_key,
    openobserve_api_management::request::license::store_license,
))]
struct EnterpriseDatasetPaths;

#[cfg(feature = "enterprise")]
#[derive(OpenApi)]
#[openapi(paths(
    openobserve_api_management::request::oncall::acknowledge_response,
    openobserve_api_management::request::oncall::add_member,
    openobserve_api_management::request::oncall::add_note,
    openobserve_api_management::request::oncall::apply_schedule_preset,
    openobserve_api_management::request::oncall::cause_analytics,
    openobserve_api_management::request::oncall::confirm_contact_code,
    openobserve_api_management::request::oncall::confirm_recovery,
    openobserve_api_management::request::oncall::create_override,
    openobserve_api_management::request::oncall::create_ownership_rule,
    openobserve_api_management::request::oncall::create_team,
    openobserve_api_management::request::oncall::create_unavailability,
    openobserve_api_management::request::oncall::delete_contact,
    openobserve_api_management::request::oncall::delete_override,
    openobserve_api_management::request::oncall::delete_ownership_rule,
    openobserve_api_management::request::oncall::delete_team,
    openobserve_api_management::request::oncall::delete_telephony,
    openobserve_api_management::request::oncall::delete_unavailability,
    openobserve_api_management::request::oncall::dismiss_unrouted_signal,
    openobserve_api_management::request::oncall::escalate_response,
    openobserve_api_management::request::oncall::get_contact,
    openobserve_api_management::request::oncall::get_escalation_preview,
    openobserve_api_management::request::oncall::get_escalation_progress,
    openobserve_api_management::request::oncall::get_leave_impact,
    openobserve_api_management::request::oncall::get_team_delete_blocker,
    openobserve_api_management::request::oncall::get_policy,
    openobserve_api_management::request::oncall::get_prior_causes,
    openobserve_api_management::request::oncall::get_resolved_schedule,
    openobserve_api_management::request::oncall::get_response,
    openobserve_api_management::request::oncall::get_response_history,
    openobserve_api_management::request::oncall::get_response_report,
    openobserve_api_management::request::oncall::get_routing_config,
    openobserve_api_management::request::oncall::get_schedule,
    openobserve_api_management::request::oncall::get_team,
    openobserve_api_management::request::oncall::get_team_channel,
    openobserve_api_management::request::oncall::get_team_load,
    openobserve_api_management::request::oncall::get_team_overview,
    openobserve_api_management::request::oncall::get_team_reachability,
    openobserve_api_management::request::oncall::get_telephony,
    openobserve_api_management::request::oncall::get_telephony_status,
    openobserve_api_management::request::oncall::handoff_response,
    openobserve_api_management::request::oncall::list_coverage_gaps,
    openobserve_api_management::request::oncall::list_deliveries,
    openobserve_api_management::request::oncall::list_escalation_progress,
    openobserve_api_management::request::oncall::list_members,
    openobserve_api_management::request::oncall::list_my_deliveries,
    openobserve_api_management::request::oncall::list_my_teams,
    openobserve_api_management::request::oncall::list_overrides,
    openobserve_api_management::request::oncall::list_ownership_rule_stats,
    openobserve_api_management::request::oncall::list_ownership_rules,
    openobserve_api_management::request::oncall::list_responses,
    openobserve_api_management::request::oncall::list_responses_for_incident,
    openobserve_api_management::request::oncall::list_schedule_presets,
    openobserve_api_management::request::oncall::list_team_config_risks,
    openobserve_api_management::request::oncall::list_team_context,
    openobserve_api_management::request::oncall::list_teams,
    openobserve_api_management::request::oncall::list_unavailability,
    openobserve_api_management::request::oncall::list_unrouted_signals,
    openobserve_api_management::request::oncall::mark_deliveries_read,
    openobserve_api_management::request::oncall::preview_resolved_schedule,
    openobserve_api_management::request::oncall::preview_routing,
    openobserve_api_management::request::oncall::promote_to_incident,
    openobserve_api_management::request::oncall::put_telephony,
    openobserve_api_management::request::oncall::remove_member,
    openobserve_api_management::request::oncall::resolve_response,
    openobserve_api_management::request::oncall::send_contact_code,
    openobserve_api_management::request::oncall::send_test_page,
    openobserve_api_management::request::oncall::set_contact,
    openobserve_api_management::request::oncall::set_policy,
    openobserve_api_management::request::oncall::set_routing_config,
    openobserve_api_management::request::oncall::set_schedule,
    openobserve_api_management::request::oncall::set_team_channel,
    openobserve_api_management::request::oncall::snooze_response,
    openobserve_api_management::request::oncall::test_team_slack_channel,
    openobserve_api_management::request::oncall::unacknowledge_response,
    openobserve_api_management::request::oncall::unsnooze_response,
    openobserve_api_management::request::oncall::update_ownership_rule,
    openobserve_api_management::request::oncall::update_team,
    openobserve_api_management::request::oncall::who_is_on_call,
))]
struct EnterpriseOnCallPaths;

#[cfg(feature = "enterprise")]
#[derive(OpenApi)]
#[openapi(paths(
    openobserve_api_management::request::organization::storage::get,
    openobserve_api_management::request::organization::storage::save,
    openobserve_api_management::request::organization::storage::update,
    openobserve_api_management::request::providers::create_provider,
    openobserve_api_management::request::providers::delete_provider,
    openobserve_api_management::request::providers::get_provider,
    openobserve_api_management::request::providers::list_providers,
    openobserve_api_management::request::providers::test_provider_config,
    openobserve_api_management::request::providers::update_provider,
    openobserve_api_management::request::quality::get_quality_timeline,
    openobserve_api_management::request::quality::list_quality_scores,
    openobserve_api_management::request::quality::list_quality_summaries,
    openobserve_api_management::request::score_configs::create_score_config,
    openobserve_api_management::request::score_configs::delete_score_config,
    openobserve_api_management::request::score_configs::ensure_score_config,
    openobserve_api_management::request::score_configs::get_score_config,
    openobserve_api_management::request::score_configs::list_score_config_versions,
    openobserve_api_management::request::score_configs::list_score_configs,
    openobserve_api_management::request::score_configs::update_score_config,
    openobserve_api_management::request::scorers::create_scorer,
    openobserve_api_management::request::scorers::delete_scorer,
    openobserve_api_management::request::scorers::get_scorer,
    openobserve_api_management::request::scorers::list_scorer_versions,
    openobserve_api_management::request::scorers::list_scorers,
    openobserve_api_management::request::scorers::preview_llm_judge_output_schema,
    openobserve_api_management::request::scorers::test_scorer,
    openobserve_api_management::request::scorers::update_scorer,
    openobserve_api_management::request::synthetics::agent_setup,
    openobserve_api_management::request::users::service_accounts::exchange_token,
    openobserve_api_pipelines::request::re_pattern::delete,
    openobserve_api_pipelines::request::re_pattern::delete_bulk,
    openobserve_api_pipelines::request::re_pattern::get,
    openobserve_api_pipelines::request::re_pattern::get_built_in_patterns,
    openobserve_api_pipelines::request::re_pattern::list,
    openobserve_api_pipelines::request::re_pattern::save,
    openobserve_api_pipelines::request::re_pattern::test,
    openobserve_api_pipelines::request::re_pattern::update,
    openobserve_api_search::search::query_manager::cancel_query,
    openobserve_api_search::search::query_manager::query_status,
    openobserve_api_search::search::search_inspector::get_search_profile,
    openobserve_core::traces::agent_signals::api::compare_agent_versions,
    openobserve_core::traces::agent_signals::api::get_agent_signals,
    openobserve_core::traces::service_graph::api::get_edge_history,
    openobserve_api_management::request::autoobserve::entity_types,
    openobserve_api_management::request::autoobserve::coverage,
    openobserve_api_management::request::autoobserve::coverage_history,
    openobserve_api_management::request::autoobserve::writable_folders,
    openobserve_api_management::request::autoobserve::stream_volume,
    openobserve_api_management::request::autoobserve::suggestions,
    openobserve_api_management::request::autoobserve::decisions::preview_decision,
    openobserve_api_management::request::autoobserve::decisions::decide,
    openobserve_api_management::request::autoobserve::decisions::undo_decision,
    openobserve_api_management::request::autoobserve::decisions::list_decisions,
    openobserve_api_management::request::autoobserve::list_marks,
    openobserve_api_management::request::autoobserve::put_mark,
    openobserve_api_management::request::autoobserve::delete_mark,
    openobserve_api_management::request::autoobserve::incidents::list_incidents,
    openobserve_api_management::request::autoobserve::review::get_review,
    openobserve_api_management::request::autoobserve::review::put_verdict,
    openobserve_api_management::request::autoobserve::paging::get_paging_settings,
    openobserve_api_management::request::autoobserve::paging::put_paging_settings,
    openobserve_api_management::request::autoresolve::runs::get_summary,
    openobserve_api_management::request::autoresolve::runs::list_runs,
    openobserve_api_management::request::autoresolve::runs::get_incident,
    openobserve_api_management::request::autoresolve::runs::start_run,
    openobserve_api_management::request::autoresolve::runs::get_run,
    openobserve_api_management::request::autoresolve::runs::get_run_live_stream,
    openobserve_api_management::request::autoresolve::runs::approve_run,
    openobserve_api_management::request::autoresolve::runs::decline_run,
    openobserve_api_management::request::autoresolve::runs::replan_run,
    openobserve_api_management::request::autoresolve::runs::post_verdict,
    openobserve_api_management::request::autoresolve::runs::add_connection,
    openobserve_api_management::request::autoresolve::internal::post_plan,
    openobserve_api_management::request::autoresolve::internal::post_outcome,
    openobserve_api_management::request::autoresolve::internal::consume_step,
    openobserve_api_management::request::autoresolve::internal::post_step_result,
    openobserve_api_management::request::autoresolve::saved::list_saved,
    openobserve_api_management::request::autoresolve::saved::create_saved,
    openobserve_api_management::request::autoresolve::saved::get_saved,
    openobserve_api_management::request::autoresolve::saved::update_saved,
    openobserve_api_management::request::autoresolve::saved::delete_saved,
    openobserve_api_management::request::autoresolve::saved::set_saved_trigger,
    openobserve_api_management::request::autoresolve::saved::run_saved,
    openobserve_api_management::request::autoresolve::saved::list_corrections,
    openobserve_api_management::request::autoresolve::saved::remove_correction,
    o2_enterprise::enterprise::secret_store::handlers::list_secrets,
    o2_enterprise::enterprise::secret_store::handlers::create_secret,
    o2_enterprise::enterprise::secret_store::handlers::get_secret,
    o2_enterprise::enterprise::secret_store::handlers::update_secret,
    o2_enterprise::enterprise::secret_store::handlers::delete_secret,
    o2_enterprise::enterprise::secret_store::handlers::list_backends,
    o2_enterprise::enterprise::secret_store::handlers::create_backend,
    o2_enterprise::enterprise::secret_store::handlers::update_backend,
    o2_enterprise::enterprise::secret_store::handlers::delete_backend,
    o2_enterprise::enterprise::secret_store::handlers::test_backend,
))]
struct EnterpriseAutoPaths;

/// Cloud builds never mount the workflow HTTP-trigger routes, so they stay out of its spec.
#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
#[derive(OpenApi)]
#[openapi(paths(
    openobserve_api_management::request::workflows::http_trigger::get_http_trigger,
    openobserve_api_management::request::workflows::http_trigger::put_http_trigger,
    openobserve_api_management::request::workflows::http_trigger::delete_http_trigger,
    openobserve_api_management::request::workflows::http_trigger::rotate_http_credential,
    openobserve_api_management::request::workflows::http_trigger::revoke_http_credential,
    openobserve_api_management::request::workflows::http_trigger::reveal_http_credential_secret,
    openobserve_api_management::request::workflows::http_trigger::test_http_trigger,
))]
struct WorkflowHttpTriggerApiDoc;

#[cfg(feature = "cloud")]
#[derive(OpenApi)]
#[openapi(paths(
    openobserve_api_management::request::organization::org::get_paid_overage_status,
    openobserve_api_management::request::organization::org::set_paid_overage_status,
    openobserve_api_management::request::alerts::slack_oauth::exchange,
    openobserve_api_management::request::alerts::slack_oauth::start,
    openobserve_api_management::request::cloud::aws_marketplace::activation_status,
    openobserve_api_management::request::cloud::aws_marketplace::link_subscription,
    openobserve_api_management::request::cloud::azure_marketplace::link_subscription,
    openobserve_api_management::request::cloud::billings::create_billing_portal_session,
    openobserve_api_management::request::cloud::billings::create_checkout_session,
    openobserve_api_management::request::cloud::billings::get_ai_usage,
    openobserve_api_management::request::cloud::billings::list_invoices,
    openobserve_api_management::request::cloud::billings::list_subscription,
    openobserve_api_management::request::cloud::billings::process_session_detail,
    openobserve_api_management::request::cloud::billings::unsubscribe,
    openobserve_api_management::request::cloud::org_usage::get_org_usage,
    openobserve_api_management::request::org_domains::approve_request,
    openobserve_api_management::request::org_domains::delete_linked_domain,
    openobserve_api_management::request::org_domains::get_linked_domain,
    openobserve_api_management::request::org_domains::link_domain,
    openobserve_api_management::request::org_domains::list_requests,
    openobserve_api_management::request::org_domains::raise_request,
    openobserve_api_management::request::org_domains::reject_request,
    openobserve_api_management::request::org_domains::verify_domain,
    openobserve_api_management::request::organization::billing_group::accept,
    openobserve_api_management::request::organization::billing_group::check_members,
    openobserve_api_management::request::organization::billing_group::check_membership,
    openobserve_api_management::request::organization::billing_group::invite,
    openobserve_api_management::request::organization::billing_group::leave_group,
    openobserve_api_management::request::organization::billing_group::list_invites,
    openobserve_api_management::request::organization::billing_group::reject,
    openobserve_api_management::request::organization::billing_group::remove_member,
    openobserve_api_management::request::organization::org::accept_org_invite,
    openobserve_api_management::request::organization::org::all_organizations,
    openobserve_api_management::request::organization::org::create_external_contract,
    openobserve_api_management::request::organization::org::delete_org_invite,
    openobserve_api_management::request::organization::org::enable_org_storage,
    openobserve_api_management::request::organization::org::extend_external_contract,
    openobserve_api_management::request::organization::org::extend_trial_period,
    openobserve_api_management::request::organization::org::generate_org_invite,
    openobserve_api_management::request::organization::org::get_org_invites,
    openobserve_api_management::request::organization::org::initiate_org_deletion,
    openobserve_api_management::request::organization::org::revoke_external_contract,
    openobserve_api_management::request::organization::org::set_quota_usage_limit,
    openobserve_api_management::request::users::all_users,
))]
struct CloudQuotaApiDoc;

/// The OSS build's stubs of enterprise assistant routes.
#[cfg(not(feature = "enterprise"))]
#[derive(OpenApi)]
#[openapi(paths(openobserve_api_management::request::ai_oss::handoff_summary))]
struct OssAiStubApiDoc;

pub struct SecurityAddon;

impl Modify for SecurityAddon {
    fn modify(&self, openapi: &mut utoipa::openapi::OpenApi) {
        #[cfg(feature = "enterprise")]
        {
            let mut enterprise = assemble(ENTERPRISE_DOC_PARTS);
            openapi
                .tags
                .get_or_insert_with(Vec::new)
                .extend(enterprise.tags.take().unwrap_or_default());
            overlay_doc(openapi, enterprise);
        }
        #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
        overlay_doc(openapi, part::<WorkflowHttpTriggerApiDoc>());
        #[cfg(feature = "cloud")]
        overlay_doc(openapi, part::<CloudQuotaApiDoc>());
        #[cfg(not(feature = "enterprise"))]
        overlay_doc(openapi, part::<OssAiStubApiDoc>());
        // The hand-written history params cannot be cfg-gated, and `siem` is enterprise-only.
        #[cfg(not(feature = "enterprise"))]
        if let Some(params) = openapi
            .paths
            .paths
            .get_mut("/api/v2/{org_id}/alerts/history")
            .and_then(|path| path.get.as_mut())
            .and_then(|op| op.parameters.as_mut())
        {
            params.retain(|param| param.name != "siem");
        }
        opt_out_of_mcp(openapi);
        let cfg = get_config();
        if !cfg.common.base_uri.is_empty() {
            openapi.servers = Some(vec![utoipa::openapi::Server::new(&cfg.common.base_uri)]);
        }
        let components = openapi.components.as_mut().unwrap();
        components.add_security_scheme(
            "Authorization",
            SecurityScheme::ApiKey(utoipa::openapi::security::ApiKey::Header(
                utoipa::openapi::security::ApiKeyValue::new("Authorization"),
            )),
        );
        components.add_security_scheme(
            "BasicAuth",
            SecurityScheme::Http(Http::new(HttpAuthScheme::Basic)),
        );
        components.add_security_scheme(
            "FirehoseAccessKey",
            SecurityScheme::ApiKey(utoipa::openapi::security::ApiKey::Header(
                utoipa::openapi::security::ApiKeyValue::with_description(
                    "X-Amz-Firehose-Access-Key",
                    "base64 of user:password",
                ),
            )),
        );
        components.add_security_scheme(
            "GcpApiKey",
            SecurityScheme::ApiKey(utoipa::openapi::security::ApiKey::Query(
                utoipa::openapi::security::ApiKeyValue::with_description(
                    "API-Key",
                    "base64 of user:password",
                ),
            )),
        );
    }
}

#[cfg(feature = "enterprise")]
pub async fn openapi_info() -> OpenapiInfo {
    let api = ApiDoc::openapi();

    // Group endpoints by tags with full operation details
    let mut tag_operations: OpenapiInfo = std::collections::HashMap::new();

    for (path, path_item) in &api.paths.paths {
        for (method, operation) in [
            (utoipa::openapi::HttpMethod::Get, path_item.get.as_ref()),
            (utoipa::openapi::HttpMethod::Post, path_item.post.as_ref()),
            (utoipa::openapi::HttpMethod::Put, path_item.put.as_ref()),
            (
                utoipa::openapi::HttpMethod::Delete,
                path_item.delete.as_ref(),
            ),
            (utoipa::openapi::HttpMethod::Patch, path_item.patch.as_ref()),
            (utoipa::openapi::HttpMethod::Head, path_item.head.as_ref()),
            (
                utoipa::openapi::HttpMethod::Options,
                path_item.options.as_ref(),
            ),
            (utoipa::openapi::HttpMethod::Trace, path_item.trace.as_ref()),
        ]
        .into_iter()
        .filter_map(|(method, op)| op.map(|operation| (method, operation)))
        {
            let tags = operation
                .tags
                .clone()
                .unwrap_or_else(|| vec!["untagged".to_string()]);

            let method = match method {
                utoipa::openapi::HttpMethod::Get => "GET",
                utoipa::openapi::HttpMethod::Post => "POST",
                utoipa::openapi::HttpMethod::Put => "PUT",
                utoipa::openapi::HttpMethod::Delete => "DELETE",
                utoipa::openapi::HttpMethod::Patch => "PATCH",
                utoipa::openapi::HttpMethod::Head => "HEAD",
                utoipa::openapi::HttpMethod::Options => "OPTIONS",
                utoipa::openapi::HttpMethod::Trace => "TRACE",
            };

            let extensions: std::collections::HashMap<String, serde_json::Value> = operation
                .extensions
                .as_ref()
                .map(|ext| ext.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
                .unwrap_or_default();

            let operation_info = (
                method.to_string(),
                path.clone(),
                operation.clone().description,
                tags.clone(),
                extensions,
            );

            for tag in tags {
                tag_operations
                    .entry(tag)
                    .or_default()
                    .push(operation_info.clone());
            }
        }
    }

    tag_operations
}

/// Builds one group in its own frame; inlined, every group's builders share one multi-MB frame.
#[inline(never)]
fn part<G: OpenApi>() -> utoipa::openapi::OpenApi {
    G::openapi()
}

/// Merges groups as one derive over all of them would: first path operation wins, last schema wins.
fn assemble(parts: &[fn() -> utoipa::openapi::OpenApi]) -> utoipa::openapi::OpenApi {
    let mut parts = parts.iter().map(|build| build());
    let mut openapi = parts.next().expect("assemble needs at least one part");
    for part in parts {
        openapi.paths.merge(part.paths);
        if let Some(extra) = part.components {
            let components = openapi.components.get_or_insert_with(Default::default);
            components.schemas.extend(extra.schemas);
            components.responses.extend(extra.responses);
        }
    }
    openapi
}

fn overlay_doc(openapi: &mut utoipa::openapi::OpenApi, extra: utoipa::openapi::OpenApi) {
    overlay_paths(&mut openapi.paths, extra.paths);
    if let (Some(components), Some(extra_components)) =
        (openapi.components.as_mut(), extra.components)
    {
        components.schemas.extend(extra_components.schemas);
        components.responses.extend(extra_components.responses);
    }
}

/// Lays `extra` over `paths` per method: its operations win, the base keeps methods `extra` lacks.
fn overlay_paths(paths: &mut utoipa::openapi::Paths, extra: utoipa::openapi::Paths) {
    for (path, mut item) in extra.paths {
        if let Some(base) = paths.paths.remove(&path) {
            item.merge_operations(base);
        }
        paths.paths.insert(path, item);
    }
}

/// Marks every change the assistant may not make `x-o2-mcp: {"enabled": false}`.
fn opt_out_of_mcp(openapi: &mut utoipa::openapi::OpenApi) {
    for (path, path_item) in openapi.paths.paths.iter_mut() {
        for (method, operation) in [
            ("GET", path_item.get.as_mut()),
            ("POST", path_item.post.as_mut()),
            ("PUT", path_item.put.as_mut()),
            ("DELETE", path_item.delete.as_mut()),
            ("PATCH", path_item.patch.as_mut()),
        ] {
            let Some(operation) = operation else {
                continue;
            };
            if opted_out_of_mcp(method, path, operation) {
                operation
                    .extensions
                    .get_or_insert_with(Default::default)
                    .insert(
                        "x-o2-mcp".to_string(),
                        serde_json::json!({"enabled": false}),
                    );
            }
        }
    }
}

/// A change (never a read) whose tag, route or MCP category is one the assistant stays out of.
fn opted_out_of_mcp(
    method: &str,
    path: &str,
    operation: &utoipa::openapi::path::Operation,
) -> bool {
    let extension = operation
        .extensions
        .as_ref()
        .and_then(|extensions| extensions.get("x-o2-mcp"))
        .and_then(|value| serde_json::from_value::<McpExtension>(value.clone()).ok());
    if ToolClass::of(method, path, extension.as_ref()).read_only {
        return false;
    }
    let tagged = operation
        .tags
        .iter()
        .flatten()
        .any(|tag| MCP_OPT_OUT_TAGS.contains(&tag.as_str()));
    let routed = path
        .split('/')
        .any(|segment| MCP_OPT_OUT_SEGMENTS.contains(&segment) || segment.ends_with("settings"));
    let categorized = extension
        .and_then(|e| e.category)
        .is_some_and(|category| MCP_OPT_OUT_CATEGORIES.contains(&category.as_str()));
    tagged || routed || categorized
}

#[cfg(all(test, feature = "enterprise"))]
mod experiment_tests {
    use super::*;

    #[test]
    fn anomaly_and_gated_dbm_paths_are_mcp_tools() {
        let spec = serde_json::to_value(assemble(ENTERPRISE_DOC_PARTS)).unwrap();
        let paths = &spec["paths"];
        let anomaly = "/api/{org_id}/anomaly_detection";
        let anomaly_cases = [
            (anomaly.to_string(), "get"),
            (anomaly.to_string(), "post"),
            (format!("{anomaly}/{{config_id}}"), "delete"),
            (format!("{anomaly}/{{config_id}}/train"), "post"),
            (format!("{anomaly}/{{config_id}}/detect"), "post"),
            (format!("{anomaly}/history"), "get"),
        ];
        for (path, method) in &anomaly_cases {
            let ext = &paths[path.as_str()][method]["x-o2-mcp"];
            assert_eq!(ext["category"], "anomaly_detection", "{method} {path}");
        }
        for route in ["deadlocks", "blocking", "table_health"] {
            let path = format!("/api/{{org_id}}/db_monitoring/{route}");
            let ext = &paths[path.as_str()]["get"]["x-o2-mcp"];
            assert_eq!(ext["category"], "db_monitoring", "{path}");
        }
        let delete = &paths[format!("{anomaly}/{{config_id}}").as_str()]["delete"];
        assert_eq!(delete["x-o2-mcp"]["requires_confirmation"], true);
        let history = &paths[format!("{anomaly}/{{config_id}}/history").as_str()]["get"];
        assert_eq!(history["x-o2-mcp"]["enabled"], false);
        for path in [
            anomaly.to_string(),
            format!("{anomaly}/{{config_id}}/history"),
        ] {
            let body =
                &paths[path.as_str()]["get"]["responses"]["200"]["content"]["application/json"];
            assert_eq!(body["schema"]["type"], "array", "{path}");
        }
    }

    #[test]
    fn coordinate_retry_is_registered_in_openapi() {
        let api = assemble(ENTERPRISE_DOC_PARTS);
        let path = api
            .paths
            .paths
            .get("/api/{org_id}/experiments/{experiment_id}/rows/{row_id}/trials/{trial_index}/retry")
            .expect("coordinate retry path must be documented");
        assert_eq!(
            path.post
                .as_ref()
                .and_then(|operation| operation.operation_id.as_deref()),
            Some("RetryExperimentSlot")
        );
        let row_detail = api
            .paths
            .paths
            .get("/api/{org_id}/experiments/{experiment_id}/rows/{row_id}")
            .and_then(|path| path.get.as_ref())
            .expect("row detail path must be documented");
        assert!(row_detail.responses.responses.contains_key("403"));

        let comparison = api
            .paths
            .paths
            .get("/api/{org_id}/experiments/compare")
            .and_then(|path| path.get.as_ref())
            .expect("comparison path must be documented");
        assert_eq!(
            comparison.operation_id.as_deref(),
            Some("CompareExperiments")
        );
        assert!(comparison.responses.responses.contains_key("400"));
        assert!(comparison.responses.responses.contains_key("403"));
    }

    #[test]
    fn prompt_paths_are_registered_in_enterprise_openapi() {
        let api = assemble(ENTERPRISE_DOC_PARTS);
        for path in [
            "/api/{org_id}/prompts",
            "/api/{org_id}/prompts/resolve",
            "/api/{org_id}/prompts/settings",
            "/api/{org_id}/prompts/{entity_id}",
            "/api/{org_id}/prompts/{entity_id}/versions",
        ] {
            assert!(api.paths.paths.contains_key(path), "missing {path}");
        }
    }
}

#[cfg(test)]
mod tests {
    #[cfg(feature = "enterprise")]
    use std::collections::BTreeSet;

    use openobserve_mcp::tools::{McpExtension, ToolClass};
    use utoipa::OpenApi;

    use super::ApiDoc;

    #[cfg(feature = "enterprise")]
    const ROUTER_SOURCE: &str = include_str!("mod.rs");

    #[cfg(feature = "enterprise")]
    const SERVICE_ROUTES_SIGNATURE: &str = "fn service_route_table(";

    #[cfg(feature = "enterprise")]
    const SEARCH_ROUTES_SIGNATURE: &str = "fn search_routes_with(";

    #[cfg(feature = "enterprise")]
    const HTTP_METHODS: &[&str] = &[
        "get", "post", "put", "delete", "patch", "head", "options", "trace",
    ];

    #[cfg(feature = "enterprise")]
    const GATED_MODULE_PREFIXES: &[&str] = &[
        "/{org_id}/anomaly_detection",
        "/{org_id}/workflows",
        "/v2/{org_id}/workflows",
    ];

    /// Spelled as the merged spec does; the router's own placeholder names differ.
    #[cfg(feature = "enterprise")]
    const GATED_MODULE_ROUTES: &[(&str, &str)] = &[
        ("/api/{org_id}/anomaly_detection", "get"),
        ("/api/{org_id}/anomaly_detection", "post"),
        ("/api/{org_id}/anomaly_detection/history", "get"),
        ("/api/{org_id}/anomaly_detection/{config_id}", "get"),
        ("/api/{org_id}/anomaly_detection/{config_id}", "put"),
        ("/api/{org_id}/anomaly_detection/{config_id}", "delete"),
        ("/api/{org_id}/anomaly_detection/{config_id}/train", "post"),
        (
            "/api/{org_id}/anomaly_detection/{config_id}/train",
            "delete",
        ),
        ("/api/{org_id}/anomaly_detection/{config_id}/detect", "post"),
        ("/api/{org_id}/anomaly_detection/{config_id}/history", "get"),
        ("/api/{org_id}/anomaly_detection/{config_id}/explore", "get"),
        ("/api/{org_id}/workflows", "get"),
        ("/api/{org_id}/workflows", "post"),
        ("/api/v2/{org_id}/workflows/move", "patch"),
        ("/api/{org_id}/workflows/test", "post"),
        ("/api/{org_id}/workflows/{id}", "put"),
        ("/api/{org_id}/workflows/{id}", "delete"),
        ("/api/{org_id}/workflows/{id}/trigger", "post"),
        ("/api/{org_id}/workflows/{id}/errors/{run_id}", "get"),
        ("/api/{org_id}/workflows/{id}/retry", "post"),
        ("/api/{org_id}/workflows/{id}/enable", "put"),
        ("/api/{org_id}/workflows/{id}/history", "get"),
        ("/api/{org_id}/workflows/promote/{id}", "post"),
        ("/api/{org_id}/workflows/{id}/http_trigger", "get"),
        ("/api/{org_id}/workflows/{id}/http_trigger", "put"),
        ("/api/{org_id}/workflows/{id}/http_trigger", "delete"),
        (
            "/api/{org_id}/workflows/{id}/http_trigger/credentials",
            "post",
        ),
        (
            "/api/{org_id}/workflows/{id}/http_trigger/credentials/{cred_id}",
            "delete",
        ),
        (
            "/api/{org_id}/workflows/{id}/http_trigger/credentials/{cred_id}/secret",
            "get",
        ),
        ("/api/{org_id}/workflows/{id}/http_trigger/test", "post"),
    ];

    /// Canonical `ApiGroupOperation` values; anything else is an alias or drops the route.
    #[cfg(feature = "enterprise")]
    const RATELIMIT_OPERATIONS: &[&str] = &["list", "get", "create", "update", "delete"];

    /// Runs stay `create` so a flood of triggers cannot throttle ordinary edits in `update`.
    #[cfg(feature = "enterprise")]
    const WORKFLOWS_RATELIMIT: &[(&str, &str, &str)] = &[
        ("/api/{org_id}/workflows", "post", "create"),
        ("/api/{org_id}/workflows", "get", "list"),
        ("/api/v2/{org_id}/workflows/move", "patch", "update"),
        ("/api/{org_id}/workflows/{id}", "delete", "delete"),
        ("/api/{org_id}/workflows/{id}", "put", "update"),
        ("/api/{org_id}/workflows/test", "post", "create"),
        ("/api/{org_id}/workflows/{id}/trigger", "post", "create"),
        ("/api/{org_id}/workflows/{id}/errors/{run_id}", "get", "get"),
        ("/api/{org_id}/workflows/{id}/retry", "post", "create"),
        ("/api/{org_id}/workflows/{id}/enable", "put", "update"),
        ("/api/{org_id}/workflows/{id}/history", "get", "get"),
        ("/api/{org_id}/workflows/promote/{id}", "post", "update"),
        ("/api/{org_id}/workflows/{id}/http_trigger", "get", "get"),
        ("/api/{org_id}/workflows/{id}/http_trigger", "put", "update"),
        (
            "/api/{org_id}/workflows/{id}/http_trigger",
            "delete",
            "delete",
        ),
        (
            "/api/{org_id}/workflows/{id}/http_trigger/credentials",
            "post",
            "update",
        ),
        (
            "/api/{org_id}/workflows/{id}/http_trigger/credentials/{cred_id}",
            "delete",
            "delete",
        ),
        (
            "/api/{org_id}/workflows/{id}/http_trigger/credentials/{cred_id}/secret",
            "get",
            "get",
        ),
        (
            "/api/{org_id}/workflows/{id}/http_trigger/test",
            "post",
            "create",
        ),
    ];

    const SLACK_OPERATIONS: &[(&str, &str)] = &[
        ("post", "/api/{org_id}/slack/install/start"),
        ("post", "/api/{org_id}/slack/install/exchange"),
        ("get", "/api/{org_id}/slack/prerequisites"),
        ("post", "/api/{org_id}/slack/connectivity"),
        ("get", "/api/{org_id}/slack/manifest"),
        ("get", "/api/{org_id}/slack/installations"),
        ("post", "/api/{org_id}/slack/installations"),
        (
            "post",
            "/api/{org_id}/slack/installations/{installation_id}/install-url",
        ),
        (
            "put",
            "/api/{org_id}/slack/installations/{installation_id}/credentials",
        ),
        (
            "post",
            "/api/{org_id}/slack/installations/{installation_id}/test",
        ),
        (
            "get",
            "/api/{org_id}/slack/installations/{installation_id}/linking",
        ),
        (
            "put",
            "/api/{org_id}/slack/installations/{installation_id}/linking",
        ),
        (
            "get",
            "/api/{org_id}/slack/installations/{installation_id}/links/matches",
        ),
        (
            "post",
            "/api/{org_id}/slack/installations/{installation_id}/link-all",
        ),
        (
            "post",
            "/api/{org_id}/slack/installations/{installation_id}/connection/start",
        ),
        ("post", "/api/{org_id}/slack/connection/confirm"),
        (
            "post",
            "/api/{org_id}/slack/installations/{installation_id}/connection",
        ),
        (
            "delete",
            "/api/{org_id}/slack/installations/{installation_id}/connection",
        ),
        (
            "delete",
            "/api/{org_id}/slack/installations/{installation_id}",
        ),
        (
            "get",
            "/api/{org_id}/slack/installations/{installation_id}/channels",
        ),
        (
            "get",
            "/api/{org_id}/slack/installations/{installation_id}/channel-defaults",
        ),
        (
            "get",
            "/api/{org_id}/slack/installations/{installation_id}/channel-defaults/{channel_id}",
        ),
        (
            "put",
            "/api/{org_id}/slack/installations/{installation_id}/channel-defaults/{channel_id}",
        ),
        (
            "delete",
            "/api/{org_id}/slack/installations/{installation_id}/channel-defaults/{channel_id}",
        ),
        (
            "get",
            "/api/{org_id}/slack/installations/{installation_id}/help-contact",
        ),
        (
            "put",
            "/api/{org_id}/slack/installations/{installation_id}/help-contact",
        ),
        (
            "get",
            "/api/{org_id}/slack/installations/{installation_id}/oncall-unlinked",
        ),
        (
            "post",
            "/api/{org_id}/slack/installations/{installation_id}/oncall-unlinked/remind",
        ),
        (
            "get",
            "/api/{org_id}/slack/installations/{installation_id}/org-access",
        ),
        (
            "put",
            "/api/{org_id}/slack/installations/{installation_id}/org-access",
        ),
        (
            "post",
            "/api/{org_id}/slack/link-requests/{request_id}/start",
        ),
        ("post", "/api/{org_id}/slack/link-requests/confirm"),
        (
            "post",
            "/api/{org_id}/slack/link-requests/{request_id}/resend",
        ),
        ("get", "/api/{org_id}/slack/links/me"),
        ("delete", "/api/{org_id}/slack/links/{link_id}"),
        ("get", "/api/{org_id}/slack/links"),
    ];

    // Ends at the column-0 close brace, so an item after the body is never scraped into it.
    #[cfg(feature = "enterprise")]
    fn service_routes_body() -> &'static str {
        router_fn_body(SERVICE_ROUTES_SIGNATURE)
    }

    #[cfg(feature = "enterprise")]
    fn router_fn_body(signature: &str) -> &'static str {
        let start = ROUTER_SOURCE
            .find(signature)
            .unwrap_or_else(|| panic!("the router must define {signature}"));
        let after_signature = &ROUTER_SOURCE[start + signature.len()..];
        let end = after_signature
            .find("\n}\n")
            .unwrap_or_else(|| panic!("{signature} must end at a column-0 close brace"));
        &after_signature[..end]
    }

    #[cfg(feature = "enterprise")]
    fn strip_comments(source: &str) -> String {
        let mut without_blocks = String::with_capacity(source.len());
        let mut rest = source;
        while let Some(open) = rest.find("/*") {
            without_blocks.push_str(&rest[..open]);
            let after_open = &rest[open + 2..];
            rest = match after_open.find("*/") {
                Some(close) => &after_open[close + 2..],
                None => "",
            };
        }
        without_blocks.push_str(rest);
        without_blocks
            .lines()
            .map(|line| line.split_once("//").map_or(line, |(code, _)| code))
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[cfg(feature = "enterprise")]
    fn normalize(source: &str) -> String {
        source.chars().filter(|c| !c.is_whitespace()).collect()
    }

    /// Placeholder names never reach the wire, so only their positions can be compared.
    #[cfg(feature = "enterprise")]
    fn erase_placeholders(path: &str) -> String {
        let mut erased = String::with_capacity(path.len());
        let mut rest = path;
        while let Some(open) = rest.find('{') {
            erased.push_str(&rest[..open]);
            erased.push_str("{}");
            rest = match rest[open..].find('}') {
                Some(close) => &rest[open + close + 1..],
                None => "",
            };
        }
        erased.push_str(rest);
        erased
    }

    #[cfg(feature = "enterprise")]
    fn placeholders(path: &str) -> BTreeSet<&str> {
        path.split('{')
            .skip(1)
            .filter_map(|rest| rest.split('}').next())
            .collect()
    }

    /// Stops at the `.route(` call's own closing paren, so a chained call is not part of it.
    #[cfg(feature = "enterprise")]
    fn balanced_arguments(call: &str) -> Option<&str> {
        let mut depth = 1usize;
        for (index, character) in call.char_indices() {
            match character {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth == 0 {
                        return Some(&call[..index]);
                    }
                }
                _ => {}
            }
        }
        None
    }

    /// `get(` inside a handler path such as `workflows::get_workflow_errors` is not a verb binding.
    #[cfg(feature = "enterprise")]
    fn binds_method(bindings: &str, method: &str) -> bool {
        let needle = format!("{method}(");
        let mut searched = 0;
        while let Some(at) = bindings[searched..].find(&needle) {
            let start = searched + at;
            let preceding = bindings[..start].chars().next_back();
            if !preceding.is_some_and(|c| c.is_alphanumeric() || c == '_' || c == ':') {
                return true;
            }
            searched = start + needle.len();
        }
        false
    }

    #[cfg(feature = "enterprise")]
    fn under_gated_prefix(path: &str) -> bool {
        GATED_MODULE_PREFIXES.iter().any(|prefix| {
            path.strip_prefix(prefix)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
        })
    }

    /// Cloud never mounts the HTTP-trigger routes, so its spec leaves them out.
    #[cfg(feature = "enterprise")]
    fn published_in_this_edition(path: &str) -> bool {
        !(cfg!(feature = "cloud") && path.contains("/http_trigger"))
    }

    #[cfg(feature = "enterprise")]
    fn registered_gated_routes() -> BTreeSet<(String, String)> {
        // The licence-gated search routes are a separate group that service_routes() merges in.
        let routes = [
            service_routes_body(),
            router_fn_body(SEARCH_ROUTES_SIGNATURE),
        ]
        .concat();
        let live = normalize(&strip_comments(&routes));
        let mut routes = BTreeSet::new();
        for call in live.split(".route(").skip(1) {
            let Some(arguments) = balanced_arguments(call) else {
                continue;
            };
            let Some(path) = arguments
                .strip_prefix('"')
                .and_then(|rest| rest.split('"').next())
            else {
                continue;
            };
            if !under_gated_prefix(path) {
                continue;
            }
            let bindings = &arguments[path.len() + 2..];
            for method in HTTP_METHODS {
                if binds_method(bindings, method) {
                    let served = erase_placeholders(&format!("/api{path}"));
                    routes.insert((served, (*method).to_string()));
                }
            }
        }
        routes
    }

    #[cfg(feature = "enterprise")]
    fn assert_documented_statuses(expected: &[(&str, &str, &[&str])]) {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let paths = spec.get("paths").unwrap().as_object().unwrap();
        let mut wrong = Vec::new();
        for (path, method, statuses) in expected {
            if !published_in_this_edition(path) {
                continue;
            }
            let Some(operation) = paths.get(*path).and_then(|item| item.get(*method)) else {
                wrong.push(format!("{method} {path}: absent from the spec"));
                continue;
            };
            let documented: BTreeSet<&str> = operation
                .get("responses")
                .and_then(|r| r.as_object())
                .map(|r| r.keys().map(String::as_str).collect())
                .unwrap_or_default();
            let returned: BTreeSet<&str> = statuses.iter().copied().collect();
            if documented != returned {
                wrong.push(format!(
                    "{method} {path}: documents {documented:?}, handler returns {returned:?}"
                ));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    // Writes the rule must keep out of MCP; some only exist in enterprise or cloud builds.
    const MUST_OPT_OUT: [&str; 39] = [
        "SetPaidOverageStatus",
        "SetQuotaUsageLimit",
        "CreateRoles",
        "UpdateRoles",
        "DeleteRole",
        "CreateGroup",
        "UpdateGroup",
        "DeleteGroup",
        "UserSave",
        "UserUpdate",
        "AddUserToOrg",
        "RemoveUserFromOrg",
        "BulkRemoveUserFromOrg",
        "InviteOrganizationMembers",
        "RemoveOrganizationInvite",
        "ServiceAccountSave",
        "ServiceAccountUpdate",
        "RemoveServiceAccount",
        "RemoveServiceAccountBulk",
        "AssumeServiceAccount",
        "SetPasswordPolicy",
        "RenameOrganization",
        "UpdateStreamSettings",
        "OrganizationSettingCreate",
        "UpdateAiSettings",
        "SaveGenAiAgentMapping",
        "DeleteGroupBulk",
        "DeleteRoleBulk",
        "LeaveBillingGroup",
        "RejectBillingGroupInvite",
        "RemoveBillingGroupMember",
        "AcceptBillingGroupInvite",
        "BillingGroupInvite",
        "LinkAwsMarketplaceSubscription",
        "LinkAzureMarketplaceSubscription",
        "HandleUserAttributionEvent",
        "AcceptOrganizationInvite",
        "CreateOrganization",
        "UpdateOrganizationUserIngestToken",
    ];
    // Present in every build, so their absence means the rule or the spec changed.
    const OSS_OPT_OUT: [&str; 6] = [
        "UserSave",
        "AddUserToOrg",
        "CreateRoles",
        "ServiceAccountSave",
        "UpdateStreamSettings",
        "OrganizationSettingCreate",
    ];

    /// Read tools an AutoResolve run may not call: IAM, settings, secrets-bearing config and admin.
    #[rustfmt::skip]
    const AUTORESOLVE_KEPT_OUT: &[&str] = &[
        "functionPipelineDependency", "GetAllUsersRoles", "GetAnnouncements",
        "GetAnnouncementsConfig", "GetBackfillJob", "GetBuiltInModelPricing", "GetDestination",
        "GetFleetConfig", "GetFleetConfigVersion", "GetFleetOverrides", "GetFleetSettings",
        "GetFolder", "GetFolderByName", "GetGenAiAgentMapping", "GetGenAiDataHealth", "GetGroup",
        "GetKVValue", "GetMetricUsage", "GetModelPricing", "GetOrganizationSummary",
        "GetOrgMetricUsage", "GetReport", "GetReportV2", "GetResourcePermission",
        "GetRolePermissions", "GetRumAppSettings", "GetRumNamedEvent",
        "GetRumSavedFunnel", "GetSavedView", "GetSearchJobResult", "GetSearchJobStatus",
        "GetSynthetic", "GetSyntheticReferencedBy", "GetSyntheticResolvedVariables",
        "GetSystemTemplates", "GetTemplate", "GetUserGroups", "GetUserRoles", "ListAlertLeases",
        "ListAlertTags", "ListAutoInvestigateDecisions", "ListBackfillJobs", "ListDestinations",
        "ListFleetConfigs", "ListFleetTokens", "ListFolders", "listFunctions", "ListGenAiAgents",
        "ListGroups", "ListKVKeys", "ListModelPricing", "ListOrgAlertLeases", "ListReports",
        "ListReportsV2", "ListRoles", "ListRumDeletedNamedEventNames", "ListRumNamedEventFunnels",
        "ListRumNamedEvents", "ListRumSavedFunnels", "ListSavedViews", "ListSearchJobs",
        "ListSloEligibleAlerts", "ListSyntheticsEnvironments", "ListSyntheticsEnvironmentVariables",
        "ListSyntheticsLocations", "ListSyntheticsVariables", "ListTemplates", "ListUnpricedModels",
        "OrganizationSettingGet", "PreviewAlertSli", "ServiceAccountsList",
        "SystemSettingGetResolved", "SystemSettingListResolved", "UserList",
    ];

    /// [`AUTORESOLVE_KEPT_OUT`] tools that only the enterprise spec documents.
    #[cfg(feature = "enterprise")]
    #[rustfmt::skip]
    const AUTORESOLVE_KEPT_OUT_ENTERPRISE: &[&str] = &[
        "AutoObserveCoverage", "AutoObserveCoverageHistory", "AutoObserveEntityTypes",
        "AutoObserveListDecisions", "AutoObservePreviewDecision", "AutoObserveReview",
        "AutoObserveStreamVolume", "AutoObserveSuggestions", "CompareExperiments",
        "CountAlertCalibrationFindingsByRule", "get_prompt", "get_prompt_settings",
        "get_prompt_version", "GetAiMyMemory", "GetAiOrgMemory", "GetAiToolsetMemory",
        "GetAlertCalibrationConfig", "GetAlertCalibrationRunRecords", "GetAlertCalibrationStatus",
        "GetAnnotationQueue", "GetAnnotationQueueItem", "GetDataset", "GetDatasetItemVersions",
        "GetDatasetSnapshotRows", "GetEvalJob", "GetExperiment", "GetExperimentRowDetail",
        "GetPasswordComplexity", "GetPasswordPolicy",
        "GetPlaygroundSnapshot", "GetRemoteTask", "GetRemoteTaskDraft",
        "GetRemoteTaskSigningStatus", "GetRemoteTaskStats", "GetRoleUsers", "GetScoreConfig",
        "GetScoreConfigQualityTimeline", "GetScorer", "getWorkflowHistory", "list_prompt_activity",
        "list_prompt_versions", "list_prompts", "list_toolsets", "ListAlertCalibrationDismissals",
        "ListAlertCalibrationRuns", "ListAlertCalibrationRunsForAlert",
        "ListAnnotationQueueItemReviews", "ListAnnotationQueueItems", "ListAnnotationQueues",
        "ListDatasetItems", "ListDatasets", "ListEvalJobs", "ListExperimentResultRows",
        "ListExperiments", "ListOcsfPacks", "ListRemoteTasks", "ListRemoteTaskVersions",
        "ListScoreConfigQuality", "ListScoreConfigQualityScores", "ListScoreConfigs",
        "ListScoreConfigVersions", "ListScorers", "ListScorerVersions", "listWorkflowErrors",
        "listWorkflows", "resolve_prompt", "UserGet",
    ];

    /// Read tools the OSS spec documents whose routes only an enterprise router mounts.
    const ENTERPRISE_ROUTED: &[&str] = &[
        "GetCurrentServiceGraphTopology",
        "GetFleet",
        "GetFleetCollector",
        "GetFleetPipelines",
        "GetFleetRollout",
        "GetFleetSummary",
        "GetServiceIdentityConfig",
        "ListFleetAudit",
        "ListFleetCollectors",
        "ListFleetRollouts",
        "ListFleets",
        "ListServiceStreams",
    ];

    // (operation id, operation), each operation carrying its `method` and `path`.
    fn operations() -> Vec<(String, serde_json::Value)> {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let mut operations = Vec::new();
        for (path, item) in spec["paths"].as_object().unwrap() {
            for (method, operation) in item.as_object().unwrap() {
                if let Some(id) = operation["operationId"].as_str() {
                    let mut operation = operation.clone();
                    operation["method"] = method.as_str().into();
                    operation["path"] = path.as_str().into();
                    operations.push((id.to_string(), operation));
                }
            }
        }
        operations
    }

    fn enabled(operation: &serde_json::Value) -> bool {
        operation["x-o2-mcp"]["enabled"] == true
    }

    fn documented_methods(item: &utoipa::openapi::PathItem) -> impl Iterator<Item = bool> {
        [
            &item.get,
            &item.put,
            &item.post,
            &item.delete,
            &item.options,
            &item.head,
            &item.patch,
            &item.trace,
        ]
        .into_iter()
        .map(Option::is_some)
    }

    fn assert_parts_kept(parts: &[fn() -> utoipa::openapi::OpenApi]) {
        let spec = ApiDoc::openapi();
        let schemas = &spec.components.as_ref().unwrap().schemas;
        for build in parts {
            let part = build();
            for (path, item) in &part.paths.paths {
                let merged = spec.paths.paths.get(path).expect("part path in spec");
                let kept = documented_methods(merged);
                let lost = documented_methods(item)
                    .zip(kept)
                    .any(|(part, all)| part && !all);
                assert!(!lost, "{path} lost an operation in assembly");
            }
            for name in part.components.iter().flat_map(|c| c.schemas.keys()) {
                assert!(schemas.contains_key(name), "{name} lost in assembly");
            }
        }
    }

    #[test]
    fn assembled_spec_keeps_every_part_operation_and_schema() {
        assert_parts_kept(super::API_DOC_PARTS);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn assembled_spec_keeps_every_enterprise_part_operation_and_schema() {
        assert_parts_kept(super::ENTERPRISE_DOC_PARTS);
        #[cfg(not(feature = "cloud"))]
        assert_parts_kept(&[super::part::<super::WorkflowHttpTriggerApiDoc>]);
        #[cfg(feature = "cloud")]
        assert_parts_kept(&[super::part::<super::CloudQuotaApiDoc>]);
    }

    #[test]
    fn billing_iam_and_policy_writes_are_not_mcp_tools() {
        let operations = operations();
        let ids: Vec<&str> = operations.iter().map(|(id, _)| id.as_str()).collect();
        for id in OSS_OPT_OUT {
            assert!(ids.contains(&id), "{id} is missing from the ApiDoc");
        }
        for (id, operation) in &operations {
            if MUST_OPT_OUT.contains(&id.as_str()) {
                assert!(!enabled(operation), "{id} is still an MCP tool");
            }
        }
    }

    #[test]
    fn reads_under_an_opted_out_tag_stay_mcp_tools() {
        let operations = operations();
        let user_list = operations
            .iter()
            .find(|(id, _)| id == "UserList")
            .expect("UserList is documented");
        assert!(enabled(&user_list.1));
    }

    #[test]
    fn post_reads_are_announced_as_reads() {
        let operations = operations();
        for id in [
            "GenerateSql",
            "ExtractPatterns",
            "ProfilesMerge",
            "DowntimeValues",
        ] {
            let (_, operation) = operations
                .iter()
                .find(|(op, _)| op == id)
                .unwrap_or_else(|| panic!("{id} is documented"));
            let extension =
                serde_json::from_value::<McpExtension>(operation["x-o2-mcp"].clone()).ok();
            let class = ToolClass::of(
                operation["method"].as_str().unwrap(),
                operation["path"].as_str().unwrap(),
                extension.as_ref(),
            );
            assert!(class.read_only && enabled(operation), "{id}");
        }
    }

    // A run's read tool outside its scope answers 403, so each one is admitted or kept out by name.
    #[test]
    fn autoresolve_scope_admits_every_read_tool_not_kept_out() {
        use axum::http::Method;
        use openobserve_api_common::auth::delegation::in_autoresolve_scope;
        use openobserve_mcp::tools::{enabled_tool_names, is_read_only_route};

        #[allow(unused_mut)]
        let mut kept_out = AUTORESOLVE_KEPT_OUT.to_vec();
        #[cfg(feature = "enterprise")]
        kept_out.extend(AUTORESOLVE_KEPT_OUT_ENTERPRISE);
        #[cfg(not(feature = "enterprise"))]
        kept_out.push("GetRoLesUsers");
        #[cfg(feature = "cloud")]
        kept_out.push("GetPaidOverageStatus");
        let enabled = enabled_tool_names(&ApiDoc::openapi()).unwrap();
        let (mut reads, mut checked, mut drift) = (Vec::new(), 0, Vec::new());
        for (id, operation) in operations() {
            let method = operation["method"].as_str().unwrap().to_uppercase();
            let path = operation["path"].as_str().unwrap();
            if !enabled.contains(&id) || !is_read_only_route(&method, path) {
                continue;
            }
            reads.push(id.clone());
            if cfg!(not(feature = "enterprise")) && ENTERPRISE_ROUTED.contains(&id.as_str()) {
                continue;
            }
            checked += 1;
            let relative: Vec<&str> = path
                .trim_start_matches("/api/")
                .split('/')
                .map(|s| if s.starts_with('{') { "zz" } else { s })
                .collect();
            let admitted = in_autoresolve_scope(
                &Method::from_bytes(method.as_bytes()).unwrap(),
                &relative.join("/"),
            );
            if admitted == kept_out.contains(&id.as_str()) {
                drift.push(format!("{id}: {method} {path}"));
            }
        }
        let unknown: Vec<&&str> = kept_out
            .iter()
            .chain(ENTERPRISE_ROUTED)
            .filter(|id| !reads.iter().any(|read| read == **id))
            .collect();
        assert!(checked > 0, "the walk checked no read tool");
        assert!(
            unknown.is_empty(),
            "these ids name no read tool: {unknown:?}"
        );
        drift.sort();
        assert!(
            drift.is_empty(),
            "put each route in AUTORESOLVE_SCOPE (api/common auth/delegation.rs) or its id in \
             AUTORESOLVE_KEPT_OUT, not both: {drift:#?}"
        );
    }

    // Folder-destination checks must advertise their 403, or clients cannot tell it from a bug.
    #[test]
    fn folder_scoped_writes_document_forbidden() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let paths = spec.get("paths").unwrap().as_object().unwrap();

        let cases: &[(&str, &str)] = &[
            ("/api/v2/{org_id}/alerts", "post"),
            ("/api/v2/{org_id}/alerts/{alert_id}", "put"),
            ("/api/v2/{org_id}/alerts/{alert_id}/clone", "post"),
            ("/api/v2/{org_id}/alerts/move", "patch"),
            ("/api/{org_id}/slos", "post"),
            ("/api/{org_id}/slos/{slo_id}", "put"),
            ("/api/{org_id}/slos/move", "post"),
            ("/api/{org_id}/synthetics/{id}", "put"),
            ("/api/v2/{org_id}/synthetics/move", "patch"),
            ("/api/v2/{org_id}/reports/{report_id}", "put"),
            ("/api/v2/{org_id}/reports/move", "patch"),
            ("/api/{org_id}/folders/dashboards/{dashboard_id}", "put"),
            ("/api/{org_id}/dashboards/move", "patch"),
        ];

        let mut missing = Vec::new();
        for (path, method) in cases {
            let Some(item) = paths.get(*path).and_then(|p| p.get(*method)) else {
                missing.push(format!("{method} {path}: not found in spec"));
                continue;
            };
            if item.get("responses").and_then(|r| r.get("403")).is_none() {
                missing.push(format!("{method} {path}: no 403 documented"));
            }
        }
        assert!(missing.is_empty(), "{missing:#?}");
    }

    #[test]
    fn query_history_paths_are_rate_limited_and_hidden_from_mcp() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let paths = spec.get("paths").unwrap();
        for (path, method) in [
            ("/api/{org_id}/query_history", "post"),
            ("/api/{org_id}/query_history", "get"),
            ("/api/{org_id}/query_history", "delete"),
            ("/api/{org_id}/query_history/{id}", "patch"),
            ("/api/{org_id}/query_history/{id}", "delete"),
        ] {
            let op = paths
                .get(path)
                .and_then(|p| p.get(method))
                .unwrap_or_else(|| panic!("{method} {path} is not documented"));
            assert_eq!(op["x-o2-ratelimit"]["module"], "Query History");
            assert_eq!(op["x-o2-mcp"]["enabled"], false, "{method} {path}");
        }
    }

    #[cfg(not(feature = "enterprise"))]
    #[test]
    fn a_build_without_enterprise_publishes_no_autoobserve_path_or_tag() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let paths: Vec<&String> = spec["paths"]
            .as_object()
            .unwrap()
            .keys()
            .filter(|p| p.contains("autoobserve"))
            .collect();
        assert!(paths.is_empty(), "{paths:?}");
        let tags = spec["tags"].to_string();
        assert!(!tags.contains("AutoObserve"), "{tags}");
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn autoobserve_paths_are_rate_limited_mcp_tagged_and_delete_has_no_body() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let tags = spec["tags"].as_array().unwrap();
        assert!(tags.iter().any(|t| t["name"] == "AutoObserve"), "{tags:?}");
        let paths = &spec["paths"];
        let mark = "/api/v2/{org_id}/autoobserve/marks/{mark}/{entity_type}/{entity_id}";
        let base = "/api/v2/{org_id}/autoobserve";
        for (path, method, operation) in [
            (format!("{base}/entity_types"), "get", "list"),
            (format!("{base}/coverage"), "get", "get"),
            (format!("{base}/coverage/history"), "get", "list"),
            (format!("{base}/suggestions"), "get", "list"),
            (format!("{base}/streams/volume"), "get", "get"),
            (format!("{base}/incidents"), "get", "list"),
            (format!("{base}/marks"), "get", "list"),
            (mark.to_string(), "put", "update"),
            (mark.to_string(), "delete", "delete"),
            (format!("{base}/review"), "get", "list"),
            (
                format!("{base}/review/{{decision_kind}}/{{cohort_id}}"),
                "put",
                "update",
            ),
        ] {
            let op = &paths[path.as_str()][method];
            assert_eq!(
                op["x-o2-ratelimit"]["module"], "AutoObserve",
                "{method} {path}"
            );
            assert_eq!(
                op["x-o2-ratelimit"]["operation"], operation,
                "{method} {path}"
            );
            assert_eq!(op["x-o2-mcp"]["category"], "autoobserve", "{method} {path}");
            let responses = &op["responses"];
            assert_eq!(
                responses["403"]["description"], "Forbidden",
                "{method} {path}"
            );
            assert!(
                responses["404"]["description"]
                    .as_str()
                    .is_some_and(|d| d.contains("disabled")),
                "{method} {path}: a switched-off deployment is a 404"
            );
        }
        let delete = &paths[mark]["delete"];
        assert_eq!(delete["x-o2-mcp"]["requires_confirmation"], true);
        assert!(delete.get("requestBody").is_none(), "{delete}");
        let params = delete["parameters"].as_array().unwrap();
        assert!(
            params
                .iter()
                .any(|p| p["name"] == "group_key" && p["in"] == "query"),
            "{params:?}"
        );
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn assistant_administration_is_documented_and_never_an_mcp_tool() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let paths = &spec["paths"];
        for (path, method) in [
            ("/api/{org_id}/ai/settings", "get"),
            ("/api/{org_id}/ai/settings", "put"),
            ("/api/{org_id}/ai/grants", "get"),
            ("/api/{org_id}/ai/grants/{id}", "delete"),
            ("/api/{org_id}/ai/activity", "get"),
            ("/api/{org_id}/ai/activity/{id}/undo", "post"),
            ("/api/{org_id}/ai/access_requests", "post"),
            ("/api/{org_id}/ai/toolsets/{id}", "patch"),
            ("/api/{org_id}/ai/toolsets/{id}/test", "post"),
            ("/api/{org_id}/ai/toolsets/{id}/oauth/start", "post"),
            ("/api/{org_id}/ai/toolsets/{id}/oauth/exchange", "post"),
            ("/api/{org_id}/ai/toolsets/{id}/oauth/disconnect", "post"),
            ("/api/{org_id}/ai/toolsets/oauth/redirect_uri", "get"),
        ] {
            let op = &paths[path][method];
            assert!(op.is_object(), "{method} {path} is not documented");
            assert_eq!(op["x-o2-mcp"]["enabled"], false, "{method} {path}");
        }
        let schemas = spec["components"]["schemas"].as_object().unwrap();
        for name in [
            "ToolsetResponse",
            "ToolsetStatus",
            "ToolsetState",
            "SettingsView",
            "ActivityRow",
        ] {
            assert!(schemas.contains_key(name), "schema {name} missing");
        }
    }

    #[test]
    fn slack_paths_are_rate_limited_and_hidden_from_mcp() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let paths = spec["paths"].as_object().unwrap();
        let mut documented = Vec::new();
        // Slack destination OAuth and an on-call team's Slack test belong to their own modules.
        let is_slack_app = |p: &str| {
            p.contains("/slack/") && !p.contains("/destinations/slack/") && !p.contains("/oncall/")
        };
        for (path, item) in paths.iter().filter(|(p, _)| is_slack_app(p)) {
            for (method, op) in item.as_object().unwrap() {
                documented.push((method.clone(), path.clone()));
                assert_eq!(op["x-o2-ratelimit"]["module"], "Slack", "{method} {path}");
                let want = match method.as_str() {
                    "get" => &["list", "get"][..],
                    "post" => &["create"][..],
                    "put" => &["update"][..],
                    _ => &["delete"][..],
                };
                let operation = op["x-o2-ratelimit"]["operation"].as_str().unwrap_or("");
                assert!(want.contains(&operation), "{method} {path}: {operation}");
                assert_eq!(op["x-o2-mcp"]["enabled"], false, "{method} {path}");
                assert_eq!(op["tags"], serde_json::json!(["Slack"]), "{method} {path}");
            }
        }
        documented.sort();
        let mut want: Vec<(String, String)> = SLACK_OPERATIONS
            .iter()
            .map(|(m, p)| (m.to_string(), p.to_string()))
            .collect();
        #[cfg(feature = "enterprise")]
        want.extend(["get", "put"].map(|m| {
            (
                m.to_string(),
                "/api/{org_id}/slack/insights-settings".to_string(),
            )
        }));
        want.sort();
        assert_eq!(documented, want);
    }

    #[test]
    fn slack_status_codes_are_documented() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let paths = &spec["paths"];
        for (method, path) in SLACK_OPERATIONS {
            let responses = &paths[*path][*method]["responses"];
            for status in ["403", "404"] {
                assert!(responses.get(status).is_some(), "{method} {path} {status}");
            }
        }
        assert!(
            paths["/api/{org_id}/slack/installations"]["post"]["responses"]
                .get("201")
                .is_some()
        );
        assert!(
            paths["/api/{org_id}/slack/installations/{installation_id}/channel-defaults/{channel_id}"]
                ["delete"]["responses"]
                .get("204")
                .is_some()
        );
        assert!(
            paths["/api/{org_id}/slack/links/{link_id}"]["delete"]["responses"]
                .get("204")
                .is_some()
        );
        assert!(
            paths["/api/{org_id}/slack/link-requests/{request_id}/resend"]["post"]["responses"]
                .get("202")
                .is_some()
        );
        for path in [
            "/api/{org_id}/slack/link-requests/{request_id}/start",
            "/api/{org_id}/slack/link-requests/confirm",
        ] {
            for status in ["400", "410", "429"] {
                assert!(
                    paths[path]["post"]["responses"].get(status).is_some(),
                    "{path} {status}"
                );
            }
        }
    }

    #[test]
    fn promql_exemplars_is_published_with_its_error_codes() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let op = &spec["paths"]["/api/{org_id}/prometheus/api/v1/query_exemplars"]["get"];
        assert_eq!(op["operationId"], "PrometheusQueryExemplars");
        for status in ["200", "400", "403", "429", "500"] {
            assert!(
                op["responses"].get(status).is_some(),
                "query_exemplars {status}"
            );
        }
    }

    #[test]
    fn recent_rejections_path_and_schemas_are_registered() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let op = &spec["paths"]["/api/{org_id}/ingest/recent_rejections"]["get"];
        assert_eq!(op["operationId"], "GetRecentIngestRejections", "{op}");
        assert_eq!(
            op["responses"]["200"]["content"]["application/json"]["schema"]["$ref"],
            "#/components/schemas/RecentRejections"
        );
        let schemas = spec["components"]["schemas"].as_object().unwrap();
        for name in ["RecentRejections", "IngestRejection", "RejectionReason"] {
            assert!(schemas.contains_key(name), "schema {name} missing");
        }
    }

    /// The schema with every object closed, so an undeclared key, a missing required key or a
    /// wrong type fails.
    fn closed(mut schema: serde_json::Value) -> serde_json::Value {
        if let Some(object) = schema.as_object_mut() {
            let object_type = |kind: &serde_json::Value| {
                kind == "object"
                    || kind
                        .as_array()
                        .is_some_and(|kinds| kinds.contains(&"object".into()))
            };
            let is_object =
                object.contains_key("properties") || object.get("type").is_some_and(object_type);
            if is_object && !object.contains_key("additionalProperties") {
                object.insert("additionalProperties".into(), false.into());
            }
            for value in object.values_mut() {
                *value = closed(value.take());
            }
        } else if let Some(items) = schema.as_array_mut() {
            for value in items {
                *value = closed(value.take());
            }
        }
        schema
    }

    #[cfg(not(feature = "enterprise"))]
    async fn compare_payload() -> serde_json::Value {
        let user = openobserve_api_common::extractors::Headers(openobserve_core::auth::UserEmail {
            user_id: "reader@example.com".into(),
        });
        let request = serde_json::json!({"signals": ["traces", "rum"]});
        let response = super::service_versions::compare(
            axum::extract::Path("org".into()),
            user,
            axum::Json(request),
        )
        .await;
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    #[cfg(feature = "enterprise")]
    async fn compare_payload() -> serde_json::Value {
        openobserve_core::service_identity::signals::api::representative_compare()
    }

    #[tokio::test]
    async fn service_version_paths_document_their_inputs_and_results() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let params = spec["paths"]["/api/{org_id}/service_versions"]["get"]["parameters"].clone();
        let service = params
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["name"] == "service");
        assert_eq!(service.unwrap()["required"], true, "{params}");
        let schemas = &spec["components"]["schemas"];
        assert_eq!(
            schemas["VersionCompareRequest"]["required"],
            serde_json::json!(["service", "where", "a", "signals"])
        );
        assert_eq!(
            schemas["VersionCompareArm"]["required"],
            serde_json::json!(["version"])
        );
        for (schema, field, refers_to) in [
            ("CompareResponse", "arms", "VersionCompareArms"),
            ("CompareResponse", "live_verdict", "VersionVerdict"),
            ("VersionCompareArms", "b", "VersionBaselineArmResult"),
            ("VersionCompareArmResult", "coverage", "ArmCoverage"),
            ("DeployList", "deploys", "DeployMarker"),
            ("DeployMarker", "verdict", "VersionVerdict"),
            ("VerdictList", "verdicts", "VersionVerdict"),
            ("VersionVerdict", "metrics", "VerdictMetric"),
            ("CatalogService", "where", "CatalogWhere"),
            ("CatalogService", "newest_verdict", "VersionVerdict"),
        ] {
            let property = schemas[schema]["properties"][field].to_string();
            let target = format!("#/components/schemas/{refers_to}");
            assert!(property.contains(&target), "{schema}.{field}: {property}");
        }
        for field in [
            "where_key",
            "env",
            "no_env",
            "current_version",
            "tracking_started",
        ] {
            let catalog = &schemas["CatalogService"]["properties"];
            assert!(catalog.get(field).is_some(), "CatalogService.{field}");
        }
        let versions = serde_json::json!({
            "$ref": "#/components/schemas/ServiceVersionList",
            "components": closed(spec["components"].clone()),
        });
        let validator = jsonschema::draft202012::new(&versions).unwrap();
        for count in [0, 3] {
            let payload = serde_json::json!({"service":"checkout", "aliases_applied":[],
                "versions":[], "total":0, "purged_versions":count,
                "tracking":{"epoch":null,"warmup_ends_at":null}});
            assert!(validator.is_valid(&payload), "{payload}");
        }
        // Every key a compare emits must be declared, so the schema cannot drift from its builders.
        let root = serde_json::json!({
            "$ref": "#/components/schemas/CompareResponse",
            "components": closed(spec["components"].clone()),
        });
        let payload = compare_payload().await;
        let errors: Vec<_> = jsonschema::draft202012::new(&root)
            .unwrap()
            .iter_errors(&payload)
            .map(|error| format!("{error} at {}", error.instance_path()))
            .collect();
        assert!(errors.is_empty(), "{errors:#?}");
    }

    #[cfg(not(feature = "enterprise"))]
    #[test]
    fn siem_filters_are_not_advertised_in_oss() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        for path in [
            "/api/v2/{org_id}/alerts/history",
            "/api/v2/{org_id}/alerts/incidents",
        ] {
            let params = spec["paths"][path]["get"]["parameters"].as_array().unwrap();
            assert!(!params.is_empty(), "{path}");
            assert!(params.iter().all(|p| p["name"] != "siem"), "{path}");
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn ocsf_packs_path_and_schemas_are_registered() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let op = &spec["paths"]["/api/{org_id}/security/ocsf/packs"]["get"];
        assert_eq!(op["operationId"], "ListOcsfPacks", "{op}");
        assert_eq!(
            op["responses"]["200"]["content"]["application/json"]["schema"]["$ref"],
            "#/components/schemas/OcsfPacksResponse"
        );
        let schemas = spec["components"]["schemas"].as_object().unwrap();
        for name in [
            "OcsfPacksResponse",
            "OcsfPack",
            "OcsfPackManifest",
            "OcsfPackKind",
        ] {
            assert!(schemas.contains_key(name), "schema {name} missing");
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn security_sources_paths_and_schemas_are_registered() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        for (path, method, id) in [
            (
                "/api/{org_id}/security/sources",
                "get",
                "ListSecuritySources",
            ),
            (
                "/api/{org_id}/security/sources/types",
                "get",
                "ListSecuritySourceTypes",
            ),
            (
                "/api/{org_id}/security/sources/match",
                "post",
                "MatchSecuritySource",
            ),
            (
                "/api/{org_id}/security/sources/classify",
                "post",
                "ClassifySecuritySources",
            ),
            (
                "/api/{org_id}/security/sources/{stream_name}/attach",
                "post",
                "AttachSecuritySourcePack",
            ),
            (
                "/api/{org_id}/security/sources/{stream_name}/detach",
                "post",
                "DetachSecuritySourcePack",
            ),
            (
                "/api/{org_id}/security/sources/{stream_name}/source_type",
                "post",
                "SetSecuritySourceType",
            ),
        ] {
            assert_eq!(spec["paths"][path][method]["operationId"], id, "{path}");
        }
        let schemas = spec["components"]["schemas"].as_object().unwrap();
        for name in [
            "SourceListing",
            "SourceRow",
            "SourceType",
            "MatchResponse",
            "AttachError",
            "AttachPlan",
            "DetachSkip",
            "SourceTypeRequest",
            "SecurityTypeOrigin",
        ] {
            assert!(schemas.contains_key(name), "schema {name} missing");
        }
    }

    #[test]
    fn security_access_path_and_schema_are_registered() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let op = &spec["paths"]["/api/{org_id}/security/access"]["get"];
        assert_eq!(op["operationId"], "GetSecurityAccess", "{op}");
        assert_eq!(
            op["responses"]["200"]["content"]["application/json"]["schema"]["$ref"],
            "#/components/schemas/SecurityAccessResponse"
        );
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn security_investigation_paths_are_registered() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        for (path, id, schema) in [
            (
                "/api/{org_id}/security/entities",
                "ListSecurityEntities",
                "EntitiesResponse",
            ),
            (
                "/api/{org_id}/security/entities/graph",
                "GetSecurityEntityGraph",
                "EntityGraphResponse",
            ),
            (
                "/api/{org_id}/security/entities/detail",
                "GetSecurityEntityDetail",
                "EntityDetailResponse",
            ),
            (
                "/api/{org_id}/security/ueba",
                "ScoreSecurityUsers",
                "UebaReport",
            ),
            (
                "/api/{org_id}/security/events/search",
                "SearchSecurityEvents",
                "EventSearchResponse",
            ),
        ] {
            let op = &spec["paths"][path]["post"];
            assert_eq!(op["operationId"], id, "{op}");
            assert_eq!(
                op["responses"]["200"]["content"]["application/json"]["schema"]["$ref"],
                format!("#/components/schemas/{schema}")
            );
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn security_audit_path_and_schema_are_registered() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let op = &spec["paths"]["/api/{org_id}/security/audit"]["get"];
        assert_eq!(op["operationId"], "ListSecurityAudit", "{op}");
        assert_eq!(
            op["responses"]["200"]["content"]["application/json"]["schema"]["$ref"],
            "#/components/schemas/SecurityAuditResponse"
        );
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn security_sigma_paths_and_schemas_are_registered() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        for (path, method, id, schema) in [
            (
                "/api/{org_id}/security/sigma/catalog",
                "get",
                "GetSigmaCatalog",
                "SigmaCatalogResponse",
            ),
            (
                "/api/{org_id}/security/sigma/compile",
                "post",
                "CompileSigmaRule",
                "SigmaCompileResponse",
            ),
            (
                "/api/{org_id}/security/mitre/coverage",
                "get",
                "GetMitreCoverage",
                "MitreCoverage",
            ),
            (
                "/api/{org_id}/security/detections/{alert_id}/evidence",
                "get",
                "GetDetectionEvidence",
                "DetectionEvidence",
            ),
            (
                "/api/{org_id}/security/detections/{alert_id}",
                "put",
                "UpdateSecurityDetection",
                "UpdatedDetection",
            ),
            (
                "/api/{org_id}/security/detections/preview",
                "post",
                "PreviewSecurityDetection",
                "DetectionPreviewResponse",
            ),
        ] {
            let op = &spec["paths"][path][method];
            assert_eq!(op["operationId"], id, "{op}");
            assert_eq!(
                op["responses"]["200"]["content"]["application/json"]["schema"]["$ref"],
                format!("#/components/schemas/{schema}")
            );
        }
    }

    #[test]
    fn unpriced_models_path_and_schemas_are_registered() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let op = &spec["paths"]["/api/{org_id}/llm/models/unpriced"]["get"];
        assert_eq!(op["operationId"], "ListUnpricedModels", "{op}");
        assert_eq!(
            op["responses"]["200"]["content"]["application/json"]["schema"]["$ref"],
            "#/components/schemas/UnpricedModelsResponse"
        );
        for code in ["403", "429"] {
            assert!(op["responses"][code].is_object(), "{code}");
            assert!(
                spec["paths"]["/api/{org_id}/gen_ai/data_health"]["get"]["responses"][code]
                    .is_object(),
                "data_health {code}"
            );
        }
        let schemas = spec["components"]["schemas"].as_object().unwrap();
        for name in [
            "UnpricedModelsResponse",
            "UnpricedModel",
            "UnpricedModelMatch",
            "UnpricedModelRow",
        ] {
            assert!(schemas.contains_key(name), "schema {name} missing");
        }
    }

    #[test]
    fn fleet_reads_are_documented_with_their_403() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        for path in [
            "/api/{org_id}/fleet/collectors",
            "/api/{org_id}/fleet/collectors/{id}",
            "/api/{org_id}/fleet/summary",
            "/api/{org_id}/fleet/settings",
        ] {
            let get = &spec["paths"][path]["get"];
            assert!(get["responses"]["403"].is_object(), "{path}");
        }
        assert!(
            spec["paths"]["/api/{org_id}/fleet/collectors/{id}"]["get"]["responses"]["404"]
                .is_object()
        );
    }

    #[test]
    fn fga_bulk_deletes_and_per_user_lookups_are_published() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        for (path, method) in [
            ("/api/{org_id}/roles/bulk", "delete"),
            ("/api/{org_id}/groups/bulk", "delete"),
            ("/api/{org_id}/users/{user_id}/roles", "get"),
            ("/api/{org_id}/users/{user_id}/groups", "get"),
        ] {
            let op = &spec["paths"][path][method];
            assert!(op.is_object(), "{method} {path} missing");
            // OSS stubs answer 403 before any validation, so only enterprise can return 400.
            assert_eq!(
                op["responses"]["400"].is_object(),
                cfg!(feature = "enterprise"),
                "{method} {path}"
            );
        }
    }

    #[test]
    fn fleet_endpoints_are_documented_and_the_removed_ones_are_not() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        for (path, method, codes) in [
            ("/api/{org_id}/fleet/tokens", "get", &["200", "403"][..]),
            (
                "/api/{org_id}/fleet/tokens",
                "post",
                &["201", "400", "403", "404", "409"][..],
            ),
            (
                "/api/{org_id}/fleet/tokens/{id}/revoke",
                "post",
                &["200", "403", "404"][..],
            ),
            (
                "/api/{org_id}/fleet/collectors/{id}",
                "delete",
                &["204", "403", "404"][..],
            ),
            ("/api/{org_id}/fleet/fleets", "get", &["200", "403"][..]),
            (
                "/api/{org_id}/fleet/fleets/{fleet_id}/desired",
                "put",
                &["200", "400", "403", "404", "409"][..],
            ),
            ("/api/{org_id}/fleet/configs", "get", &["200", "403"][..]),
            (
                "/api/{org_id}/fleet/configs",
                "post",
                &["201", "400", "403", "409"][..],
            ),
            (
                "/api/{org_id}/fleet/configs/{id}",
                "get",
                &["200", "403", "404"][..],
            ),
            (
                "/api/{org_id}/fleet/configs/{id}",
                "delete",
                &["204", "403", "404", "409"][..],
            ),
            (
                "/api/{org_id}/fleet/configs/{id}/draft",
                "put",
                &["200", "403", "404"][..],
            ),
            (
                "/api/{org_id}/fleet/configs/{id}/versions",
                "post",
                &["201", "400", "403", "404", "409", "422"][..],
            ),
            (
                "/api/{org_id}/fleet/configs/{id}/versions/{version}",
                "get",
                &["200", "400", "403", "404"][..],
            ),
            (
                "/api/{org_id}/fleet/configs/validate",
                "post",
                &["200", "403"][..],
            ),
            (
                "/api/{org_id}/fleet/audit",
                "get",
                &["200", "400", "403"][..],
            ),
            (
                "/api/{org_id}/fleet/settings",
                "put",
                &["200", "400", "403"][..],
            ),
            ("/api/{org_id}/fleet/rollouts", "get", &["200", "403"][..]),
            (
                "/api/{org_id}/fleet/rollouts/{id}",
                "get",
                &["200", "403", "404"][..],
            ),
        ] {
            for code in codes {
                assert!(
                    spec["paths"][path][method]["responses"][*code].is_object(),
                    "{method} {path} {code}"
                );
            }
        }
        // A POST is not destructive by method; revoking disconnects the token's collectors.
        let revoke_path = "/api/{org_id}/fleet/tokens/{id}/revoke";
        let revoke = &spec["paths"][revoke_path]["post"]["x-o2-mcp"];
        let extension = serde_json::from_value::<McpExtension>(revoke.clone()).ok();
        assert!(
            ToolClass::of("post", revoke_path, extension.as_ref()).destructive,
            "{revoke}"
        );
        for (path, method) in [
            ("/api/{org_id}/fleet/rollouts", "post"),
            ("/api/{org_id}/fleet/rollouts/{id}", "patch"),
            ("/api/{org_id}/fleet/rollouts/{id}/revert", "post"),
            ("/api/{org_id}/fleet/rollouts/{id}/pause", "post"),
            ("/api/{org_id}/fleet/rollouts/{id}/stop", "post"),
            ("/api/{org_id}/fleet/flow", "get"),
            ("/api/{org_id}/fleet/fleets/move", "post"),
        ] {
            assert!(spec["paths"][path][method].is_null(), "{method} {path}");
        }
        for schema in ["SetDesiredRequest", "FleetList", "CollectorFleet"] {
            assert!(
                spec["components"]["schemas"][schema].is_object(),
                "{schema}"
            );
        }
        for gone in [
            "CreateRolloutRequest",
            "UpdateRolloutRequest",
            "UpdateCollectorRequest",
        ] {
            assert!(spec["components"]["schemas"][gone].is_null(), "{gone}");
        }
    }

    #[cfg(not(feature = "enterprise"))]
    #[test]
    fn prompt_paths_are_absent_from_oss_openapi() {
        let api = ApiDoc::openapi();
        let prompt_paths = api
            .paths
            .paths
            .keys()
            .filter(|path| path.contains("/prompts"))
            .collect::<Vec<_>>();
        assert!(
            prompt_paths.is_empty(),
            "OSS Prompt paths: {prompt_paths:?}"
        );
    }

    #[test]
    fn rum_analytics_paths_and_schemas_are_registered() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let paths = spec["paths"].as_object().unwrap();
        for (path, methods) in [
            (
                "/api/{org_id}/rum/analytics/named_events",
                &["get", "post"][..],
            ),
            (
                "/api/{org_id}/rum/analytics/named_events/{id}",
                &["get", "put", "delete"][..],
            ),
            (
                "/api/{org_id}/rum/analytics/named_events/{id}/funnels",
                &["get"][..],
            ),
            ("/api/{org_id}/rum/analytics/funnels", &["get", "post"][..]),
            (
                "/api/{org_id}/rum/analytics/funnels/{id}",
                &["get", "put", "delete"][..],
            ),
        ] {
            for method in methods {
                let op = &paths[path][*method];
                assert!(op.is_object(), "{method} {path} missing");
                assert_eq!(
                    op["tags"],
                    serde_json::json!(["Product Analytics"]),
                    "{method} {path}"
                );
                for status in ["400", "500"] {
                    assert!(
                        op["responses"].get(status).is_some(),
                        "{method} {path} {status}"
                    );
                }
            }
        }
        let schemas = spec["components"]["schemas"].as_object().unwrap();
        for name in [
            "NamedEvent",
            "Rule",
            "SavedFunnel",
            "FunnelDef",
            "CreateNamedEvent",
            "UpdateNamedEvent",
            "CreateFunnel",
            "UpdateFunnel",
            "RumPaErrorBody",
        ] {
            assert!(schemas.contains_key(name), "schema {name} missing");
        }
        let tags: Vec<&str> = spec["tags"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert!(tags.contains(&"Product Analytics"), "{tags:?}");
        assert!(!tags.contains(&"RUM"), "{tags:?}");
    }

    #[test]
    fn rca_resume_path_is_documented() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let paths = spec["paths"].as_object().unwrap();
        let resume = "/api/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs/{run_id}/resume";
        let op = &paths[resume]["post"];
        assert!(op.is_object(), "post {resume} missing");
        assert_eq!(op["operationId"], "ResumeIncidentRcaRun");
        assert_eq!(op["tags"], serde_json::json!(["Incidents"]));
        assert_eq!(op["x-o2-ratelimit"]["module"], "Alerts");
        assert_eq!(op["x-o2-ratelimit"]["operation"], "update");
        #[cfg(feature = "enterprise")]
        for status in ["202", "404", "409", "410", "503"] {
            assert!(
                op["responses"].get(status).is_some(),
                "post {resume} {status}"
            );
        }
        assert!(paths[resume].get("get").is_none());
    }

    #[test]
    fn every_schema_ref_resolves() {
        fn collect_refs<'a>(value: &'a serde_json::Value, refs: &mut Vec<&'a str>) {
            match value {
                serde_json::Value::Object(map) => {
                    if let Some(r) = map.get("$ref").and_then(|r| r.as_str()) {
                        refs.push(r);
                    }
                    map.values().for_each(|v| collect_refs(v, refs));
                }
                serde_json::Value::Array(items) => items.iter().for_each(|v| collect_refs(v, refs)),
                _ => {}
            }
        }

        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let schemas = spec["components"]["schemas"].as_object().unwrap();
        let mut refs = Vec::new();
        collect_refs(&spec, &mut refs);
        let mut unresolved = refs
            .into_iter()
            .filter(|r| {
                r.strip_prefix("#/components/schemas/")
                    .is_some_and(|name| !schemas.contains_key(name))
            })
            .collect::<Vec<_>>();
        unresolved.sort_unstable();
        unresolved.dedup();
        assert!(unresolved.is_empty(), "unresolved refs: {unresolved:?}");
    }

    /// Only `SecurityAddon` merges these modules in, so the merged doc is the real surface.
    #[cfg(feature = "enterprise")]
    #[test]
    fn gated_module_routes_are_published_in_the_merged_spec() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let paths = spec.get("paths").unwrap().as_object().unwrap();
        let missing: Vec<_> = GATED_MODULE_ROUTES
            .iter()
            .filter(|(path, _)| published_in_this_edition(path))
            .filter(|(path, method)| paths.get(*path).and_then(|p| p.get(*method)).is_none())
            .collect();
        assert!(
            missing.is_empty(),
            "absent from the merged spec: {missing:#?}"
        );
    }

    #[cfg(feature = "cloud")]
    #[test]
    fn http_trigger_routes_are_absent_from_the_cloud_spec() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let paths = spec.get("paths").unwrap().as_object().unwrap();
        let hidden: Vec<_> = GATED_MODULE_ROUTES
            .iter()
            .filter(|(path, _)| !published_in_this_edition(path))
            .collect();
        assert_eq!(hidden.len(), 7, "{hidden:#?}");
        let leaked: Vec<_> = hidden
            .into_iter()
            .filter(|(path, method)| paths.get(*path).and_then(|p| p.get(*method)).is_some())
            .collect();
        assert!(
            leaked.is_empty(),
            "cloud publishes unmounted routes: {leaked:#?}"
        );
    }

    /// A handler served over HTTP but absent from the spec is the gap this table closes.
    #[cfg(feature = "enterprise")]
    #[test]
    fn gated_route_table_matches_what_service_routes_registers() {
        let registered = registered_gated_routes();
        assert!(
            !registered.is_empty(),
            "the scrape found no gated routes; service_routes() moved or the scrape stopped matching"
        );
        let listed: BTreeSet<(String, String)> = GATED_MODULE_ROUTES
            .iter()
            .map(|(path, method)| (erase_placeholders(path), (*method).to_string()))
            .collect();
        let unlisted: Vec<_> = registered.difference(&listed).collect();
        let unregistered: Vec<_> = listed.difference(&registered).collect();
        assert!(
            unlisted.is_empty() && unregistered.is_empty(),
            "served but not listed: {unlisted:#?}\nlisted but not served: {unregistered:#?}"
        );
    }

    /// A path param with no placeholder makes generated clients demand a phantom value.
    #[cfg(feature = "enterprise")]
    #[test]
    fn gated_route_path_parameters_match_their_templates() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let paths = spec.get("paths").unwrap().as_object().unwrap();
        let mut invalid = Vec::new();
        for (path, method) in GATED_MODULE_ROUTES {
            if !published_in_this_edition(path) {
                continue;
            }
            let Some(operation) = paths.get(*path).and_then(|p| p.get(*method)) else {
                invalid.push(format!("{method} {path}: absent from the spec"));
                continue;
            };
            let declared: BTreeSet<&str> = operation
                .get("parameters")
                .and_then(|p| p.as_array())
                .into_iter()
                .flatten()
                .filter(|p| p.get("in").and_then(|i| i.as_str()) == Some("path"))
                .filter_map(|p| p.get("name").and_then(|n| n.as_str()))
                .collect();
            let template = placeholders(path);
            if declared != template {
                invalid.push(format!(
                    "{method} {path}: declares {declared:?}, template has {template:?}"
                ));
            }
        }
        assert!(invalid.is_empty(), "{invalid:#?}");
    }

    /// Every handler but the bulk history opens with `disabled_response()`, which answers 403.
    #[cfg(feature = "enterprise")]
    #[test]
    fn anomaly_detection_documents_the_statuses_its_handlers_return() {
        let base = "/api/{org_id}/anomaly_detection";
        let by_id = "/api/{org_id}/anomaly_detection/{config_id}";
        let train = "/api/{org_id}/anomaly_detection/{config_id}/train";
        let detect = "/api/{org_id}/anomaly_detection/{config_id}/detect";
        let history = "/api/{org_id}/anomaly_detection/{config_id}/history";
        let bulk_history = "/api/{org_id}/anomaly_detection/history";
        assert_documented_statuses(&[
            (base, "get", &["200", "403", "500"]),
            (base, "post", &["200", "400", "403", "500"]),
            (by_id, "get", &["200", "403", "404", "500"]),
            (by_id, "put", &["200", "400", "403", "404", "500"]),
            (by_id, "delete", &["200", "403", "404", "500"]),
            (train, "post", &["200", "403", "404", "500"]),
            (train, "delete", &["200", "403", "404", "500"]),
            (detect, "post", &["200", "403", "404", "500"]),
            (history, "get", &["200", "403", "500"]),
            (bulk_history, "get", &["200", "400", "403", "500"]),
        ]);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn workflows_document_the_statuses_their_handlers_return() {
        let base = "/api/{org_id}/workflows";
        let by_id = "/api/{org_id}/workflows/{id}";
        let http_trigger = "/api/{org_id}/workflows/{id}/http_trigger";
        let credentials = "/api/{org_id}/workflows/{id}/http_trigger/credentials";
        let credential = "/api/{org_id}/workflows/{id}/http_trigger/credentials/{cred_id}";
        assert_documented_statuses(&[
            (base, "post", &["200", "400", "403", "500"]),
            (base, "get", &["200", "403", "404", "500"]),
            (
                "/api/v2/{org_id}/workflows/move",
                "patch",
                &["200", "400", "403", "404", "500"],
            ),
            (by_id, "delete", &["200", "400", "404", "500"]),
            (by_id, "put", &["200", "400", "500"]),
            ("/api/{org_id}/workflows/test", "post", &["200", "400"]),
            (
                "/api/{org_id}/workflows/{id}/trigger",
                "post",
                &["200", "400", "409"],
            ),
            (
                "/api/{org_id}/workflows/{id}/errors/{run_id}",
                "get",
                &["200", "400", "500"],
            ),
            (
                "/api/{org_id}/workflows/{id}/retry",
                "post",
                &["200", "400"],
            ),
            (
                "/api/{org_id}/workflows/{id}/enable",
                "put",
                &["200", "400"],
            ),
            (
                "/api/{org_id}/workflows/{id}/history",
                "get",
                &["200", "400", "500"],
            ),
            (
                "/api/{org_id}/workflows/promote/{id}",
                "post",
                &["201", "400", "403", "500"],
            ),
            (http_trigger, "get", &["200", "404", "500"]),
            (
                http_trigger,
                "put",
                &["200", "201", "400", "403", "404", "500"],
            ),
            (http_trigger, "delete", &["204", "404", "500"]),
            (
                credentials,
                "post",
                &["201", "400", "403", "404", "409", "500"],
            ),
            (credential, "delete", &["204", "404", "500"]),
            (
                "/api/{org_id}/workflows/{id}/http_trigger/credentials/{cred_id}/secret",
                "get",
                &["200", "403", "404", "500"],
            ),
            (
                "/api/{org_id}/workflows/{id}/http_trigger/test",
                "post",
                &["200", "400", "404", "500"],
            ),
        ]);
    }

    /// An undeclared query param the handler branches on is unreachable from a generated client.
    #[cfg(feature = "enterprise")]
    #[test]
    fn workflows_declare_the_query_params_their_handlers_read() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let paths = spec.get("paths").unwrap().as_object().unwrap();
        let by_id = "/api/{org_id}/workflows/{id}";
        let expected: &[(&str, &str, &[&str])] = &[
            ("/api/{org_id}/workflows", "post", &["folder", "draft"]),
            (
                "/api/{org_id}/workflows",
                "get",
                &["folder", "all_folders", "search_substring"],
            ),
            (by_id, "delete", &["draft"]),
            (by_id, "put", &["draft"]),
            ("/api/{org_id}/workflows/test", "post", &["draft"]),
            ("/api/{org_id}/workflows/{id}/enable", "put", &["value"]),
            (
                "/api/{org_id}/workflows/{id}/history",
                "get",
                &["start_time", "end_time"],
            ),
            (
                "/api/{org_id}/workflows/promote/{id}",
                "post",
                &["trigger_type", "folder"],
            ),
        ];
        let mut wrong = Vec::new();
        for (path, method, names) in expected {
            let Some(operation) = paths.get(*path).and_then(|p| p.get(*method)) else {
                wrong.push(format!("{method} {path}: absent from the spec"));
                continue;
            };
            let declared: BTreeSet<&str> = operation
                .get("parameters")
                .and_then(|p| p.as_array())
                .into_iter()
                .flatten()
                .filter(|p| p.get("in").and_then(|i| i.as_str()) == Some("query"))
                .filter_map(|p| p.get("name").and_then(|n| n.as_str()))
                .collect();
            let read: BTreeSet<&str> = names.iter().copied().collect();
            if declared != read {
                wrong.push(format!(
                    "{method} {path}: declares {declared:?}, handler reads {read:?}"
                ));
            }
        }
        let enable = &paths["/api/{org_id}/workflows/{id}/enable"]["put"];
        if enable.get("requestBody").is_some() {
            wrong.push("put .../enable: declares a body the handler never reads".to_string());
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// The handler extracts `Json<Vec<Value>>`, so an object body is rejected before it runs.
    #[cfg(feature = "enterprise")]
    #[test]
    fn workflow_trigger_body_is_documented_as_an_array() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let body = &spec["paths"]["/api/{org_id}/workflows/{id}/trigger"]["post"]["requestBody"];
        let schema = &body["content"]["application/json"]["schema"];
        assert_eq!(schema["type"], "array", "{body}");
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn workflows_ratelimit_labels_name_their_own_module_and_a_canonical_operation() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let paths = spec.get("paths").unwrap().as_object().unwrap();
        let mut wrong = Vec::new();
        for (path, method, operation) in WORKFLOWS_RATELIMIT {
            if !published_in_this_edition(path) {
                continue;
            }
            let Some(op) = paths.get(*path).and_then(|p| p.get(*method)) else {
                wrong.push(format!("{method} {path}: absent from the spec"));
                continue;
            };
            let label = &op["x-o2-ratelimit"];
            if label["module"] != "Workflows" || label["operation"] != *operation {
                wrong.push(format!(
                    "{method} {path}: {label}, expected Workflows/{operation}"
                ));
            }
        }
        // Other modules already use labels outside the five, so only workflows paths are checked.
        for (path, item) in paths.iter().filter(|(path, _)| path.contains("/workflows")) {
            for (method, op) in item.as_object().unwrap() {
                let Some(operation) = op["x-o2-ratelimit"]["operation"].as_str() else {
                    continue;
                };
                if !RATELIMIT_OPERATIONS.contains(&operation) {
                    wrong.push(format!(
                        "{method} {path}: operation {operation:?} is not canonical"
                    ));
                }
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn workflow_list_and_history_document_an_array_of_objects() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        for path in [
            "/api/{org_id}/workflows",
            "/api/{org_id}/workflows/{id}/history",
        ] {
            let ok = &spec["paths"][path]["get"]["responses"]["200"];
            let schema = &ok["content"]["application/json"]["schema"];
            assert_eq!(schema["type"], "array", "{path}: {ok}");
            let name = schema["items"]["$ref"]
                .as_str()
                .and_then(|r| r.strip_prefix("#/components/schemas/"))
                .unwrap_or_else(|| panic!("{path}: {ok}"));
            let item = &spec["components"]["schemas"][name];
            assert!(
                item["type"] == "object" || item["allOf"].is_array(),
                "{path}: {item}"
            );
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn the_scrape_stops_at_the_end_of_service_routes() {
        let body = service_routes_body();
        for item in ["\nfn ", "\npub fn ", "\npub(crate) fn ", "\nasync fn "] {
            assert!(
                !body.contains(item),
                "the scrape ran into a following {item:?} item"
            );
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_commented_out_route_is_not_read_as_a_registration() {
        assert_eq!(strip_comments("a\n// .route(\"/x\", get(h))\nb"), "a\n\nb");
        assert_eq!(strip_comments("a/* .route(\"/x\") */b"), "ab");
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_chained_call_after_a_route_is_not_read_as_one_of_its_verbs() {
        let call = normalize("\"/{org_id}/workflows\",get(h)).layer(post(x))");
        let arguments = balanced_arguments(&call).expect("the route call must close");
        assert!(binds_method(arguments, "get"));
        assert!(!binds_method(arguments, "post"));
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_verb_name_inside_a_handler_path_is_not_read_as_a_verb_binding() {
        assert!(binds_method("get(routes::post(state))", "get"));
        assert!(!binds_method("get(routes::post(state))", "post"));
        assert!(!binds_method(
            "get(workflows::get_workflow_errors)",
            "delete"
        ));
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_sibling_module_sharing_a_name_prefix_is_not_gated() {
        assert!(under_gated_prefix("/{org_id}/workflows"));
        assert!(under_gated_prefix("/{org_id}/workflows/{id}"));
        assert!(!under_gated_prefix("/{org_id}/workflows_v3"));
    }

    #[test]
    fn p4_r4_rum_analytics_settings_routes_and_schemas_are_registered() {
        let spec = serde_json::to_value(ApiDoc::openapi()).unwrap();
        let settings = &spec["paths"]["/api/{org_id}/rum/analytics/settings"];
        for (method, statuses) in [("get", &["200"][..]), ("put", &["200", "400", "409"][..])] {
            let op = &settings[method];
            assert!(op.is_object(), "{method} settings missing");
            for status in statuses {
                assert!(op["responses"].get(*status).is_some(), "{method} {status}");
            }
        }
        let schemas = spec["components"]["schemas"].as_object().unwrap();
        for name in ["AppSettings", "PutAppSettings"] {
            assert!(schemas.contains_key(name), "schema {name} missing");
        }
    }
}

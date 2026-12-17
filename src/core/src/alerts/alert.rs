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

use std::{
    collections::{HashMap, HashSet},
    str::FromStr,
};

use async_trait::async_trait;
use chrono::{Duration, Local, TimeZone, Timelike, Utc};
use config::{
    TIMESTAMP_COL_NAME, get_config,
    meta::{
        alerts::{
            FrequencyType, Operator, QueryType, TriggerEvalResults,
            alert::{Alert, AlertListFilter, ListAlertsParams, RowTemplateType},
        },
        destinations::{
            AwsSns, DestinationType, Email, Endpoint, HTTPType, Module, Template, TemplateKind,
        },
        folder::{DEFAULT_FOLDER, Folder, FolderType},
        search::{SearchEventContext, SearchEventType},
        sql::{TableReferenceExt, resolve_stream_names_with_type},
        stream::StreamType,
    },
    utils::{
        base64,
        json::{Map, Value},
    },
};
use cron::Schedule;
use datafusion::{common::SchemaError, error::DataFusionError};
#[cfg(feature = "enterprise")]
use db::workflows::{AssociationDeleteEvent, WorkflowTriggerType};
use db::{
    self,
    authz::{remove_ownership, set_ownership},
    folders,
};
#[cfg(feature = "enterprise")]
use infra::table::workflows::WorkflowTriggerEntity;
use infra::{db::get_orm_client_ro, schema::unwrap_stream_settings, table};
use itertools::Itertools;
use lettre::{
    Message,
    message::{Attachment, MessageBuilder, MultiPart, SinglePart},
};
#[cfg(feature = "enterprise")]
use o2_openfga::{
    authorizer::authz::{get_ofga_type, remove_parent_relation, set_parent_relation},
    config::get_config as get_openfga_config,
};
use proto::cluster_rpc::SearchQuery;
use sea_orm::{ConnectionTrait, TransactionTrait};
use search::{
    datafusion::logical_plan::projections::get_result_schema,
    sql::{RE_ONLY_SELECT, Sql},
};
use svix_ksuid::Ksuid;

#[cfg(test)]
use crate::alerts::notifications::{apply_custom_template, render, resolve_content};
#[cfg(feature = "enterprise")]
use crate::auth::{try_check_folder_write_permissions, try_check_permissions};
use crate::{
    alerts::{
        QueryConditionExt, build_sql,
        destinations::{self, note_skipped},
        notifications::{
            NotificationContext, RenderedMessage, build_row_columns, chart,
            custom::{VarValue, process_variable_replace},
            derive_channel_format,
            format::ChannelFormat,
            jira,
            modifiers::{PreparedTemplate, prepare_modifiers},
            platform::{self, Platform, platform_of},
            render::slack as slack_render,
            secret_headers,
            send::{self, org_member_email},
        },
    },
    auth::is_ofga_unsupported,
    common::{infra::config::ORGANIZATIONS, meta::authz::Authz, utils::ssrf_guard::SsrfGuard},
    short_url,
};

/// Ceiling for `keep_firing_for`, in seconds. A day is far past any real
/// flap-damping window, and short enough that a milliseconds-for-seconds typo
/// is refused rather than stored.
pub const KEEP_FIRING_FOR_MAX_SECS: i64 = 24 * 60 * 60;

/// Ceiling for `frequency`, `silence` and `tolerance_in_secs`, far below the overflow point.
pub const SCHEDULE_FIELD_MAX_SECS: i64 = 365 * 24 * 60 * 60;

/// `tz_offset` values `chrono::FixedOffset` can represent: strictly less than a day either way.
pub const TZ_OFFSET_RANGE_MINUTES: std::ops::RangeInclusive<i32> = -1439..=1439;

/// What alert history says when the license withheld an alert's workflows.
pub const WORKFLOWS_UNLICENSED_REASON: &str =
    "workflow not run: Workflows is not included in your license";

/// The version of an alert never stamped since the 2024 migration: `updated_at` is NULL.
pub const UNSTAMPED_VERSION: i64 = 0;

/// The `error_detail` of the 409 an edit conflict answers, so a client tells it from other 409s.
pub const EDIT_CONFLICT_DETAIL: &str = "alert_edit_conflict";

/// Errors that can occur when interacting with alerts.
#[derive(Debug, thiserror::Error)]
pub enum AlertError {
    /// An error that occurs while interacting with the database through the
    /// [infra] crate.
    #[error("InfraError# {0}")]
    InfraError(#[from] infra::errors::Error),

    #[error("Error creating default alerts folder")]
    CreateDefaultFolderError,

    #[error("Alert ID is required")]
    AlertIdMissing,

    #[error("Alert name is required")]
    AlertNameMissing,

    #[error("Alert name cannot contain ':', '#', '?', '&', '%', quotes and space characters")]
    AlertNameOfgaUnsupported,

    #[error("Alert name cannot contain '/'")]
    AlertNameContainsForwardSlash,

    #[error("Alerts cannot be defined on the internal stream '{0}'")]
    ProtectedStream(String),

    #[error("Invalid alert condition: {0}")]
    InvalidCondition(String),

    /// The warning/critical pair is invalid for the chosen operator.
    /// "Less severe" is direction-dependent — see `level::validate_thresholds`.
    #[error("Invalid warning threshold: {0}")]
    InvalidWarningThreshold(config::meta::alerts::level::ThresholdError),

    /// Aggregation alerts carry their thresholds in `aggregation.having.value`
    /// / `aggregation.warning_value`, validated separately (§4.4).
    #[error("Invalid aggregation warning value: {0}")]
    InvalidAggregationThreshold(config::meta::alerts::aggregation_level::AggThresholdError),

    /// Per-group alerting (`multi_alert`) has its own admissibility rules —
    /// group_by, orderable operator, "any group" count gates, and the v1
    /// exclusions for incidents and multi-window comparison (alerts_2.md
    /// M-9/M-10, §5.5 MN-11).
    #[error("Invalid per-group alert configuration: {0}")]
    InvalidMultiAlert(config::meta::alerts::grouping::MultiAlertError),

    /// Realtime alerts are out of scope for multi-level thresholds (D12):
    /// they persist no state and never classify a level.
    #[error("Warning thresholds are not supported on real-time alerts")]
    WarningThresholdOnRealtimeAlert,

    /// A PromQL warning value without the condition it qualifies.
    #[error("A PromQL warning value requires a PromQL condition")]
    PromqlWarningWithoutCondition,

    /// A tag failed normalization (PT-7). The inner error names the offending
    /// tag so the user knows exactly which one to fix.
    #[error("Invalid tag: {0}")]
    InvalidTag(config::meta::alerts::tags::TagError),

    /// On aggregation and PromQL alerts, `trigger_condition.threshold` is a
    /// COVERAGE gate (group/series count), not severity — a warning there is
    /// explicitly disallowed (D13). Severity warnings belong to the family's
    /// own field: `aggregation.warning_value` / `promql_warning_value`.
    #[error(
        "warning_threshold is not supported on {family} alerts: the count threshold is coverage, not severity — use {field} instead"
    )]
    WarningOnCoverageGate {
        family: &'static str,
        field: &'static str,
    },

    #[error("Alert already exists")]
    CreateAlreadyExists,

    /// Error that occurs when trying to create an alert in a folder that cannot
    /// be found.
    #[error("Error creating alert in folder that cannot be found")]
    CreateFolderNotFound,

    /// Error that occurs when trying to move an alert to a destination folder
    /// that cannot be found.
    #[error("Error moving alert to folder that cannot be found")]
    MoveDestinationFolderNotFound,

    #[error("Alert not found")]
    AlertNotFound,

    /// A conditional save lost: another save landed after the editor read the alert.
    #[error("This alert was changed since you opened it. Reload it to see the latest version.")]
    EditConflict,

    #[error("Alert destination {dest} not found")]
    AlertDestinationNotFound { dest: String },

    #[error("Cannot infer a referenced metrics stream for PromQL rule: {0}")]
    PromRuleStreamMissing(String),
    #[error("Stream {stream_name} not found")]
    StreamNotFound { stream_name: String },

    /// Feature 5 (SA-3 … SA-19). Rendered from the inner error, which names
    /// its own bound so the 400 is actionable.
    #[error("{0}")]
    InvalidSloAlert(config::meta::slo::condition::SloAlertError),

    #[error("Error decoding vrl function for alert: {0}")]
    DecodeVrl(#[from] std::io::Error),

    #[error(transparent)]
    ParseCron(#[from] cron::error::Error),

    #[error("Realtime alert should use Custom query type")]
    RealtimeMissingCustomQuery,

    #[error("Alert with SQL mode should have a query")]
    SqlMissingQuery,

    #[error("Alert with SQL can not contain SELECT * in the SQL query")]
    SqlContainsSelectStar,

    #[error("Alert with PromQL mode should have a query")]
    PromqlMissingQuery,

    #[error(
        "Alert with PromQL mode needs query_condition.promql_condition (column, operator, value), unless promql_rule_mode is set"
    )]
    PromqlMissingCondition,

    /// SQL generation is defined only for the SQL and Custom families; the
    /// others run no SQL, so falling through would emit a bogus `SELECT *`.
    #[error("SQL generation is not supported for {query_type} alerts")]
    SqlUnsupportedQueryType { query_type: &'static str },

    #[error("{error_message}")]
    SendNotificationError { error_message: String },

    /// Holds the feature key; terminal, because no retry helps until the license changes.
    #[error("{}", WORKFLOWS_UNLICENSED_REASON)]
    FeatureNotLicensed(String),

    #[error(transparent)]
    GetDestinationWithTemplateError(#[from] db::alerts::destinations::DestinationError),

    #[error(
        "No template configured for alert destination {dest}. Either set a template on the alert or on the destination."
    )]
    TemplateNotConfigured { dest: String },

    #[error("Alert template {template} not found")]
    AlertTemplateNotFound { template: String },

    #[error("validation error: template '{template}' does not apply to alert")]
    AlertTemplateNotForAlert { template: String },

    #[error(
        "Alert period is greater than max query range of {max_query_range_hours} hours for stream \"{stream_name}\""
    )]
    PeriodExceedsMaxQueryRange {
        max_query_range_hours: i64,
        stream_name: String,
    },

    #[error("Error resolving stream names in SQL query: {0}")]
    ResolveStreamNameError(#[source] anyhow::Error),

    /// An error occurred trying to get the list of permitted alerts in
    /// enterprise mode because no user_id was provided.
    #[error("user_id required to get permitted alerts in enterprise mode")]
    PermittedAlertsMissingUser,

    /// An error occurred trying to get the list of permitted alerts in
    /// enterprise mode using the validator.
    #[error("PermittedAlertsValidator# {0}")]
    PermittedAlertsValidator(String),

    #[error("Permission denied")]
    PermissionDenied,

    /// OpenFGA could not answer a permission check; a 503, never a refusal.
    #[error("{0}")]
    AuthzUnavailable(crate::authz::unavailable::AuthzUnavailable),

    #[error("User not found")]
    UserNotFound,

    /// Not support save destination remote pipeline for alert so far
    #[error("Not support save destination {0} type for alert so far")]
    NotSupportedAlertDestinationType(Box<Module>),

    #[error("Alert workflow {id} not found")]
    AlertWorkflowNotFound { id: String },

    /// S-16 PR 4. An SLO whose source alert vanished can only read no-data
    /// forever, which is a worse outcome than a refused delete — so the delete
    /// is refused, and the SLOs are named because "some SLO depends on this" is
    /// not something a user can act on.
    ///
    /// **User-initiated deletes only.** Org teardown removes SLOs before alerts
    /// (`org_cleanup::step_delete_db_resources`) and goes through the unguarded
    /// [`delete_by_id`], so an org deletion can never stall here.
    #[error(
        "this alert is the measurement source for {slos}; delete or repoint them before deleting it"
    )]
    AlertSourceOfSlos { slos: String },

    #[error("this alert is referenced by one or more composite alerts")]
    AlertReferencedByComposites {
        /// Captured while holding the organization graph lock. HTTP callers
        /// filter this snapshot through current folder RBAC before returning it.
        parents: Vec<CompositeParentReference>,
    },

    #[error("composite graph lock unavailable: {0}")]
    CompositeGraphLockUnavailable(String),

    /// S-16 PR 4. Save-time validation only holds at save time: an edit to the
    /// source alert can break the SLI's eligibility invariants (§5.1, §5.4)
    /// afterwards, with no signal, leaving the SLO frozen forever on a config
    /// that was valid when it was created. Refused for the same reason the
    /// delete is — allowing it and warning on the SLO page silently degrades
    /// the SLO.
    ///
    /// `breakages` pairs each SLO with **its own** reason rather than quoting
    /// one: the rules are measured against each SLO's `slice_interval_secs`, so
    /// a single edit can break a 60s SLO on cadence and a 300s one on silence,
    /// and a shared reason would name the wrong fix for one of them.
    #[error("this edit breaks the SLOs measuring from this alert — {breakages}")]
    AlertSourceEditBreaksSlos { breakages: String },
    #[error("Realtime alerts cannot have non-zero pending period")]
    PendingPeriodOnRealtimeAlert,
    #[error("Alert pending period must be >= 0")]
    NegativePendingPeriod,
    #[error("Alert keep_firing_for must be between 0 and {KEEP_FIRING_FOR_MAX_SECS} seconds")]
    KeepFiringForOutOfRange,
    #[error("Alert frequency must be between 1 and {SCHEDULE_FIELD_MAX_SECS} seconds")]
    FrequencyOutOfRange,
    #[error("Alert silence must be between 0 and {SCHEDULE_FIELD_MAX_SECS} seconds")]
    SilenceOutOfRange,
    #[error("Alert tolerance_in_secs must be between 0 and {SCHEDULE_FIELD_MAX_SECS} seconds")]
    ToleranceOutOfRange,
    #[error("Alert tz_offset must be strictly between -1440 and 1440 minutes")]
    TzOffsetOutOfRange,
    #[error("Alert cron schedule '{cron}' has no future occurrence")]
    CronHasNoFutureOccurrence { cron: String },
    #[error("Realtime alerts cannot notify on recovery or keep firing")]
    RecoveryOnRealtimeAlert,
    #[error("Realtime alerts cannot suppress repeat notifications")]
    RepeatSuppressionOnRealtimeAlert,
    #[error("recovery destinations were set without notify_on_recovery, so nothing would use them")]
    RecoveryDestinationsWithoutRecovery,
    #[error(
        "recovery destination '{destination}' is {platform}, which recovers by closing the ticket its own firing opened — add it to the alert's destinations instead"
    )]
    RecoveryDestinationIsPlatform {
        destination: String,
        platform: String,
    },
    #[error(
        "destination '{destination}' is {platform}, which is resolved by updating the alert the firing opened. That needs the firing payload to be a JSON object, and template '{template}' does not render one"
    )]
    RecoveryNeedsJsonPayload {
        destination: String,
        platform: String,
        template: String,
    },
    #[error(
        "destination '{destination}' has no PagerDuty integration key, and a resolve sent without one is discarded — add it to the destination, or turn off notify_on_recovery"
    )]
    RecoveryNeedsRoutingKey { destination: String },
    #[error("Error in multi alert grouping: {0}")]
    MultiAlertGroupingError(String),
    #[error("Group by column {column} not found on stream {stream_name}")]
    GroupByColumnNotFound { column: String, stream_name: String },
    /// A SQL multi-alert naming a column its stream has not received.
    #[error(
        "Stream {stream_name} has no field {field} yet. Alerts can only use fields that exist in the stream."
    )]
    FieldNotFound { field: String, stream_name: String },
    #[error("{reason}")]
    JiraDestinationNotSupported { destination: String, reason: String },
    /// A real-time alert starts no AutoResolve, so the edit waits until its links are removed.
    #[error(
        "A real-time alert cannot start an AutoResolve. Remove its AutoResolves first: {names}."
    )]
    RealtimeAlertStartsAutoResolves { names: String },
    /// An incident takes one run, so an alert that opens incidents starts one AutoResolve.
    #[error(
        "{names} already start when this alert fires. An alert that opens incidents can start only one AutoResolve."
    )]
    IncidentAlertStartsAutoResolves { names: String },
}

impl AlertError {
    /// A name for the refusal that stays the same when its sentence is reworded, so a client can
    /// branch on it; the same words a refused AutoResolve link answers with.
    pub fn reason(&self) -> Option<&'static str> {
        match self {
            Self::RealtimeAlertStartsAutoResolves { .. } => Some("realtime_alert"),
            Self::IncidentAlertStartsAutoResolves { .. } => Some("second_automatic"),
            _ => None,
        }
    }
}

/// What a manual trigger did: sent, with its messages, or held by an active downtime.
#[derive(Debug, Clone, PartialEq)]
pub enum ManualTrigger {
    Sent {
        success_message: String,
        error_message: String,
    },
    Suppressed(config::meta::downtimes::ActiveDowntime),
}

impl ManualTrigger {
    /// The message the trigger route answers with.
    pub fn response_message(&self) -> String {
        match self {
            Self::Sent { .. } => "Alert triggered".to_string(),
            Self::Suppressed(downtime) => {
                format!("Alert suppressed by downtime {}", downtime.name)
            }
        }
    }

    /// What the send could not deliver, such as a failed destination or a page the license
    /// withheld.
    pub fn warning(&self) -> Option<&str> {
        match self {
            Self::Sent { error_message, .. } if !error_message.trim().is_empty() => {
                Some(error_message)
            }
            _ => None,
        }
    }
}

/// Plans `sql` over the last minute, so a query that cannot run is refused with the engine's error.
pub async fn plan_sql(org_id: &str, stream_type: StreamType, sql: &str) -> Result<(), String> {
    let end_time = config::utils::time::now_micros();
    let query = SearchQuery {
        sql: sql.to_string(),
        start_time: end_time - 60_000_000,
        end_time,
        ..Default::default()
    };
    let sql = Sql::new(&query, org_id, stream_type, None)
        .await
        .map_err(|e| e.to_string())?;
    get_result_schema(sql, false, false)
        .await
        .map(|_| ())
        .map_err(|e| e.to_string())
}

pub async fn save(
    org_id: &str,
    stream_name: &str,
    name: &str,
    mut alert: Alert,
    create: bool,
    overwrite: bool,
) -> Result<(), AlertError> {
    // Currently all alerts are stored in the default folder so create the
    // default folder for the org if it doesn't exist yet.
    if !table::folders::exists(org_id, DEFAULT_FOLDER, FolderType::Alerts).await? {
        create_default_alerts_folder(org_id).await?;
    };

    let slo_effect =
        prepare_alert(org_id, stream_name, name, &mut alert, create, overwrite).await?;

    // save the alert
    // TODO: Get the folder id
    match db::alerts::alert::set(org_id, alert, create).await {
        Ok(alert) => {
            if name.is_empty() {
                set_ownership(
                    org_id,
                    "alerts",
                    folder_ownership(&alert.id.unwrap().to_string(), DEFAULT_FOLDER),
                )
                .await;
            }
            slo_effect.apply().await;
            Ok(())
        }
        Err(e) => Err(e.into()),
    }
}

/// `pub(crate)` because SLOs live in these same folders (§6b, D28) and their
/// save path needs the identical create-on-demand behaviour.
pub(crate) async fn create_default_alerts_folder(org_id: &str) -> Result<Folder, AlertError> {
    folders::ensure_default_folder(org_id, FolderType::Alerts)
        .await
        .map_err(|e| {
            log::error!("[alerts] creating default folder for org {org_id}: {e}");
            AlertError::CreateDefaultFolderError
        })
}

/// Per-group alerting admissibility (M-9/M-10, §5.5 MN-11).
///
/// A no-op for every alert that has not opted in — which is every alert that
/// predates the feature, since the flag cannot be present in JSON written
/// before it existed. Called from `prepare_alert`, so it runs on BOTH create
/// and update: removing the last `group_by` column from a multi-alert, or
/// turning on incidents, is rejected on the edit path too.
///
/// Extracted rather than inlined so the boundary tests can call **this exact
/// function**. Duplicating the call in a test helper would still compile after
/// the production call changed, leaving the tests quietly verifying something
/// else.
// Sync (unlike its async AlertError-returning neighbours, whose futures hide
// the size from this lint); boxing the error is not worth the churn here.
#[allow(clippy::result_large_err)]
fn validate_multi_alert_config(alert: &Alert) -> Result<(), AlertError> {
    if alert.query_condition.promql_rule_mode && alert.stream_type != StreamType::Metrics {
        return Err(AlertError::PromRuleStreamMissing(
            "rule mode requires stream_type=metrics".into(),
        ));
    }
    config::meta::alerts::grouping::validate_multi_alert(
        &alert.query_condition,
        &alert.trigger_condition,
        alert.creates_incident,
    )
    .map_err(AlertError::InvalidMultiAlert)
}

/// Refuses, at save time, a custom-aggregation `group_by` entry that is not a column of the stream.
#[allow(clippy::result_large_err)]
fn validate_custom_group_by(
    stream_name: &str,
    schema: &arrow_schema::Schema,
    alert: &Alert,
) -> Result<(), AlertError> {
    if alert.query_condition.query_type != QueryType::Custom {
        return Ok(());
    }
    let group_by = alert
        .query_condition
        .aggregation
        .as_ref()
        .and_then(|agg| agg.group_by.as_deref())
        .unwrap_or(&[]);
    super::quoted_group_by(schema, group_by)
        .map(drop)
        .map_err(|column| AlertError::GroupByColumnNotFound {
            column,
            stream_name: stream_name.to_owned(),
        })
}

fn multi_alert_plan_error(stream_name: &str, err: anyhow::Error) -> AlertError {
    if let Some(DataFusionError::SchemaError(schema_err, _)) = err
        .downcast_ref::<DataFusionError>()
        .map(DataFusionError::find_root)
        && let SchemaError::FieldNotFound { field, .. } = schema_err.as_ref()
    {
        return AlertError::FieldNotFound {
            field: field.name.clone(),
            stream_name: stream_name.to_owned(),
        };
    }
    AlertError::MultiAlertGroupingError(err.to_string())
}

/// Structural half only: `{var}` tokens are unresolved until send time, so a body shaped right but
/// malformed still fails at send. A CONTENT template always renders an object.
fn platform_body_is_addressable(kind: TemplateKind, body: &str) -> bool {
    kind != TemplateKind::Custom || body.trim_start().starts_with('{')
}

/// Refuse a recovery that could not be delivered as one, at save rather than at 3am.
async fn validate_recovery_templates(org_id: &str, alert: &Alert) -> Result<(), AlertError> {
    if !alert.notify_on_recovery {
        // Stored without the switch it would silently do nothing, and read as if it would.
        if !alert.recovery_destinations.is_empty() {
            return Err(AlertError::RecoveryDestinationsWithoutRecovery);
        }
        return Ok(());
    }

    // A recovery message goes only to these when set, so a missing one sends it nowhere.
    validate_template_and_destinations(org_id, None, None, &alert.recovery_destinations).await?;

    // A resolve carries the key of the trigger that opened the ticket, so it can only be sent where
    // the firing went; a platform here would be selected and then never used.
    let fired = alert.firing_destinations(None);
    for dest_name in alert.recovery_destinations.iter() {
        if fired.contains(dest_name) {
            continue;
        }
        if let Ok((destination, _)) = destinations::get_with_template(org_id, dest_name).await
            && let Module::Alert {
                destination_type, ..
            } = &destination.module
            && let Some(platform) = platform_of(destination_type)
        {
            return Err(AlertError::RecoveryDestinationIsPlatform {
                destination: dest_name.clone(),
                platform: format!("{platform:?}"),
            });
        }
    }

    let alert_template = match alert.template.as_ref().filter(|n| !n.is_empty()) {
        Some(name) => db::alerts::templates::get(org_id, name).await.ok(),
        None => None,
    };

    for dest_name in fired.iter() {
        let Ok((destination, dest_template)) =
            destinations::get_with_template(org_id, dest_name).await
        else {
            continue;
        };
        let Module::Alert {
            destination_type, ..
        } = &destination.module
        else {
            continue;
        };
        let Some(platform) = platform_of(destination_type) else {
            continue;
        };
        // The resolve is sent by us, so it reads the key off the destination
        // rather than out of the template. A firing that hardcoded its own key
        // would still page, and then never resolve — silently, because
        // PagerDuty answers 202 to a resolve it discards.
        if platform == platform::Platform::PagerDuty
            && let DestinationType::Http(endpoint) = destination_type
            && !endpoint
                .metadata
                .get("routing_key")
                .is_some_and(|key| !key.is_empty())
        {
            return Err(AlertError::RecoveryNeedsRoutingKey {
                destination: dest_name.clone(),
            });
        }
        let Some(template) = choose_template(alert_template.as_ref(), dest_template.as_ref())
        else {
            continue;
        };
        if !platform_body_is_addressable(template.kind, &template.body) {
            return Err(AlertError::RecoveryNeedsJsonPayload {
                destination: dest_name.clone(),
                platform: format!("{platform:?}"),
                template: template.name.clone(),
            });
        }
    }
    Ok(())
}

/// The template and destinations a firing needs; a missing one fails every firing later.
/// `saved_template` is the override already stored, which keeps its binding when unchanged.
pub(crate) async fn validate_template_and_destinations(
    org_id: &str,
    template: Option<&str>,
    saved_template: Option<&str>,
    destinations: &[String],
) -> Result<(), AlertError> {
    if let Some(template_name) = template.filter(|name| !name.is_empty()) {
        let template = db::alerts::templates::get(org_id, template_name)
            .await
            .map_err(|_| AlertError::AlertTemplateNotFound {
                template: template_name.to_string(),
            })?;
        // A template narrowed after it was bound must not block other edits of the alert.
        if saved_template != Some(template_name) {
            check_alert_template(template_name, &template)?;
        }
    }

    for dest in destinations {
        match db::alerts::destinations::get(org_id, dest).await {
            Ok(d) => {
                if !d.is_alert_destinations() {
                    return Err(AlertError::NotSupportedAlertDestinationType(Box::new(
                        d.module,
                    )));
                }
            }
            Err(_) => {
                return Err(AlertError::AlertDestinationNotFound {
                    dest: dest.to_string(),
                });
            }
        }
    }
    Ok(())
}

/// Jira keeps one issue per alert, so it refuses alerts that would send for several at once.
pub(crate) async fn validate_jira_destinations(
    org_id: &str,
    alert: &Alert,
) -> Result<(), AlertError> {
    for dest_name in alert
        .destinations
        .iter()
        .chain(&alert.recovery_destinations)
        .chain(&alert.warning_destinations)
    {
        if let Ok(destination) = db::alerts::destinations::get(org_id, dest_name).await
            && let Module::Alert {
                destination_type: DestinationType::Http(endpoint),
                ..
            } = &destination.module
            && jira::is_jira(endpoint)
            && let Some(reason) = jira::save_refusal(alert, dest_name)
        {
            return Err(AlertError::JiraDestinationNotSupported {
                destination: dest_name.clone(),
                reason,
            });
        }
    }
    Ok(())
}

/// Drop the per-group rows of an alert that is no longer a multi-alert (§5.3).
///
/// Runs **after** the row is committed, so the flag is durably off before the
/// rows go: an evaluation racing this cleanup is caught either by
/// `persist_group_plan`'s in-transaction re-check or, failing that, by the
/// reaper — which keys off the *existence* of non-rollup rows rather than the
/// current flag, precisely so rows orphaned by a crash between save and
/// cleanup are still collected.
///
/// Best-effort by design: the reaper is the backstop, so a failure here must
/// not fail the user's save. It is not, however, a substitute for this call —
/// the sweep can be turned off entirely (`ZO_ALERT_GROUP_SWEEP_INTERVAL=0`),
/// and rollback is supposed to be immediate.
async fn clean_up_opted_out_groups(alert: &Alert) {
    if alert.query_condition.multi_alert_enabled() {
        return;
    }
    let Some(alert_id) = alert.id.as_ref().map(|id| id.to_string()) else {
        return;
    };
    let firing = infra::table::alert_states::firing_groups(&alert_id, None)
        .await
        .unwrap_or_default();
    let groups = infra::table::alert_states::list_groups(&alert_id)
        .await
        .unwrap_or_default();
    match db::alerts::alert_states::delete_all_groups(&alert_id).await {
        Ok(0) => {}
        Ok(n) => {
            crate::alerts::recovery::log_orphaned_episodes(
                &alert_id,
                &groups,
                "deleted on opt-out",
            );
            log::info!(
                "alert {alert_id}: per-group alerting turned off, dropped {n} group state row(s) \
                 without transitions"
            );
            let cleared = crate::alerts::lifecycle::deleted_clears(
                &firing,
                config::utils::time::now_micros(),
                crate::alerts::lifecycle::ClearKind::GroupUntracked,
            );
            crate::alerts::lifecycle::on_all_cleared(&alert.org_id, &alert_id, &cleared).await;
        }
        Err(e) => log::error!(
            "alert {alert_id}: could not drop group state rows after opt-out, leaving them to the \
             reaper: {e}"
        ),
    }
}

/// Whether this save turns a disabled alert back on.
pub(crate) fn re_enables(was_enabled: Option<bool>, enabled: bool) -> bool {
    was_enabled == Some(false) && enabled
}

/// Lands only on `expected_us` and always writes a different version, even when clocks skew.
pub(crate) fn unchanged_guard(expected_us: i64, now_us: i64) -> infra::table::alerts::WriteGuard {
    infra::table::alerts::WriteGuard {
        written_us: (expected_us != UNSTAMPED_VERSION).then_some(expected_us),
        writes_us: Some(now_us.max(expected_us.saturating_add(1))),
        ..Default::default()
    }
}

/// Drops an alert's run-state rows and its scheduler delivery memory, so it starts like a new
/// alert.
pub(crate) async fn reset_run_state(
    org_id: &str,
    alert_id: &str,
    module: db::scheduler::TriggerModule,
) -> Result<(), infra::errors::Error> {
    use config::meta::alerts::state::ROLLUP_GROUP_KEY;

    let firing = crate::alerts::lifecycle::firing_rows(alert_id).await;
    let mut rows = infra::table::alert_states::list_groups(alert_id).await?;
    rows.extend(infra::table::alert_states::get(alert_id, ROLLUP_GROUP_KEY).await?);
    db::alerts::alert_states::delete_states(alert_id).await?;
    forget_trigger_delivery(org_id, module, alert_id).await?;
    crate::alerts::recovery::log_orphaned_episodes(alert_id, &rows, "dropped on re-enable");
    let cleared = crate::alerts::lifecycle::deleted_clears(
        &firing,
        config::utils::time::now_micros(),
        crate::alerts::lifecycle::ClearKind::AlertReEnabled,
    );
    crate::alerts::lifecycle::on_all_cleared(org_id, alert_id, &cleared).await;
    Ok(())
}

/// Clears the silence window and notified level the scheduler keeps in the trigger's data.
async fn forget_trigger_delivery(
    org_id: &str,
    module: db::scheduler::TriggerModule,
    key: &str,
) -> Result<(), infra::errors::Error> {
    use config::meta::triggers::ScheduledTriggerData;
    use infra::errors::{DbError, Error};

    let mut trigger = match db::scheduler::get(org_id, module, key).await {
        Ok(trigger) => trigger,
        Err(Error::DbError(DbError::KeyNotExists(_))) => return Ok(()),
        Err(e) => return Err(e),
    };
    // Unparsable data is read as the default by the scheduler, so it remembers no delivery.
    let Ok(mut data) = ScheduledTriggerData::from_json_string(&trigger.data) else {
        return Ok(());
    };
    data.clear_delivery();
    trigger.data = data.to_json_string();
    db::scheduler::update_trigger(trigger, false, "").await
}

/// What saving this alert does to the SLOs measuring from it: decided before
/// the write by [`prepare_alert`], applied after it by the caller.
///
/// Split in two on purpose. The refusals belong before the write, and the
/// generation bump belongs after it — a bump discards up to a window of
/// measurement, and a save that is then rejected downstream or fails outright
/// must not have discarded anything.
#[must_use = "the SLOs this save redefines have to be told once the alert is written"]
#[derive(Debug, Default)]
pub(crate) struct SloSourceEffect {
    org: String,
    /// SLO ids whose epoch this save ends, because the alert's condition moved
    /// and "good" now means something else (D59).
    redefined: Vec<String>,
}

impl SloSourceEffect {
    /// Best-effort, like the alert's own state and ledger teardown: the alert
    /// is already written by the time this runs, so a meta-DB blip here must
    /// not turn a saved alert into a 500.
    pub(crate) async fn apply(self) {
        if self.redefined.is_empty() {
            return;
        }
        crate::slo::service::redefine_for_source_alert(&self.org, &self.redefined).await;
    }
}

/// Validates the alert and prepares it before it is written to the database.
/// Reserved templates stay allowed so existing alerts keep saving; a user template must apply.
fn check_alert_template(name: &str, template: &Template) -> Result<(), AlertError> {
    if crate::alerts::notifications::default_template::is_reserved_template_name(&template.name)
        || template
            .applies_to_kind(config::meta::alerts::notification_kind::NotificationKind::Alert)
    {
        return Ok(());
    }
    Err(AlertError::AlertTemplateNotForAlert {
        template: name.to_string(),
    })
}

#[cfg(test)]
mod check_alert_template_tests {
    use config::meta::{alerts::notification_kind::NotificationKind, destinations::Template};

    use super::{AlertError, check_alert_template};

    fn tpl(name: &str, applies_to: Vec<NotificationKind>) -> Template {
        Template {
            name: name.to_string(),
            applies_to,
            ..Default::default()
        }
    }

    #[test]
    fn a_user_template_that_excludes_alert_is_refused() {
        let t = tpl("ops-card", vec![NotificationKind::Anomaly]);
        let err = check_alert_template("ops-card", &t).unwrap_err();
        assert!(matches!(err, AlertError::AlertTemplateNotForAlert { .. }));
        assert_eq!(
            err.to_string(),
            "validation error: template 'ops-card' does not apply to alert"
        );
    }

    #[test]
    fn a_user_template_for_alert_or_every_kind_is_allowed() {
        assert!(check_alert_template("a", &tpl("a", vec![NotificationKind::Alert])).is_ok());
        assert!(check_alert_template("b", &tpl("b", vec![])).is_ok());
    }

    #[test]
    fn a_reserved_template_is_allowed_whatever_its_applies_to() {
        let t = tpl("prebuilt_default", vec![NotificationKind::Anomaly]);
        assert!(check_alert_template("prebuilt_default", &t).is_ok());
    }

    #[tokio::test]
    async fn a_narrowed_override_already_saved_does_not_block_an_edit() {
        use super::validate_template_and_destinations;

        let org = "org_4006_narrowed_override";
        let name = "narrowed-card";
        common::infra::config::ALERTS_TEMPLATES.insert(
            format!("{org}/{name}"),
            tpl(name, vec![NotificationKind::Anomaly]),
        );
        let kept = validate_template_and_destinations(org, Some(name), Some(name), &[]).await;
        assert!(kept.is_ok(), "{kept:?}");
        for saved in [None, Some("other-card")] {
            let err = validate_template_and_destinations(org, Some(name), saved, &[])
                .await
                .unwrap_err();
            assert!(
                matches!(err, AlertError::AlertTemplateNotForAlert { .. }),
                "{err:?}"
            );
        }
    }
}

fn prepared_alert_name(route_name: &str, body_name: &str) -> String {
    let name = if body_name.trim().is_empty() {
        route_name
    } else {
        body_name
    };
    name.trim().to_string()
}

async fn prepare_alert(
    org_id: &str,
    stream_name: &str,
    route_name: &str,
    alert: &mut Alert,
    create: bool,
    overwrite: bool,
) -> Result<SloSourceEffect, AlertError> {
    alert.name = prepared_alert_name(route_name, &alert.name);

    // Don't allow the characters not supported by ofga
    if is_ofga_unsupported(&alert.name) {
        return Err(AlertError::AlertNameOfgaUnsupported);
    }
    alert.org_id = org_id.to_string();
    alert.normalize_promql_rule_mode();
    if alert.query_condition.query_type == QueryType::PromQL
        && !alert.query_condition.promql_rule_mode
        && alert.query_condition.promql_condition.is_none()
    {
        return Err(AlertError::PromqlMissingCondition);
    }

    let stream_type = alert.stream_type;
    let stream_name = if stream_name.is_empty() && alert.query_condition.promql_rule_mode {
        super::prom_rule::infer_stream(org_id, &alert.query_condition)
            .await
            .map_err(|e| AlertError::PromRuleStreamMissing(e.to_string()))?
    } else {
        stream_name.to_string()
    };
    let stream_name = stream_name.as_str();
    alert.stream_name = stream_name.to_string();
    alert.row_template = alert.row_template.trim().to_string();

    if alert.id.is_none() && !create {
        return Err(AlertError::AlertIdMissing);
    }

    // Kept for the SLO lifecycle at the end of this function: deciding whether
    // "good" changed needs the alert as it was, and this is the one read of it.
    let mut old_alert: Option<Alert> = None;
    if let Some(alert_id) = alert.id {
        match get_by_id_db(org_id, alert_id).await {
            Ok(existing) => {
                if create && !overwrite {
                    return Err(AlertError::CreateAlreadyExists);
                }
                alert.owner = existing.owner.clone();
                old_alert = Some(existing);
            }
            Err(AlertError::AlertNotFound) => {
                if !create {
                    return Err(AlertError::AlertNotFound);
                }
            }
            Err(e) => return Err(e),
        }
    }

    if alert.trigger_condition.frequency_type == FrequencyType::Cron {
        let now = Utc::now().second();
        alert.trigger_condition.cron = update_cron_expression(&alert.trigger_condition.cron, now);
        // Check the cron expression
        Schedule::from_str(&alert.trigger_condition.cron).map_err(AlertError::ParseCron)?;
    } else {
        // if cron is not empty, set it to empty string
        if !alert.trigger_condition.cron.is_empty() {
            alert.trigger_condition.cron = "".to_string();
        }
        if alert.trigger_condition.frequency == 0 {
            // default frequency is 60 seconds
            alert.trigger_condition.frequency =
                std::cmp::max(60, get_config().limit.alert_schedule_interval);
        }
    }
    check_schedule(old_alert.as_ref(), alert)?;

    // An SLO alert (§6b.6) runs no query and therefore has no stream. The
    // `stream_name` half of this check is skipped for it — note the two are
    // conflated under `AlertNameMissing`, so without this an SLO alert is
    // rejected with "Alert name is required" while carrying a perfectly good
    // name, which is what live testing hit.
    let is_slo_alert = alert.query_condition.query_type == QueryType::Slo;
    if alert.name.is_empty() || (!is_slo_alert && alert.stream_name.is_empty()) {
        return Err(AlertError::AlertNameMissing);
    }
    if alert.name.contains('/') {
        return Err(AlertError::AlertNameContainsForwardSlash);
    }
    if let Some(conditions) = alert.query_condition.conditions.as_ref() {
        conditions
            .validate_operator_values()
            .map_err(AlertError::InvalidCondition)?;
    }
    alert
        .trigger_condition
        .validate_threshold_operator()
        .and_then(|_| alert.query_condition.validate_threshold_operators())
        .map_err(AlertError::InvalidCondition)?;
    // A realtime alert sees every ingested row; lowercased, so no spelling slips through.
    if config::meta::self_reporting::protected_streams::is_read_protected_stream(
        &alert.stream_name.trim().to_lowercase(),
    ) {
        return Err(AlertError::ProtectedStream(alert.stream_name.clone()));
    }

    if let Some(vrl) = alert.query_condition.vrl_function.as_ref() {
        match base64::decode_url(vrl) {
            Ok(vrl) => {
                let vrl = vrl.trim().to_owned();
                if !vrl.is_empty() && !vrl.ends_with('.') {
                    let vrl = base64::encode_url(&format!("{vrl}\n."));
                    alert.query_condition.vrl_function = Some(vrl);
                } else if vrl.is_empty() || vrl.eq(".") {
                    // In case the vrl contains only ".", no need to save it
                    alert.query_condition.vrl_function = None;
                }
            }
            Err(e) => {
                return Err(AlertError::DecodeVrl(e));
            }
        }
    }

    let saved_template = old_alert.as_ref().and_then(|old| old.template.as_deref());
    validate_template_and_destinations(
        org_id,
        alert.template.as_deref(),
        saved_template,
        &alert.destinations,
    )
    .await?;

    // A warning destination that does not exist would fail every warning send; catch it at save.
    validate_template_and_destinations(org_id, None, None, &alert.warning_destinations).await?;

    #[cfg(feature = "enterprise")]
    for workflow in alert.workflows.iter() {
        match crate::workflows::get_workflow_by_id(org_id, workflow).await {
            Ok(None) => {
                return Err(AlertError::AlertWorkflowNotFound {
                    id: workflow.to_owned(),
                });
            }
            Ok(Some(_)) => {}
            Err(e) => {
                return Err(AlertError::InfraError(infra::errors::Error::OtherError(e)));
            }
        }
    }

    // before saving alert check alert context attributes
    if alert.context_attributes.is_some() {
        let attrs = alert.context_attributes.as_ref().unwrap();
        let mut new_attrs = hashbrown::HashMap::with_capacity(attrs.len());
        for key in attrs.keys() {
            let new_key = key.trim().to_string();
            if !new_key.is_empty() {
                new_attrs.insert(new_key, attrs.get(key).unwrap().to_string());
            }
        }
        alert.context_attributes = Some(new_attrs);
    }

    // Tags are normalized at save (PT-7), NOT merely validated: the repaired
    // form (trimmed, lowercased, deduped) is what gets stored, so filtering
    // compares like with like. Rejections name the offending tag.
    alert.tags =
        config::meta::alerts::tags::normalize_tags(&alert.tags).map_err(AlertError::InvalidTag)?;

    // Feature 5: the SLO wiring, including the `query_type == Slo` ⇔
    // `slo_condition.is_some()` invariant in both directions.
    validate_slo_alert_wiring(org_id, alert, create).await?;

    // An SLO alert runs NO query, so it has no stream to resolve a schema for
    // and no period to measure against `max_query_range`. Requiring either
    // would make every SLO alert unsavable. Only this block is skipped —
    // everything after it still applies, notably the realtime rejection: an
    // SLO alert is not `Custom`, so a realtime one is refused exactly as any
    // other non-Custom realtime alert is.
    if !is_slo_alert {
        // before saving alert check column type to decide numeric condition
        let schema = infra::schema::get(org_id, stream_name, stream_type).await?;
        if stream_name.is_empty() || schema.fields().is_empty() {
            return Err(AlertError::StreamNotFound {
                stream_name: stream_name.to_owned(),
            });
        }
        validate_custom_group_by(stream_name, &schema, alert)?;

        // Alerts must follow the max_query_range of the stream as set in the schema
        if let Some(settings) = unwrap_stream_settings(&schema) {
            let max_query_range = settings.max_query_range;
            if max_query_range > 0
                && !alert.query_condition.promql_rule_mode
                && !alert.is_real_time
                && alert.trigger_condition.period > max_query_range.saturating_mul(60)
            {
                return Err(AlertError::PeriodExceedsMaxQueryRange {
                    max_query_range_hours: max_query_range,
                    stream_name: stream_name.to_owned(),
                });
            }
        }
    }

    if alert.is_real_time && alert.query_condition.query_type != QueryType::Custom {
        return Err(AlertError::RealtimeMissingCustomQuery);
    }

    if alert.is_real_time && alert.pending_period_sec != 0 {
        return Err(AlertError::PendingPeriodOnRealtimeAlert);
    }

    if alert.pending_period_sec < 0 {
        return Err(AlertError::NegativePendingPeriod);
    }

    // Seconds, and the units are the whole reason for the ceiling: 300000 typed
    // for "5 minutes in milliseconds" is three and a half days of an alert that
    // cannot recover, cannot close its on-call record, and so cannot page again.
    if !(0..=KEEP_FIRING_FOR_MAX_SECS).contains(&alert.keep_firing_for) {
        return Err(AlertError::KeepFiringForOutOfRange);
    }

    // A realtime alert persists no state (D12), so it never opens an episode and
    // neither field can ever act — stored, they would only promise a recovery
    // that cannot arrive.
    if alert.is_real_time && (alert.notify_on_recovery || alert.keep_firing_for != 0) {
        return Err(AlertError::RecoveryOnRealtimeAlert);
    }
    // A realtime alert keeps no state row, so it has no last delivered state to compare against.
    if alert.is_real_time && alert.suppress_repeats {
        return Err(AlertError::RepeatSuppressionOnRealtimeAlert);
    }

    // Multi-level thresholds (alerts_2.md Feature 1). Rejected at write time so
    // an unreachable warning level can never reach the evaluator.
    //
    // Realtime alerts persist no state and never classify a level (D12), so
    // EVERY warning family is rejected on them — not just the count one.
    if alert.is_real_time
        && (alert.trigger_condition.warning_threshold.is_some()
            || alert
                .query_condition
                .aggregation
                .as_ref()
                .is_some_and(|a| a.warning_value.is_some())
            || alert.query_condition.promql_warning_value.is_some())
    {
        return Err(AlertError::WarningThresholdOnRealtimeAlert);
    }
    if alert.trigger_condition.warning_threshold.is_some() {
        // On aggregation/PromQL alerts the count threshold is a COVERAGE gate
        // (group/series count), and a coverage warning is disallowed (D13).
        if alert.query_condition.aggregation.is_some() {
            return Err(AlertError::WarningOnCoverageGate {
                family: "aggregation",
                field: "aggregation.warning_value",
            });
        }
        if alert.query_condition.promql_condition.is_some()
            || alert.query_condition.query_type == QueryType::PromQL
        {
            return Err(AlertError::WarningOnCoverageGate {
                family: "PromQL",
                field: "promql_warning_value",
            });
        }
        config::meta::alerts::level::validate_thresholds(
            alert.trigger_condition.operator,
            alert.trigger_condition.threshold,
            alert.trigger_condition.warning_threshold,
        )
        .map_err(AlertError::InvalidWarningThreshold)?;
    }

    // Aggregation alerts use a different threshold pair entirely (§4.4): the
    // critical value lives in `having.value` and the warning in
    // `warning_value`. Validate whenever an aggregation is present, so a
    // non-numeric `having.value` is caught at write time rather than failing
    // every evaluation.
    if let Some(agg) = alert.query_condition.aggregation.as_mut() {
        config::meta::alerts::aggregation_level::validate_aggregation_thresholds(agg)
            .map_err(AlertError::InvalidAggregationThreshold)?;

        if let Some(sql) = alert.query_condition.sql.as_ref()
            && alert.query_condition.query_type == QueryType::SQL
            && agg.multi_alert
        {
            // FE has a gate, this is mostly API check
            if agg.having.column.is_empty() {
                return Err(AlertError::MultiAlertGroupingError(
                    "group by column must not be empty for sql multi alert having field"
                        .to_string(),
                ));
            }
            let query = SearchQuery {
                sql: sql.to_owned(),
                ..Default::default()
            };
            let sql = Sql::new(&query, &alert.org_id, alert.stream_type, None)
                .await
                .map_err(|e| AlertError::MultiAlertGroupingError(e.to_string()))?;
            let schema = get_result_schema(sql, false, true)
                .await
                .map_err(|e| multi_alert_plan_error(stream_name, e))?;

            // this is mostly API check, FE already has a restriction
            if !schema.projections.contains(&agg.having.column) {
                return Err(AlertError::MultiAlertGroupingError(format!(
                    "SQL Multi alert query having column must be in the group by clause, '{}' column not in group by fields",
                    agg.having.column
                )));
            }

            if schema.group_by.is_empty() {
                return Err(AlertError::MultiAlertGroupingError(
                    "SQL Multi alert query Must have at least one group by field".to_string(),
                ));
            }

            for group in &schema.group_by {
                if !schema.projections.contains(group) {
                    return Err(AlertError::MultiAlertGroupingError(format!(
                        "SQL query projections must contain all group by fields, missing field '{group}'"
                    )));
                }
                if let Some(v) = schema.field_alias_map.get(group)
                    && v != group
                {
                    return Err(AlertError::MultiAlertGroupingError(format!(
                        "SQL query projections must contain all group by fields without alias, field '{group}' is aliased"
                    )));
                }
            }
            let mut groups = Vec::with_capacity(schema.group_by.len());
            for p in schema.projections {
                if schema.group_by.contains(&p) {
                    groups.push(p);
                }
            }
            agg.group_by = Some(groups);
        }
    }

    validate_multi_alert_config(alert)?;

    validate_recovery_templates(org_id, alert).await?;

    validate_jira_destinations(org_id, alert).await?;

    // PromQL carries a third threshold family: the condition value baked into
    // the query. Its warning needs the same §4.5 direction check, measured
    // against `promql_condition.operator`.
    if let Some(warning) = alert.query_condition.promql_warning_value {
        let Some(pc) = alert.query_condition.promql_condition.as_ref() else {
            return Err(AlertError::PromqlWarningWithoutCondition);
        };
        let critical = config::utils::json::get_float_value(&pc.value);
        config::meta::alerts::level::validate_thresholds_f64(pc.operator, critical, Some(warning))
            .map_err(AlertError::InvalidWarningThreshold)?;
    }

    match alert.query_condition.query_type {
        QueryType::SQL => {
            if alert.query_condition.sql.is_none()
                || alert.query_condition.sql.as_ref().unwrap().is_empty()
            {
                return Err(AlertError::SqlMissingQuery);
            }
            if alert.query_condition.sql.is_some()
                && RE_ONLY_SELECT.is_match(alert.query_condition.sql.as_ref().unwrap())
            {
                return Err(AlertError::SqlContainsSelectStar);
            }

            let sql = alert.query_condition.sql.as_ref().unwrap();
            let stream_refs = match resolve_stream_names_with_type(sql) {
                Ok(stream_refs) => stream_refs,
                Err(e) => {
                    return Err(AlertError::ResolveStreamNameError(e));
                }
            };

            // The check on the alert's own stream misses a digest read through a join or subquery.
            if config::meta::self_reporting::protected_streams::sql_reads_digest(sql) {
                return Err(AlertError::ProtectedStream(
                    config::meta::alerts::alert_calibration::DIGEST_STREAM.to_string(),
                ));
            }

            // SQL may contain multiple stream names, check for each stream
            // if the alert period is greater than the max query range
            for stream_ref in stream_refs.iter() {
                let stream = stream_ref.stream_name();
                let ref_type = stream_ref.get_stream_type(stream_type);
                if !(stream == stream_name && ref_type == stream_type)
                    && let Some(settings) =
                        infra::schema::get_settings(org_id, &stream, ref_type).await
                {
                    let max_query_range = settings.max_query_range;
                    if max_query_range > 0
                        && !alert.is_real_time
                        && alert.trigger_condition.period > max_query_range.saturating_mul(60)
                    {
                        return Err(AlertError::PeriodExceedsMaxQueryRange {
                            max_query_range_hours: max_query_range,
                            stream_name: stream,
                        });
                    }
                }
            }
        }
        QueryType::PromQL
            if (alert.query_condition.promql.is_none()
                || alert.query_condition.promql.as_ref().unwrap().is_empty()) =>
        {
            return Err(AlertError::PromqlMissingQuery);
        }
        _ => {}
    }

    // Commented intentionally - in case the alert period is big and there
    // is huge amount of data within the time period, the below can timeout and return error.
    // // test the alert
    // if let Err(e) = &alert.evaluate(None).await {
    //     return Err(anyhow::anyhow!("Alert test failed: {}", e));
    // }

    // S-16 PR 4, last because the alert is only now in the shape the SLOs
    // measuring from it will actually read — `frequency` in particular is
    // defaulted above, and judging the pre-normalized value would refuse a
    // cadence the scheduler never runs. This is the one choke point `save`,
    // `create` and `update` all pass through, so a fourth write path added
    // later inherits the guard rather than forgetting it.
    let Some(alert_id) = alert.id else {
        return Ok(SloSourceEffect::default());
    };
    let dependents = crate::slo::service::slos_sourced_from_alert(org_id, &alert_id.to_string())
        .await
        .map_err(|e| AlertError::InfraError(infra::errors::Error::Message(e.to_string())))?;
    if dependents.is_empty() {
        return Ok(SloSourceEffect::default());
    }
    if let Some(refusal) = edit_blocked_by(alert, &dependents) {
        return Err(refusal);
    }
    Ok(SloSourceEffect {
        org: org_id.to_string(),
        redefined: slos_redefined_by(old_alert.as_ref(), alert, &dependents),
    })
}

/// Validates the schedule unless `stored` already holds it, so an enable toggle still saves.
fn check_schedule(stored: Option<&Alert>, alert: &Alert) -> Result<(), AlertError> {
    if stored.is_some_and(|stored| same_schedule(stored, alert)) {
        return Ok(());
    }
    if !TZ_OFFSET_RANGE_MINUTES.contains(&alert.tz_offset) {
        return Err(AlertError::TzOffsetOutOfRange);
    }
    let trigger = &alert.trigger_condition;
    if trigger.frequency_type == FrequencyType::Cron {
        let schedule = Schedule::from_str(&trigger.cron).map_err(AlertError::ParseCron)?;
        if schedule.upcoming(Utc).next().is_none() {
            return Err(AlertError::CronHasNoFutureOccurrence {
                cron: trigger.cron.clone(),
            });
        }
    } else if !(1..=SCHEDULE_FIELD_MAX_SECS).contains(&trigger.frequency) {
        return Err(AlertError::FrequencyOutOfRange);
    }
    // `silence` is in minutes, unlike the other two fields
    if !(0..=SCHEDULE_FIELD_MAX_SECS / 60).contains(&trigger.silence) {
        return Err(AlertError::SilenceOutOfRange);
    }
    if let Some(tolerance) = trigger.tolerance_in_secs
        && !(0..=SCHEDULE_FIELD_MAX_SECS).contains(&tolerance)
    {
        return Err(AlertError::ToleranceOutOfRange);
    }
    Ok(())
}

fn same_schedule(a: &Alert, b: &Alert) -> bool {
    let (x, y) = (&a.trigger_condition, &b.trigger_condition);
    a.tz_offset == b.tz_offset
        && x.frequency_type == y.frequency_type
        && x.frequency == y.frequency
        && x.cron == y.cron
        && x.silence == y.silence
        && x.tolerance_in_secs == y.tolerance_in_secs
}

#[cfg(test)]
mod prepare_alert_name_tests {
    use super::prepared_alert_name;

    #[test]
    fn a_put_body_can_rename_an_alert() {
        assert_eq!(prepared_alert_name("old-name", "new-name"), "new-name");
    }

    #[test]
    fn the_route_name_remains_a_fallback_for_legacy_bodies() {
        assert_eq!(prepared_alert_name("old-name", "  "), "old-name");
    }
}

pub fn update_cron_expression(cron_exp: &str, now: u32) -> String {
    let mut cron_exp = cron_exp.trim().to_owned();
    if cron_exp.starts_with("*") {
        let (_, rest) = cron_exp.split_once("*").unwrap();
        let rest = rest.trim();
        cron_exp = format!("{now} {rest}");
    }
    cron_exp
}

/// `zo_alert_runs_suppressed_total`: one per run a downtime kept silent.
pub fn count_suppressed_run(org: &str, module: &str) {
    config::metrics::ALERT_RUNS_SUPPRESSED_TOTAL
        .with_label_values(&[org, module])
        .inc();
}

/// A run a downtime kept silent: `Suppressed` with its downtime id, no delivery attempt, counted.
pub fn record_suppressed_run(
    data: &mut config::meta::self_reporting::usage::TriggerData,
    module: &str,
    downtime_id: String,
) {
    data.status = config::meta::self_reporting::usage::RunOutcome::Suppressed;
    data.downtime_id = Some(downtime_id);
    data.delivery_attempted = Some(false);
    count_suppressed_run(&data.org, module);
}

/// A run an ack kept silent: `Suppressed` with who acked it, no delivery attempt, counted.
pub fn record_ack_suppressed_run(
    data: &mut config::meta::self_reporting::usage::TriggerData,
    module: &str,
    acked_by: String,
) {
    data.status = config::meta::self_reporting::usage::RunOutcome::Suppressed;
    data.acked_by = Some(acked_by);
    data.delivery_attempted = Some(false);
    count_suppressed_run(&data.org, module);
}

/// Runs the checks [`create`] (given a folder) or [`update`] makes on a copy, writing nothing.
pub async fn validate_save(
    org_id: &str,
    folder_id: Option<&str>,
    alert: &Alert,
    create: bool,
    overwrite: bool,
) -> Result<Alert, AlertError> {
    if let Some(folder_id) = folder_id
        && folder_id != DEFAULT_FOLDER
        && !table::folders::exists(org_id, folder_id, FolderType::Alerts).await?
    {
        return Err(AlertError::CreateFolderNotFound);
    }
    let mut prepared = alert.clone();
    // nothing is written here, so the SLO effect that follows a write is dropped unapplied
    let _ = prepare_alert(
        org_id,
        &alert.stream_name,
        &alert.name,
        &mut prepared,
        create,
        overwrite,
    )
    .await?;
    Ok(prepared)
}

/// Creates a new alert in the specified folder.
pub async fn create<C: TransactionTrait>(
    conn: &C,
    org_id: &str,
    folder_id: &str,
    alert: Alert,
    overwrite: bool,
) -> Result<Alert, AlertError> {
    create_stamped(conn, org_id, folder_id, alert, overwrite, None).await
}

/// [`create`] that, given a stamp, keeps the alert's own id and starts its `updated_at` at the
/// stamp, so the caller can tell its row from a later save.
pub async fn create_stamped<C: TransactionTrait>(
    conn: &C,
    org_id: &str,
    folder_id: &str,
    mut alert: Alert,
    overwrite: bool,
    stamp: Option<infra::table::alerts::CreateStamp>,
) -> Result<Alert, AlertError> {
    if !table::folders::exists(org_id, folder_id, FolderType::Alerts).await? {
        if folder_id == DEFAULT_FOLDER {
            create_default_alerts_folder(org_id).await?;
        } else {
            return Err(AlertError::CreateFolderNotFound);
        }
    }

    let alert_name = alert.name.clone();
    let stream_name = alert.stream_name.clone();
    let slo_effect = prepare_alert(
        org_id,
        &stream_name,
        &alert_name,
        &mut alert,
        true,
        overwrite,
    )
    .await?;

    let use_given_id = overwrite || stamp.is_some();
    let alert =
        db::alerts::alert::create_stamped(conn, org_id, folder_id, alert, use_given_id, stamp)
            .await?;
    slo_effect.apply().await;

    set_ownership(
        org_id,
        "alerts",
        folder_ownership(&alert.id.unwrap().to_string(), folder_id),
    )
    .await;
    Ok(alert)
}

/// Moves the alerts into the specified destination folder.
pub async fn move_to_folder<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    alert_ids: &[Ksuid],
    dst_folder_id: &str,
    _user_id: &str,
) -> Result<(), AlertError> {
    #[cfg(feature = "enterprise")]
    if get_openfga_config().enabled
        && !try_check_folder_write_permissions(org_id, _user_id, "alert_folders", dst_folder_id)
            .await
            .map_err(AlertError::AuthzUnavailable)?
    {
        return Err(AlertError::PermissionDenied);
    }

    // Every alert is checked before any moves, so one bad id moves nothing.
    let mut moves = Vec::with_capacity(alert_ids.len());
    for alert_id in alert_ids {
        let Some((curr_folder, alert)) =
            db::alerts::alert::get_by_id(conn, org_id, *alert_id).await?
        else {
            return Err(AlertError::AlertNotFound);
        };

        #[cfg(feature = "enterprise")]
        if get_openfga_config().enabled
            && !try_check_permissions(
                &alert_id.to_string(),
                org_id,
                _user_id,
                "alerts",
                "PUT",
                Some(&curr_folder.folder_id),
                false,
                true,
                false,
            )
            .await
            .map_err(AlertError::AuthzUnavailable)?
        {
            return Err(AlertError::PermissionDenied);
        }
        moves.push((alert_id.to_string(), curr_folder, alert));
    }

    for (_alert_id_str, curr_folder, alert) in moves {
        update(
            conn,
            org_id,
            Some((&curr_folder.folder_id, dst_folder_id)),
            alert,
        )
        .await?;

        #[cfg(feature = "enterprise")]
        if get_openfga_config().enabled {
            set_parent_relation(
                org_id,
                &_alert_id_str,
                &get_ofga_type("alerts"),
                dst_folder_id,
                &get_ofga_type("alert_folders"),
            )
            .await;
            remove_parent_relation(
                org_id,
                &_alert_id_str,
                &get_ofga_type("alerts"),
                &curr_folder.folder_id,
                &get_ofga_type("alert_folders"),
            )
            .await;
        }
    }
    Ok(())
}

/// Updates the alert.
///
/// Updates the alert's parent folder if a `folder_id` is given.
pub async fn update<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    folder_id: Option<(&str, &str)>,
    alert: Alert,
) -> Result<Alert, AlertError> {
    update_where(conn, org_id, folder_id, alert, None, None)
        .await?
        .ok_or(AlertError::AlertNotFound)
}

/// A user save that lands only while the alert is still at `expected_us`, the version its editor
/// read; returns the saved alert and the version it wrote.
pub async fn update_if_unchanged<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    alert: Alert,
    expected_us: i64,
) -> Result<(Alert, i64), AlertError> {
    let unchanged = unchanged_guard(expected_us, config::utils::time::now_micros());
    let writes_us = unchanged.writes_us.unwrap_or_default();
    match update_where(conn, org_id, None, alert, None, Some(unchanged)).await? {
        Some(alert) => Ok((alert, writes_us)),
        None => Err(AlertError::EditConflict),
    }
}

/// The version an editor passes back to [`update_if_unchanged`]; None for a row never stamped.
pub async fn edit_version<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    alert_id: Ksuid,
) -> Result<Option<i64>, AlertError> {
    Ok(table::alerts::last_written_us(conn, org_id, &alert_id.to_string()).await?)
}

/// With `guard`, saves only while it holds, as one transaction; None when it did not.
/// `unchanged` is a user save's version check: it still syncs workflows, unlike `guard`.
pub async fn update_where<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    folder_id: Option<(&str, &str)>,
    mut alert: Alert,
    guard: Option<infra::table::alerts::WriteGuard>,
    unchanged: Option<infra::table::alerts::WriteGuard>,
) -> Result<Option<Alert>, AlertError> {
    let mut dst_folder_id_info = None;
    let _folder_info = if let Some((curr_folder_id, dst_folder_id)) = folder_id {
        // Ensure that the destination folder exists.
        if !table::folders::exists(org_id, dst_folder_id, FolderType::Alerts).await? {
            if dst_folder_id == DEFAULT_FOLDER {
                create_default_alerts_folder(org_id).await?;
            } else {
                return Err(AlertError::MoveDestinationFolderNotFound);
            }
        }
        dst_folder_id_info = Some(dst_folder_id);
        Some((curr_folder_id, dst_folder_id))
    } else {
        None
    };

    let alert_name = alert.name.clone();
    let stream_name = alert.stream_name.clone();

    let slo_effect =
        prepare_alert(org_id, &stream_name, &alert_name, &mut alert, false, false).await?;
    let stored = match alert.id {
        Some(id) => get_by_id(conn, org_id, id).await.ok().map(|(_, a)| a),
        None => None,
    };
    #[cfg(feature = "enterprise")]
    crate::autoresolve::alert_edit::check(conn, org_id, stored.as_ref(), &alert).await?;
    let was_enabled = stored.map(|a| a.enabled);
    // Checked before the side effects below too, so a lost save changes nothing.
    if let (Some(id), Some(expected)) = (alert.id, unchanged.as_ref())
        && edit_version(conn, org_id, id).await? != expected.written_us
    {
        return Ok(None);
    }

    // A guarded patch never edits workflows, and its snapshot can miss one attached since.
    #[cfg(feature = "enterprise")]
    let old_workflows = if let Some(id) = alert.id
        && guard.is_none()
    {
        // From the row, not the cache: a cache another node has not refreshed misses a recent link.
        let (_, stored) = table::alerts::get_by_id(conn, org_id, id)
            .await?
            .ok_or(AlertError::AlertNotFound)?;
        Some(stored.workflows)
    } else {
        None
    };

    // Before the write: once enabled, the scheduler may evaluate against the old state.
    if let Some(id) = alert.id
        && re_enables(was_enabled, alert.enabled)
    {
        reset_run_state(org_id, &id.to_string(), db::scheduler::TriggerModule::Alert).await?;
    }
    let guard = guard.or(unchanged);
    let saved = table::alerts::update_where(conn, org_id, dst_folder_id_info, alert, guard);
    let Some(alert) = saved.await? else {
        return Ok(None);
    };
    // After the write, so a refused save leaves them alone, and before the announcement can fail.
    #[cfg(feature = "enterprise")]
    if let (Some(id), Some(old_workflows)) = (alert.id, old_workflows)
        && old_workflows != alert.workflows
    {
        let mut removed = Vec::new();
        let mut added = Vec::new();
        for w in &old_workflows {
            if !alert.workflows.contains(w) {
                removed.push(w.clone());
            }
        }
        for w in &alert.workflows {
            if !old_workflows.contains(w) {
                added.push(w.clone());
            }
        }

        for r in removed {
            if let Err(e) =
                db::workflows::delete_workflow_association(AssociationDeleteEvent::Specific {
                    org_id: org_id.to_string(),
                    entity_id: id.to_string(),
                    workflow_id: r.clone(),
                })
                .await
            {
                log::error!(
                    "error updating workflow association for alert update : error removing old workflow association of {org_id}/{r} for alert {} : {e}",
                    id
                );
            }
        }

        for a in added {
            if let Err(e) = db::workflows::associate_workflow(
                org_id,
                &a,
                &id.to_string(),
                WorkflowTriggerEntity::Alert.to_string(),
                WorkflowTriggerType::AlertFired.to_string(),
            )
            .await
            {
                log::error!(
                    "error updating workflow association for alert update : error adding new workflow association of {org_id}/{a} for alert {} : {e}",
                    id
                );
            }
        }
    }
    let alert = db::alerts::alert::announce_update(org_id, dst_folder_id_info, alert).await?;
    slo_effect.apply().await;
    clean_up_opted_out_groups(&alert).await;
    if let Some(id) = alert.id
        && was_enabled.is_some_and(|was| was != alert.enabled)
    {
        let by = alert.last_edited_by.as_deref().unwrap_or_default();
        crate::alerts::lifecycle::on_alert_enabled_changed(
            org_id,
            &id.to_string(),
            by,
            alert.enabled,
        )
        .await;
    }
    #[cfg(feature = "enterprise")]
    if let Some((curr_folder_id, dst_folder_id)) = _folder_info
        && get_openfga_config().enabled
    {
        let alert_id = alert.id.unwrap().to_string();
        set_parent_relation(
            org_id,
            &alert_id,
            &get_ofga_type("alerts"),
            dst_folder_id,
            &get_ofga_type("alert_folders"),
        )
        .await;
        remove_parent_relation(
            org_id,
            &alert_id,
            &get_ofga_type("alerts"),
            curr_folder_id,
            &get_ofga_type("alert_folders"),
        )
        .await;
    }
    Ok(Some(alert))
}

/// Gets the alert by its KSUID primary key.
pub async fn get_by_id<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    alert_id: Ksuid,
) -> Result<(Folder, Alert), AlertError> {
    match db::alerts::alert::get_by_id(conn, org_id, alert_id).await? {
        Some(f_a) => Ok(f_a),
        None => Err(AlertError::AlertNotFound),
    }
}

/// The alert an editor opens and its version, both from one database row and never the cache.
pub async fn get_for_edit<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    alert_id: Ksuid,
) -> Result<(Folder, Alert, i64), AlertError> {
    let (folder, alert, version) = table::alerts::get_versioned_by_id(conn, org_id, alert_id)
        .await?
        .ok_or(AlertError::AlertNotFound)?;
    Ok((folder, alert, version.unwrap_or(UNSTAMPED_VERSION)))
}

pub async fn get_by_id_db(org_id: &str, alert_id: Ksuid) -> Result<Alert, AlertError> {
    let conn = get_orm_client_ro().await;
    get_by_id(conn, org_id, alert_id).await.map(|f_a| f_a.1)
}

pub async fn get_by_name(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    name: &str,
) -> Result<Option<Alert>, AlertError> {
    let alert = db::alerts::alert::get_by_name(org_id, stream_type, stream_name, name).await?;
    Ok(alert)
}

pub async fn list(
    org_id: &str,
    stream_type: Option<StreamType>,
    stream_name: Option<&str>,
    permitted: Option<Vec<String>>,
    filter: AlertListFilter,
) -> Result<Vec<Alert>, AlertError> {
    match db::alerts::alert::list(org_id, stream_type, stream_name).await {
        Ok(alerts) => {
            let owner = filter.owner;
            let enabled = filter.enabled;
            let mut result = Vec::new();
            for alert in alerts {
                if permitted.is_none()
                    || permitted
                        .as_ref()
                        .unwrap()
                        .contains(&format!("alert:{}", alert.name))
                    || permitted
                        .as_ref()
                        .unwrap()
                        .contains(&format!("alert:_all_{org_id}"))
                {
                    if owner.is_some() && !owner.eq(&alert.owner) {
                        continue;
                    }
                    if enabled.is_some() && enabled.unwrap() != alert.enabled {
                        continue;
                    }
                    result.push(alert);
                }
            }
            Ok(result)
        }
        Err(e) => Err(e.into()),
    }
}

/// Gets a list of alerts from the database.
pub async fn list_with_folders_db(
    params: ListAlertsParams,
) -> Result<Vec<(Folder, Alert)>, AlertError> {
    let conn = get_orm_client_ro().await;
    db::alerts::alert::list_with_folders(conn, params)
        .await
        .map_err(|e| e.into())
}
/// Gets a list of alerts.
pub async fn list_v2<C: ConnectionTrait>(
    conn: &C,
    user_id: Option<&str>,
    params: ListAlertsParams,
) -> Result<Vec<(Folder, Alert)>, AlertError> {
    let (permissions, is_all_permitted) =
        match permitted_alerts(&params.org_id, user_id, params.folder_id.as_deref()).await? {
            Some(ps) => {
                let org_all_permitted = ps.contains(&format!("alert:_all_{}", params.org_id));
                (ps, org_all_permitted)
            }
            None => (vec![], true),
        };

    let alerts = db::alerts::alert::list_with_folders(conn, params)
        .await?
        .into_iter()
        .filter(|(f, a)| is_all_permitted || is_alert_permitted(f, a, &permissions))
        .collect_vec();
    Ok(alerts)
}

/// Whether an individual grant in `permissions` covers `alert`, by its old or new OpenFGA id.
pub(crate) fn is_alert_permitted(folder: &Folder, alert: &Alert, permissions: &[String]) -> bool {
    permissions.contains(&format!("alert:{}", alert.name))
        || permissions.contains(&format!("afolder:{}", folder.folder_id))
        || alert.id.is_some_and(|id| {
            permissions.contains(&format!("alert:{}/{id}", folder.folder_id))
                || permissions.contains(&format!("alert:{id}"))
        })
}

/// The grants a folder adds to a no-folder read: folders the user can both open and read.
#[cfg(any(feature = "enterprise", test))]
fn readable_folder_grants(
    org_id: &str,
    mut readable: Vec<String>,
    listable: &[String],
) -> Vec<String> {
    let all_folders = format!("afolder:_all_{org_id}");
    let lists_all = listable.contains(&all_folders);
    readable.retain(|folder| lists_all || listable.contains(folder));
    if readable.contains(&all_folders) {
        readable.push(format!("alert:_all_{org_id}"));
    }
    readable
}

/// Deletes an alert by its KSUID primary key, unconditionally.
///
/// `pub(crate)` since S-16 PR 4, and that is the enforcement rather than a
/// convention: the two lifecycle-owned callers inside this crate — org teardown
/// and the SLO's own alert cascade — must NOT be stopped by the dependent-SLO
/// guard, while every caller outside it must be. Making the unguarded primitive
/// unreachable from the API crate turns "which one did the handler call" from a
/// review item into a compile error. Deletes by id on a user's behalf go through
/// [`delete_by_id_user`].
pub(crate) async fn delete_by_id<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    alert_id: Ksuid,
) -> Result<(), AlertError> {
    delete_by_id_where(conn, org_id, alert_id, None)
        .await
        .map(|_| ())
}

/// With `written_us`, deletes only while the alert's `updated_at` holds it; false when it did not.
async fn delete_by_id_where<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    alert_id: Ksuid,
    written_us: Option<i64>,
) -> Result<bool, AlertError> {
    let Some((folder, _)) = db::alerts::alert::get_by_id(conn, org_id, alert_id).await? else {
        return Ok(false);
    };

    let alert_id_str = alert_id.to_string();
    match db::alerts::alert::delete_by_id_where(conn, org_id, alert_id, written_us).await {
        Ok(false) => Ok(false),
        Ok(true) => {
            let owner = folder_ownership(&alert_id_str, &folder.folder_id);
            after_row_deleted(org_id, owner).await;
            Ok(true)
        }
        Err(e) => Err(e.into()),
    }
}

/// The cleanup a deleted alert's row leaves behind; idempotent, so a retry after a crash finishes
/// it.
pub(crate) async fn forget_deleted(org_id: &str, alert_id: Ksuid) -> Result<(), AlertError> {
    db::alerts::alert::forget_deleted(org_id, alert_id).await?;
    // The row is gone, so its folder is unknown and only the org tuple can be named.
    after_row_deleted(org_id, Authz::new(&alert_id.to_string())).await;
    Ok(())
}

async fn after_row_deleted(org_id: &str, owner: Authz) {
    let alert_id_str = owner.obj_id.clone();
    remove_ownership(org_id, "alerts", owner).await;
    let firing = crate::alerts::lifecycle::firing_rows(&alert_id_str).await;
    let groups = infra::table::alert_states::list_groups(&alert_id_str)
        .await
        .unwrap_or_default();
    crate::alerts::recovery::log_orphaned_episodes(
        &alert_id_str,
        &groups,
        "deleted with its alert",
    );
    // Alert run state is owned by the alert's lifecycle (Part IV of
    // alerts.md), so it goes when the alert does. Best-effort: a
    // leftover state row must not fail the delete.
    if let Err(e) = db::alerts::alert_states::delete_by_alert(&alert_id_str).await {
        log::warn!("failed to delete alert state for {alert_id_str}: {e}");
    }
    if let Err(e) = infra::table::alert_acks::delete_by_alert(org_id, &alert_id_str).await {
        log::warn!("failed to delete alert acks for {alert_id_str}: {e}");
    }
    #[cfg(feature = "enterprise")]
    crate::autoresolve::analysis_wait::on_alert_stopped(org_id, &alert_id_str, true);
    let cleared = crate::alerts::lifecycle::deleted_clears(
        &firing,
        config::utils::time::now_micros(),
        crate::alerts::lifecycle::ClearKind::AlertDeleted,
    );
    crate::alerts::lifecycle::on_all_cleared(org_id, &alert_id_str, &cleared).await;
    // The availability ledger (S-16) is owned by the same lifecycle, so
    // org deletion inherits it through `delete_org_alerts` with no
    // dedicated cleanup step. Written straight to `infra`, unlike its
    // neighbour above, because the other regions are already told by
    // that call's `DeleteByAlert` message — which drops the ledger too.
    // Best-effort for the same reason: a stranded interval is retention's
    // problem, not a reason to fail the delete.
    if let Err(e) = infra::table::alert_eval_intervals::delete_by_alert(&alert_id_str).await {
        log::warn!("failed to delete alert eval ledger for {alert_id_str}: {e}");
    }
    #[cfg(feature = "enterprise")]
    if let Err(e) =
        crate::alerts::alert_calibration::dismissals::delete_for_alert(org_id, &alert_id_str).await
    {
        log::warn!("failed to delete alert calibration dismissals for {alert_id_str}: {e}");
    }
}

/// The OpenFGA object of an alert in `folder_id`, the same on create and delete. [pure]
pub(crate) fn folder_ownership(alert_id: &str, folder_id: &str) -> Authz {
    Authz {
        obj_id: alert_id.to_owned(),
        parent_type: "alert_folders".to_owned(),
        parent: folder_id.to_owned(),
    }
}

#[cfg(test)]
mod folder_ownership_tests {
    use super::*;

    #[test]
    fn names_the_folder_as_parent() {
        for folder in [DEFAULT_FOLDER, "custom"] {
            let owner = folder_ownership("alert-1", folder);
            assert_eq!(owner.obj_id, "alert-1");
            assert_eq!(owner.parent_type, "alert_folders");
            assert_eq!(owner.parent, folder);
        }
    }
}

/// Org teardown: one delete of the org's remaining alerts, then each one's events and owned rows.
pub(crate) async fn delete_rest_of_org(org_id: &str) -> Result<(), AlertError> {
    for alert_id in infra::table::alerts::delete_by_org(org_id).await? {
        #[cfg(feature = "enterprise")]
        db::workflows::delete_workflow_association(AssociationDeleteEvent::Entity {
            org_id: org_id.to_string(),
            entity_id: alert_id.clone(),
        })
        .await
        .map_err(|e| infra::errors::Error::Message(e.to_string()))?;
        infra::coordinator::alerts::emit_delete_event(org_id, &alert_id).await?;
        // Its trigger goes with every other trigger of the org, at the scheduler step.
        remove_ownership(org_id, "alerts", Authz::new(&alert_id)).await;
        if let Err(e) = db::alerts::alert_states::delete_by_alert(&alert_id).await {
            log::warn!("failed to delete alert state for {alert_id}: {e}");
        }
        if let Err(e) = infra::table::alert_eval_intervals::delete_by_alert(&alert_id).await {
            log::warn!("failed to delete alert eval ledger for {alert_id}: {e}");
        }
    }
    Ok(())
}

/// Delete an alert **on a user's behalf**, refusing while an SLO measures from
/// it (S-16 PR 4). Disabled SLOs count: a paused SLO measures from that source
/// again the moment it resumes, and by then the source would be gone.
///
/// Deliberately a wrapper rather than a check inside [`delete_by_id`]: org
/// teardown is the one explicit bypass and deletes the entire composite graph
/// before ordinary alerts. SLO and stream cascades use
/// [`delete_many_for_cascade`], which applies the composite-reference guard to
/// the complete target set without applying the dependent-SLO guard.
pub async fn delete_by_id_user<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    alert_id: Ksuid,
) -> Result<(), AlertError> {
    let locker = lock_composite_graph(org_id).await?;
    let result = async {
        ensure_alerts_not_referenced(conn, org_id, &[alert_id]).await?;
        let dependents =
            crate::slo::service::slos_sourced_from_alert(org_id, &alert_id.to_string())
                .await
                .map_err(|e| {
                    AlertError::InfraError(infra::errors::Error::Message(e.to_string()))
                })?;
        if let Some(refusal) = delete_blocked_by(&dependents) {
            return Err(refusal);
        }
        delete_by_id(conn, org_id, alert_id).await
    }
    .await;
    finish_graph_locked(result, locker).await
}

/// [`delete_by_id_user`] that deletes only while the alert's `updated_at` holds `written_us`.
pub async fn delete_by_id_user_where<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    alert_id: Ksuid,
    written_us: i64,
) -> Result<bool, AlertError> {
    let locker = lock_composite_graph(org_id).await?;
    let result = async {
        ensure_alerts_not_referenced(conn, org_id, &[alert_id]).await?;
        let dependents =
            crate::slo::service::slos_sourced_from_alert(org_id, &alert_id.to_string())
                .await
                .map_err(|e| {
                    AlertError::InfraError(infra::errors::Error::Message(e.to_string()))
                })?;
        if let Some(refusal) = delete_blocked_by(&dependents) {
            return Err(refusal);
        }
        delete_by_id_where(conn, org_id, alert_id, Some(written_us)).await
    }
    .await;
    finish_graph_locked(result, locker).await
}

/// A readable parent snapshot captured by the guarded-delete service.
///
/// Keeping IDs and folders here (instead of formatting only names into the
/// error string) lets the HTTP boundary reveal only parents the caller may
/// currently read and report the rest as a hidden count.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompositeParentReference {
    pub alert_id: String,
    pub name: String,
    pub folder_id: String,
}

/// Delete every ordinary-alert member of an internal cascade.
///
/// All reverse-reference checks happen while holding the same graph lock used
/// by composite mutations, and every target is checked before the first delete.
/// This is intentionally distinct from [`delete_by_id_user`]: an SLO deleting
/// its generated alerts and a stream deleting its alerts must not trip the
/// dependent-SLO guard, but they must honor composite references.
pub(crate) async fn delete_many_for_cascade<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    alert_ids: &[Ksuid],
) -> Result<(), AlertError> {
    if alert_ids.is_empty() {
        return Ok(());
    }
    let locker = lock_composite_graph(org_id).await?;
    let result = async {
        ensure_alerts_not_referenced(conn, org_id, alert_ids).await?;
        for alert_id in alert_ids {
            delete_by_id(conn, org_id, *alert_id).await?;
        }
        Ok(())
    }
    .await;
    finish_graph_locked(result, locker).await
}

async fn lock_composite_graph(
    org_id: &str,
) -> Result<super::composite_graph_lock::CompositeGraphGuard, AlertError> {
    super::composite_graph_lock::lock(org_id)
        .await
        .map_err(|error| AlertError::CompositeGraphLockUnavailable(error.to_string()))
}

async fn finish_graph_locked<T>(
    result: Result<T, AlertError>,
    locker: super::composite_graph_lock::CompositeGraphGuard,
) -> Result<T, AlertError> {
    let unlock = locker
        .release()
        .await
        .map_err(|error| AlertError::CompositeGraphLockUnavailable(error.to_string()));
    match result {
        Ok(value) => {
            unlock?;
            Ok(value)
        }
        Err(error) => {
            if let Err(unlock_error) = unlock {
                log::error!(
                    "failed to release composite graph lock after delete refusal: {unlock_error}"
                );
            }
            Err(error)
        }
    }
}

async fn ensure_alerts_not_referenced<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    alert_ids: &[Ksuid],
) -> Result<(), AlertError> {
    let mut parents = Vec::new();
    for alert_id in alert_ids {
        parents.extend(
            infra::table::alert_composites::list_parents(
                conn,
                org_id,
                infra::table::alert_composites::ChildKind::Alert,
                &alert_id.to_string(),
            )
            .await
            .map_err(|error| {
                AlertError::InfraError(infra::errors::Error::Message(error.to_string()))
            })?,
        );
    }
    if parents.is_empty() {
        return Ok(());
    }
    parents.sort_by(|left, right| left.id.cmp(&right.id));
    parents.dedup_by(|left, right| left.id == right.id);
    Err(AlertError::AlertReferencedByComposites {
        parents: parents
            .into_iter()
            .map(|parent| CompositeParentReference {
                alert_id: parent.id,
                name: parent.name,
                folder_id: parent.folder_id,
            })
            .collect(),
    })
}

/// The refusal a delete owes the SLOs measuring from this alert, or `None` when
/// nothing does.
fn delete_blocked_by(dependents: &[config::meta::slo::Slo]) -> Option<AlertError> {
    if dependents.is_empty() {
        return None;
    }
    Some(AlertError::AlertSourceOfSlos {
        slos: name_list(dependents.iter().map(|s| s.name.as_str())),
    })
}

/// The refusal a save owes those SLOs, or `None` when the saved alert stays a
/// legal source for every one of them.
///
/// Each SLO is judged against **its own** `slice_interval_secs`: a 300s SLO
/// tolerates a cadence a 60s SLO does not, so one shared verdict would refuse
/// edits that are fine.
///
/// Judged on the alert as it will be AFTER the save, not on the delta. The two
/// coincide for every edit that starts from a legal source, and the post-state
/// form has the property that matters: no sequence of saves can leave a live
/// SLO pointing at an ineligible one. It also keeps the escape open — the edit
/// that repairs the source passes, because the repaired source is eligible.
fn edit_blocked_by(alert: &Alert, dependents: &[config::meta::slo::Slo]) -> Option<AlertError> {
    let breakages: Vec<String> = dependents
        .iter()
        .filter_map(|slo| {
            crate::slo::service::source_alert_edit_breakage(
                alert,
                slo.definition.slice_interval_secs,
            )
            .map(|why| format!("\"{}\": {why}", slo.name))
        })
        .collect();
    if breakages.is_empty() {
        return None;
    }
    Some(AlertError::AlertSourceEditBreaksSlos {
        breakages: breakages.join("; "),
    })
}

/// The SLOs whose epoch this edit ends, by id (D59).
fn slos_redefined_by(
    old_alert: Option<&Alert>,
    alert: &Alert,
    dependents: &[config::meta::slo::Slo],
) -> Vec<String> {
    let Some(old) = old_alert else {
        return Vec::new();
    };
    if !crate::slo::service::source_alert_condition_changed(old, alert) {
        return Vec::new();
    }
    dependents.iter().map(|slo| slo.id.clone()).collect()
}

fn name_list<'a>(names: impl Iterator<Item = &'a str>) -> String {
    names
        .map(|n| format!("\"{n}\""))
        .collect::<Vec<_>>()
        .join(", ")
}

#[cfg(test)]
mod slo_source_guard_tests {
    use config::meta::{
        alerts::{FrequencyType, Operator, QueryCondition, QueryType, TriggerCondition},
        slo::{SliConfig, Slo, SloDefinition},
    };

    use super::*;

    fn source_alert() -> Alert {
        let mut alert = Alert::default();
        alert.name = "checkout latency".into();
        alert.trigger_condition = TriggerCondition {
            period: 10,
            operator: Operator::GreaterThanEquals,
            threshold: 3,
            frequency: 60,
            frequency_type: FrequencyType::Minutes,
            silence: 0,
            ..Default::default()
        };
        alert.query_condition = QueryCondition {
            query_type: QueryType::SQL,
            sql: Some("SELECT count(*) FROM requests WHERE status >= 500".into()),
            ..Default::default()
        };
        alert
    }

    fn dependent(id: &str, name: &str, slice_interval_secs: i64) -> Slo {
        Slo {
            id: id.into(),
            org: "acme".into(),
            folder_id: "default".into(),
            name: name.into(),
            description: String::new(),
            definition: SloDefinition {
                sli_config: SliConfig::Alert {
                    alert_id: "2abcdefghijklmnopqrstuvwxyz".into(),
                },
                group_by: None,
                window_secs: 30 * 86_400,
                slice_interval_secs,
            },
            target: 99.9,
            tags: vec![],
            enabled: true,
            owner: None,
            definition_generation: 1,
            groups_estimate: None,
            groups_reserved: 1,
        }
    }

    // ---- the delete guard ---------------------------------------------------

    /// "Some SLO depends on this" is not something a user can act on, so the
    /// refusal names them.
    #[test]
    fn a_refused_delete_names_every_dependent_slo() {
        let deps = [
            dependent("s1", "checkout availability", 60),
            dependent("s2", "search availability", 300),
        ];
        let err = delete_blocked_by(&deps).expect("a dependent SLO must block the delete");
        let msg = err.to_string();
        assert!(msg.contains("checkout availability"), "{msg}");
        assert!(msg.contains("search availability"), "{msg}");
        assert!(matches!(err, AlertError::AlertSourceOfSlos { .. }));
    }

    #[test]
    fn an_alert_nothing_measures_from_deletes_freely() {
        assert!(delete_blocked_by(&[]).is_none());
    }

    /// A paused SLO counts for everything a running one does: it measures from
    /// that source the moment it resumes, and its source would be gone. The
    /// lookup that feeds these functions deliberately includes disabled rows
    /// (`slos::list_by_source_alert`), so none of them may filter them out
    /// again.
    #[test]
    fn a_disabled_dependent_still_blocks_and_still_redefines() {
        let mut paused = dependent("s1", "paused availability", 300);
        paused.enabled = false;
        let deps = [paused];

        assert!(delete_blocked_by(&deps).is_some());

        let mut breaking = source_alert();
        breaking.trigger_condition.silence = 10;
        assert!(edit_blocked_by(&breaking, &deps).is_some());

        let before = source_alert();
        let mut after = before.clone();
        after.trigger_condition.threshold = 9;
        assert_eq!(slos_redefined_by(Some(&before), &after, &deps), ["s1"]);
    }

    /// An SLO whose source vanished can only read no-data forever, so the
    /// refusal is a 409 — the request conflicts with state that exists, not a
    /// malformed one.
    #[test]
    fn the_delete_refusal_is_a_conflict() {
        let err = delete_blocked_by(&[dependent("s1", "checkout availability", 60)]).unwrap();
        let response: axum::response::Response = err.into();
        assert_eq!(response.status(), axum::http::StatusCode::CONFLICT);
    }

    // ---- the edit guard -----------------------------------------------------

    /// The three edits of PR 4's third bullet, each refused with the shared
    /// rule set's own reason so the message names what to undo.
    #[test]
    fn each_eligibility_breaking_edit_is_refused_by_name() {
        let deps = [dependent("s1", "checkout availability", 300)];

        let too_slow = {
            let mut a = source_alert();
            a.trigger_condition.frequency = 600;
            a
        };
        let cron = {
            let mut a = source_alert();
            a.trigger_condition.frequency_type = FrequencyType::Cron;
            a.trigger_condition.cron = "0 9 * * 1-5".into();
            a
        };
        let silenced = {
            let mut a = source_alert();
            a.trigger_condition.silence = 10;
            a
        };
        // The fourth breaking edit — dropping the warning threshold from a
        // silence-carrying source — reaches this function as the same
        // post-state as `silenced`, so it is pinned where the two states
        // differ: `slo::service::source_alert_edit_breakage`.
        for (label, alert, reason) in [
            ("cadence raised past the slice", too_slow, "cadence is 600s"),
            ("switched to cron", cron, "cron-scheduled alert"),
            ("silence raised from 0", silenced, "silences for 10 minutes"),
        ] {
            let err =
                edit_blocked_by(&alert, &deps).unwrap_or_else(|| panic!("{label} must be refused"));
            let msg = err.to_string();
            assert!(
                msg.contains("checkout availability"),
                "{label}: the refusal must name the SLO: {msg}"
            );
            // The shared rule set's own wording, so the message names the
            // remedy rather than restating the refusal.
            assert!(msg.contains(reason), "{label}: {msg}");
            assert!(matches!(err, AlertError::AlertSourceEditBreaksSlos { .. }));
        }
    }

    /// The common path. A guard that refuses renames is a guard nobody can
    /// live with — and a condition edit is handled by a generation bump, not a
    /// refusal.
    #[test]
    fn an_edit_that_breaks_no_invariant_passes_cleanly() {
        let deps = [dependent("s1", "checkout availability", 300)];
        let mut a = source_alert();
        a.name = "checkout latency (p99)".into();
        a.description = "runbook: go/checkout".into();
        a.trigger_condition.threshold = 9;
        a.query_condition.sql = Some("SELECT count(*) FROM requests WHERE status = 503".into());
        assert!(edit_blocked_by(&a, &deps).is_none());
    }

    /// No dependents, no guard: an ordinary alert must stay editable into any
    /// shape at all, including the ones an SLI could never read.
    #[test]
    fn an_alert_nothing_measures_from_edits_freely() {
        let mut a = source_alert();
        a.trigger_condition.frequency_type = FrequencyType::Cron;
        a.trigger_condition.silence = 30;
        assert!(edit_blocked_by(&a, &[]).is_none());
    }

    /// Judged per SLO against its own slice: the 300s SLO tolerates the new
    /// cadence, the 60s one does not, and only the one actually broken is
    /// named.
    #[test]
    fn only_the_slos_the_edit_actually_breaks_are_named() {
        let deps = [
            dependent("s1", "coarse slo", 300),
            dependent("s2", "fine slo", 60),
        ];
        let mut a = source_alert();
        a.trigger_condition.frequency = 300;
        let msg = edit_blocked_by(&a, &deps)
            .expect("the 60s SLO is broken")
            .to_string();
        assert!(msg.contains("fine slo"), "{msg}");
        assert!(!msg.contains("coarse slo"), "{msg}");
    }

    /// One edit can break two SLOs for two different reasons, because the
    /// rules are measured against each SLO's own slice. Quoting one reason for
    /// both would name the wrong fix for one of them — and a user who applied
    /// it would collect a second 409.
    #[test]
    fn each_named_slo_carries_its_own_reason() {
        let deps = [
            dependent("fine slo", "fine slo", 60),
            dependent("coarse slo", "coarse slo", 300),
        ];
        let mut a = source_alert();
        a.trigger_condition.frequency = 120;
        a.trigger_condition.silence = 5;

        let msg = edit_blocked_by(&a, &deps)
            .expect("both SLOs are broken")
            .to_string();
        // The 60s SLO is refused on cadence, checked before silence; the 300s
        // one tolerates the cadence and is refused on silence.
        let fine = msg.find("fine slo").expect(&msg);
        let coarse = msg.find("coarse slo").expect(&msg);
        assert!(msg[fine..coarse].contains("cadence is 120s"), "{msg}");
        assert!(msg[coarse..].contains("silences for 5 minutes"), "{msg}");
    }

    #[test]
    fn the_edit_refusal_is_a_conflict() {
        let mut a = source_alert();
        a.trigger_condition.silence = 10;
        let err = edit_blocked_by(&a, &[dependent("s1", "checkout availability", 300)]).unwrap();
        let response: axum::response::Response = err.into();
        assert_eq!(response.status(), axum::http::StatusCode::CONFLICT);
    }

    // ---- the generation bump (D59) -----------------------------------------

    #[test]
    fn a_condition_edit_redefines_every_dependent() {
        let before = source_alert();
        let mut after = before.clone();
        after.trigger_condition.threshold = 9;
        let deps = [
            dependent("s1", "checkout availability", 300),
            dependent("s2", "search availability", 60),
        ];
        assert_eq!(
            slos_redefined_by(Some(&before), &after, &deps),
            ["s1", "s2"]
        );
    }

    #[test]
    fn a_cadence_edit_redefines_nothing() {
        let before = source_alert();
        let mut after = before.clone();
        after.trigger_condition.frequency = 300;
        let deps = [dependent("s1", "checkout availability", 300)];
        assert!(slos_redefined_by(Some(&before), &after, &deps).is_empty());
    }

    /// A create has no "before", so there is nothing to have changed — and
    /// nothing can depend on an alert that does not exist yet anyway.
    #[test]
    fn a_create_redefines_nothing() {
        let deps = [dependent("s1", "checkout availability", 300)];
        assert!(slos_redefined_by(None, &source_alert(), &deps).is_empty());
    }

    // ---- the wiring ---------------------------------------------------------
    //
    // Each verdict above is a pure function, and each is worthless if no write
    // path runs it. These pin the join the same way `org_cleanup` pins the
    // ordering of its teardown steps — against the source of the function
    // itself, because these are flat async functions over global clients with
    // no injection point. Same limit, stated plainly: they see calls that are
    // WRITTEN, not calls that RUN.

    const SOURCE: &str = include_str!("alert.rs");

    fn body_of(from: &str, to: &str) -> &'static str {
        let start = SOURCE
            .find(from)
            .unwrap_or_else(|| panic!("this file defines {from}"));
        let rest = &SOURCE[start..];
        let end = rest
            .find(to)
            .unwrap_or_else(|| panic!("{from} is followed by {to}"));
        &rest[..end]
    }

    /// `prepare_alert` is the one choke point every create, update and save
    /// goes through, which is why the guard lives there rather than in each of
    /// them — a fourth write path added later inherits it.
    #[test]
    fn the_save_path_runs_the_edit_guard_and_the_bump() {
        let prepare = body_of("async fn prepare_alert(", "\npub fn update_cron_expression");
        assert!(
            prepare.contains("edit_blocked_by("),
            "prepare_alert must refuse an eligibility-breaking edit"
        );
        assert!(
            prepare.contains("slos_redefined_by("),
            "prepare_alert must work out which SLOs the edit redefines"
        );
    }

    /// The bump has to land AFTER the alert is written, or a save that is then
    /// refused or fails would have discarded an SLO's window for an edit that
    /// never happened. Pinned as an ordering, not a presence.
    #[test]
    fn every_write_path_applies_the_effect_after_the_write() {
        for (label, from, to, write) in [
            (
                "save",
                "pub async fn save(",
                "\nasync fn prepare_alert(",
                "db::alerts::alert::set(org_id, alert, create)",
            ),
            (
                "create",
                "pub async fn create_stamped<C: TransactionTrait>(",
                "\n/// Moves the alerts into the specified destination folder.",
                "db::alerts::alert::create_stamped(",
            ),
            (
                "update",
                "pub async fn update<C: ConnectionTrait + TransactionTrait>(",
                "\n/// Gets the alert by its KSUID primary key.",
                "table::alerts::update_where(conn, org_id, dst_folder_id_info, alert, guard)",
            ),
        ] {
            let body = body_of(from, to);
            let written = body
                .find(write)
                .unwrap_or_else(|| panic!("{label} no longer writes through {write}"));
            let applied = body
                .find(".apply(")
                .unwrap_or_else(|| panic!("{label} must apply the effect prepare_alert handed it"));
            assert!(
                applied > written,
                "{label} applies the SLO effect before the alert is written"
            );
        }
    }

    /// A guarded patch writes over a snapshot that can predate a workflow attached since.
    #[test]
    fn a_guarded_save_leaves_workflow_associations_alone() {
        let body = body_of(
            "pub async fn update_where<C: ConnectionTrait + TransactionTrait>(",
            "\n/// Gets the alert by its KSUID primary key.",
        );
        let gate = body
            .find("&& guard.is_none()")
            .expect("the workflow sync must skip a guarded save");
        let sync = body
            .find("delete_workflow_association(")
            .expect("update_where still syncs workflow associations");
        assert!(gate < sync, "the gate must come before the sync");
    }

    /// A user save checks its version but, unlike a guarded patch, still syncs workflows, and only
    /// once its write landed, so a save refused for a stale version leaves the associations alone.
    #[test]
    fn a_version_checked_save_still_syncs_workflows() {
        let body = body_of(
            "pub async fn update_where<C: ConnectionTrait + TransactionTrait>(",
            "\n/// Gets the alert by its KSUID primary key.",
        );
        let precheck = body
            .find("edit_version(conn, org_id, id).await? != expected.written_us")
            .expect("a stale version is refused before any side effect");
        let merged = body.find("let guard = guard.or(unchanged);").unwrap();
        let written = body
            .find("table::alerts::update_where(conn, org_id, dst_folder_id_info, alert, guard)")
            .unwrap();
        let sync = body.find("delete_workflow_association(").unwrap();
        let announced = body.find("db::alerts::alert::announce_update(").unwrap();
        assert!(
            body.contains("table::alerts::get_by_id(conn, org_id, id)"),
            "the workflows a save diffs against come from the row, not the cache"
        );
        assert!(precheck < merged && merged < written && written < sync && sync < announced);
    }

    #[test]
    fn the_user_delete_runs_the_delete_guard() {
        let delete = body_of(
            "pub async fn delete_by_id_user<",
            "\n/// The refusal a delete owes",
        );
        assert!(
            delete.contains("delete_blocked_by("),
            "delete_by_id_user must refuse while a dependent SLO exists"
        );
    }

    /// The negative half, and the one ordering alone cannot give: org teardown
    /// and the SLO's own alert cascade both call the shared primitive, and a
    /// single straggler SLO row — left by a failed earlier attempt, or created
    /// during the grace period — would put an org deletion into a retry loop
    /// that can never succeed. The guard belongs on the user's delete only.
    #[test]
    fn the_shared_delete_primitive_stays_unguarded() {
        let delete = body_of(
            "pub(crate) async fn delete_by_id<",
            "\n/// Delete an alert **on a user's behalf**",
        );
        assert!(
            !delete.contains("delete_blocked_by("),
            "the unguarded primitive must not consult the dependent-SLO guard"
        );
        assert!(
            !delete.contains("slos_sourced_from_alert("),
            "the unguarded primitive must not even look the dependents up"
        );
    }
}

/// Enables an alert.
pub async fn enable_by_id<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    alert_id: Ksuid,
    should_enable: bool,
) -> Result<(), AlertError> {
    // The row, not the cache: a cache behind a just-made change would write its old fields back.
    let Some((_, mut alert)) = table::alerts::get_by_id(conn, org_id, alert_id).await? else {
        return Err(AlertError::AlertNotFound);
    };
    alert.enabled = should_enable;
    update(conn, org_id, None, alert).await?;
    Ok(())
}

pub async fn enable_by_name(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    name: &str,
    value: bool,
) -> Result<(), AlertError> {
    let mut alert =
        match db::alerts::alert::get_by_name(org_id, stream_type, stream_name, name).await {
            Ok(Some(alert)) => alert,
            _ => {
                return Err(AlertError::AlertNotFound);
            }
        };
    let changed = alert.enabled != value;
    let reset = re_enables(Some(alert.enabled), value);
    alert.enabled = value;
    let alert_id = alert.id.map(|id| id.to_string());
    let by = alert.last_edited_by.clone().unwrap_or_default();
    if reset && let Some(alert_id) = alert_id.as_deref() {
        reset_run_state(org_id, alert_id, db::scheduler::TriggerModule::Alert).await?;
    }
    db::alerts::alert::set(org_id, alert, false).await?;
    if changed && let Some(alert_id) = alert_id {
        crate::alerts::lifecycle::on_alert_enabled_changed(org_id, &alert_id, &by, value).await;
    }
    Ok(())
}

/// The synthetic row a manual trigger notifies with. Manual triggers evaluate
/// nothing, so without it `alert_count` is 0 and templates render no data.
pub fn manual_trigger_row(alert: &Alert) -> Map<String, Value> {
    let mut row = Map::new();
    row.insert("stream_name".into(), alert.stream_name.clone().into());
    row.insert("stream_type".into(), alert.stream_type.to_string().into());
    row.insert("alert_name".into(), alert.name.clone().into());
    row.insert("trigger_type".into(), "manual".into());
    // Incident correlation labels rows by alert_id; a row without it groups wrong.
    if let Some(id) = alert.id {
        row.insert("alert_id".into(), id.to_string().into());
    }
    row
}

/// Puts an incident notification failure, which the destination send never saw, before its errors.
pub(crate) fn with_incident_notify_error(
    error_message: String,
    incident_error: Option<String>,
) -> String {
    match incident_error {
        None => error_message,
        Some(incident_error) if error_message.trim().is_empty() => incident_error,
        Some(incident_error) => format!("{incident_error}; {error_message}"),
    }
}

/// A failure, not a skip, so alert history says why on-call stayed silent.
#[cfg(feature = "enterprise")]
pub(crate) fn with_unlicensed_page_reason(
    notify_error: Option<String>,
    unlicensed: Option<&str>,
) -> Option<String> {
    match unlicensed {
        None => notify_error,
        Some(reason) => Some(with_incident_notify_error(reason.to_string(), notify_error)),
    }
}

/// History's text for a failed send; a license denial is not a send error, so its reason stands.
pub(crate) fn send_failure_message(error: &AlertError) -> String {
    match error {
        AlertError::FeatureNotLicensed(_) => error.to_string(),
        _ => format!("error sending notification for alert: {error}"),
    }
}

/// Whether a send tried any destination or workflow; an `Err` is a failed delivery, so it counts.
pub(crate) fn send_attempted(result: &Result<NotificationOutcome, AlertError>) -> bool {
    result.as_ref().map_or(true, |outcome| outcome.attempted)
}

/// Whether the alert names a destination, or (enterprise) a workflow or on-call team, to notify.
pub(crate) fn has_delivery_target(alert: &Alert) -> bool {
    !alert.destinations.is_empty()
        || !alert.warning_destinations.is_empty()
        || (cfg!(feature = "enterprise")
            && (!alert.workflows.is_empty()
                || alert
                    .oncall_team
                    .as_deref()
                    .is_some_and(|team| !team.trim().is_empty())))
}

/// Triggers an alert.
/// ExistingAlertRepeated is suppressed by design and notifies nobody, so treating it as
/// "notified" would skip every destination and leave the trigger silent.
#[cfg(feature = "enterprise")]
fn incident_path_notified(
    outcome: &config::meta::alerts::incidents::IncidentCorrelationOutcome,
) -> bool {
    use config::meta::alerts::incidents::IncidentCorrelationOutcome as Outcome;
    match outcome {
        Outcome::NewIncidentCreated { .. }
        | Outcome::NewAlertTypeJoined { .. }
        | Outcome::SeverityEscalated { .. }
        | Outcome::FiredAfterReopen { .. } => true,
        Outcome::ExistingAlertRepeated { .. } => false,
    }
}

/// `FiredAfterReopen` notifies destinations but pages nobody, so the manual trigger still pages.
#[cfg(feature = "enterprise")]
fn incident_path_paged(
    outcome: &config::meta::alerts::incidents::IncidentCorrelationOutcome,
) -> bool {
    use config::meta::alerts::incidents::IncidentCorrelationOutcome as Outcome;
    !matches!(outcome, Outcome::FiredAfterReopen { .. }) && incident_path_notified(outcome)
}

pub async fn trigger_by_id<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    alert_id: Ksuid,
) -> Result<ManualTrigger, AlertError> {
    let Some((_folder, alert)) = db::alerts::alert::get_by_id(conn, org_id, alert_id).await? else {
        return Err(AlertError::AlertNotFound);
    };
    let now = Utc::now().timestamp_micros();
    #[cfg(feature = "enterprise")]
    if let Some(downtime) = suppressed_manual_trigger(&alert, &_folder.folder_id, now).await {
        return Ok(ManualTrigger::Suppressed(downtime));
    }

    // For creates_incident=true alerts the incident correlation path handles
    // the notification. For all other cases send the direct notification.
    #[cfg(feature = "enterprise")]
    let (incident_notified, incident_paged, incident_notify_error) = if alert.creates_incident
        && crate::alerts::incidents::incidents_enabled()
    {
        let synthetic_row = manual_trigger_row(&alert);
        let notify = std::slice::from_ref(&synthetic_row);

        match crate::alerts::incidents::correlate_alert_to_incident(
            &alert,
            &synthetic_row,
            notify,
            now,
            // Manual triggers evaluate nothing; no level to map.
            None,
            None,
            None,
            None,
        )
        .await
        {
            Ok(Some(correlated)) => {
                log::info!(
                    "Manual trigger for alert {org_id}/{} correlated to incident {} (service: {})",
                    alert.name,
                    correlated.outcome.incident_id(),
                    correlated.outcome.service_name(),
                );
                (
                    incident_path_notified(&correlated.outcome),
                    incident_path_paged(&correlated.outcome),
                    correlated.notify_error,
                )
            }
            Ok(None) => {
                log::debug!(
                    "No incident correlation for manually triggered alert {org_id}/{}",
                    alert.name
                );
                (false, false, None)
            }
            Err(e) => {
                log::error!(
                    "Error correlating manual trigger to incident, falling back to direct notification: {e}"
                );
                (false, false, None)
            }
        }
    } else {
        (false, false, None)
    };

    #[cfg(not(feature = "enterprise"))]
    let (incident_notified, incident_notify_error) = (false, None);

    let trace_id = config::ider::generate_trace_id();
    let trace_id = format!("trig_id_{trace_id}");
    // Always sent: alert-attached workflows dispatch only from here. When the
    // incident path already notified the destinations, they are skipped so the
    // same manual trigger cannot page them twice.
    let skip_destinations: &[String] = if incident_notified {
        &alert.destinations
    } else {
        &[]
    };
    let rows = vec![manual_trigger_row(&alert)];
    // The same condition the scheduled path pages on: triggering by hand is how
    // somebody checks a new on-call alert pages before trusting it, and it only
    // answers that question if it pages.
    #[cfg(feature = "enterprise")]
    if o2_enterprise::enterprise::oncall::is_enabled() && !incident_paged {
        crate::alerts::scheduler::handlers::page_for_alert_firing(&trace_id, &alert, &rows).await;
    }
    #[cfg(feature = "enterprise")]
    let incident_notify_error = with_unlicensed_page_reason(
        incident_notify_error,
        crate::alerts::scheduler::handlers::unlicensed_reason_for_firing(&alert, &rows).await,
    );
    let sent = alert
        .send_notification(
            &trace_id,
            &rows,
            now,
            None,
            now,
            None,
            None,
            None,
            skip_destinations,
            None,
        )
        .await;
    // Not from `opened`: a teamless record woke nobody, and a page already open returns nothing.
    #[cfg(feature = "enterprise")]
    let paged = async {
        o2_enterprise::enterprise::oncall::is_enabled()
            && o2_enterprise::enterprise::oncall::escalation::routes_to_a_team(
                &alert.org_id,
                alert.oncall_team.as_deref(),
                &crate::alerts::scheduler::handlers::alert_identity(&alert, &rows).await,
            )
            .await
    };
    #[cfg(not(feature = "enterprise"))]
    let paged = async { false };
    let outcome =
        workflows_denial_as_warning(sent, async { incident_notified || paged.await }).await?;
    let error_message = with_incident_notify_error(outcome.error_message, incident_notify_error);

    Ok(ManualTrigger::Sent {
        success_message: outcome.success_message,
        error_message,
    })
}

/// A locked workflow fails a manual trigger only when it was the alert's one way to reach anyone.
async fn workflows_denial_as_warning(
    sent: Result<NotificationOutcome, AlertError>,
    // Awaited only on a denial: it reads routing per group and logs when that read fails.
    reached_someone: impl Future<Output = bool>,
) -> Result<NotificationOutcome, AlertError> {
    if matches!(sent, Err(AlertError::FeatureNotLicensed(_))) && reached_someone.await {
        return Ok(NotificationOutcome {
            attempted: true,
            error_message: WORKFLOWS_UNLICENSED_REASON.to_string(),
            ..Default::default()
        });
    }
    sent
}

/// A manual trigger inside a window is suppressed like a scheduled run: no page, no un-mute.
#[cfg(feature = "enterprise")]
async fn suppressed_manual_trigger(
    alert: &Alert,
    folder_id: &str,
    now: i64,
) -> Option<config::meta::downtimes::ActiveDowntime> {
    let rows = [manual_trigger_row(alert)];
    let downtime =
        crate::alerts::scheduler::handlers::downtime_decision(alert, folder_id, Some(&rows), now)
            .await?;
    log::info!(
        "Manual trigger of alert {}/{} suppressed by downtime {}",
        alert.org_id,
        alert.name,
        downtime.id
    );
    crate::alerts::scheduler::handlers::correlate_muted_incident(
        "manual_trigger",
        alert,
        &rows,
        now,
        None,
        &downtime,
        None,
    )
    .await;
    count_suppressed_run(&alert.org_id, "alerts");
    Some(downtime)
}

/// Per-destination result of one notification attempt.
///
/// `succeeded` and `failed` are destination NAMES, which is what makes a
/// retry able to skip what already landed (Task 11's ledger) instead of
/// re-paging every destination because one of them errored.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NotificationOutcome {
    /// Destination names delivered on THIS attempt. Ledgered-skipped
    /// destinations are not re-listed — they were not dispatched here.
    pub succeeded: Vec<String>,
    /// Destination names that failed on this attempt, for any reason
    /// (fetch error, missing template, bad content spec, transport error).
    pub failed: Vec<String>,
    /// False when no destination or workflow was dispatched, e.g. an alert wired to nothing.
    pub attempted: bool,
    pub success_message: String,
    pub error_message: String,
}

/// Alert-level template wins over the destination's (§ precedence).
///
/// Extracted from the send loop so the precedence rule is testable without a
/// database.
fn choose_template<'a>(
    alert_tpl: Option<&'a Template>,
    dest_tpl: Option<&'a Template>,
) -> Option<&'a Template> {
    match (alert_tpl, dest_tpl) {
        (Some(alert_tpl), _) => Some(alert_tpl),
        (None, Some(dest_tpl)) => Some(dest_tpl),
        (None, None) => None,
    }
}

#[async_trait]
pub trait AlertExt: Sync + Send + 'static {
    /// Returns the evaluated row data and the end time of the search timerange,
    /// for realtime this is 0. `start_time` is the start time of the search timerange.
    async fn evaluate(
        &self,
        row: Option<&Map<String, Value>>,
        (start_time, end_time): (Option<i64>, i64),
        trace_id: Option<String>,
    ) -> Result<TriggerEvalResults, anyhow::Error>;

    /// Returns a tuple containing a boolean - if all the send notification jobs successfully
    /// and the error message if any
    /// `level` is the severity this evaluation classified (alerts_2.md T-5).
    /// `None` for single-level alerts and for paths with no classification —
    /// templates then render `{alert_level}` as empty.
    #[allow(clippy::too_many_arguments)]
    async fn send_notification(
        &self,
        trace_id: &str,
        rows: &[Map<String, Value>],
        rows_end_time: i64,
        start_time: Option<i64>,
        evaluation_timestamp: i64,
        level: Option<config::meta::alerts::level::AlertLevel>,
        // The exact evaluated observation (T-9). Hybrid count evaluation
        // samples only PAYLOAD_SAMPLE_ROWS rows for the payload, so
        // `rows.len()` caps at 100 — `{alert_count}` must come from here.
        actual_value: Option<f64>,
        // Per-group notification identity (M-4). `None` = alert-level send.
        group_labels: Option<&std::collections::BTreeMap<String, String>>,
        // Destinations already delivered on a PRIOR attempt (Task 11's retry
        // ledger). Skipped here so a retry cannot double-page them.
        skip_destinations: &[String],
        // The firing episode this notification opens or continues. Carried on
        // the trigger so the later resolve has a key PagerDuty recognises.
        episode_id: Option<String>,
    ) -> Result<NotificationOutcome, AlertError>;
}

#[async_trait]
impl AlertExt for Alert {
    async fn evaluate(
        &self,
        row: Option<&Map<String, Value>>,
        (start_time, end_time): (Option<i64>, i64),
        trace_id: Option<String>,
    ) -> Result<TriggerEvalResults, anyhow::Error> {
        if self.is_real_time {
            self.query_condition.evaluate_realtime(row).await
        } else if self.query_condition.query_type == config::meta::alerts::QueryType::Slo {
            // Branch BEFORE the search path: an SLO alert runs no query. It
            // reads the aggregate the ingest pass already computed, which is
            // what decouples the alert's cadence from the measurement's and
            // makes five alerts on one SLO cost zero extra raw-data scans.
            evaluate_slo_alert(self, end_time).await
        } else {
            let mut search_event_ctx = SearchEventContext::with_alert(Some(format!(
                "/alerts/{}/{}/{}/{}",
                self.org_id, self.stream_type, self.stream_name, self.name
            )));
            search_event_ctx.alert_name = Some(self.name.clone());

            self.query_condition
                .evaluate_scheduled(
                    &self.org_id,
                    Some(&self.stream_name),
                    self.stream_type,
                    &self.trigger_condition,
                    (start_time, end_time),
                    Some(SearchEventType::Alerts),
                    Some(search_event_ctx),
                    trace_id,
                )
                .await
        }
    }

    async fn send_notification(
        &self,
        _trace_id: &str,
        rows: &[Map<String, Value>],
        rows_end_time: i64,
        start_time: Option<i64>,
        evaluation_timestamp: i64,
        level: Option<config::meta::alerts::level::AlertLevel>,
        actual_value: Option<f64>,
        group_labels: Option<&std::collections::BTreeMap<String, String>>,
        skip_destinations: &[String],
        episode_id: Option<String>,
    ) -> Result<NotificationOutcome, AlertError> {
        let active_destinations = self.destinations_for_level(level);

        // A deleted alert-level template must not fail a send that has nothing to dispatch.
        if active_destinations.is_empty()
            && (!cfg!(feature = "enterprise") || self.workflows.is_empty())
        {
            return Ok(NotificationOutcome::default());
        }
        let mut outcome = NotificationOutcome::default();
        let mut err_message = "".to_string();
        let mut success_message = "".to_string();
        let mut no_of_error = 0;
        // Destinations skipped by the ledger are neither dispatched nor
        // failures — they must not count toward the all-failed check below,
        // or a retry whose only remaining destination succeeds would still
        // look like a total failure.
        let mut no_of_skipped = 0;

        #[cfg(feature = "enterprise")]
        let mut workflow_error = 0;
        #[cfg(feature = "enterprise")]
        let mut workflow_err_msg = "".to_string();
        #[cfg(feature = "enterprise")]
        let mut workflow_denials = 0;

        #[cfg(not(feature = "enterprise"))]
        let workflow_error = 0;
        #[cfg(not(feature = "enterprise"))]
        let workflow_err_msg = "".to_string();
        #[cfg(not(feature = "enterprise"))]
        let workflow_denials = 0;

        // WHICH SLO this notification is about, resolved ONCE and shared by
        // every surface below (each destination's template, and the workflow
        // trigger metadata). An SLO alert reports its SLO where an ordinary
        // alert reports its stream, and the SLO's NAME is on the evaluation
        // row rather than on the alert — so the rowless path
        // (`trigger_by_id`) needs one primary-key read to
        // say the same thing a firing says. Resolving it here rather than
        // inside the renderer is what keeps that at one read per notification

        // Get alert-level template if specified (takes precedence over destination templates)
        let alert_template = if let Some(ref template_name) = self.template {
            Some(
                db::alerts::templates::get(&self.org_id, template_name)
                    .await
                    .map_err(|_| AlertError::AlertTemplateNotFound {
                        template: template_name.clone(),
                    })?,
            )
        } else {
            None
        };

        // §5.1 Template snapshot: resolve EVERY destination and its template
        // before any send. Two things follow from doing this up front:
        //   1. A template edited mid-notification can no longer render different content to
        //      different destinations of one alert.
        //   2. A destination fetch failure becomes a per-destination failure instead of a `?` that
        //      aborts the remaining destinations — which, once an earlier destination had already
        //      sent, made the resulting all-fail return trigger a retry that re-sent it (§6.1).
        let mut snapshot: Vec<(String, Option<(String, DestinationType, Option<Template>)>)> =
            Vec::with_capacity(active_destinations.len());
        for dest_name in active_destinations.iter() {
            // Ledgered destinations already landed on a prior attempt.
            if skip_destinations.contains(dest_name) {
                no_of_skipped += 1;
                continue;
            }
            match destinations::get_with_template(&self.org_id, dest_name).await {
                Ok((dest, dest_template)) => match dest.module {
                    Module::Alert {
                        destination_type, ..
                    } => {
                        // Keyed by the name CONFIGURED on the alert, not
                        // `dest.name`: the ledger is matched against
                        // `self.destinations` on the next attempt, so the two
                        // must be the same string.
                        let dest_id = dest.id.map(|id| id.to_string()).unwrap_or_default();
                        snapshot.push((
                            dest_name.clone(),
                            Some((dest_id, destination_type, dest_template)),
                        ))
                    }
                    _ => {
                        log::error!(
                            "Unsupported destination type for alert {}/{}/{}/{} destination {dest_name}",
                            self.org_id,
                            self.stream_type,
                            self.stream_name,
                            self.name,
                        );
                        snapshot.push((dest_name.clone(), None));
                        err_message = format!(
                            "{err_message} Unsupported destination type for destination {dest_name};"
                        );
                    }
                },
                Err(e) => {
                    log::error!(
                        "Error resolving destination {dest_name} for alert {}/{}/{}/{}: {e}",
                        self.org_id,
                        self.stream_type,
                        self.stream_name,
                        self.name,
                    );
                    snapshot.push((dest_name.clone(), None));
                    err_message =
                        format!("{err_message} Error resolving destination {dest_name} err: {e};");
                }
            }
        }
        // Pre-count the resolution failures captured above.
        no_of_error += snapshot.iter().filter(|(_, d)| d.is_none()).count();
        for (name, _) in snapshot.iter().filter(|(_, d)| d.is_none()) {
            outcome.failed.push(name.clone());
        }

        // §5.1 The context is built ONCE per notification: it shortens the
        // alert URL (a DB write) and may run `build_sql`. Per-destination
        // construction would multiply both. Only `metadata` differs per
        // destination, and it is swapped in place below.
        //
        // Built lazily — an alert whose destinations all failed to resolve
        // must not pay for a URL shortening it will never render.
        let mut ctx: Option<NotificationContext> = None;

        // Chart image, built at most ONCE per firing on the first
        // chart-enabled template (history query → downsample → signed URL;
        // no rendering here — pixels are produced at fetch time on the HTTP
        // node, except for email/discord which need bytes in the send).
        // Outer None = not attempted yet; inner None = attempted, no chart.
        let mut chart_asset: Option<Option<(String, chart::payload::ChartPayload)>> = None;
        let mut chart_png: Option<Option<std::sync::Arc<Vec<u8>>>> = None;

        for (dest_name, resolved) in snapshot.iter() {
            let Some((dest_id, destination_type, dest_template)) = resolved else {
                continue; // already recorded as a resolution failure
            };

            // Use alert-level template if specified, otherwise fall back to
            // the destination's. Neither set is NOT an error (design §4.4) —
            // resolve through the org default / compiled-in fallback instead
            // (a dangling EXPLICIT reference, i.e. Some(name) that fails to
            // load, is still recorded as a resolution failure above and never
            // reaches this point).
            let explicit =
                choose_template(alert_template.as_ref(), dest_template.as_ref()).cloned();
            let effective = crate::alerts::notifications::org_default::resolve_effective_template(
                &self.org_id,
                explicit,
            );
            let template = effective.template();

            if ctx.is_none() {
                ctx = Some(
                    build_send_context(
                        self,
                        rows,
                        rows_end_time,
                        start_time,
                        evaluation_timestamp,
                        level,
                        actual_value,
                        group_labels,
                        episode_id.clone(),
                        false,
                    )
                    .await,
                );
            }
            let ctx = ctx.as_mut().expect("context built above");

            // Chart fields are set PER DESTINATION: only a destination whose
            // template opted in sees them, so the shared context never leaks
            // a chart into a template that didn't ask for one.
            let wants_chart = template.kind == TemplateKind::Content
                && db::alerts::templates::get_parsed_content(template)
                    .map(|s| s.chart.enabled)
                    .unwrap_or(false);
            if wants_chart && chart_asset.is_none() {
                chart_asset = Some(build_chart_asset(self, ctx).await);
            }
            match (wants_chart, chart_asset.as_ref().and_then(|a| a.as_ref())) {
                (true, Some((url, payload))) => {
                    ctx.chart_url = Some(url.clone());
                    // Bytes travel in the send itself only for email (CID
                    // attachment) and Discord (multipart upload); rendered at
                    // most once and shared.
                    let needs_png = matches!(
                        destination_type,
                        DestinationType::Email(_) | DestinationType::SlackApp(_)
                    ) || matches!(
                        derive_channel_format(destination_type),
                        ChannelFormat::Discord
                    );
                    ctx.chart_png = if needs_png {
                        if chart_png.is_none() {
                            chart_png = Some(
                                chart::try_render_png(payload)
                                    .await
                                    .map(std::sync::Arc::new),
                            );
                        }
                        chart_png.clone().flatten()
                    } else {
                        None
                    };
                }
                _ => {
                    ctx.chart_url = None;
                    ctx.chart_png = None;
                }
            }

            match send_to_destination(self, dest_name, dest_id, destination_type, template, ctx)
                .await
            {
                Ok(resp) => {
                    outcome.succeeded.push(dest_name.clone());
                    success_message = format!("{success_message} destination {dest_name} {resp};");
                }
                Err(e) => {
                    log::error!(
                        "Error sending notification for {}/{}/{}/{} for destination {} err: {}",
                        self.org_id,
                        self.stream_type,
                        self.stream_name,
                        self.name,
                        dest_name,
                        e
                    );
                    no_of_error += 1;
                    outcome.failed.push(dest_name.clone());
                    err_message = format!(
                        "{err_message} Error sending notification for destination {dest_name} err: {e};"
                    );
                }
            }
        }

        // we check specifically for non empty to avoid the clone of data into Value
        #[cfg(feature = "enterprise")]
        if !self.workflows.is_empty() {
            let data: Vec<_> = rows.iter().map(|v| Value::Object(v.clone())).collect();

            let source_id = self.id.as_ref().map_or_else(
                || format!("{}/{}", self.org_id, self.name),
                |v| v.to_string(),
            );

            let metadata: HashMap<String, Value> = vec![
                ("org_id", self.org_id.clone().into()),
                ("stream_type", self.stream_type.to_string().into()),
                ("stream_name", self.stream_name.clone().into()),
                ("alert_name", self.name.clone().into()),
                (
                    "alert_type",
                    if self.is_real_time {
                        "realtime"
                    } else {
                        "scheduled"
                    }
                    .into(),
                ),
                ("alert_period", self.trigger_condition.period.into()),
                (
                    "alert_operator",
                    self.trigger_condition.operator.to_string().into(),
                ),
                (
                    "alert_threshold",
                    if self.query_condition.promql_rule_mode {
                        Value::String(String::new())
                    } else {
                        self.trigger_condition.threshold.into()
                    },
                ),
                (
                    "alert_count",
                    workflow_alert_count(self, rows.len(), actual_value),
                ),
                (
                    "alert_start_time",
                    start_time
                        .unwrap_or(
                            rows_end_time
                                - Duration::try_minutes(self.trigger_condition.period)
                                    .unwrap()
                                    .num_microseconds()
                                    .unwrap(),
                        )
                        .into(),
                ),
                ("alert_end_time", rows_end_time.into()),
            ]
            .into_iter()
            .map(|(k, v)| (k.to_string(), v))
            .collect();

            for workflow in self.workflows.iter() {
                if let Err(e) = crate::workflows::send_workflow_trigger(
                    _trace_id,
                    &self.org_id,
                    source_id.clone(),
                    WorkflowTriggerType::AlertFired,
                    workflow,
                    metadata.clone(),
                    &data,
                )
                .await
                {
                    log::error!(
                        "Error triggering workflow for {}/{}/{}/{} for workflow {} err: {}",
                        self.org_id,
                        self.stream_type,
                        self.stream_name,
                        self.name,
                        workflow,
                        e
                    );
                    workflow_error += 1;
                    if is_license_denial(&e) {
                        workflow_denials += 1;
                    } else {
                        workflow_err_msg = format!(
                            "{workflow_err_msg} Error triggering workflow {} err: {e};",
                            workflow
                        );
                    }
                }
            }
            // One line, not one per workflow: the reason names the license, not a workflow.
            if workflow_denials > 0 {
                workflow_err_msg = format!("{workflow_err_msg} {WORKFLOWS_UNLICENSED_REASON}");
            }
        }

        outcome.success_message = success_message;
        outcome.error_message = send_error_message(&err_message, &workflow_err_msg);

        // Attempted = destinations not skipped by the ledger. An attempt in
        // which every attempted destination failed is still a hard error, so
        // the scheduler retries; a partial failure returns Ok and the caller
        // reads `outcome.failed`.
        //
        // DELIBERATE BEHAVIOR CHANGE (`attempted > 0`): previously
        // `no_of_error == self.destinations.len()` was also true when BOTH
        // were zero, so an alert with no destinations at all returned
        // `SendNotificationError` even when its workflows had just fired
        // successfully. That was a latent bug — a workflow-only alert is a
        // supported configuration and reporting it as a total delivery
        // failure made the scheduler retry work that had already succeeded.
        // With the guard, a zero-destination alert falls through to the
        // workflow branch below, which errors only when the workflows
        // themselves all failed. T11's retry logic keys off this return
        // value, so the change is called out rather than left implicit.
        let attempted = active_destinations.len() - no_of_skipped;
        outcome.attempted =
            attempted > 0 || (cfg!(feature = "enterprise") && !self.workflows.is_empty());
        if attempted > 0 && no_of_error == attempted {
            Err(AlertError::SendNotificationError {
                error_message: outcome.error_message,
            })
        } else if all_workflows_failed(attempted, self.workflows.len(), workflow_error) {
            Err(all_workflows_failed_error(
                workflow_denials,
                workflow_error,
                outcome.error_message,
            ))
        } else {
            Ok(outcome)
        }
    }
}

/// Whether a workflow send was refused by the license rather than failing to run.
#[cfg(feature = "enterprise")]
fn is_license_denial(error: &anyhow::Error) -> bool {
    matches!(
        error.downcast_ref::<infra::errors::ErrorCodes>(),
        Some(infra::errors::ErrorCodes::LicenseFeatureNotEntitled(_))
    )
}

pub(crate) fn all_workflows_failed_error(
    denials: usize,
    failures: usize,
    error_message: String,
) -> AlertError {
    // The license is read per workflow, so a change mid-loop can mix in a real, retryable failure.
    if denials > 0 && denials == failures {
        let feature: &str = config::meta::feature::Feature::Workflows.into();
        AlertError::FeatureNotLicensed(feature.to_string())
    } else {
        AlertError::SendNotificationError { error_message }
    }
}

fn all_workflows_failed(
    attempted_destinations: usize,
    workflow_count: usize,
    workflow_errors: usize,
) -> bool {
    attempted_destinations == 0 && workflow_count > 0 && workflow_errors == workflow_count
}

/// Each part starts with its own separator, so the first one's must not lead the message.
fn send_error_message(destination_errors: &str, workflow_errors: &str) -> String {
    format!("{destination_errors}{workflow_errors}")
        .trim_start()
        .to_string()
}

/// Build the notification context for a send, resolving the row template
/// first. Metadata is left empty — the caller swaps in each destination's.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn build_send_context(
    alert: &Alert,
    rows: &[Map<String, Value>],
    rows_end_time: i64,
    start_time: Option<i64>,
    evaluation_timestamp: i64,
    level: Option<config::meta::alerts::level::AlertLevel>,
    actual_value: Option<f64>,
    group_labels: Option<&std::collections::BTreeMap<String, String>>,
    episode_id: Option<String>,
    resolved: bool,
) -> NotificationContext {
    let org_name = if let Some(org) = ORGANIZATIONS.read().await.get(&alert.org_id) {
        org.name.clone()
    } else {
        alert.org_id.to_string()
    };
    let rows_tpl_val = if alert.row_template.is_empty() {
        vec![Value::String("".to_string())]
    } else {
        process_row_template(
            &org_name,
            &alert.row_template,
            alert,
            alert.row_template_type,
            rows,
        )
    };
    build_notification_context(
        &org_name,
        alert,
        rows,
        &rows_tpl_val,
        ProcessTemplateOptions {
            rows_end_time,
            start_time,
            evaluation_timestamp,
            // Not read by the context builder; the per-destination
            // `is_email` is applied at render time.
            is_email: false,
            level,
            actual_value,
            episode_id,
            resolved,
        },
        group_labels,
    )
    .await
}

/// The MESSAGE goes to `recovery_destinations` when set, otherwise to the firing's own. A ticket
/// close is not a message: it must quote the key of the trigger that opened it, so it is never
/// redirected and always visits the firing's destinations.
pub async fn send_recovery_notification(
    alert: &Alert,
    event: &config::meta::alerts::recovery::RecoveryEvent,
) -> Result<(), AlertError> {
    let rows: Vec<Map<String, Value>> = Vec::new();
    let mut ctx = build_send_context(
        alert,
        &rows,
        event.recovered_at,
        Some(event.opened_at),
        event.recovered_at,
        Some(config::meta::alerts::level::AlertLevel::Ok),
        event.value,
        event.group_label_set.as_ref(),
        Some(event.episode_id.clone()),
        true,
    )
    .await;
    ctx.recovery_reason = event.reason.as_str().to_string();

    let alert_template = match alert.template.as_ref().filter(|n| !n.is_empty()) {
        Some(name) => db::alerts::templates::get(&alert.org_id, name).await.ok(),
        None => None,
    };

    let fired = alert.firing_destinations(event.last_notified_level);
    let message_destinations = if alert.recovery_destinations.is_empty() {
        &fired
    } else {
        &alert.recovery_destinations
    };

    let mut failures = String::new();
    let mut visited = hashbrown::HashSet::new();
    for dest_name in fired.iter().chain(message_destinations) {
        if !visited.insert(dest_name) {
            continue;
        }
        let (dest_id, destination_type, dest_template) =
            match destinations::get_with_template(&alert.org_id, dest_name).await {
                Ok((dest, tpl)) => match dest.module {
                    Module::Alert {
                        destination_type, ..
                    } => (
                        dest.id.map(|id| id.to_string()).unwrap_or_default(),
                        destination_type,
                        tpl,
                    ),
                    _ => continue,
                },
                Err(e) => {
                    failures = format!("{failures} destination {dest_name}: {e};");
                    continue;
                }
            };
        // Its thread reply goes out from `dispatch_recovery`, whatever `notify_on_recovery` says.
        if matches!(destination_type, DestinationType::SlackApp(_)) {
            continue;
        }
        // A platform resolve is protocol, not a message, so the template is never rendered for it.
        if let (Some(platform), DestinationType::Http(endpoint)) =
            (platform_of(&destination_type), &destination_type)
        {
            // Only the firing's own: a resolve quotes the key of the trigger that opened the
            // ticket, so sending one somewhere that never got a trigger closes nothing.
            if !fired.contains(dest_name) {
                log::warn!(
                    "[RECOVERY] {}/{} recovery destination {dest_name} is {platform:?}, which has \
                     no ticket from this alert to close",
                    alert.org_id,
                    alert.name
                );
                continue;
            }
            let sent = close_on_platform(alert, dest_name, platform, endpoint, &event.episode_id);
            match sent.await {
                Ok(resp) => {
                    log::info!(
                        "[RECOVERY] {}/{} episode {} destination {dest_name} closed on {platform:?}",
                        alert.org_id,
                        alert.name,
                        event.episode_id
                    );
                    // Body only at debug: a ServiceNow close returns the whole incident record,
                    // caller and assignee included.
                    log::debug!("[RECOVERY] destination {dest_name} responded: {resp}");
                }
                Err(e) => failures = format!("{failures} destination {dest_name}: {e};"),
            }
            continue;
        }

        // Redirected away by `recovery_destinations`: it got the firing, not the recovery.
        if !message_destinations.contains(dest_name) {
            continue;
        }

        let explicit = choose_template(alert_template.as_ref(), dest_template.as_ref()).cloned();
        let effective = crate::alerts::notifications::org_default::resolve_effective_template(
            &alert.org_id,
            explicit,
        );
        // Logged because a resolve nobody sees land is the hard one to debug — a vendor can answer
        // 202 to one it drops. Body at debug only: it can carry recipient data.
        match send_to_destination(
            alert,
            dest_name,
            &dest_id,
            &destination_type,
            effective.template(),
            &mut ctx,
        )
        .await
        {
            Ok(resp) => {
                log::info!(
                    "[RECOVERY] {}/{} episode {} destination {dest_name} sent",
                    alert.org_id,
                    alert.name,
                    event.episode_id
                );
                log::debug!("[RECOVERY] destination {dest_name} responded: {resp}");
            }
            Err(e) => failures = format!("{failures} destination {dest_name}: {e};"),
        }
    }

    if failures.is_empty() {
        Ok(())
    } else {
        Err(AlertError::SendNotificationError {
            error_message: failures,
        })
    }
}

/// Render and dispatch one notification to one destination.
///
/// Once-per-firing chart build: evaluation history from the triggers stream
/// → downsample → signed stateless render URL (nothing stored anywhere; see
/// notifications::chart). Bounded by a hard timeout so a slow history query
/// can never delay a page. Every failure path returns `None` — the caller
/// degrades to a chartless notification, never an error.
async fn build_chart_asset(
    alert: &Alert,
    ctx: &NotificationContext,
) -> Option<(String, chart::payload::ChartPayload)> {
    let alert_id = alert.id.map(|id| id.to_string())?;
    let req = chart::ChartRequest {
        org_id: &alert.org_id,
        alert_id: &alert_id,
        alert_name: &alert.name,
        stream_name: &alert.stream_name,
        period_secs: (alert.trigger_condition.period.max(1) as u64) * 60,
        trigger_ts: (ctx.alert_trigger_time / 1_000_000) as u64,
        // The context renders these as bare numbers ("5") or "N/A";
        // parse().ok() maps the latter to absence. The *_crit/_warn pair is
        // family-aware (T-5): for aggregation/PromQL alerts it carries the
        // severity thresholds the comparison actually used — NOT
        // `alert_threshold`, which for those families is the group-count
        // gate (live-verified: using it drew the critical line at 1).
        current_value: ctx.alert_agg_value.parse().ok(),
        crit_threshold: ctx.alert_threshold_crit.parse().ok(),
        warn_threshold: ctx.alert_threshold_warn.parse().ok(),
    };
    let payload = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        chart::build_payload(&req),
    )
    .await
    .ok()
    .flatten()?;
    let url = chart::build_chart_url(&alert.org_id, &payload).await?;
    Some((url, payload))
}

/// A platform resolve, with the destination's header refs resolved for it.
async fn close_on_platform(
    alert: &Alert,
    dest_name: &str,
    platform: Platform,
    endpoint: &Endpoint,
    episode_id: &str,
) -> Result<String, anyhow::Error> {
    let close =
        async |resolved: &Endpoint| platform::send_resolve(platform, resolved, episode_id).await;
    secret_headers::send_endpoint(&alert.org_id, dest_name, endpoint, close).await
}

/// `ctx` is the notification-wide context; this function swaps in the
/// destination's metadata before rendering (§5.1).
async fn send_to_destination(
    alert: &Alert,
    dest_name: &str,
    destination_id: &str,
    dest_type: &DestinationType,
    template: &Template,
    ctx: &mut NotificationContext,
) -> Result<String, anyhow::Error> {
    ctx.secret_metadata = secret_headers::secret_metadata_keys(dest_type);
    let send = async |resolved: &DestinationType| {
        send_resolved_destination(alert, destination_id, resolved, template, ctx).await
    };
    let sent = secret_headers::send_resolved(&alert.org_id, dest_name, dest_type, send).await;
    // Resolved metadata must not outlive its send: the next destination renders this ctx again.
    ctx.metadata.clear();
    ctx.secret_metadata.clear();
    sent
}

async fn send_resolved_destination(
    alert: &Alert,
    destination_id: &str,
    dest_type: &DestinationType,
    template: &Template,
    ctx: &mut NotificationContext,
) -> Result<String, anyhow::Error> {
    if matches!(dest_type, DestinationType::SlackApp(_)) {
        ctx.metadata.clear();
        let alert_id = alert.id.map(|id| id.to_string());
        let send = crate::alerts::slack_publish::AlertSend {
            org_id: &alert.org_id,
            alert_id: alert_id.as_deref(),
            is_real_time: alert.is_real_time,
            destination_id,
            template,
        };
        return crate::alerts::slack_publish::send_alert(
            &crate::alerts::slack_publish::QueueSink,
            &send,
            ctx,
        )
        .await;
    }
    send::send_to_destination(
        &alert.org_id,
        send::Subject::Alert(&alert.name),
        dest_type,
        template,
        ctx,
    )
    .await
}

/// Dispatch a rendered test-send message to one destination.
///
/// `title` is the already-`[TEST] `-marked title `build_test_message` stamped
/// onto the content before rendering — used as the SNS subject, mirroring the
/// live path's `send_sns_notification(&alert.name, ...)` (this module,
/// `send_to_destination`), which also uses a caller-supplied subject rather
/// than deriving one from the rendered body. Passing it explicitly (instead
/// of re-deriving it from `rendered`, or hardcoding a literal) keeps this
/// function agnostic to the rendered payload's shape and guarantees the SNS
/// subject is never anything other than the actual marked title.
pub(crate) async fn dispatch_test_message(
    org_id: &str,
    dest_type: &DestinationType,
    title: &str,
    rendered: RenderedMessage,
) -> Result<String, anyhow::Error> {
    match (rendered, dest_type) {
        (RenderedMessage::Http { body }, DestinationType::Http(endpoint)) => {
            send_http_notification(endpoint, body).await
        }
        (
            RenderedMessage::Email {
                subject,
                html,
                text,
            },
            DestinationType::Email(email),
        ) => {
            let (email, skipped) = org_member_email(org_id, email).await?;
            send_email_notification(&subject, &email, Some(text), html)
                .await
                .map(|resp| note_skipped(resp, &skipped))
        }
        (RenderedMessage::Http { body }, DestinationType::Sns(aws_sns)) => {
            send_sns_notification(title, aws_sns, body).await
        }
        (RenderedMessage::Sns { subject, message }, DestinationType::Sns(aws_sns)) => {
            send_sns_notification(&subject, aws_sns, message).await
        }
        (RenderedMessage::Http { body }, DestinationType::SlackApp(target)) => {
            crate::alerts::slack_publish::send_test_now(org_id, target, title, &body).await
        }
        (rendered, dest_type) => Err(anyhow::anyhow!(
            "Rendered message {rendered:?} does not match destination type {dest_type:?}"
        )),
    }
}

pub(crate) async fn send_http_notification(
    endpoint: &Endpoint,
    msg: String,
) -> Result<String, anyhow::Error> {
    // A plain body posted at a Jira site root does nothing, so senders without a Jira branch fail.
    if jira::is_jira(endpoint) {
        return Err(send::SendError::Blocked(jira::UNSUPPORTED_SENDER.to_string()).into());
    }
    // The client's DNS guard never sees a literal IP, so the URL is checked here first.
    // `build_safe_destination_client` re-checks each connect and never follows a redirect.
    if let Err(e) = SsrfGuard::validate_destination_url_with_config_async(&endpoint.url).await {
        return Err(send::SendError::Blocked(format!(
            "Destination URL blocked by SSRF guard: {e}"
        ))
        .into());
    }

    let target = secret_headers::target(endpoint)?;
    let client = target.client(send::destination_client_builder(endpoint.skip_tls_verify))?;
    let url = target.url();
    let build_req = |body: String| {
        let mut req = match endpoint.method {
            HTTPType::POST => client.post(url.clone()),
            HTTPType::PUT => client.put(url.clone()),
            HTTPType::GET => client.get(url.clone()),
        };
        // Add additional headers if any from destination description
        let mut has_context_type = false;
        if let Some(headers) = &endpoint.headers {
            for (key, value) in headers.iter() {
                if !key.is_empty() && !value.is_empty() {
                    if key.to_lowercase().trim() == "content-type" {
                        has_context_type = true;
                    }
                    req = req.header(key, value);
                }
            }
        };
        // set default content type
        if !has_context_type {
            req = req.header("Content-type", "application/json");
        }
        req.body(body)
    };

    // Slack validates image URLs server-side at post time: an unfetchable
    // chart URL (VPN-only ZO_WEB_URL) makes it reject the ENTIRE message with
    // `400 invalid_attachments`, losing the alert. Reachability is a property
    // of the deployment, not the destination — once one send has bounced,
    // pre-strip images for the next hour instead of paying a guaranteed
    // reject-and-resend round trip on every alert.
    let is_slack_hook = url.host_str() == Some("hooks.slack.com");
    let now_secs = (config::utils::time::now_micros() / 1_000_000) as u64;
    let mut msg = msg;
    if is_slack_hook
        && slack_render::images_undeliverable(now_secs)
        && let Some(stripped) = slack_render::strip_image_blocks(&msg)
    {
        config::metrics::ALERT_CHART_EVENTS_TOTAL
            .with_label_values(&["slack_image_pre_stripped"])
            .inc();
        msg = stripped.msg;
    }

    let shown_url = || {
        if target.is_rendered() {
            target.origin()
        } else {
            endpoint.url.clone()
        }
    };
    let resp = match build_req(msg.clone()).send().await {
        Ok(v) => v,
        Err(e) => {
            let e = e.without_url();
            log::error!("error sending request to {} with error {e:?}", shown_url());
            return Err(anyhow::anyhow!("error sending request : {e:?}"));
        }
    };
    let resp_status = resp.status();
    let hide_body = config::utils::ssrf_guard::admitted_only_by_allowlist(&resp);
    let resp_body = resp.text().await.map_err(reqwest::Error::without_url)?;
    let logged_body = secret_headers::loggable(&resp_body);

    log::debug!(
        "Alert sent to destination {} with status: {}, body:\n{}",
        shown_url(),
        resp_status,
        logged_body,
    );

    if !resp_status.is_success() {
        // Slack-only recovery: the alert must not be lost over an image.
        // Strip the image blocks, resend once, and remember process-wide.
        if is_slack_hook
            && resp_status == reqwest::StatusCode::BAD_REQUEST
            && (resp_body.contains("invalid_attachments") || resp_body.contains("invalid_blocks"))
            && let Some(stripped) = slack_render::strip_image_blocks(&msg)
            && let Ok(retry_resp) = build_req(stripped.msg).send().await
            && retry_resp.status().is_success()
        {
            config::metrics::ALERT_CHART_EVENTS_TOTAL
                .with_label_values(&["slack_image_rejected"])
                .inc();
            // Removing the image fixed THIS send — but that only says
            // something about `ZO_WEB_URL`'s reachability when the image we
            // removed was actually ours. A custom template embedding a
            // third-party image Slack dislikes must not suppress charts
            // process-wide for an hour, nor be reported as a `web_url`
            // problem the operator would then go and "fix" in vain.
            if stripped.had_web_url_image {
                slack_render::mark_images_undeliverable(now_secs);
                log::warn!(
                    "[ALERT_CHART] Slack rejected the notification ({logged_body}) because its \
                     image proxy could not fetch the chart image; delivered without the image. \
                     Slack must be able to reach {} from the public internet — or set \
                     ZO_ALERT_CHART_ENABLED=false to stop embedding charts.",
                    config::get_config().common.web_url,
                );
            } else {
                log::warn!(
                    "[ALERT_CHART] Slack rejected the notification ({logged_body}); it was \
                     delivered after removing its image block(s). The image did not point at \
                     this deployment's web_url, so the chart-image suppression was NOT engaged \
                     — check the image URLs in the destination's template."
                );
            }
            return Ok(format!(
                "sent status: {} (image stripped: Slack rejected it)",
                reqwest::StatusCode::OK,
            ));
        }
        log::error!(
            "Alert http notification failed with status: {resp_status}, body: {logged_body}, payload: {}",
            secret_headers::loggable(&msg)
        );
    }

    send_outcome(resp_status, &resp_body, hide_body)
}

/// Send an email; with `text_body: None` it carries only the HTML part.
///
/// Parameter order is `(text_body, html_body)` to MATCH
/// `MultiPart::alternative_plain_html`, whose first argument is the plaintext
/// part. Keeping the two orderings identical is deliberate: the failure mode of
/// swapping them — HTML delivered as the plaintext part, so every alert email
/// shows raw markup — is silent and customer-visible.
pub async fn send_email_notification(
    email_subject: &str,
    email: &Email,
    text_body: Option<String>,
    html_body: String,
) -> Result<String, anyhow::Error> {
    send_email_notification_with_inline_png(email_subject, email, text_body, html_body, None).await
}

/// [`send_email_notification`] plus an optional inline chart PNG.
///
/// With a PNG the MIME becomes `alternative(plain, related(html, image))`, or
/// `related(html, image)` alone when `text_body` is `None` — the HTML part references the
/// image as `cid:` ([`render::email::CHART_CONTENT_ID`]) and the bytes travel
/// inside this same email, so the chart renders even in clients that block
/// remote images and nothing is hosted anywhere.
pub async fn send_email_notification_with_inline_png(
    email_subject: &str,
    email: &Email,
    text_body: Option<String>,
    html_body: String,
    inline_png: Option<std::sync::Arc<Vec<u8>>>,
) -> Result<String, anyhow::Error> {
    let cfg = get_config();
    if !cfg.smtp.smtp_enabled {
        return Err(anyhow::anyhow!("SMTP configuration not enabled"));
    }

    let recipients = email.recipients.clone();
    let mut email = Message::builder()
        .from(cfg.smtp.smtp_from_email.parse()?)
        .subject(email_subject.to_string());

    for recipient in recipients {
        email = email.to(recipient.parse()?);
    }

    if !cfg.smtp.smtp_reply_to.is_empty() {
        email = email.reply_to(cfg.smtp.smtp_reply_to.parse()?);
    }

    let email = with_email_body(email, text_body, html_body, inline_png)?;

    // Through `mail::send`, so a refused login makes the next send fetch a rotated password.
    match crate::mail::send(email).await {
        Ok(resp) => Ok(format!("sent email response code: {}", resp.code())),
        Err(e) => Err(anyhow::anyhow!("{e}")),
    }
}

/// Attach `alternative(plain, html)`, or the HTML alone when `text_body` is `None`.
fn with_email_body(
    builder: MessageBuilder,
    text_body: Option<String>,
    html_body: String,
    inline_png: Option<std::sync::Arc<Vec<u8>>>,
) -> Result<Message, lettre::error::Error> {
    match (text_body, inline_png) {
        (Some(text), None) => builder.multipart(MultiPart::alternative_plain_html(text, html_body)),
        (Some(text), Some(png)) => builder.multipart(
            MultiPart::alternative()
                .singlepart(SinglePart::plain(text))
                .multipart(html_with_inline_png(html_body, &png)),
        ),
        (None, None) => builder.singlepart(SinglePart::html(html_body)),
        (None, Some(png)) => builder.multipart(html_with_inline_png(html_body, &png)),
    }
}

fn html_with_inline_png(html_body: String, png: &[u8]) -> MultiPart {
    MultiPart::related()
        .singlepart(SinglePart::html(html_body))
        .singlepart(
            Attachment::new_inline(
                crate::alerts::notifications::render::email::CHART_CONTENT_ID.to_string(),
            )
            .body(png.to_vec(), "image/png".parse().expect("static mime type")),
        )
}

/// Discord webhook send with the chart PNG uploaded in the same request
/// (multipart: `payload_json` + one file part). The embed references the
/// image as `attachment://` ([`render::discord::CHART_ATTACHMENT_NAME`]), so
/// no URL fetch is involved anywhere — true zero-storage delivery. Same SSRF
/// guard discipline as `send_http_notification`.
pub(crate) async fn send_discord_with_attachment(
    endpoint: &Endpoint,
    msg: String,
    png: std::sync::Arc<Vec<u8>>,
) -> Result<String, anyhow::Error> {
    if let Err(e) = SsrfGuard::validate_destination_url_with_config_async(&endpoint.url).await {
        return Err(send::SendError::Blocked(format!(
            "Destination URL blocked by SSRF guard: {e}"
        ))
        .into());
    }
    let target = secret_headers::target(endpoint)?;
    let client = target.client(send::destination_client_builder(endpoint.skip_tls_verify))?;
    let url = target.url().clone();

    let form = reqwest::multipart::Form::new()
        .text("payload_json", msg.clone())
        .part(
            "files[0]",
            reqwest::multipart::Part::bytes(png.as_ref().clone())
                .file_name(crate::alerts::notifications::render::discord::CHART_ATTACHMENT_NAME)
                .mime_str("image/png")?,
        );

    let resp = client
        .post(url)
        .multipart(form)
        .send()
        .await
        .map_err(reqwest::Error::without_url)?;
    let resp_status = resp.status();
    let hide_body = config::utils::ssrf_guard::admitted_only_by_allowlist(&resp);
    let resp_body = resp.text().await.map_err(reqwest::Error::without_url)?;
    if !resp_status.is_success() {
        log::error!(
            "Alert discord notification failed with status: {resp_status}, body: {}, payload: {}",
            secret_headers::loggable(&resp_body),
            secret_headers::loggable(&msg)
        );
    }
    send_outcome(resp_status, &resp_body, hide_body)
}

/// What the caller of a send sees; a peer only the operator allowlist admits shows its status only.
fn send_outcome(
    status: reqwest::StatusCode,
    body: &str,
    hide_body: bool,
) -> Result<String, anyhow::Error> {
    match (status.is_success(), hide_body) {
        (true, false) => Ok(format!("sent status: {status}, body: {body}")),
        (true, true) => Ok(format!("sent status: {status}")),
        (false, hide) => Err(send::SendError::Rejected {
            status,
            body: (!hide).then(|| body.to_string()),
        }
        .into()),
    }
}

pub(crate) async fn send_sns_notification(
    alert_name: &str,
    aws_sns: &AwsSns,
    msg: String,
) -> Result<String, anyhow::Error> {
    let mut message_attributes = HashMap::new();
    message_attributes.insert(
        "AlertName".to_string(),
        aws_sdk_sns::types::MessageAttributeValue::builder()
            .data_type("String")
            .string_value(alert_name)
            .build()?,
    );

    let sns_client = config::get_sns_client().await;
    let ret = sns_client
        .publish()
        .topic_arn(&aws_sns.sns_topic_arn)
        .message(msg)
        .set_message_attributes(Some(message_attributes))
        .send()
        .await;
    match ret {
        Ok(resp) => Ok(format!(
            "sent SNS response message_id: {:?}, sequence_number: {:?}",
            resp.message_id(),
            resp.sequence_number()
        )),
        Err(e) => Err(anyhow::anyhow!("Error sending SNS notification: {e}")),
    }
}

fn process_row_template(
    org_name: &str,
    tpl: &str,
    alert: &Alert,
    row_type: RowTemplateType,
    rows: &[Map<String, Value>],
) -> Vec<Value> {
    let mut fields = std::collections::HashMap::<String, Vec<Value>>::new();
    let templates = (0..rows.len())
        .map(|index| {
            prepare_modifiers(
                tpl,
                |field| {
                    let placeholder = format!("{{{field}}}");
                    let values = fields.entry(field.to_string()).or_insert_with(|| {
                        process_row_templates_plain(
                            org_name,
                            &(0..rows.len())
                                .map(|_| PreparedTemplate::plain(placeholder.clone()))
                                .collect::<Vec<_>>(),
                            alert,
                            RowTemplateType::String,
                            rows,
                        )
                    });
                    let value = values[index].as_str()?;
                    (value != placeholder).then(|| value.to_string())
                },
                |field| {
                    rows[index].contains_key(field)
                        || alert
                            .context_attributes
                            .as_ref()
                            .is_some_and(|attrs| attrs.contains_key(field))
                },
                false,
            )
        })
        .collect::<Vec<_>>();
    process_row_templates_plain(org_name, &templates, alert, row_type, rows)
}

fn process_row_templates_plain(
    org_name: &str,
    templates: &[PreparedTemplate],
    alert: &Alert,
    row_type: RowTemplateType,
    rows: &[Map<String, Value>],
) -> Vec<Value> {
    let alert_type = if alert.is_real_time {
        "realtime"
    } else {
        "scheduled"
    };
    let alert_count = rows.len();
    let mut rows_tpl = Vec::with_capacity(rows.len());

    let is_json_template = row_type == RowTemplateType::Json;

    for (row, tpl) in rows.iter().zip(templates) {
        let spread_enabled = !row.contains_key("...row");
        if spread_enabled && tpl.template.trim() == "{...row}" {
            rows_tpl.push(if is_json_template {
                Value::Object(row.clone())
            } else {
                Value::String(serde_json::to_string(row).unwrap_or_default())
            });
            continue;
        }
        let mut resp = tpl.template.clone();
        // Protect source tokens so row values cannot introduce or alter a spread expansion.
        let spread_marker = (spread_enabled && resp.contains("{...row}")).then(|| {
            let marker = format!("\u{e000}{:032x}\u{e001}", rand::random::<u128>());
            resp = resp.replace("{...row}", &marker);
            marker
        });
        let mut alert_start_time = 0;
        let mut alert_end_time = 0;
        for (key, value) in row.iter() {
            let value = if value.is_string() {
                value.as_str().unwrap_or_default().to_string()
            } else if value.is_f64() {
                value.as_f64().unwrap_or_default().to_string()
            } else {
                value.to_string()
            };
            process_variable_replace(&mut resp, key, &VarValue::Str(&value), false);

            // calculate start and end time
            if key == TIMESTAMP_COL_NAME {
                let val = value.parse::<i64>().unwrap_or_default();
                if alert_start_time == 0 || val < alert_start_time {
                    alert_start_time = val;
                }
                if alert_end_time == 0 || val > alert_end_time {
                    alert_end_time = val;
                }
            }
            if key == "zo_sql_min_time" {
                let val = value.parse::<i64>().unwrap_or_default();
                if alert_start_time == 0 || val < alert_start_time {
                    alert_start_time = val;
                }
            }
            if key == "zo_sql_max_time" {
                let val = value.parse::<i64>().unwrap_or_default();
                if alert_end_time == 0 || val > alert_end_time {
                    alert_end_time = val;
                }
            }
        }
        let alert_start_time_str = format_alert_time(alert_start_time);
        let alert_end_time_str = format_alert_time(alert_end_time);

        let (stream_type_var, stream_name_var) =
            (alert.stream_type.as_str(), alert.stream_name.as_str());
        resp = resp
            .replace("{org_name}", org_name)
            .replace("{stream_type}", stream_type_var)
            .replace("{stream_name}", stream_name_var.as_ref())
            .replace("{alert_name}", &alert.name)
            .replace("{alert_type}", alert_type)
            .replace(
                "{alert_period}",
                &alert.trigger_condition.period.to_string(),
            )
            .replace(
                "{alert_operator}",
                &alert.trigger_condition.operator.to_string(),
            )
            .replace(
                "{alert_threshold}",
                &if alert.query_condition.promql_rule_mode {
                    String::new()
                } else {
                    alert.trigger_condition.threshold.to_string()
                },
            )
            .replace("{alert_count}", &alert_count.to_string())
            .replace(
                "{alert_warning_threshold}",
                &alert
                    .trigger_condition
                    .warning_threshold
                    .map(|w| w.to_string())
                    .unwrap_or_default(),
            )
            .replace("{alert_start_time}", &alert_start_time_str)
            .replace("{alert_end_time}", &alert_end_time_str)
            .replace(
                "{alert_start_time_millis}",
                &epoch_millis_or_na(alert_start_time),
            )
            .replace(
                "{alert_end_time_millis}",
                &epoch_millis_or_na(alert_end_time),
            );

        if let Some(contidion) = &alert.query_condition.promql_condition {
            resp = resp
                .replace("{alert_promql_operator}", &contidion.operator.to_string())
                .replace("{alert_promql_value}", &contidion.value.to_string());
        }

        if let Some(attrs) = &alert.context_attributes {
            for (key, value) in attrs.iter() {
                process_variable_replace(&mut resp, key, &VarValue::Str(value), false);
            }
        }

        resp = tpl.finish(resp);
        if let Some(marker) = spread_marker {
            resp = resp.replace(&marker, &serde_json::to_string(row).unwrap_or_default());
        }

        // If this is a JSON row template, try to parse it as JSON
        if is_json_template {
            match serde_json::from_str::<Value>(&resp) {
                Ok(json_value) => rows_tpl.push(json_value),
                Err(_) => {
                    // If parsing fails, treat it as string (fallback behavior)
                    rows_tpl.push(Value::String(resp));
                }
            }
        } else {
            // For string templates, wrap in Value::String
            rows_tpl.push(Value::String(resp));
        }
    }

    rows_tpl
}

struct ProcessTemplateOptions {
    pub rows_end_time: i64,
    pub start_time: Option<i64>,
    pub evaluation_timestamp: i64,
    /// Only read by the test-only [`process_dest_template`] wrapper; the live
    /// path derives `is_email` per destination at render time.
    #[cfg_attr(not(test), allow(dead_code))]
    pub is_email: bool,
    /// Severity classified by this evaluation, for `{alert_level}`.
    pub level: Option<config::meta::alerts::level::AlertLevel>,
    /// Exact evaluated observation (T-9); `{alert_count}` for count alerts.
    pub actual_value: Option<f64>,
    /// The firing episode this render belongs to. Both halves carry it: the
    /// resolve only matches a trigger PagerDuty saw the same key on.
    pub episode_id: Option<String>,
    /// True for the resolve half. Drives `{alert_status}` and PagerDuty's
    /// `event_action`.
    pub resolved: bool,
}

/// Numeric `alert_count` for workflow metadata; a workflow Branch compares it
/// numerically, so it must stay a JSON number and never a formatted string.
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
fn workflow_alert_count(alert: &Alert, rows_len: usize, actual_value: Option<f64>) -> Value {
    // Hybrid count evaluation samples only PAYLOAD_SAMPLE_ROWS rows, so
    // `rows_len` caps at 100 and any Branch above it is a dead path.
    // Aggregation/PromQL payloads are groups/series; their length stands.
    let is_count_family = alert.query_condition.aggregation.is_none()
        && alert.query_condition.promql_condition.is_none()
        && !alert.query_condition.promql_rule_mode;
    match actual_value {
        Some(v) if is_count_family && v.is_finite() && v.fract() == 0.0 && v >= 0.0 => {
            Value::from(v as u64)
        }
        Some(v) if is_count_family && v.is_finite() => Value::from(v),
        _ => Value::from(rows_len),
    }
}

/// Epoch milliseconds for a microsecond timestamp; "N/A" when unknown, like the formatted times.
fn epoch_millis_or_na(micros: i64) -> String {
    if micros > 0 {
        (micros / 1000).to_string()
    } else {
        String::from("N/A")
    }
}

/// Render an f64 that is usually an integral count without a trailing `.0`.
fn fmt_observed(v: f64) -> String {
    if v.is_finite() && v.fract() == 0.0 {
        format!("{}", v as i64)
    } else {
        v.to_string()
    }
}

/// Test-only wrapper preserving the pre-Task-9 call shape: build the context,
/// swap in `metadata`, apply the custom template. The live path calls
/// [`build_send_context`] + [`send_to_destination`] instead, which is the same
/// two steps with the context hoisted out of the destination loop.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
async fn process_dest_template(
    org_name: &str,
    tpl: &str,
    alert: &Alert,
    rows: &[Map<String, Value>],
    // The SLO's name, read from storage by `Alert::send_notification` for the
    // paths whose rows carry none (a manual trigger evaluates nothing, so
    // `rows` is empty). Taken as a parameter rather than read here so the read
    // happens once per notification instead of once per rendered template —
    // this function runs twice for every email destination — and so that this
    // function's own behaviour is observable without a database.
    rows_tpl_val: &[Value],
    options: ProcessTemplateOptions,
    metadata: &hashbrown::HashMap<String, String>,
    // Group labels for a per-group notification (M-4). `None` for every
    // ungrouped alert, which keeps their rendering byte-identical.
    group_labels: Option<&std::collections::BTreeMap<String, String>>,
) -> String {
    let is_email = options.is_email;
    let mut ctx =
        build_notification_context(org_name, alert, rows, rows_tpl_val, options, group_labels)
            .await;
    ctx.metadata = metadata
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    apply_custom_template(tpl, &ctx, is_email)
}

/// Build the [`NotificationContext`] for one notification.
///
/// Side-effecting: shortens the alert URL (a DB write) and may run
/// `build_sql`. Called **once per notification**, before the destination loop
/// (§5.1) — building it per destination would multiply both.
///
/// `metadata` is deliberately NOT a parameter: it is the only field that
/// differs per destination, and the caller swaps it in place on the returned
/// context (an O(1) `Vec` assignment) rather than rebuilding or cloning.
#[allow(clippy::too_many_arguments)]
async fn build_notification_context(
    org_name: &str,
    alert: &Alert,
    rows: &[Map<String, Value>],
    rows_tpl_val: &[Value],
    options: ProcessTemplateOptions,
    group_labels: Option<&std::collections::BTreeMap<String, String>>,
) -> NotificationContext {
    let cfg = get_config();
    let ProcessTemplateOptions {
        rows_end_time,
        start_time,
        evaluation_timestamp,
        is_email: _,
        level,
        actual_value,
        episode_id,
        resolved,
    } = options;
    // {alert_count}: for count-family alerts, the EXACT evaluated count —
    // hybrid evaluation (§4.4c) samples only PAYLOAD_SAMPLE_ROWS rows for the
    // payload, so `rows.len()` would render 48,213 real matches as "100".
    // Aggregation/PromQL payloads are groups/series; their length stands.
    let is_count_family = alert.query_condition.aggregation.is_none()
        && alert.query_condition.promql_condition.is_none()
        && !alert.query_condition.promql_rule_mode;
    let alert_count = match actual_value {
        Some(v) if is_count_family => fmt_observed(v),
        _ => rows.len().to_string(),
    };
    // T-5: family-aware threshold variables. `{alert_threshold}` keeps its
    // legacy meaning (the count threshold); `{alert_threshold_crit}` /
    // `{alert_threshold_warn}` resolve from the ACTIVE threshold family, so an
    // aggregation or PromQL notification reports the comparison it actually
    // made.
    let (family_crit, family_warn) = if let Some(agg) = alert.query_condition.aggregation.as_ref() {
        config::meta::alerts::aggregation_level::aggregation_thresholds(agg)
            .unwrap_or((alert.trigger_condition.threshold as f64, None))
    } else if let Some(pc) = alert.query_condition.promql_condition.as_ref() {
        (
            config::utils::json::get_float_value(&pc.value),
            alert.query_condition.promql_warning_value,
        )
    } else {
        (
            alert.trigger_condition.threshold as f64,
            alert.trigger_condition.warning_threshold.map(|w| w as f64),
        )
    };
    let family_operator = if let Some(agg) = alert.query_condition.aggregation.as_ref() {
        agg.having.operator.to_string()
    } else if let Some(pc) = alert.query_condition.promql_condition.as_ref() {
        pc.operator.to_string()
    } else {
        alert.trigger_condition.operator.to_string()
    };
    let mut vars = HashMap::with_capacity(rows.len());
    for row in rows.iter() {
        for (key, value) in row.iter() {
            let value = if value.is_string() {
                value.as_str().unwrap_or_default().to_string()
            } else if value.is_f64() {
                value.as_f64().unwrap_or_default().to_string()
            } else {
                value.to_string()
            };
            let entry = vars.entry(key.to_string()).or_insert_with(HashSet::new);
            entry.insert(value);
        }
    }

    // Use only the main alert time range if multi_time_range is enabled
    let use_given_time = alert
        .query_condition
        .multi_time_range
        .as_ref()
        .is_some_and(|tr| !tr.is_empty());
    // calculate start and end time
    let (alert_start_time, alert_end_time) = get_alert_start_end_time(
        &vars,
        alert.trigger_condition.period,
        rows_end_time,
        start_time,
        use_given_time,
    );

    let alert_start_time_str = format_alert_time(alert_start_time);
    let alert_end_time_str = format_alert_time(alert_end_time);
    let evaluation_timestamp_str = format_alert_time(evaluation_timestamp);

    let alert_type = if alert.is_real_time {
        "realtime"
    } else {
        "scheduled"
    };

    let mut alert_query = String::new();
    let function_content = if let Some(v) = &alert.query_condition.vrl_function {
        format!("&functionContent={}", v.replace('+', "%2B"))
    } else {
        "".to_owned()
    };
    let detail_url = alert_detail_url(&cfg, alert);
    // A composite has no stream or query, so its only page is its own.
    let qc = &alert.query_condition;
    let opens_itself = alert.stream_name.is_empty()
        && qc.query_type != QueryType::Slo
        && qc.sql.is_none()
        && qc.promql.is_none()
        && qc.conditions.is_none();
    let alert_url = if opens_itself {
        String::new()
    } else if alert.query_condition.query_type == QueryType::PromQL {
        if let Some(promql) = &alert.query_condition.promql {
            if alert.query_condition.promql_rule_mode {
                alert_query = promql.clone();
            } else {
                let condition = alert.query_condition.promql_condition.as_ref().unwrap();
                alert_query = format!(
                    "({}) {} {}",
                    promql,
                    match condition.operator {
                        Operator::EqualTo => "==".to_string(),
                        _ => condition.operator.to_string(),
                    },
                    to_float(&condition.value)
                );
            }
        }
        // http://localhost:5080/web/metrics?stream=zo_http_response_time_bucket&from=1705248000000000&to=1705334340000000&query=em9faHR0cF9yZXNwb25zZV90aW1lX2J1Y2tldHt9&org_identifier=default
        format!(
            "{}{}/web/metrics?stream_type={}&stream={}&stream_value={}&from={}&to={}&query={}&org_identifier={}{}&type={}&show_histogram=false",
            cfg.common.web_url,
            cfg.common.base_uri,
            alert.stream_type,
            alert.stream_name,
            alert.stream_name,
            alert_start_time,
            alert_end_time,
            base64::encode_url(&alert_query).replace('+', "%2B"),
            alert.org_id,
            function_content,
            SearchEventType::Alerts
        )
    } else if alert.query_condition.query_type == QueryType::Slo {
        // An SLO alert runs no query and has no stream, so a logs deep-link
        // would point at nothing. The useful destination for whoever is
        // reading the page at 3am is the SLO itself.
        match alert.query_condition.slo_condition.as_ref() {
            Some(cond) => format!(
                "{}{}/web/slos/{}?org_identifier={}",
                cfg.common.web_url, cfg.common.base_uri, cond.slo_id, alert.org_id
            ),
            // Cannot happen once validation is wired (Gap 3), and a missing
            // link must not cost a notification either way.
            None => String::new(),
        }
    } else if alert.stream_type == StreamType::Traces {
        traces_alert_url(&cfg, alert, alert_start_time, alert_end_time)
    } else {
        match alert.query_condition.query_type {
            QueryType::SQL => {
                if let Some(sql) = &alert.query_condition.sql {
                    alert_query = sql.clone();
                }
            }
            QueryType::Custom => {
                if let Some(conditions) = &alert.query_condition.conditions
                    && let Ok(v) = build_sql(
                        &alert.org_id,
                        &alert.stream_name,
                        alert.stream_type,
                        &alert.query_condition,
                        conditions,
                    )
                    .await
                {
                    alert_query = v;
                }
            }
            // NOT `unreachable!()`. It used to be, and adding the fourth
            // query type made it reachable — every SLO alert evaluation
            // panicked the scheduler worker. A query type this builder does
            // not know how to deep-link into is a missing link, never a
            // crash on the notification path.
            _ => {}
        };
        // http://localhost:5080/web/logs?stream_type=logs&stream=test&from=1708416534519324&to=1708416597898186&sql_mode=true&query=U0VMRUNUICogRlJPTSAidGVzdCIgd2hlcmUgbGV2ZWwgPSAnaW5mbyc=&org_identifier=default
        format!(
            "{}{}/web/logs?stream_type={}&stream={}&stream_value={}&from={}&to={}&sql_mode=true&query={}&org_identifier={}{}&type={}&show_histogram=false",
            cfg.common.web_url,
            cfg.common.base_uri,
            alert.stream_type,
            alert.stream_name,
            alert.stream_name,
            alert_start_time,
            alert_end_time,
            base64::encode_url(&alert_query),
            alert.org_id,
            function_content,
            SearchEventType::Alerts
        )
    };

    let (alert_url, alert_url_label, alert_detail_url, alert_detail_label) = if opens_itself {
        (detail_url, "Open alert", String::new(), "")
    } else {
        let alert_url = match short_url::shorten(&alert.org_id, &alert_url).await {
            Ok(short_url) => short_url,
            Err(e) => {
                log::error!("Error shortening alert url: {e}");
                alert_url
            }
        };
        let detail_label = if detail_url.is_empty() {
            ""
        } else {
            "Open alert"
        };
        (alert_url, data_link_label(alert), detail_url, detail_label)
    };

    NotificationContext {
        org_name: org_name.to_string(),
        stream_type: alert.stream_type.as_str().to_string(),
        stream_name: alert.stream_name.clone(),
        alert_name: alert.name.clone(),
        alert_id: alert.id.map(|id| id.to_string()).unwrap_or_default(),
        incident_id: String::new(),
        alert_type: alert_type.to_string(),
        alert_period: alert.trigger_condition.period.to_string(),
        alert_operator: alert.trigger_condition.operator.to_string(),
        alert_threshold: if alert.query_condition.promql_rule_mode {
            String::new()
        } else {
            alert.trigger_condition.threshold.to_string()
        },
        alert_count,
        alert_agg_value: if alert.query_condition.promql_rule_mode {
            rows.first()
                .and_then(|r| r.get("value"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string()
        } else {
            format_agg_value(actual_value)
        },
        alert_level: level.map(|l| l.to_string()).unwrap_or_default(),
        alert_status: if resolved {
            crate::alerts::notifications::STATUS_RESOLVED
        } else {
            crate::alerts::notifications::STATUS_FIRING
        }
        .to_string(),
        event: if resolved {
            config::meta::alerts::notification_kind::NotificationEvent::Resolved
        } else {
            config::meta::alerts::notification_kind::NotificationEvent::Firing
        },
        episode_id,
        recovery_reason: String::new(),
        alert_priority: alert.priority.map(|p| p.to_string()).unwrap_or_default(),
        alert_tags: alert.tags.join(","),
        alert_threshold_crit: if alert.query_condition.promql_rule_mode {
            String::new()
        } else {
            fmt_observed(family_crit)
        },
        alert_threshold_warn: family_warn.map(fmt_observed).unwrap_or_default(),
        alert_threshold_operator: family_operator,
        alert_start_time: alert_start_time_str,
        alert_end_time: alert_end_time_str,
        alert_start_time_millis: epoch_millis_or_na(alert_start_time),
        alert_end_time_millis: epoch_millis_or_na(alert_end_time),
        alert_url,
        alert_url_label: alert_url_label.to_string(),
        alert_detail_url,
        alert_detail_label: alert_detail_label.to_string(),
        alert_trigger_time: evaluation_timestamp,
        alert_trigger_time_str: evaluation_timestamp_str,
        alert_description: alert.description.clone(),
        promql_operator: alert
            .query_condition
            .promql_condition
            .as_ref()
            .map(|c| c.operator.to_string()),
        promql_value: alert
            .query_condition
            .promql_condition
            .as_ref()
            .map(|c| c.value.to_string()),
        rows: rows.to_vec(),
        rows_tpl_val: rows_tpl_val.to_vec(),
        row_columns: build_row_columns(rows),
        context_attributes: alert
            .context_attributes
            .as_ref()
            .map(|attrs| {
                attrs
                    .iter()
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default(),
        // Swapped in per destination by the caller — see the doc comment.
        metadata: Vec::new(),
        group_labels: group_labels.cloned(),
        level,
        chart_url: None,
        chart_png: None,
        cluster_name: config::get_cluster_name(),
        ..Default::default()
    }
}

fn alert_detail_url(cfg: &config::Config, alert: &Alert) -> String {
    crate::alerts::notifications::context::alert_detail_url(
        &cfg.common.web_url,
        &cfg.common.base_uri,
        &alert.org_id,
        &alert.id.map(|id| id.to_string()).unwrap_or_default(),
    )
}

/// The data button label, from the same branches that pick `alert_url`.
fn data_link_label(alert: &Alert) -> &'static str {
    match alert.query_condition.query_type {
        QueryType::Slo => "Open SLO",
        QueryType::PromQL => "View metrics",
        _ if alert.stream_type == StreamType::Traces => "View traces",
        _ if alert.stream_type == StreamType::Metrics => "View metrics",
        _ => "View logs",
    }
}

fn traces_alert_url(cfg: &config::Config, alert: &Alert, start_time: i64, end_time: i64) -> String {
    let mut url = format!(
        "{}{}/web/traces?stream={}&from={}&to={}&org_identifier={}&tab=spans",
        cfg.common.web_url,
        cfg.common.base_uri,
        alert.stream_name,
        start_time,
        end_time,
        alert.org_id
    );
    // The traces page takes a filter expression in `query`, not SQL, so only the WHERE is carried.
    if alert.query_condition.query_type == QueryType::SQL
        && let Some(sql) = &alert.query_condition.sql
    {
        let where_clause = config::meta::sql::extract_where(sql).where_clause;
        if !where_clause.is_empty() {
            url.push_str("&query=");
            url.push_str(&base64::encode_url(&where_clause));
        }
    }
    url
}
pub fn get_row_column_map(rows: &[Map<String, Value>]) -> HashMap<String, HashSet<String>> {
    let mut vars = HashMap::with_capacity(rows.len());
    for row in rows.iter() {
        for (key, value) in row.iter() {
            let value = if value.is_string() {
                value.as_str().unwrap_or_default().to_string()
            } else if value.is_f64() {
                value.as_f64().unwrap_or_default().to_string()
            } else {
                value.to_string()
            };
            let entry = vars.entry(key.to_string()).or_insert_with(HashSet::new);
            entry.insert(value);
        }
    }
    vars
}

pub fn get_alert_start_end_time(
    vars: &HashMap<String, HashSet<String>>,
    period: i64,
    rows_end_time: i64,
    start_time: Option<i64>,
    use_given_time: bool,
) -> (i64, i64) {
    if use_given_time {
        let start_time = match start_time {
            Some(start_time) => start_time,
            None => {
                rows_end_time
                    - Duration::try_minutes(period)
                        .unwrap()
                        .num_microseconds()
                        .unwrap()
            }
        };
        return (start_time, rows_end_time);
    }

    // calculate start and end time
    let mut alert_start_time = 0;
    let mut alert_end_time = 0;
    if let Some(values) = vars.get(TIMESTAMP_COL_NAME) {
        for val in values {
            let val = val.parse::<i64>().unwrap_or_default();
            if alert_start_time == 0 || val < alert_start_time {
                alert_start_time = val;
            }
            if alert_end_time == 0 || val > alert_end_time {
                alert_end_time = val;
            }
        }
    }
    if let Some(values) = vars.get("zo_sql_min_time") {
        for val in values {
            let val = val.parse::<i64>().unwrap_or_default();
            if alert_start_time == 0 || val < alert_start_time {
                alert_start_time = val;
            }
        }
    }
    if let Some(values) = vars.get("zo_sql_max_time") {
        for val in values {
            let val = val.parse::<i64>().unwrap_or_default();
            if alert_end_time == 0 || val > alert_end_time {
                alert_end_time = val;
            }
        }
    }

    // Hack time range for alert url
    alert_end_time = if alert_end_time == 0 {
        rows_end_time
    } else {
        // the frontend will drop the second, so we add 1 minute to the end time
        alert_end_time
            + Duration::try_minutes(1)
                .unwrap()
                .num_microseconds()
                .unwrap()
    };
    if alert_start_time == 0 {
        alert_start_time = match start_time {
            Some(start_time) => start_time,
            None => {
                alert_end_time
                    - Duration::try_minutes(period)
                        .unwrap()
                        .num_microseconds()
                        .unwrap()
            }
        };
    }
    if alert_end_time - alert_start_time
        < Duration::try_minutes(1)
            .unwrap()
            .num_microseconds()
            .unwrap()
    {
        alert_start_time = match start_time {
            Some(start_time) => start_time,
            None => {
                alert_end_time
                    - Duration::try_minutes(period)
                        .unwrap()
                        .num_microseconds()
                        .unwrap()
            }
        };
    }
    (alert_start_time, alert_end_time)
}

pub fn format_alert_time(micros: i64) -> String {
    if micros > 0 {
        Local
            .timestamp_nanos(micros * 1000)
            .format("%Y-%m-%dT%H:%M:%S")
            .to_string()
    } else {
        String::from("N/A")
    }
}
fn format_agg_value(actual_value: Option<f64>) -> String {
    actual_value.map(|v| v.to_string()).unwrap_or_default()
}

pub(super) fn to_float(val: &Value) -> f64 {
    if val.is_number() {
        val.as_f64().unwrap_or_default()
    } else {
        val.as_str().unwrap_or_default().parse().unwrap_or_default()
    }
}

/// Alert folders the user may list, whatever `list_only_permitted` says; `None` is every folder.
#[cfg(feature = "enterprise")]
pub async fn listable_alert_folders(
    org_id: &str,
    user_id: &str,
) -> Result<Option<Vec<String>>, AlertError> {
    let folder_type = o2_openfga::meta::mapping::OFGA_MODELS
        .get("alert_folders")
        .map_or("afolder", |model| model.key);
    db::authz::listable_folders(org_id, user_id, folder_type)
        .await
        .map_err(permitted_alerts_error)
}

#[cfg(not(feature = "enterprise"))]
pub async fn permitted_alerts(
    _org_id: &str,
    _user_id: Option<&str>,
    _folder_id: Option<&str>,
) -> Result<Option<Vec<String>>, AlertError> {
    Ok(None)
}

#[cfg(feature = "enterprise")]
pub async fn permitted_alerts(
    org_id: &str,
    user_id: Option<&str>,
    folder_id: Option<&str>,
) -> Result<Option<Vec<String>>, AlertError> {
    let Some(user_id) = user_id else {
        return Err(AlertError::PermittedAlertsMissingUser);
    };

    // If the list_only_permitted is true, then we will only return the alerts that the user has
    // `GET` permission on.
    if !get_openfga_config().list_only_permitted {
        return Ok(None);
    }

    // This function assumes the user already has `LIST` permission on the folder.
    // Otherwise, the user will not be able to see the folder in the first place.

    // So, we check for the `GET` permission on the folder.
    // If the user has `GET` permission on the folder, then they will be able to see the folder and
    // all its contents. This includes the dashboards inside the folder.

    use db::user::get as get_user;
    use o2_openfga::meta::mapping::OFGA_MODELS;

    use crate::auth::AuthExtractor;

    if let Some(folder_id) = folder_id {
        let user_role = match get_user(Some(org_id), user_id).await {
            Ok(Some(user)) => user.role,
            _ => return Err(AlertError::UserNotFound),
        };
        let permitted = crate::authz::try_check_permissions(
            user_id,
            AuthExtractor {
                org_id: org_id.to_string(),
                o2_type: format!(
                    "{}:{folder_id}",
                    OFGA_MODELS.get("alert_folders").unwrap().key,
                ),
                method: "GET".to_string(),
                bypass_check: false,
                parent_id: "".to_string(),
                use_all_org: false,
                use_self_context: false,
                use_self_parent: true,
                auth: "".to_string(), // We don't need to pass the auth token here.
                feature: None,
            },
            user_role,
            false,
        )
        .await
        .map_err(AlertError::AuthzUnavailable)?;
        if permitted {
            // The user has `GET` permission on the folder.
            // So, they will be able to see all the dashboards inside the folder.
            return Ok(None);
        }
    }

    // We also check for the `GET_INDIVIDUAL_FROM_ROLE` permission on the dashboards.
    // If the user has `GET_INDIVIDUAL_FROM_ROLE` permission on a dashboard, then they will be able
    // to see the dashboard. This is used to check if the user has permission to see a specific
    // dashboard.

    let mut permitted_objects = crate::authz::list_objects_for_user(
        org_id,
        user_id,
        "GET_INDIVIDUAL_FROM_ROLE",
        OFGA_MODELS.get("alerts").unwrap().key,
    )
    .await
    .map_err(permitted_alerts_error)?;

    // GET_INDIVIDUAL_FROM_ROLE ignores parents, so a read across folders must add folder grants.
    if folder_id.is_none()
        && let Some(objects) = permitted_objects.as_mut()
    {
        let folder_objects = |permission| {
            crate::authz::list_objects_for_user(
                org_id,
                user_id,
                permission,
                OFGA_MODELS.get("alert_folders").unwrap().key,
            )
        };
        let readable = folder_objects("GET")
            .await
            .map_err(permitted_alerts_error)?
            .unwrap_or_default();
        let listable = folder_objects("LIST")
            .await
            .map_err(permitted_alerts_error)?
            .unwrap_or_default();
        objects.extend(readable_folder_grants(org_id, readable, &listable));
    }

    Ok(permitted_objects)
}

/// A ListObjects error: an OpenFGA outage stays apart from a refusal.
#[cfg(feature = "enterprise")]
fn permitted_alerts_error(err: anyhow::Error) -> AlertError {
    match crate::authz::unavailable::list_unavailable(&err) {
        Some(outage) => AlertError::AuthzUnavailable(outage),
        None => AlertError::PermittedAlertsValidator(err.to_string()),
    }
}

#[cfg(test)]
mod threshold_validation_tests {
    //! Write-time validation of the warning/critical pair (alerts_2.md T-6).
    //! The pure matrix lives in `config::meta::alerts::level`; these cover the
    //! wiring — that the save path actually rejects, and maps to HTTP 400.

    use config::meta::alerts::{
        Operator,
        level::{ThresholdError, validate_thresholds},
    };

    use super::AlertError;

    /// The error must survive the wrap into `AlertError` with its cause intact,
    /// so the API can tell the user *why* the pair was rejected.
    #[test]
    fn test_invalid_pair_wraps_into_alert_error() {
        let err = validate_thresholds(Operator::GreaterThan, 50, Some(100)).unwrap_err();
        let wrapped = AlertError::InvalidWarningThreshold(err);
        let msg = wrapped.to_string();
        assert!(
            msg.contains("less severe"),
            "the reason must reach the user, got: {msg}"
        );
    }

    #[test]
    fn test_unorderable_operator_reason_reaches_the_user() {
        let err = validate_thresholds(Operator::EqualTo, 100, Some(50)).unwrap_err();
        assert_eq!(err, ThresholdError::OperatorNotOrderable(Operator::EqualTo));
        let msg = AlertError::InvalidWarningThreshold(err).to_string();
        assert!(msg.contains("no severity ordering"), "got: {msg}");
    }

    // ── Feature 2: tag validation reaches the API as a 400 (PT-7) ──────────

    /// The offending tag must survive the wrap into `AlertError`, so the user
    /// is told exactly which tag to fix rather than "invalid tags".
    #[test]
    fn test_invalid_tag_error_names_the_offending_tag() {
        use config::meta::alerts::tags::{TagError, normalize_tags};

        let err = normalize_tags(&["1bad".to_string()]).unwrap_err();
        assert_eq!(err, TagError::MustStartWithLetter("1bad".to_string()));

        let wrapped = AlertError::InvalidTag(err).to_string();
        assert!(
            wrapped.contains("1bad"),
            "the offending tag must reach the user, got: {wrapped}"
        );
    }

    /// Normalization is applied at save, not merely checked: the REPAIRED
    /// form is what gets stored, so a later filter compares like with like.
    #[test]
    fn test_save_stores_the_normalized_form_not_the_raw_input() {
        use config::meta::alerts::tags::normalize_tags;

        let stored = normalize_tags(&[
            "  Prod  ".to_string(),
            "SERVICE:Checkout".to_string(),
            "prod".to_string(),
            "".to_string(),
        ])
        .unwrap();
        assert_eq!(stored, vec!["prod", "service:checkout"]);
    }

    /// D13: on aggregation/PromQL alerts the count threshold is COVERAGE, not
    /// severity — a warning attached to it must be rejected with a message
    /// that points at the family's own warning field.
    #[test]
    fn test_coverage_gate_warning_error_names_the_right_field() {
        let msg = AlertError::WarningOnCoverageGate {
            family: "aggregation",
            field: "aggregation.warning_value",
        }
        .to_string();
        assert!(msg.contains("coverage"), "got: {msg}");
        assert!(msg.contains("aggregation.warning_value"), "got: {msg}");

        let msg = AlertError::WarningOnCoverageGate {
            family: "PromQL",
            field: "promql_warning_value",
        }
        .to_string();
        assert!(msg.contains("promql_warning_value"), "got: {msg}");
    }

    // ── Per-group alerting rules as `prepare_alert` applies them ───────────
    // (M-9/M-10, §5.5 MN-11.)
    //
    // SCOPE, stated plainly so these are not mistaken for boundary tests:
    // they call `validate_multi_alert_config` — the function `prepare_alert`
    // delegates to — with realistic whole-`Alert` inputs. They pin the RULES
    // and the HTTP mapping. They do NOT pin the WIRING: deleting
    // `validate_multi_alert_config(alert)?` from `prepare_alert` would leave
    // every one of them green.
    //
    // Closing that needs `prepare_alert` itself, which reaches for folders,
    // `get_by_id_db` and `infra::schema::get` — all through the global ORM
    // clients rather than an injectable connection. The infra SQLite
    // harness cannot reach it without first making that global overridable in
    // tests; until then the wiring is verified by review, not by test.

    use config::{meta::alerts::alert::Alert, utils::json::json};

    /// The **production** function `prepare_alert` delegates to — not a copy.
    /// Changing the rule therefore changes what these tests exercise. It does
    /// not, and cannot, prove `prepare_alert` still calls it.
    use super::validate_multi_alert_config as validate_rules;

    fn multi_alert_fixture() -> Alert {
        let mut alert = Alert::default();
        alert.trigger_condition.operator = config::meta::alerts::Operator::GreaterThanEquals;
        alert.trigger_condition.threshold = 1;
        alert.query_condition.aggregation = Some(config::meta::alerts::Aggregation {
            group_by: Some(vec!["host".to_string()]),
            function: config::meta::alerts::AggFunction::Avg,
            having: config::meta::alerts::Condition {
                column: "value".into(),
                operator: config::meta::alerts::Operator::GreaterThan,
                value: json!(90),
                ignore_case: false,
                case_insensitive: None,
            },
            warning_value: None,
            multi_alert: true,
        });
        alert
    }

    /// A PromQL per-series alert. No `aggregation` at all — the grouping lives
    /// in the expression, which is the whole reason this family needed its own
    /// opt-in field.
    fn promql_multi_alert_fixture() -> Alert {
        let mut alert = Alert::default();
        alert.query_condition.query_type = config::meta::alerts::QueryType::PromQL;
        alert.query_condition.promql = Some("sum by (pod) (rate(errors[5m]))".to_string());
        alert.query_condition.promql_condition = Some(config::meta::alerts::Condition {
            column: "value".into(),
            operator: config::meta::alerts::Operator::GreaterThan,
            value: json!(10),
            ignore_case: false,
            case_insensitive: None,
        });
        alert.query_condition.promql_multi_alert = true;
        alert.trigger_condition.operator = config::meta::alerts::Operator::GreaterThanEquals;
        alert.trigger_condition.threshold = 1;
        alert
    }

    #[test]
    fn test_a_valid_promql_multi_alert_passes_the_rules() {
        assert!(validate_rules(&promql_multi_alert_fixture()).is_ok());
    }

    /// The bug this whole family risked: `validate_multi_alert` used to return
    /// `Ok` the moment `aggregation` was `None`, so a PromQL alert could not be
    /// rejected for anything at all.
    #[test]
    fn test_promql_multi_alert_is_no_longer_waved_through_for_lacking_an_aggregation() {
        let mut alert = promql_multi_alert_fixture();
        alert.creates_incident = true;
        assert!(alert.query_condition.aggregation.is_none());
        let err = validate_rules(&alert).unwrap_err();
        assert!(
            format!("{err}").contains("incident"),
            "expected the MN-11 rejection, got: {err}"
        );
    }

    #[test]
    fn test_promql_multi_alert_rejects_an_unorderable_operator() {
        let mut alert = promql_multi_alert_fixture();
        alert
            .query_condition
            .promql_condition
            .as_mut()
            .unwrap()
            .operator = config::meta::alerts::Operator::EqualTo;
        assert!(validate_rules(&alert).is_err());
    }

    #[test]
    fn test_promql_multi_alert_rejects_a_series_count_threshold() {
        let mut alert = promql_multi_alert_fixture();
        alert.trigger_condition.threshold = 3;
        assert!(validate_rules(&alert).is_err());
    }

    /// Without a condition there is no threshold to classify a series against.
    #[test]
    fn test_promql_multi_alert_rejects_a_missing_condition() {
        let mut alert = promql_multi_alert_fixture();
        alert.query_condition.promql_condition = None;
        assert!(validate_rules(&alert).is_err());
    }

    /// The opt-in is the ONLY thing that turns per-series evaluation on — a
    /// PromQL alert that simply returns many series keeps collapsing (M-9).
    #[test]
    fn test_a_promql_alert_that_did_not_opt_in_is_unaffected_by_the_rules() {
        let mut alert = promql_multi_alert_fixture();
        alert.query_condition.promql_multi_alert = false;
        alert.creates_incident = true;
        alert.trigger_condition.threshold = 42;
        assert!(validate_rules(&alert).is_ok());
    }

    #[test]
    fn test_a_valid_multi_alert_passes_the_rules() {
        assert!(validate_rules(&multi_alert_fixture()).is_ok());
    }

    #[test]
    fn test_the_rules_reject_multi_alert_with_incidents() {
        // MN-11. Without this wiring the pure rule exists but every API
        // client can still create the unsupported combination.
        let mut alert = multi_alert_fixture();
        alert.creates_incident = true;

        let err = validate_rules(&alert).expect_err("must be rejected");
        assert!(matches!(err, AlertError::InvalidMultiAlert(_)));
        assert!(
            err.to_string().contains("creates_incident"),
            "the message must name the field: {err}"
        );
    }

    #[test]
    fn test_the_rules_reject_multi_alert_with_a_group_count_threshold() {
        // M-10: "at least 3 groups" and "any breaching group" are different
        // alerts; accepting both would leave the 3 doing nothing.
        let mut alert = multi_alert_fixture();
        alert.trigger_condition.threshold = 3;

        assert!(matches!(
            validate_rules(&alert),
            Err(AlertError::InvalidMultiAlert(_))
        ));
    }

    #[test]
    fn test_the_rules_reject_removing_the_last_group_by_from_a_multi_alert() {
        // The UPDATE path specifically: `prepare_alert` runs on both, so an
        // edit that empties group_by while the flag stays on is rejected.
        let mut alert = multi_alert_fixture();
        alert.query_condition.aggregation.as_mut().unwrap().group_by = Some(vec![]);

        assert!(matches!(
            validate_rules(&alert),
            Err(AlertError::InvalidMultiAlert(_))
        ));
    }

    #[test]
    fn test_the_rules_leave_ordinary_incident_alerts_alone() {
        // The guard is multi-only. An incident-creating alert with a group
        // count threshold and no opt-in stays perfectly valid.
        let mut alert = multi_alert_fixture();
        alert.creates_incident = true;
        alert.trigger_condition.threshold = 3;
        alert
            .query_condition
            .aggregation
            .as_mut()
            .unwrap()
            .multi_alert = false;

        assert!(validate_rules(&alert).is_ok());
    }

    #[test]
    fn test_multi_alert_with_a_stored_grouping_object_loads_and_validates() {
        let mut stored = serde_json::to_value(multi_alert_fixture()).unwrap();
        stored["deduplication"] = json!({
            "enabled": true,
            "grouping": {"enabled": true, "max_group_size": 10, "group_wait_seconds": 30}
        });
        let alert: Alert = serde_json::from_value(stored).expect("legacy grouping must still load");
        assert!(validate_rules(&alert).is_ok());
    }

    #[test]
    fn test_multi_alert_rejection_is_a_bad_request() {
        // Misconfiguration is user input, not a server fault — the same 400
        // the other threshold validations produce.
        for variant in [
            config::meta::alerts::grouping::MultiAlertError::IncidentsUnsupported,
            config::meta::alerts::grouping::MultiAlertError::NotGrouped,
            config::meta::alerts::grouping::MultiAlertError::CountGateNotAnyGroup,
            config::meta::alerts::grouping::MultiAlertError::MultiTimeRangeUnsupported,
        ] {
            let resp: axum::response::Response = AlertError::InvalidMultiAlert(variant).into();
            assert_eq!(
                resp.status(),
                axum::http::StatusCode::BAD_REQUEST,
                "{variant:?} must be a 400, not a server error"
            );
        }
    }

    /// D12: realtime alerts are out of scope for levels entirely.
    #[test]
    fn test_realtime_rejection_has_its_own_error() {
        let msg = AlertError::WarningThresholdOnRealtimeAlert.to_string();
        assert!(
            msg.contains("real-time"),
            "realtime rejection must be distinguishable from a bad pair, got: {msg}"
        );
    }

    /// G5: an alert that configures no warning threshold must never be
    /// rejected, whatever its operator — including the unorderable ones.
    #[test]
    fn test_single_level_alerts_are_never_rejected() {
        for op in [
            Operator::EqualTo,
            Operator::NotEqualTo,
            Operator::GreaterThan,
            Operator::GreaterThanEquals,
            Operator::LessThan,
            Operator::LessThanEquals,
            Operator::Contains,
            Operator::NotContains,
        ] {
            assert!(
                validate_thresholds(op, 100, None).is_ok(),
                "operator {op:?} must stay valid with no warning threshold"
            );
        }
    }
}

#[cfg(test)]
mod group_by_validation_tests {
    use std::sync::Arc;

    use arrow_schema::{DataType, Field, Schema};
    use config::{
        meta::alerts::{AggFunction, Aggregation, Condition, Operator, QueryType, alert::Alert},
        utils::json::json,
    };
    use datafusion::{
        common::{DFSchema, unqualified_field_not_found},
        datasource::MemTable,
        error::DataFusionError,
        prelude::SessionContext,
    };

    use super::{AlertError, multi_alert_plan_error, validate_custom_group_by};

    fn schema() -> Schema {
        Schema::new(vec![
            Field::new("host", DataType::Utf8, false),
            Field::new("latency", DataType::Int64, false),
        ])
    }

    fn custom_alert(group_by: &[&str]) -> Alert {
        let mut alert = Alert::default();
        alert.query_condition.query_type = QueryType::Custom;
        alert.query_condition.aggregation = Some(Aggregation {
            group_by: Some(group_by.iter().map(|s| s.to_string()).collect()),
            function: AggFunction::Avg,
            having: Condition {
                column: "latency".into(),
                operator: Operator::GreaterThan,
                value: json!(100),
                ignore_case: false,
                case_insensitive: None,
            },
            warning_value: None,
            multi_alert: false,
        });
        alert
    }

    #[test]
    fn test_group_by_columns_in_the_schema_pass() {
        assert!(validate_custom_group_by("svc", &schema(), &custom_alert(&["host"])).is_ok());
        assert!(validate_custom_group_by("svc", &schema(), &custom_alert(&[])).is_ok());
        assert!(validate_custom_group_by("svc", &schema(), &Alert::default()).is_ok());
    }

    #[test]
    fn test_group_by_column_outside_the_schema_is_rejected_and_named() {
        let alert = custom_alert(&["host", "host, (SELECT 1)"]);
        let err = validate_custom_group_by("svc", &schema(), &alert).unwrap_err();
        assert!(matches!(
            &err,
            AlertError::GroupByColumnNotFound { column, stream_name }
                if column == "host, (SELECT 1)" && stream_name == "svc"
        ));
        assert_eq!(
            err.to_string(),
            "Group by column host, (SELECT 1) not found on stream svc"
        );
        let response = axum::response::Response::from(err);
        assert_eq!(response.status(), axum::http::StatusCode::BAD_REQUEST);
    }

    #[test]
    fn test_sql_alerts_derive_group_by_elsewhere_and_are_not_checked_here() {
        let mut alert = custom_alert(&["nonexistent"]);
        alert.query_condition.query_type = QueryType::SQL;
        assert!(validate_custom_group_by("svc", &schema(), &alert).is_ok());
    }

    fn assert_names_missing_field(err: AlertError) {
        assert!(matches!(
            &err,
            AlertError::FieldNotFound { field, stream_name }
                if field == "feature_name" && stream_name == "svc"
        ));
        assert_eq!(
            err.to_string(),
            "Stream svc has no field feature_name yet. Alerts can only use fields that exist in the stream."
        );
        let response = axum::response::Response::from(err);
        assert_eq!(response.status(), axum::http::StatusCode::BAD_REQUEST);
    }

    #[test]
    fn test_a_missing_field_is_named_not_quoted_from_the_planner() {
        let err = unqualified_field_not_found("feature_name", &DFSchema::empty());
        assert_names_missing_field(multi_alert_plan_error("svc", err.into()));
        // Wrapped by the planner, the field is still found.
        let err = unqualified_field_not_found("feature_name", &DFSchema::empty()).context("plan");
        assert_names_missing_field(multi_alert_plan_error("svc", err.into()));
    }

    #[tokio::test]
    async fn test_a_query_planned_on_a_missing_column_names_the_field() {
        let ctx = SessionContext::new();
        let table = MemTable::try_new(Arc::new(schema()), vec![vec![]]).unwrap();
        ctx.register_table("svc", Arc::new(table)).unwrap();
        let err = ctx
            .state()
            .create_logical_plan(
                "SELECT feature_name, SUM(latency) AS spent FROM \"svc\" \
                 WHERE feature_name = 'x' GROUP BY feature_name",
            )
            .await
            .unwrap_err();
        assert_names_missing_field(multi_alert_plan_error("svc", err.into()));
    }

    #[test]
    fn test_other_planner_errors_stay_grouping_errors() {
        let err = DataFusionError::Plan("bad".into());
        assert!(matches!(
            multi_alert_plan_error("svc", err.into()),
            AlertError::MultiAlertGroupingError(msg) if msg.contains("bad")
        ));
    }
}

#[cfg(test)]
mod send_path_tests {
    use config::meta::destinations::{Endpoint, HTTPType, Template, TemplateKind};

    #[cfg(feature = "enterprise")]
    use super::is_license_denial;
    use super::{
        Alert, AlertError, AlertExt, NotificationOutcome, WORKFLOWS_UNLICENSED_REASON,
        all_workflows_failed, all_workflows_failed_error, choose_template, has_delivery_target,
        send_attempted, send_discord_with_attachment, send_error_message, send_failure_message,
        send_http_notification, workflows_denial_as_warning,
    };
    #[cfg(feature = "enterprise")]
    use super::{incident_path_notified, incident_path_paged};
    use crate::{
        alerts::notifications::platform::{Platform, send_resolve},
        ssrf_test_support::{
            echo_server, hanging_server, isolated, secret_server, truncated_server,
        },
    };

    static LOG_LINES: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
    static CAPTURE_LOGGER: CaptureLogger = CaptureLogger;

    struct CaptureLogger;

    impl log::Log for CaptureLogger {
        fn enabled(&self, _: &log::Metadata) -> bool {
            true
        }

        fn log(&self, record: &log::Record) {
            LOG_LINES.lock().unwrap().push(record.args().to_string());
        }

        fn flush(&self) {}
    }

    #[test]
    fn all_failed_workflows_report_the_license_only_when_it_refused_them() {
        let denied = all_workflows_failed_error(2, 2, "ignored".to_string());
        assert!(matches!(&denied, AlertError::FeatureNotLicensed(f) if f == "workflows"));
        assert_eq!(denied.to_string(), WORKFLOWS_UNLICENSED_REASON);

        let failed = all_workflows_failed_error(0, 2, "timed out".to_string());
        assert!(matches!(failed, AlertError::SendNotificationError { .. }));
    }

    #[test]
    fn a_real_workflow_failure_beside_a_denial_is_kept_and_stays_retryable() {
        let mixed = all_workflows_failed_error(1, 2, "workflow a timed out".to_string());
        assert!(
            matches!(&mixed, AlertError::SendNotificationError { error_message } if error_message == "workflow a timed out")
        );
    }

    #[test]
    fn a_send_error_message_never_leads_with_a_separator() {
        let denial = format!(" {WORKFLOWS_UNLICENSED_REASON}");
        assert_eq!(send_error_message("", &denial), WORKFLOWS_UNLICENSED_REASON);
        assert_eq!(
            send_error_message(" Error a;", &denial),
            format!("Error a; {WORKFLOWS_UNLICENSED_REASON}")
        );
        assert_eq!(send_error_message("", ""), "");
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn the_workflow_gate_error_is_classified_as_a_license_denial() {
        let denied = crate::workflows::require_workflows_license(false).unwrap_err();
        assert!(is_license_denial(&denied));
        assert!(!is_license_denial(&anyhow::anyhow!("workflow timed out")));
    }

    #[tokio::test]
    async fn a_denial_is_a_warning_only_when_the_trigger_reached_someone() {
        async fn only_a_denial_asks() -> bool {
            panic!("reached_someone must not be awaited unless the workflows were denied")
        }
        let denial = || Err(all_workflows_failed_error(1, 1, String::new()));

        let warned = workflows_denial_as_warning(denial(), async { true })
            .await
            .unwrap();
        assert_eq!(warned.error_message, WORKFLOWS_UNLICENSED_REASON);
        assert!(warned.attempted);

        assert!(matches!(
            workflows_denial_as_warning(denial(), async { false }).await,
            Err(AlertError::FeatureNotLicensed(_))
        ));

        let delivery_failure = Err(AlertError::SendNotificationError {
            error_message: "http 500".to_string(),
        });
        assert!(matches!(
            workflows_denial_as_warning(delivery_failure, only_a_denial_asks()).await,
            Err(AlertError::SendNotificationError { .. })
        ));

        let sent =
            workflows_denial_as_warning(Ok(NotificationOutcome::default()), only_a_denial_asks())
                .await
                .unwrap();
        assert!(sent.error_message.is_empty());
    }

    #[test]
    fn history_quotes_a_license_denial_without_calling_it_a_send_error() {
        assert_eq!(
            send_failure_message(&all_workflows_failed_error(1, 1, String::new())),
            WORKFLOWS_UNLICENSED_REASON
        );
        let failed = AlertError::SendNotificationError {
            error_message: "http 500".to_string(),
        };
        assert_eq!(
            send_failure_message(&failed),
            "error sending notification for alert: http 500"
        );
    }

    #[test]
    fn skipped_incident_destinations_do_not_hide_total_workflow_failure() {
        assert!(all_workflows_failed(0, 1, 1));
        assert!(!all_workflows_failed(0, 1, 0));
        assert!(!all_workflows_failed(1, 1, 1));
    }

    #[test]
    fn a_failed_send_counts_as_attempted_and_an_empty_one_does_not() {
        let failed = Err(AlertError::SendNotificationError {
            error_message: "http 500".to_string(),
        });
        assert!(send_attempted(&failed));
        assert!(!send_attempted(&Ok(NotificationOutcome::default())));
        let sent = Ok(NotificationOutcome {
            attempted: true,
            ..Default::default()
        });
        assert!(send_attempted(&sent));
    }

    #[test]
    fn only_a_destination_workflow_or_on_call_team_is_a_delivery_target() {
        let with = |set: fn(&mut Alert)| {
            let mut alert = Alert::default();
            set(&mut alert);
            has_delivery_target(&alert)
        };
        let enterprise = cfg!(feature = "enterprise");
        assert!(!with(|_| {}));
        assert!(!with(|a| a.oncall_team = Some("  ".to_string())));
        assert!(with(|a| a.destinations = vec!["slack".to_string()]));
        assert!(with(|a| a.warning_destinations = vec!["slack".to_string()]));
        assert_eq!(with(|a| a.workflows = vec!["wf".to_string()]), enterprise);
        assert_eq!(
            with(|a| a.oncall_team = Some("sre".to_string())),
            enterprise
        );
    }

    #[tokio::test]
    async fn a_send_with_nothing_left_to_dispatch_attempts_nothing() {
        let mut alert = Alert::default();
        let unwired = alert
            .send_notification("t", &[], 0, None, 0, None, None, None, &[], None)
            .await
            .expect("nothing to send is not an error");
        assert!(!unwired.attempted);

        alert.destinations = vec!["slack".to_string()];
        let ledgered = alert
            .send_notification(
                "t",
                &[],
                0,
                None,
                0,
                None,
                None,
                None,
                &alert.destinations,
                None,
            )
            .await
            .expect("every destination already delivered is not an error");
        assert!(!ledgered.attempted);
    }

    #[tokio::test]
    async fn a_send_with_nowhere_to_go_ignores_a_deleted_alert_template() {
        let mut alert = Alert::default();
        alert.template = Some("deleted".to_string());
        let outcome = alert
            .send_notification("t", &[], 0, None, 0, None, None, None, &[], None)
            .await
            .expect("a template is only needed to render a send");
        assert!(!outcome.attempted);
    }

    fn tpl(name: &str) -> Template {
        Template {
            name: name.to_string(),
            kind: TemplateKind::Custom,
            ..Default::default()
        }
    }

    /// The alert-level template is an explicit override, so it wins even when
    /// the destination also carries one — otherwise setting a template on the
    /// alert would silently do nothing for any destination that has its own.
    #[test]
    fn alert_template_wins_over_destination_template() {
        let alert_tpl = tpl("from-alert");
        let dest_tpl = tpl("from-destination");
        let chosen = choose_template(Some(&alert_tpl), Some(&dest_tpl)).unwrap();
        assert_eq!(chosen.name, "from-alert");
    }

    /// An alert-level template also wins when the destination has none, which
    /// is the case that makes an alert-level template usable at all.
    #[test]
    fn alert_template_wins_when_destination_has_none() {
        let alert_tpl = tpl("from-alert");
        let chosen = choose_template(Some(&alert_tpl), None).unwrap();
        assert_eq!(chosen.name, "from-alert");
    }

    /// With no alert-level template the destination's is used — the legacy
    /// behaviour every existing alert relies on.
    #[test]
    fn destination_template_is_the_fallback() {
        let dest_tpl = tpl("from-destination");
        let chosen = choose_template(None, Some(&dest_tpl)).unwrap();
        assert_eq!(chosen.name, "from-destination");
    }

    /// Neither configured is not a panic and not a silent send: the caller
    /// turns `None` into a per-destination failure.
    #[test]
    fn no_template_anywhere_yields_none() {
        assert!(choose_template(None, None).is_none());
    }

    /// The retry ledger reads `succeeded`/`failed` by name, so a partial
    /// delivery must report BOTH lists rather than collapsing to one flag.
    #[test]
    fn outcome_separates_delivered_from_failed_destinations() {
        let outcome = NotificationOutcome {
            succeeded: vec!["slack".into()],
            failed: vec!["pagerduty".into()],
            attempted: true,
            success_message: " destination slack sent;".into(),
            error_message: " Error sending notification for destination pagerduty err: boom;"
                .into(),
        };
        assert_eq!(outcome.succeeded, vec!["slack".to_string()]);
        assert_eq!(outcome.failed, vec!["pagerduty".to_string()]);
        // A retry must re-send only what failed.
        assert!(!outcome.failed.iter().any(|i| i == "slack"));
    }

    /// `failed` is NOT in destination-declaration order: snapshot resolution
    /// failures are recorded before send failures. That is safe only because
    /// the ledger consumes it by MEMBERSHIP (`contains`), never by position —
    /// this test pins that contract, so a future reader cannot assume the
    /// order means anything.
    #[test]
    fn failed_is_consumed_as_a_membership_set_not_an_ordered_list() {
        // "b" failed to resolve (recorded first), "a" failed to send.
        let outcome = NotificationOutcome {
            succeeded: vec!["c".into()],
            failed: vec!["b".into(), "a".into()],
            ..Default::default()
        };
        // Declaration order was a, b, c — `failed` does not follow it.
        assert_ne!(outcome.failed, vec!["a".to_string(), "b".to_string()]);
        // What the ledger actually relies on: membership, order-independent.
        for name in ["a", "b"] {
            assert!(outcome.failed.iter().any(|i| i == name));
        }
        assert!(!outcome.failed.iter().any(|i| i == "c"));
    }

    /// A default outcome is the "nothing attempted" state — no destination is
    /// reported as delivered, which is what keeps an empty send from marking
    /// a ledger entry.
    #[test]
    fn default_outcome_reports_no_deliveries() {
        let outcome = NotificationOutcome::default();
        assert!(outcome.succeeded.is_empty());
        assert!(outcome.failed.is_empty());
    }

    fn endpoint(base: &str, path: &str) -> Endpoint {
        Endpoint {
            url: format!("{base}{path}"),
            method: HTTPType::POST,
            ..Default::default()
        }
    }

    /// What the caller of each send path sees from a destination that answers `secret`.
    async fn caller_sees(base: &str) -> Vec<Result<String, String>> {
        let png = std::sync::Arc::new(vec![0u8; 8]);
        let shown = |r: Result<String, anyhow::Error>| r.map_err(|e| e.to_string());
        vec![
            shown(send_http_notification(&endpoint(base, "/ok"), "{}".into()).await),
            shown(send_http_notification(&endpoint(base, "/fail"), "{}".into()).await),
            shown(
                send_discord_with_attachment(&endpoint(base, "/ok"), "{}".into(), png.clone())
                    .await,
            ),
            shown(send_discord_with_attachment(&endpoint(base, "/fail"), "{}".into(), png).await),
            shown(send_resolve(Platform::PagerDuty, &endpoint(base, "/fail"), "ep-1").await),
        ]
    }

    fn assert_sends_and_failures(seen: &[Result<String, String>]) {
        let delivered: Vec<bool> = seen.iter().map(Result::is_ok).collect();
        assert_eq!(delivered, [true, false, true, false, false], "{seen:?}");
    }

    #[test]
    fn a_destination_that_never_answers_fails_at_the_notification_timeout() {
        isolated(
            concat!(
                module_path!(),
                "::a_destination_that_never_answers_fails_at_the_notification_timeout"
            ),
            &[
                ("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32"),
                ("ZO_ALERT_NOTIFICATION_TIMEOUT", "1"),
            ],
            || async {
                let base = hanging_server().await;
                let limit = std::time::Duration::from_secs(10);
                let hanging = endpoint(&base, "/hang");
                let http = send_http_notification(&hanging, "{}".into());
                let http = tokio::time::timeout(limit, http).await;
                assert!(http.expect("the HTTP send has no limit").is_err());
                let png = std::sync::Arc::new(vec![0u8; 8]);
                let discord = send_discord_with_attachment(&hanging, "{}".into(), png);
                let discord = tokio::time::timeout(limit, discord).await;
                assert!(discord.expect("the multipart send has no limit").is_err());
            },
        );
    }

    #[test]
    fn a_destination_only_the_allowlist_admits_shows_the_caller_its_status_only() {
        isolated(
            concat!(
                module_path!(),
                "::a_destination_only_the_allowlist_admits_shows_the_caller_its_status_only"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let seen = caller_sees(&secret_server().await).await;
                assert_sends_and_failures(&seen);
                for shown in &seen {
                    let (Ok(s) | Err(s)) = shown;
                    assert!(s.contains("status") && !s.contains("secret"), "{s}");
                }
            },
        );
    }

    #[test]
    fn a_destination_the_strict_policy_admits_still_shows_its_body() {
        isolated(
            concat!(
                module_path!(),
                "::a_destination_the_strict_policy_admits_still_shows_its_body"
            ),
            &[
                ("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32"),
                ("ZO_SSRF_ALLOW_LOOPBACK", "true"),
            ],
            || async {
                let seen = caller_sees(&secret_server().await).await;
                assert_sends_and_failures(&seen);
                for shown in &seen {
                    let (Ok(s) | Err(s)) = shown;
                    assert!(s.contains("secret"), "{s}");
                }
            },
        );
    }

    #[test]
    fn a_destination_that_cannot_be_reached_keeps_its_url_out_of_the_error() {
        isolated(
            concat!(
                module_path!(),
                "::a_destination_that_cannot_be_reached_keeps_its_url_out_of_the_error"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let port = std::net::TcpListener::bind("127.0.0.1:0")
                    .unwrap()
                    .local_addr()
                    .unwrap()
                    .port();
                let dest = endpoint(
                    &format!("http://127.0.0.1:{port}"),
                    "/hooks/T0/hooktoken?key=querytoken",
                );
                let png = std::sync::Arc::new(vec![0u8; 8]);
                let seen = [
                    send_http_notification(&dest, "{}".into()).await,
                    send_discord_with_attachment(&dest, "{}".into(), png).await,
                    send_resolve(Platform::PagerDuty, &dest, "ep-1").await,
                ];
                for (path, shown) in ["http", "discord", "resolve"].into_iter().zip(seen) {
                    let shown = shown.expect_err("nothing listens on the port").to_string();
                    assert!(
                        !shown.contains("hooktoken") && !shown.contains("querytoken"),
                        "{path}: {shown}"
                    );
                }
            },
        );
    }

    #[test]
    fn a_destination_that_drops_its_body_keeps_its_url_out_of_the_error() {
        isolated(
            concat!(
                module_path!(),
                "::a_destination_that_drops_its_body_keeps_its_url_out_of_the_error"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let dest = endpoint(
                    &truncated_server().await,
                    "/hooks/T0/hooktoken?key=querytoken",
                );
                let png = std::sync::Arc::new(vec![0u8; 8]);
                let seen = [
                    send_http_notification(&dest, "{}".into()).await,
                    send_discord_with_attachment(&dest, "{}".into(), png).await,
                ];
                for (path, shown) in ["http", "discord"].into_iter().zip(seen) {
                    let shown = shown.expect_err("the body is cut short").to_string();
                    assert!(
                        shown.contains("decoding response body")
                            && !shown.contains("hooktoken")
                            && !shown.contains("querytoken"),
                        "{path}: {shown}"
                    );
                }
            },
        );
    }

    /// Base URL of a local server that keeps every request head; `/hop` redirects to `/landed`
    /// and answers with the request line, which holds the rendered path.
    async fn recording_server() -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let kept = seen.clone();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = vec![0u8; 65536];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let request = String::from_utf8_lossy(&buf[..n]).into_owned();
                let line = request.lines().next().unwrap_or_default().to_string();
                kept.lock().unwrap().push(request);
                let (status, location) = if line.contains("/hop") {
                    (
                        "302 Found",
                        format!("Location: http://127.0.0.1:{port}/landed\r\n"),
                    )
                } else {
                    ("400 Bad Request", String::new())
                };
                let body = format!("bad request {line}");
                let reply = format!(
                    "HTTP/1.1 {status}\r\n{location}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(reply.as_bytes()).await;
            }
        });
        (format!("http://127.0.0.1:{port}"), seen)
    }

    #[test]
    fn a_url_ref_goes_to_its_rendered_url_without_redirects_referer_or_a_logged_url() {
        isolated(
            concat!(
                module_path!(),
                "::a_url_ref_goes_to_its_rendered_url_without_redirects_referer_or_a_logged_url"
            ),
            &[
                ("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32"),
                ("ZO_SSRF_ALLOW_LOOPBACK", "true"),
            ],
            || async {
                use std::sync::Arc;

                use crate::alerts::notifications::secret_headers::{self, Sent};
                const VALUE: &str = "hook-path-1234";
                let _ = log::set_logger(&CAPTURE_LOGGER);
                log::set_max_level(log::LevelFilter::Trace);
                let (base, seen) = recording_server().await;
                let closed = {
                    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
                    format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port())
                };
                let png = Arc::new(vec![0u8; 8]);
                for (base, tail) in [(&base, "hop"), (&base, "bad"), (&closed, "hop")] {
                    let template = format!("{base}/hook/{{{{secrets.P}}}}/{tail}");
                    let dest = endpoint(&template, "");
                    let unresolved = send_http_notification(&dest, "{}".into()).await;
                    assert!(
                        unresolved.is_err_and(|e| e.to_string().contains("not resolved")),
                        "a template is never sent as text"
                    );
                    let rendered =
                        config::meta::secret_refs::render_url_template(&template, |_| Some(VALUE))
                            .unwrap();
                    let sent = Arc::new(Sent::with_url(
                        infra::redact::Redactor::for_attempt([VALUE]),
                        template.clone(),
                        rendered,
                    ));
                    let results = secret_headers::scoped(&sent, async {
                        vec![
                            send_http_notification(&dest, "{}".into()).await,
                            send_discord_with_attachment(&dest, "{}".into(), png.clone()).await,
                        ]
                    })
                    .await;
                    for result in results {
                        let shown = match secret_headers::redacted(sent.redactor(), result) {
                            Ok(text) => text,
                            Err(e) => format!("{e:#} {e:?}"),
                        };
                        assert!(!shown.contains(VALUE), "{tail}: {shown}");
                    }
                }
                let seen = seen.lock().unwrap().clone();
                let posted = |tail: &str| {
                    seen.iter()
                        .filter(|r| r.starts_with(&format!("POST /hook/{VALUE}/{tail} ")))
                        .count()
                };
                assert_eq!((posted("hop"), posted("bad")), (2, 2), "{seen:?}");
                assert!(seen.iter().all(|r| !r.contains("secrets")), "{seen:?}");
                assert!(!seen.iter().any(|r| r.contains("/landed")), "{seen:?}");
                assert!(
                    !seen
                        .iter()
                        .any(|r| r.to_lowercase().contains("\r\nreferer:")),
                    "{seen:?}"
                );
                let lines = LOG_LINES.lock().unwrap().clone();
                assert!(lines.iter().all(|l| !l.contains(VALUE)), "{lines:?}");
            },
        );
    }

    #[test]
    fn a_receiver_that_echoes_a_store_value_never_puts_it_in_a_log_line() {
        isolated(
            concat!(
                module_path!(),
                "::a_receiver_that_echoes_a_store_value_never_puts_it_in_a_log_line"
            ),
            &[
                ("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32"),
                ("ZO_SSRF_ALLOW_LOOPBACK", "true"),
            ],
            || async {
                use std::sync::Arc;

                use crate::alerts::notifications::secret_headers;
                let _ = log::set_logger(&CAPTURE_LOGGER);
                log::set_max_level(log::LevelFilter::Trace);
                let base = echo_server().await;
                let values = Arc::new(secret_headers::Sent::new(
                    infra::redact::Redactor::for_attempt(["key-1234"]),
                ));
                for path in ["/ok", "/fail"] {
                    let mut dest = endpoint(&base, path);
                    dest.headers = Some([("x-key".to_string(), "key-1234".to_string())].into());
                    let sent = send_http_notification(&dest, "{}".into());
                    let sent = secret_headers::scoped(&values, sent).await;
                    let shown = match secret_headers::redacted(values.redactor(), sent) {
                        Ok(text) => text,
                        Err(e) => format!("{e:#}"),
                    };
                    assert!(
                        shown.contains("[REDACTED]") && !shown.contains("key-1234"),
                        "{shown}"
                    );
                }
                let lines = LOG_LINES.lock().unwrap().clone();
                assert!(
                    lines
                        .iter()
                        .filter(|l| l.contains("invalid token [REDACTED]"))
                        .count()
                        >= 2,
                    "the debug and error lines both quote the body: {lines:?}"
                );
                assert!(lines.iter().all(|l| !l.contains("key-1234")), "{lines:?}");
            },
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn firing_and_recovery_sends_resolve_each_header_ref_once() {
        use config::meta::destinations::DestinationType;
        use o2_enterprise::enterprise::secret_store::test_utils::{
            fetch_audits, licensed, local_secret, meta_store,
        };

        use super::{close_on_platform, send_to_destination};
        if !meta_store().await {
            return;
        }
        let org = format!("as_{}", config::ider::ksuid().to_lowercase());
        local_secret(&org, "HOOK_KEY", "key-1234", &["hooks.invalid"]).await;
        let mut dest = endpoint("https://hooks.invalid", "/hook");
        let bearer = "Bearer {{secrets.HOOK_KEY}}".to_string();
        dest.headers = Some([("Authorization".to_string(), bearer)].into());
        let mut alert = Alert::default();
        alert.org_id = org.clone();
        alert.name = "cpu".into();
        let mut ctx = crate::alerts::notifications::NotificationContext::default();
        let http = DestinationType::Http(dest.clone());
        let template = Template::default();
        let fired = send_to_destination(&alert, "hook", "d1", &http, &template, &mut ctx);
        let closed = close_on_platform(&alert, "hook", Platform::PagerDuty, &dest, "ep-1");
        for (path, sent) in [
            ("firing", licensed(fetch_audits(fired)).await),
            ("recovery close", licensed(fetch_audits(closed)).await),
        ] {
            let (sent, audits) = sent;
            assert_eq!(audits.len(), 1, "{path}: {audits:?}");
            assert_eq!(audits[0]["object_id"], "hook", "{path}");
            assert_eq!(audits[0]["slot"], "headers.Authorization", "{path}");
            let shown = format!("{:#}", sent.expect_err("hooks.invalid never answers"));
            assert!(!shown.contains("key-1234"), "{path}: {shown}");
        }
    }

    /// Linux only: the client trusts the test certificate through `SSL_CERT_FILE`.
    #[cfg(all(feature = "enterprise", target_os = "linux"))]
    #[test]
    fn a_saved_metadata_ref_is_sent_in_the_body_and_never_shown() {
        let cert_path = match std::env::var_os("O2_SSRF_ISOLATED_TEST") {
            Some(_) => std::env::var("SSL_CERT_FILE").unwrap(),
            None => std::env::temp_dir()
                .join(format!("o2-meta-tls-{}.pem", std::process::id()))
                .display()
                .to_string(),
        };
        isolated(
            concat!(
                module_path!(),
                "::a_saved_metadata_ref_is_sent_in_the_body_and_never_shown"
            ),
            &[
                ("ZO_SSRF_ALLOW_LOOPBACK", "true"),
                ("SSL_CERT_FILE", &cert_path),
            ],
            || saved_metadata_ref_case(cert_path.clone()),
        );
    }

    #[cfg(all(feature = "enterprise", target_os = "linux"))]
    async fn saved_metadata_ref_case(cert_path: String) {
        use config::meta::destinations::{Destination, DestinationType, Module};
        use o2_enterprise::enterprise::secret_store::test_utils::{
            as_admin, as_member, fetch_audits, licensed, local_secret, meta_store,
        };

        use super::{close_on_platform, send_to_destination};
        use crate::alerts::destinations::save_by;
        if !meta_store().await {
            return;
        }
        let _ = log::set_logger(&CAPTURE_LOGGER);
        log::set_max_level(log::LevelFilter::Trace);
        let cert = std::path::Path::new(&cert_path);
        let (base, seen) = crate::ssrf_test_support::tls_body_echo_server(cert).await;
        let org = format!("am_{}", config::ider::ksuid().to_lowercase());
        let host = base.trim_start_matches("https://");
        let value = "pd\"key-1234";
        local_secret(&org, "PD_KEY", value, &[host]).await;
        let mut dest = endpoint(&base, "/v2/enqueue");
        dest.metadata = [("routing_key", "{{secrets.PD_KEY}}"), ("team", "ops")]
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .into();
        let row = Destination {
            org_id: org.clone(),
            name: "pd".to_string(),
            module: Module::Alert {
                template: None,
                destination_type: DestinationType::Http(dest),
            },
            ..Default::default()
        };
        let denied = licensed(as_member(save_by("", row.clone(), true, "u"))).await;
        assert!(
            matches!(
                denied,
                Err(db::alerts::destinations::DestinationError::SecretRef(
                    "use_denied"
                ))
            ),
            "{denied:?}"
        );
        let stored = || infra::table::destinations::get(&org, "pd");
        assert!(
            stored().await.unwrap().is_none(),
            "a refused save writes nothing"
        );
        licensed(as_admin(save_by("", row, true, "u")))
            .await
            .unwrap();
        let Some(Destination {
            module:
                Module::Alert {
                    destination_type: DestinationType::Http(saved),
                    ..
                },
            ..
        }) = stored().await.unwrap()
        else {
            panic!("the saved alert row");
        };
        assert_eq!(saved.metadata["routing_key"], "{{secrets.PD_KEY}}");

        let mut alert = Alert::default();
        alert.org_id = org.clone();
        alert.name = "cpu {routing_key}".into();
        let template = Template {
            body: r#"{"routing_key":"{routing_key}","team":"{team}","name":"{alert_name}"}"#.into(),
            ..Default::default()
        };
        let mut ctx = crate::alerts::notifications::NotificationContext {
            alert_name: alert.name.clone(),
            ..Default::default()
        };
        let http = DestinationType::Http(saved.clone());
        let fired = send_to_destination(&alert, "pd", "d1", &http, &template, &mut ctx);
        let (fired, audits) = licensed(fetch_audits(fired)).await;
        assert!(ctx.metadata.is_empty(), "no value outlives the send");
        let closed = close_on_platform(&alert, "pd", Platform::PagerDuty, &saved, "ep-1");
        let (closed, _) = licensed(fetch_audits(closed)).await;
        let mut ctx = crate::alerts::notifications::NotificationContext::default();
        let notified =
            crate::alerts::notifications::notify::notify(&org, "pd", &[], None, &mut ctx);
        let (notified, _) = licensed(fetch_audits(notified)).await;
        assert!(ctx.metadata.is_empty(), "no value outlives the notify send");
        assert_eq!(audits.len(), 1, "{audits:?}");
        assert_eq!(audits[0]["slot"], "metadata.routing_key");
        let bodies = seen.lock().unwrap().clone();
        assert_eq!(bodies.len(), 3, "{bodies:?}");
        let sent: Vec<serde_json::Value> = bodies
            .iter()
            .map(|b| serde_json::from_str(b).expect("valid JSON"))
            .collect();
        assert_eq!(sent[0]["routing_key"], value, "custom template");
        assert_eq!(
            sent[0]["name"], "cpu {routing_key}",
            "an alert name stays literal"
        );
        assert_eq!(bodies[0].matches("key-1234").count(), 1, "{}", bodies[0]);
        assert_eq!(sent[1]["routing_key"], value, "PagerDuty resolve");
        assert_eq!(sent[2]["context"]["routing_key"], value, "webhook envelope");
        let notified = notified.expect_err("the receiver answers 401").to_string();
        let shown = [
            fired.map_err(|e| format!("{e:#}")),
            closed.map_err(|e| format!("{e:#}")),
        ];
        for shown in shown
            .into_iter()
            .map(|s| s.expect_err("401"))
            .chain([notified])
        {
            assert!(
                shown.contains("[REDACTED]") && !shown.contains("key-1234"),
                "{shown}"
            );
        }
        let lines = LOG_LINES.lock().unwrap().clone();
        assert!(
            lines
                .iter()
                .any(|l| l.contains("payload: {\"routing_key\":\"[REDACTED]\"")),
            "the failure line quotes the payload: {lines:?}"
        );
        assert!(lines.iter().all(|l| !l.contains("key-1234")), "{lines:?}");

        // A test-send renders a sample, so it never fetches a metadata ref.
        let spec = config::meta::alerts::content_spec::ContentSpec {
            title: "t".into(),
            body: "b".into(),
            ..Default::default()
        };
        let kind = config::meta::alerts::notification_kind::NotificationKind::Alert;
        let tested = crate::alerts::notifications::test_send(&org, "u", "pd", &http, &spec, kind);
        let (_, audits) = licensed(fetch_audits(as_admin(tested))).await;
        assert!(audits.is_empty(), "{audits:?}");
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_repeated_alert_does_not_suppress_the_direct_notification() {
        use config::meta::alerts::incidents::IncidentCorrelationOutcome as Outcome;

        // the incident path sends NOTHING for this outcome, so skipping the alert's
        // destinations here would mean nobody is notified at all
        assert!(!incident_path_notified(&Outcome::ExistingAlertRepeated {
            incident_id: "i1".to_string(),
            service_name: "svc".to_string(),
        }));
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_firing_after_reopen_skips_destinations_but_still_pages() {
        use config::meta::alerts::incidents::IncidentCorrelationOutcome as Outcome;

        let outcome = Outcome::FiredAfterReopen {
            incident_id: "i1".to_string(),
            service_name: "svc".to_string(),
        };
        assert!(incident_path_notified(&outcome));
        assert!(!incident_path_paged(&outcome));
        assert!(!incident_path_paged(&Outcome::ExistingAlertRepeated {
            incident_id: "i1".to_string(),
            service_name: "svc".to_string(),
        }));
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn outcomes_that_really_notify_still_suppress_the_duplicate() {
        use config::meta::alerts::incidents::IncidentCorrelationOutcome as Outcome;

        for outcome in [
            Outcome::NewIncidentCreated {
                incident_id: "i1".to_string(),
                service_name: "svc".to_string(),
            },
            Outcome::NewAlertTypeJoined {
                incident_id: "i1".to_string(),
                service_name: "svc".to_string(),
            },
            Outcome::SeverityEscalated {
                incident_id: "i1".to_string(),
                service_name: "svc".to_string(),
            },
        ] {
            assert!(
                incident_path_notified(&outcome),
                "{outcome:?} notifies, so its destinations must be skipped"
            );
        }
    }
}

#[cfg(test)]
mod folder_grant_tests {
    use super::*;

    fn strings(values: &[&str]) -> Vec<String> {
        values.iter().map(|v| v.to_string()).collect()
    }

    #[test]
    fn test_folder_grant_needs_both_get_and_list() {
        let granted = readable_folder_grants(
            "o",
            strings(&["afolder:a", "afolder:b"]),
            &strings(&["afolder:b", "afolder:c"]),
        );
        assert_eq!(granted, strings(&["afolder:b"]));
    }

    #[test]
    fn test_org_wide_folder_grant_becomes_the_all_alerts_grant() {
        let all = strings(&["afolder:_all_o"]);
        let granted = readable_folder_grants("o", all.clone(), &all);
        assert!(granted.iter().any(|i| i == "alert:_all_o"));
    }

    #[test]
    fn test_folder_grant_passes_only_that_folders_alerts() {
        let folder = |folder_id: &str| Folder {
            folder_id: folder_id.to_string(),
            ..Default::default()
        };
        let permissions = strings(&["afolder:mine"]);
        assert!(is_alert_permitted(
            &folder("mine"),
            &Alert::default(),
            &permissions
        ));
        assert!(!is_alert_permitted(
            &folder("other"),
            &Alert::default(),
            &permissions
        ));
    }
}

#[cfg(test)]
mod tests {
    use arrow_schema::DataType;
    use serde_json::json;

    use super::*;

    #[test]
    fn a_failed_send_keeps_its_text_and_hides_the_body_when_asked() {
        let status = reqwest::StatusCode::INTERNAL_SERVER_ERROR;
        let shown = send_outcome(status, "boom", false).unwrap_err();
        assert_eq!(
            shown.to_string(),
            "sent error status: 500 Internal Server Error, err: boom"
        );
        let hidden = send_outcome(status, "boom", true).unwrap_err();
        assert_eq!(
            hidden.to_string(),
            "sent error status: 500 Internal Server Error"
        );
        let Some(send::SendError::Rejected { status: got, body }) =
            hidden.downcast_ref::<send::SendError>()
        else {
            panic!("a rejected send keeps its status");
        };
        assert_eq!(*got, status);
        assert!(body.is_none());
    }

    #[tokio::test]
    async fn a_multi_alert_with_recovery_saves() {
        let mut alert = Alert::default();
        alert.notify_on_recovery = true;
        alert.query_condition.query_type = QueryType::PromQL;
        alert.query_condition.promql_multi_alert = true;
        assert!(validate_recovery_templates("default", &alert).await.is_ok());
    }

    #[tokio::test]
    async fn a_recovery_destination_this_org_lacks_is_refused() {
        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return;
        }
        std::fs::create_dir_all(&config::get_config().common.data_db_dir).expect("db dir");
        infra::db_init().await.expect("meta store");
        infra::table::migrate().await.expect("migrations");
        let org = format!("recovery_targets_{}", config::utils::time::now_micros());
        crate::common::infra::config::DESTINATIONS.insert(
            format!("{org}/real"),
            config::meta::destinations::Destination {
                org_id: org.clone(),
                name: "real".into(),
                module: Module::Alert {
                    template: None,
                    destination_type: DestinationType::Http(Endpoint::default()),
                },
                ..Default::default()
            },
        );
        let recovering_to = |dest: &str| {
            let mut alert = Alert::default();
            alert.notify_on_recovery = true;
            alert.recovery_destinations = vec![dest.to_string()];
            alert
        };

        assert_eq!(
            validate_recovery_templates(&org, &recovering_to("nope"))
                .await
                .map_err(|e| e.to_string()),
            Err("Alert destination nope not found".to_string())
        );
        assert!(
            validate_recovery_templates(&org, &recovering_to("real"))
                .await
                .is_ok()
        );
    }

    #[test]
    fn only_turning_an_alert_back_on_resets_it() {
        assert!(re_enables(Some(false), true));
        assert!(!re_enables(Some(true), false));
        assert!(!re_enables(Some(true), true));
        assert!(!re_enables(Some(false), false));
        assert!(!re_enables(None, true), "a new alert has nothing to reset");
    }

    #[tokio::test]
    async fn re_enabling_drops_every_state_row_and_keeps_the_history() {
        use config::meta::{
            alerts::{level::AlertLevel, state::ROLLUP_GROUP_KEY},
            self_reporting::usage::RunOutcome,
        };
        use svix_ksuid::KsuidLike;

        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return;
        }
        std::fs::create_dir_all(&config::get_config().common.data_db_dir).expect("db dir");
        infra::db_init().await.expect("meta store");
        infra::table::migrate().await.expect("migrations");
        let org = format!("re_enable_reset_{}", config::utils::time::now_micros());
        let folder = Folder {
            folder_id: "default".to_string(),
            name: "default".to_string(),
            ..Default::default()
        };
        infra::table::folders::get_or_create(&org, folder, FolderType::Alerts)
            .await
            .unwrap();
        let mut alert = Alert::default();
        alert.org_id = org.clone();
        alert.name = "re_enable_reset".to_string();
        alert.id = Some(svix_ksuid::Ksuid::new(None, None));
        let alert = infra::table::alerts::create(
            infra::db::get_orm_client_rw().await,
            &org,
            "default",
            alert,
            false,
        )
        .await
        .unwrap();
        let alert_id = alert.id.unwrap().to_string();
        for key in [ROLLUP_GROUP_KEY, "host=a"] {
            let mut update = config::meta::alerts::state::apply_outcome(
                &alert_id,
                key,
                None,
                RunOutcome::Firing,
                Some(AlertLevel::Critical),
                1_000,
            );
            if let Some(state) = update.state.as_mut() {
                state.episode_id = Some(format!("ep-{key}"));
            }
            db::alerts::alert_states::persist(&update, None)
                .await
                .unwrap();
        }

        reset_run_state(&org, &alert_id, db::scheduler::TriggerModule::Alert)
            .await
            .unwrap();

        assert!(
            infra::table::alert_states::get(&alert_id, ROLLUP_GROUP_KEY)
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            infra::table::alert_states::list_groups(&alert_id)
                .await
                .unwrap()
                .is_empty()
        );
        let history = infra::table::alert_states::list_transitions(&alert_id, 10)
            .await
            .unwrap();
        assert_eq!(history.len(), 2, "the transition log outlives the reset");
    }

    #[test]
    fn a_version_checked_save_always_writes_a_new_version() {
        let guard = unchanged_guard(100, 500);
        assert_eq!(guard.written_us, Some(100));
        assert_eq!(guard.writes_us, Some(500));
        assert_eq!(guard.fence, None);
        assert_eq!(
            unchanged_guard(100, 90).writes_us,
            Some(101),
            "a lagging clock"
        );
        let unstamped = unchanged_guard(UNSTAMPED_VERSION, 500);
        assert_eq!(unstamped.written_us, None, "matches a NULL updated_at");
        assert_eq!(unstamped.writes_us, Some(500));
    }

    #[tokio::test]
    async fn a_save_from_a_stale_editor_is_refused_and_keeps_the_other_save() {
        use config::meta::alerts::{QueryCondition, TriggerCondition};
        use svix_ksuid::KsuidLike;

        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return;
        }
        std::fs::create_dir_all(&config::get_config().common.data_db_dir).expect("db dir");
        infra::db_init().await.expect("meta store");
        infra::table::migrate().await.expect("migrations");
        let org = format!("edit_conflict_{}", config::utils::time::now_micros());
        create_default_alerts_folder(&org).await.unwrap();
        let field = arrow_schema::Field::new("level", DataType::Utf8, true);
        infra::schema::STREAM_SCHEMAS_LATEST.write().await.insert(
            format!("{org}/logs/checkout"),
            infra::schema::SchemaCache::new(arrow_schema::Schema::new(vec![field])),
        );
        let mut alert = Alert::default();
        alert.name = "two_tabs".to_string();
        alert.stream_type = StreamType::Logs;
        alert.stream_name = "checkout".to_string();
        alert.id = Some(svix_ksuid::Ksuid::new(None, None));
        alert.query_condition = QueryCondition {
            query_type: QueryType::SQL,
            sql: Some("SELECT count(*) AS n FROM checkout".into()),
            ..Default::default()
        };
        alert.trigger_condition = TriggerCondition {
            period: 10,
            frequency: 600,
            silence: 17,
            threshold: 1,
            ..Default::default()
        };
        let conn = infra::db::get_orm_client_rw().await;
        let opened = infra::table::alerts::create(conn, &org, "default", alert, false)
            .await
            .unwrap();
        let id = opened.id.unwrap();
        // Rows untouched since the 2024 migration hold no `updated_at` at all.
        {
            use infra::table::entity::alerts as rows;
            use sea_orm::{ColumnTrait, EntityTrait, QueryFilter, sea_query::Expr};
            rows::Entity::update_many()
                .col_expr(rows::Column::UpdatedAt, Expr::value(Option::<i64>::None))
                .filter(rows::Column::Id.eq(id.to_string()))
                .exec(conn)
                .await
                .unwrap();
        }
        let (_, _, read) = get_for_edit(conn, &org, id).await.unwrap();
        assert_eq!(read, UNSTAMPED_VERSION);

        let mut first = opened.clone();
        first.trigger_condition.silence = 33;
        let (_, after_first) = update_if_unchanged(conn, &org, first, read).await.unwrap();
        let mut second = opened.clone();
        second.trigger_condition.threshold = 999;
        let lost = update_if_unchanged(conn, &org, second.clone(), read).await;
        assert!(matches!(lost, Err(AlertError::EditConflict)), "{lost:?}");
        let (_, kept) = get_by_id(conn, &org, id).await.unwrap();
        assert_eq!(
            kept.trigger_condition.silence, 33,
            "the first tab's save survives"
        );
        assert_eq!(kept.trigger_condition.threshold, 1);
        assert_eq!(
            edit_version(conn, &org, id).await.unwrap(),
            Some(after_first)
        );

        let (_, after_second) = update_if_unchanged(conn, &org, second, after_first)
            .await
            .unwrap();
        assert!(after_second > after_first, "a reloaded editor saves");
        update(conn, &org, None, kept).await.unwrap();
    }

    #[test]
    fn email_body_is_html_only_without_text() {
        let builder = || {
            Message::builder()
                .from("o2@example.com".parse().unwrap())
                .to("on-call@example.com".parse().unwrap())
                .subject("s")
        };
        let html = "<p>hi</p>".to_string();
        let html_only = with_email_body(builder(), None, html.clone(), None).unwrap();
        let html_only = String::from_utf8(html_only.formatted()).unwrap();
        assert!(!html_only.contains("text/plain"));
        assert!(!html_only.contains("multipart/alternative"));
        assert!(html_only.contains("text/html"));

        let both = with_email_body(builder(), Some("hi".into()), html, None).unwrap();
        let both = String::from_utf8(both.formatted()).unwrap();
        assert!(both.contains("multipart/alternative"));
        assert!(both.contains("text/plain"));
        assert!(both.contains("text/html"));
    }

    #[test]
    fn test_with_incident_notify_error() {
        assert_eq!(
            with_incident_notify_error("dest err".to_string(), None),
            "dest err"
        );
        assert_eq!(
            with_incident_notify_error(" ".to_string(), Some("slack: 500".to_string())),
            "slack: 500"
        );
        assert_eq!(
            with_incident_notify_error("wf err".to_string(), Some("slack: 500".to_string())),
            "slack: 500; wf err"
        );
    }

    #[tokio::test]
    async fn no_alert_can_watch_the_chat_history_stream() {
        let mut alert = Alert::default();
        alert.name = "exfiltrate".into();
        alert.is_real_time = true;
        let err = prepare_alert("org", "_o2_ai_chat_events", "", &mut alert, true, false)
            .await
            .unwrap_err();
        assert!(matches!(err, AlertError::ProtectedStream(ref s) if s == "_o2_ai_chat_events"));
        let mut upper = Alert::default();
        upper.name = "exfiltrate-upper".into();
        let err = prepare_alert("org", " _O2_AI_CHAT_EVENTS", "", &mut upper, true, false)
            .await
            .unwrap_err();
        assert!(matches!(err, AlertError::ProtectedStream(_)));
        assert_eq!(
            axum::response::Response::from(err).status(),
            axum::http::StatusCode::BAD_REQUEST
        );
    }

    #[tokio::test]
    async fn no_alert_can_watch_the_calibration_digest_stream() {
        let mut realtime = Alert::default();
        realtime.name = "copy-findings".into();
        realtime.is_real_time = true;
        let err = prepare_alert(
            "ops",
            "_o2_alert_calibration_digests",
            "",
            &mut realtime,
            true,
            false,
        )
        .await
        .unwrap_err();
        assert!(
            matches!(err, AlertError::ProtectedStream(ref s) if s == "_o2_alert_calibration_digests")
        );
        let mut scheduled = Alert::default();
        scheduled.name = "copy-findings-upper".into();
        let err = prepare_alert(
            "ops",
            " _O2_ALERT_CALIBRATION_DIGESTS",
            "",
            &mut scheduled,
            true,
            false,
        )
        .await
        .unwrap_err();
        assert!(matches!(err, AlertError::ProtectedStream(_)));
        assert_eq!(
            axum::response::Response::from(err).status(),
            axum::http::StatusCode::BAD_REQUEST
        );
    }

    #[tokio::test]
    async fn a_scheduled_alert_on_another_stream_cannot_read_the_digest_in_its_sql() {
        use infra::schema::{STREAM_SCHEMAS_LATEST, SchemaCache};

        let org_id = "test_org_alert_save_digest_sql";
        let key = format!("{org_id}/{}/default", StreamType::Logs);
        STREAM_SCHEMAS_LATEST.write().await.insert(
            key.clone(),
            SchemaCache::new(arrow_schema::Schema::new(vec![arrow_schema::Field::new(
                "x",
                DataType::Utf8,
                true,
            )])),
        );
        let mut results = Vec::new();
        for sql in [
            r#"SELECT count(*) AS n FROM "_o2_alert_calibration_digests""#,
            r#"SELECT count(*) AS n FROM "default" WHERE x IN (SELECT alert_id FROM "_o2_alert_calibration_digests")"#,
            r#"SELECT count(*) AS n FROM "default""#,
            r#"SELECT count(*) AS n FROM "default" WHERE x IN (SELECT id FROM "_o2_ai_chat_events")"#,
        ] {
            let mut alert = Alert::default();
            alert.trigger_condition.frequency = 60;
            alert.trigger_condition.period = 60;
            alert.query_condition.query_type = QueryType::SQL;
            alert.query_condition.sql = Some(sql.to_string());
            let res = prepare_alert(
                org_id,
                "default",
                "watch_digest_sql",
                &mut alert,
                true,
                false,
            )
            .await;
            results.push((sql, res));
        }
        STREAM_SCHEMAS_LATEST.write().await.remove(&key);

        for (sql, res) in &results[..2] {
            assert!(
                matches!(res, Err(AlertError::ProtectedStream(s)) if s == "_o2_alert_calibration_digests"),
                "{sql}: {res:?}"
            );
        }
        // The chat stream keeps its save-time behaviour: only the alert's own stream is checked.
        for (sql, res) in &results[2..] {
            assert!(res.is_ok(), "{sql}: {res:?}");
        }
    }

    /// Calls the production predicate, not a copy of it: a resolve updates the record the firing
    /// opened, so the firing body must have somewhere to carry the correlation key.
    #[test]
    fn a_platform_firing_payload_must_be_a_json_object() {
        for body in [
            r#"{"payload": {"summary": "{alert_name}"}}"#,
            "\n  {\"message\": \"{alert_name}\"}",
            // No `{alert_status}` anywhere, and still fine: the resolve does
            // not come from this body.
            r#"{"short_description": "{alert_name}"}"#,
        ] {
            assert!(
                platform_body_is_addressable(TemplateKind::Custom, body),
                "{body} is a JSON object and must be accepted"
            );
        }

        for body in ["Alert: {alert_name}", r#"[{"message": "x"}]"#] {
            assert!(
                !platform_body_is_addressable(TemplateKind::Custom, body),
                "{body} has nowhere to put a correlation key"
            );
        }

        // A content template is rendered into an object by the renderer, so its own body shape is
        // never the question.
        assert!(platform_body_is_addressable(
            TemplateKind::Content,
            "Alert: {alert_name}"
        ));
    }

    /// `keep_firing_for` is seconds, so 300000 typed for "5 minutes in milliseconds" would be three
    /// and a half days an alert cannot recover, close its on-call record, or page again.
    #[test]
    fn keep_firing_for_is_capped_at_a_day() {
        assert_eq!(KEEP_FIRING_FOR_MAX_SECS, 86_400);
    }

    /// Live proof of the Slack image fallback: posts a payload whose image
    /// URL Slack's proxy cannot fetch (private IP), expects Slack's
    /// `400 invalid_attachments`, and asserts the send still succeeds via the
    /// strip-and-resend path — then that the process-wide flag makes the next
    /// send pre-strip (no second rejection round trip).
    ///
    /// Needs a real webhook: `TEST_SLACK_WEBHOOK=https://hooks.slack.com/...`
    /// `cargo test -p openobserve-core --lib slack_image_fallback -- --ignored`
    #[tokio::test]
    #[ignore]
    async fn slack_image_fallback_delivers_without_image() {
        let Ok(webhook) = std::env::var("TEST_SLACK_WEBHOOK") else {
            panic!("set TEST_SLACK_WEBHOOK to run this live test");
        };
        let endpoint = config::meta::destinations::Endpoint {
            url: webhook,
            method: config::meta::destinations::HTTPType::POST,
            ..Default::default()
        };
        let msg = json!({
            "attachments": [
                {"color": "#2EB67D", "blocks": [
                    {"type": "section", "text": {"type": "mrkdwn",
                     "text": "*fallback live test* — this should arrive WITHOUT an image"}}
                ]},
                {"color": "#2EB67D", "blocks": [
                    {"type": "image",
                     "image_url": "http://10.123.45.67:5082/api/v2/default/alerts/charts/render?d=x&s=y",
                     "alt_text": "chart"}
                ]}
            ]
        })
        .to_string();

        let out = send_http_notification(&endpoint, msg.clone())
            .await
            .unwrap();
        assert!(out.contains("chart image stripped"), "got: {out}");

        // Flag is now set — the follow-up send must pre-strip and succeed on
        // the FIRST post (a rejection would mean pre-strip didn't happen).
        let out2 = send_http_notification(&endpoint, msg).await.unwrap();
        assert!(out2.contains("200"), "got: {out2}");
    }
    use crate::alerts::{
        Condition, build_expr,
        notifications::custom::{
            check_json_context, check_json_context_with_prefix, extract_limit_with_prefix,
            extract_rows_limit, extract_spread_rows_limit, format_variable_value, has_spread_rows,
            is_json_value_position,
        },
    };

    #[test]
    fn test_format_variable_value() {
        // Test common control characters
        assert_eq!(format_variable_value("\n".to_string()), "\\n");
        assert_eq!(format_variable_value("\t".to_string()), "\\t");
        assert_eq!(format_variable_value("\r".to_string()), "\\r");
        assert_eq!(format_variable_value("\"".to_string()), "\\\"");
        assert_eq!(format_variable_value("\\".to_string()), "\\\\");
        assert_eq!(format_variable_value("\0".to_string()), "\\u{0}");

        // Test other control characters
        assert_eq!(format_variable_value("\x1b".to_string()), "\\u{1b}"); // escape
        assert_eq!(format_variable_value("\x08".to_string()), "\\u{8}"); // backspace
        assert_eq!(format_variable_value("\x0c".to_string()), "\\u{c}"); // form feed
        assert_eq!(format_variable_value("\x0a".to_string()), "\\n"); // line feed
        assert_eq!(format_variable_value("\x0d".to_string()), "\\r"); // carriage return
        assert_eq!(format_variable_value("\x09".to_string()), "\\t"); // tab
        assert_eq!(format_variable_value("\x0b".to_string()), "\\u{b}"); // vertical tab

        // Test mixed content
        assert_eq!(
            format_variable_value("Hello\nWorld\tTest\r".to_string()),
            "Hello\\nWorld\\tTest\\r"
        );

        // Test string with quotes and backslashes
        assert_eq!(
            format_variable_value("Hello \"World\" \\ Test".to_string()),
            "Hello \\\"World\\\" \\\\ Test"
        );

        // Test other control characters (should be converted to Unicode escape)
        assert_eq!(format_variable_value("\x01".to_string()), "\\u{1}");
        assert_eq!(format_variable_value("\x02".to_string()), "\\u{2}");
        assert_eq!(format_variable_value("\x1f".to_string()), "\\u{1f}");

        // Test complex string with multiple special characters
        let complex = "Hello\n\"World\"\t\\Test\r\x1b[31mRed\x1b[0m";
        let expected = "Hello\\n\\\"World\\\"\\t\\\\Test\\r\\u{1b}[31mRed\\u{1b}[0m";
        assert_eq!(format_variable_value(complex.to_string()), expected);

        // Test empty string
        assert_eq!(format_variable_value("".to_string()), "");

        // Test string with no special characters
        assert_eq!(
            format_variable_value("Hello World".to_string()),
            "Hello World"
        );

        // Test emoji
        assert_eq!(
            format_variable_value("你好世界セメント한국어atīna👍".to_string()),
            "你好世界セメント한국어atīna👍"
        );
    }

    #[test]
    fn test_format_agg_value() {
        assert_eq!(format_agg_value(Some(42.5)), "42.5");
        assert_eq!(format_agg_value(Some(100.0)), "100");
        assert_eq!(format_agg_value(None), "");
    }

    #[tokio::test]
    async fn test_alert_create() {
        let org_id = "default";
        let stream_name = "default";
        let alert_name = "abc/alert";
        let mut alert: Alert = Default::default();
        alert.name = alert_name.to_string();
        let ret = save(org_id, stream_name, alert_name, alert, true, false).await;
        // alert name should not contain /
        assert!(ret.is_err());
    }

    #[tokio::test]
    async fn test_update_cron_expression_1() {
        let cron_exp = "* * * * * * *";
        let now = Utc::now().second();
        let new_cron_exp = update_cron_expression(cron_exp, now);
        let updated = format!("{now} * * * * * *");
        assert_eq!(new_cron_exp, updated);
    }

    #[tokio::test]
    async fn test_update_cron_expression_2() {
        let cron_exp = "47*/12 * * * * *";
        let now = Utc::now().second();
        let new_cron_exp = update_cron_expression(cron_exp, now);
        assert_eq!(new_cron_exp, "47*/12 * * * * *");
    }

    #[tokio::test]
    async fn test_contains_operator_sql() {
        let condition = Condition {
            column: "auth_username".to_string(),
            operator: Operator::Contains,
            value: json!("enrique"),
            ignore_case: false,
            case_insensitive: None,
        };
        let sql = build_expr(&condition, "", &DataType::Utf8).unwrap();
        assert_eq!(sql, "str_match(\"auth_username\", 'enrique')");
    }

    #[test]
    fn test_to_float_from_number() {
        let val = json!(42.5);
        assert_eq!(to_float(&val), 42.5);

        let val = json!(100);
        assert_eq!(to_float(&val), 100.0);

        let val = json!(0);
        assert_eq!(to_float(&val), 0.0);

        let val = json!(-50.25);
        assert_eq!(to_float(&val), -50.25);
    }

    #[test]
    fn test_to_float_from_string() {
        let val = json!("42.5");
        assert_eq!(to_float(&val), 42.5);

        let val = json!("100");
        assert_eq!(to_float(&val), 100.0);

        let val = json!("0");
        assert_eq!(to_float(&val), 0.0);

        let val = json!("-50.25");
        assert_eq!(to_float(&val), -50.25);
    }

    #[test]
    fn test_to_float_invalid_string() {
        let val = json!("not a number");
        assert_eq!(to_float(&val), 0.0);

        let val = json!("");
        assert_eq!(to_float(&val), 0.0);
    }

    #[test]
    fn test_to_float_null() {
        let val = json!(null);
        assert_eq!(to_float(&val), 0.0);
    }

    #[test]
    fn test_var_value_str_len() {
        let val = VarValue::Str("hello");
        assert_eq!(val.len(), 5);

        let val = VarValue::Str("");
        assert_eq!(val.len(), 0);

        let val = VarValue::Str("你好世界");
        assert_eq!(val.len(), 4);
    }

    #[test]
    fn test_var_value_json_array_len() {
        let values = vec![json!("one"), json!("two"), json!("three")];
        let val = VarValue::JsonArray(&values);
        assert_eq!(val.len(), 3);

        let empty: Vec<Value> = vec![];
        let val = VarValue::JsonArray(&empty);
        assert_eq!(val.len(), 0);
    }

    #[test]
    fn test_var_value_str_to_string_with_length() {
        let val = VarValue::Str("hello world");
        assert_eq!(val.to_string_with_length(5, false), "hello");
        assert_eq!(val.to_string_with_length(100, false), "hello world");
        assert_eq!(val.to_string_with_length(0, false), "hello world");
    }

    #[test]
    fn test_var_value_json_array_to_string_with_length() {
        let values = vec![json!("line1"), json!("line2"), json!("line3")];
        let val = VarValue::JsonArray(&values);

        // Test with separator for non-email
        assert_eq!(val.to_string_with_length(2, false), "line1\\nline2");
        assert_eq!(val.to_string_with_length(3, false), "line1\\nline2\\nline3");
        assert_eq!(
            val.to_string_with_length(100, false),
            "line1\\nline2\\nline3"
        );

        // Test with no separator for email
        assert_eq!(val.to_string_with_length(2, true), "line1line2");
        assert_eq!(val.to_string_with_length(3, true), "line1line2line3");
    }

    #[test]
    fn test_var_value_with_special_characters() {
        let val = VarValue::Str("hello\nworld\t!");
        let result = val.to_string_with_length(100, false);
        assert_eq!(result, "hello\\nworld\\t!");
    }

    #[test]
    fn test_process_variable_replace_simple() {
        let mut tpl = "Hello {name}, welcome!".to_string();
        process_variable_replace(&mut tpl, "name", &VarValue::Str("Alice"), false);
        assert_eq!(tpl, "Hello Alice, welcome!");
    }

    #[test]
    fn test_process_variable_replace_with_length() {
        let mut tpl = "Message: {msg:10}".to_string();
        process_variable_replace(
            &mut tpl,
            "msg",
            &VarValue::Str("This is a very long message"),
            false,
        );
        assert_eq!(tpl, "Message: This is a ");
    }

    #[test]
    fn test_process_variable_replace_json_array() {
        let values = vec![json!("row1"), json!("row2")];
        let mut tpl = "Rows: {rows}".to_string();
        process_variable_replace(&mut tpl, "rows", &VarValue::JsonArray(&values), false);
        assert_eq!(tpl, "Rows: row1\\nrow2");
    }

    #[test]
    fn test_process_variable_replace_no_match() {
        let mut tpl = "Hello {name}".to_string();
        let original = tpl.clone();
        process_variable_replace(&mut tpl, "age", &VarValue::Str("30"), false);
        assert_eq!(tpl, original); // Should remain unchanged
    }

    #[test]
    fn test_get_row_column_map_empty() {
        let rows: Vec<Map<String, Value>> = vec![];
        let result = get_row_column_map(&rows);
        assert!(result.is_empty());
    }

    #[test]
    fn test_get_row_column_map_single_row() {
        let mut row = Map::new();
        row.insert("name".to_string(), json!("Alice"));
        row.insert("age".to_string(), json!(30));
        let rows = vec![row];

        let result = get_row_column_map(&rows);
        assert_eq!(result.len(), 2);
        assert!(result.contains_key("name"));
        assert!(result.contains_key("age"));
        assert!(result.get("name").unwrap().contains("Alice"));
        assert!(result.get("age").unwrap().contains("30"));
    }

    #[test]
    fn test_get_row_column_map_multiple_rows() {
        let mut row1 = Map::new();
        row1.insert("name".to_string(), json!("Alice"));
        row1.insert("score".to_string(), json!(95.5));

        let mut row2 = Map::new();
        row2.insert("name".to_string(), json!("Bob"));
        row2.insert("score".to_string(), json!(87.3));

        let rows = vec![row1, row2];

        let result = get_row_column_map(&rows);
        assert_eq!(result.len(), 2);

        let names = result.get("name").unwrap();
        assert_eq!(names.len(), 2);
        assert!(names.contains("Alice"));
        assert!(names.contains("Bob"));

        let scores = result.get("score").unwrap();
        assert_eq!(scores.len(), 2);
        assert!(scores.contains("95.5"));
        assert!(scores.contains("87.3"));
    }

    #[test]
    fn test_get_row_column_map_duplicate_values() {
        let mut row1 = Map::new();
        row1.insert("status".to_string(), json!("active"));

        let mut row2 = Map::new();
        row2.insert("status".to_string(), json!("active"));

        let rows = vec![row1, row2];

        let result = get_row_column_map(&rows);
        let statuses = result.get("status").unwrap();
        // HashSet should deduplicate
        assert_eq!(statuses.len(), 1);
        assert!(statuses.contains("active"));
    }

    #[test]
    fn test_get_alert_start_end_time_with_given_time() {
        let vars = HashMap::new();
        let period = 5;
        let rows_end_time = 1000000;
        let start_time = Some(500000);
        let use_given_time = true;

        let (start, end) =
            get_alert_start_end_time(&vars, period, rows_end_time, start_time, use_given_time);
        assert_eq!(start, 500000);
        assert_eq!(end, 1000000);
    }

    #[test]
    fn test_get_alert_start_end_time_calculate_from_period() {
        let vars = HashMap::new();
        let period = 5; // 5 minutes
        let rows_end_time = 1000000;
        let start_time = None;
        let use_given_time = true;

        let (start, end) =
            get_alert_start_end_time(&vars, period, rows_end_time, start_time, use_given_time);
        assert_eq!(end, 1000000);
        assert!(start < end);
        // Should be approximately 5 minutes (300 seconds = 300,000,000 microseconds) before end
        assert!(end - start >= 299_000_000 && end - start <= 301_000_000);
    }

    #[test]
    fn test_get_alert_start_end_time_from_timestamp() {
        let mut vars = HashMap::new();
        let mut timestamps = HashSet::new();
        timestamps.insert("800000".to_string());
        timestamps.insert("900000".to_string());
        vars.insert(TIMESTAMP_COL_NAME.to_string(), timestamps);

        let period = 5;
        let rows_end_time = 1000000;
        let start_time = None;
        let use_given_time = false;

        let (start, end) =
            get_alert_start_end_time(&vars, period, rows_end_time, start_time, use_given_time);
        assert_eq!(start, 800000);
        // end should be 900000 + 1 minute (60,000,000 microseconds)
        assert_eq!(end, 60900000);
    }

    #[test]
    fn test_get_alert_start_end_time_from_sql_time() {
        let mut vars = HashMap::new();
        let mut min_times = HashSet::new();
        min_times.insert("700000".to_string());
        vars.insert("zo_sql_min_time".to_string(), min_times);

        let mut max_times = HashSet::new();
        max_times.insert("950000".to_string());
        vars.insert("zo_sql_max_time".to_string(), max_times);

        let period = 5;
        let rows_end_time = 1000000;
        let start_time = None;
        let use_given_time = false;

        let (start, end) =
            get_alert_start_end_time(&vars, period, rows_end_time, start_time, use_given_time);
        assert_eq!(start, 700000);
        // end should be 950000 + 1 minute (60,000,000 microseconds)
        assert_eq!(end, 60950000);
    }

    #[test]
    fn test_get_alert_start_end_time_no_data() {
        let vars = HashMap::new();
        let period = 10; // 10 minutes
        let rows_end_time = 2000000;
        let start_time = None;
        let use_given_time = false;

        let (start, end) =
            get_alert_start_end_time(&vars, period, rows_end_time, start_time, use_given_time);
        // Should use rows_end_time as end
        assert_eq!(end, 2000000);
        // Should calculate start from period
        assert!(end - start >= 599_000_000 && end - start <= 601_000_000); // ~10 minutes
    }

    #[test]
    fn test_get_alert_start_end_time_time_range_too_small() {
        let mut vars = HashMap::new();
        let mut timestamps = HashSet::new();
        // Very close timestamps (less than 1 minute apart)
        timestamps.insert("1000000".to_string());
        timestamps.insert("1001000".to_string());
        vars.insert(TIMESTAMP_COL_NAME.to_string(), timestamps);

        let period = 5;
        let rows_end_time = 1002000;
        let start_time = Some(1000000);
        let use_given_time = false;

        let (start, end) =
            get_alert_start_end_time(&vars, period, rows_end_time, start_time, use_given_time);
        // The end time will be max timestamp + 1 minute = 1001000 + 60,000,000
        assert_eq!(end, 61001000);
        // When time range is too small and start_time is provided, it should use provided
        // start_time
        assert_eq!(start, 1000000);
    }

    #[test]
    fn test_get_alert_start_end_time_with_explicit_start_time() {
        let vars = HashMap::new();
        let period = 15;
        let rows_end_time = 3000000;
        let start_time = Some(1500000);
        let use_given_time = false;

        let (start, _end) =
            get_alert_start_end_time(&vars, period, rows_end_time, start_time, use_given_time);
        // When range is too small, should use provided start_time
        assert!(start <= 1500000 || start == 3000000 - 15 * 60 * 1_000_000);
    }

    #[test]
    fn test_check_json_context_simple() {
        let tpl = r#"{"hits": "{rows}"}"#;
        assert!(check_json_context(tpl, "rows"));
    }

    #[test]
    fn test_check_json_context_with_spaces() {
        let tpl = r#"{"hits":  "{rows}"  }"#;
        assert!(check_json_context(tpl, "rows"));
    }

    #[test]
    fn test_check_json_context_not_json() {
        let tpl = r#"{"hits": "The hits got {rows}"}"#;
        assert!(!check_json_context(tpl, "rows"));
    }

    #[test]
    fn test_check_json_context_with_comma() {
        let tpl = r#"{"hits": "{rows}", "count": 5}"#;
        assert!(check_json_context(tpl, "rows"));
    }

    #[test]
    fn test_var_value_json_array() {
        let json_vals = vec![
            json!({"name": "Alice", "age": 30}),
            json!({"name": "Bob", "age": 25}),
        ];
        let val = VarValue::JsonArray(&json_vals);
        assert_eq!(val.len(), 2);
    }

    #[test]
    fn test_var_value_json_array_to_string() {
        let json_vals = vec![json!({"name": "Alice"}), json!({"name": "Bob"})];
        let val = VarValue::JsonArray(&json_vals);
        let result = val.to_string_with_length(2, false);
        assert!(result.contains("Alice"));
        assert!(result.contains("Bob"));
        assert!(result.contains("\\n"));
    }

    #[test]
    fn test_process_row_template_json_type() {
        let row_template = r#"{"user": "{name}", "score": "{score}"}"#.to_string();
        let mut row1 = Map::new();
        row1.insert("name".to_string(), json!("Alice"));
        row1.insert("score".to_string(), json!(95));
        let rows = vec![row1];

        let mut alert = Alert::default();
        alert.row_template_type = RowTemplateType::Json;

        let result = process_row_template(
            "test_org",
            &row_template,
            &alert,
            RowTemplateType::Json,
            &rows,
        );

        assert_eq!(result.len(), 1);
        assert!(result[0].is_object());

        let obj = result[0].as_object().unwrap();
        assert_eq!(obj.get("user").unwrap().as_str().unwrap(), "Alice");
        assert_eq!(obj.get("score").unwrap().as_str().unwrap(), "95");
    }

    #[test]
    fn test_process_row_template_string_type() {
        let row_template = "User: {name}, Score: {score}".to_string();
        let mut row1 = Map::new();
        row1.insert("name".to_string(), json!("Alice"));
        row1.insert("score".to_string(), json!(95));
        let rows = vec![row1];

        let mut alert = Alert::default();
        alert.row_template_type = RowTemplateType::String;

        let result = process_row_template(
            "test_org",
            &row_template,
            &alert,
            RowTemplateType::String,
            &rows,
        );

        assert_eq!(result.len(), 1);
        assert!(result[0].is_string());
        assert_eq!(result[0].as_str().unwrap(), "User: Alice, Score: 95");
    }

    #[test]
    fn test_process_row_template_start_end_time_millis() {
        let row_template = "{alert_start_time_millis}-{alert_end_time_millis}".to_string();
        let mut with_window = Map::new();
        with_window.insert(
            "zo_sql_min_time".to_string(),
            json!(1_785_578_400_123_456_i64),
        );
        with_window.insert(
            "zo_sql_max_time".to_string(),
            json!(1_785_579_000_000_000_i64),
        );
        let mut without_time = Map::new();
        without_time.insert("name".to_string(), json!("Alice"));

        let result = process_row_template(
            "test_org",
            &row_template,
            &Alert::default(),
            RowTemplateType::String,
            &[with_window, without_time],
        );

        assert_eq!(result[0].as_str().unwrap(), "1785578400123-1785579000000");
        assert_eq!(result[1].as_str().unwrap(), "N/A-N/A");
    }

    #[test]
    fn test_process_row_template_json_type_invalid_json_fallback() {
        let row_template = "This is not valid JSON: {name}".to_string();
        let mut row1 = Map::new();
        row1.insert("name".to_string(), json!("Alice"));
        let rows = vec![row1];

        let mut alert = Alert::default();
        alert.row_template_type = RowTemplateType::Json;

        let result = process_row_template(
            "test_org",
            &row_template,
            &alert,
            RowTemplateType::Json,
            &rows,
        );

        assert_eq!(result.len(), 1);
        // Should fallback to string when JSON parsing fails
        assert!(result[0].is_string());
    }

    #[test]
    fn test_process_row_template_spread_row_json_type() {
        let row_template = "{...row}".to_string();
        let mut row1 = Map::new();
        row1.insert("host".to_string(), json!("web-1"));
        row1.insert("cpu".to_string(), json!(92.5));
        let mut row2 = Map::new();
        row2.insert("host".to_string(), json!("web-2"));
        row2.insert("cpu".to_string(), json!(88.1));
        let rows = vec![row1, row2];

        let mut alert = Alert::default();
        alert.row_template_type = RowTemplateType::Json;

        let result = process_row_template(
            "test_org",
            &row_template,
            &alert,
            RowTemplateType::Json,
            &rows,
        );

        assert_eq!(result.len(), 2);
        assert!(result[0].is_object());
        assert_eq!(
            result[0].get("host").and_then(|v| v.as_str()),
            Some("web-1")
        );
        assert_eq!(result[0].get("cpu").and_then(|v| v.as_f64()), Some(92.5));
        assert!(result[1].is_object());
        assert_eq!(
            result[1].get("host").and_then(|v| v.as_str()),
            Some("web-2")
        );
    }

    #[test]
    fn test_process_row_template_spread_row_string_type() {
        let row_template = "{...row}".to_string();
        let mut row1 = Map::new();
        row1.insert("host".to_string(), json!("web-1"));
        row1.insert("cpu".to_string(), json!(92.5));
        let rows = vec![row1];

        let alert = Alert::default();

        let result = process_row_template(
            "test_org",
            &row_template,
            &alert,
            RowTemplateType::String,
            &rows,
        );

        assert_eq!(result.len(), 1);
        assert!(result[0].is_string());
        let s = result[0].as_str().unwrap();
        let v: Value = serde_json::from_str(s).unwrap();
        assert_eq!(v.get("host").and_then(|v| v.as_str()), Some("web-1"));
    }

    #[test]
    fn test_process_row_template_spread_row_with_surrounding_whitespace() {
        let row_template = "  {...row}  ".to_string();
        let mut row1 = Map::new();
        row1.insert("level".to_string(), json!("error"));
        let rows = vec![row1];

        let mut alert = Alert::default();
        alert.row_template_type = RowTemplateType::Json;

        let result = process_row_template(
            "test_org",
            &row_template,
            &alert,
            RowTemplateType::Json,
            &rows,
        );

        assert_eq!(result.len(), 1);
        assert!(result[0].is_object());
        assert_eq!(
            result[0].get("level").and_then(|v| v.as_str()),
            Some("error")
        );
    }

    #[test]
    fn test_process_row_template_spread_row_embedded_json_with_modifiers() {
        let row = json!({
            "host": "web-1",
            "message": "{alert_name} {...row} {host|humanize}",
            "nested": {"values": [true, null, 42]},
            "ratio": 0.5
        });
        let rows = vec![serde_json::from_value(row.clone()).unwrap()];
        let result = process_row_template(
            "test_org",
            r#"{"payload":{...row},"host":"{host}","ratio":"{ratio|humanizePercentage}"}"#,
            &Alert::default(),
            RowTemplateType::Json,
            &rows,
        );
        assert_eq!(
            result,
            vec![json!({"payload": row, "host": "web-1", "ratio": "50%"})]
        );
    }

    #[test]
    fn test_process_row_template_spread_row_does_not_expand_row_values() {
        let row = json!({"message": "{...row}"});
        let rows = vec![serde_json::from_value(row.clone()).unwrap()];
        let json = serde_json::to_string(&row).unwrap();
        let result = process_row_template(
            "test_org",
            "{message} | {...row} | {...row}",
            &Alert::default(),
            RowTemplateType::String,
            &rows,
        );
        assert_eq!(
            result,
            vec![Value::String(format!("{{...row}} | {json} | {json}"))]
        );
    }

    #[test]
    fn test_process_row_template_spread_row_empty_inputs() {
        for row_type in [RowTemplateType::Json, RowTemplateType::String] {
            assert!(
                process_row_template("test_org", "{...row}", &Alert::default(), row_type, &[])
                    .is_empty()
            );
            let result = process_row_template(
                "test_org",
                "{...row}",
                &Alert::default(),
                row_type,
                &[Map::new()],
            );
            let expected = if row_type == RowTemplateType::Json {
                json!({})
            } else {
                json!("{}")
            };
            assert_eq!(result, vec![expected]);
        }
    }

    #[test]
    fn test_process_row_template_spread_row_preserves_literal_field_precedence() {
        let rows = vec![
            serde_json::from_value(json!({
                "...row": "literal value",
                "host": "web-1"
            }))
            .unwrap(),
        ];
        for row_type in [RowTemplateType::String, RowTemplateType::Json] {
            for (template, expected) in [
                ("{...row}", "literal value"),
                ("  {...row}  ", "  literal value  "),
                ("{...row:4}", "lite"),
                ("{...row} | {...row:4}", "literal value | lite"),
            ] {
                assert_eq!(
                    process_row_template("test_org", template, &Alert::default(), row_type, &rows),
                    vec![Value::String(expected.into())]
                );
            }
        }
        assert_eq!(
            process_row_template(
                "test_org",
                r#"{"value":"{...row}","short":"{...row:4}"}"#,
                &Alert::default(),
                RowTemplateType::Json,
                &rows,
            ),
            vec![json!({"value": "literal value", "short": "lite"})]
        );
    }

    #[test]
    fn test_json_array_backward_compatibility_with_string_values() {
        // This test verifies that JsonArray with Value::String behaves identically
        // to the old Vector implementation with plain strings

        // Simulate what process_row_template returns for String type templates
        let string_values = vec![
            Value::String("Alert 1: User Alice logged in".to_string()),
            Value::String("Alert 2: User Bob logged out".to_string()),
            Value::String("Alert 3: System startup".to_string()),
        ];

        // Test that JsonArray handles these string values correctly
        let var_value = VarValue::JsonArray(&string_values);

        // Verify length
        assert_eq!(var_value.len(), 3);

        // Verify string conversion with newline separator (non-email)
        let result_non_email = var_value.to_string_with_length(3, false);
        assert_eq!(
            result_non_email,
            "Alert 1: User Alice logged in\\nAlert 2: User Bob logged out\\nAlert 3: System startup"
        );

        // Verify string conversion without separator (email)
        let result_email = var_value.to_string_with_length(3, true);
        assert_eq!(
            result_email,
            "Alert 1: User Alice logged inAlert 2: User Bob logged outAlert 3: System startup"
        );

        // Verify length limiting works
        let result_limited = var_value.to_string_with_length(2, false);
        assert_eq!(
            result_limited,
            "Alert 1: User Alice logged in\\nAlert 2: User Bob logged out"
        );
    }

    #[test]
    fn test_json_array_injection_with_string_values() {
        // Test that Value::String containing JSON gets properly parsed and injected
        // This simulates what happens when row_template_type is Json and the template
        // produces JSON strings that need to be injected as actual JSON objects

        let json_str1 = r#"{"level": "error", "job": "test"}"#;
        let json_str2 = r#"{"level": "warn", "job": "test2"}"#;

        // Simulate rows_tpl_val containing Value::String with JSON content
        let rows_tpl_val = [
            Value::String(json_str1.to_string()),
            Value::String(json_str2.to_string()),
        ];

        // Parse them as the fix does
        let mut parsed_values = Vec::new();
        for v in rows_tpl_val.iter() {
            if let Value::String(s) = v {
                if let Ok(parsed) = serde_json::from_str::<Value>(s) {
                    parsed_values.push(parsed)
                }
            } else {
                parsed_values.push(v.clone());
            }
        }

        // Create the array and serialize
        let json_array = Value::Array(parsed_values);
        let json_str = serde_json::to_string(&json_array).unwrap();

        // Verify it's a proper JSON array (not escaped strings)
        let deserialized: Value = serde_json::from_str(&json_str).unwrap();
        assert!(deserialized.is_array());

        let arr = deserialized.as_array().unwrap();
        assert_eq!(arr.len(), 2);
        assert!(arr[0].is_object());
        assert!(arr[1].is_object());

        // Verify the objects have the correct structure
        assert_eq!(arr[0]["level"], "error");
        assert_eq!(arr[0]["job"], "test");
        assert_eq!(arr[1]["level"], "warn");
        assert_eq!(arr[1]["job"], "test2");
    }

    #[test]
    fn test_check_json_context_valid_cases() {
        // Basic case with closing brace: "key": "{rows}"
        assert!(check_json_context(r#""data": "{rows}"}"#, "rows"));

        // Basic case with comma: "key": "{rows}",
        assert!(check_json_context(r#""data": "{rows}","#, "rows"));

        // With comma and more fields after
        assert!(check_json_context(
            r#""data": "{rows}", "other": "value""#,
            "rows"
        ));

        // With whitespace before colon
        assert!(check_json_context(r#""data" : "{rows}"}"#, "rows"));

        // With whitespace after colon
        assert!(check_json_context(r#""data":  "{rows}"}"#, "rows"));

        // With whitespace before comma
        assert!(check_json_context(r#""data": "{rows}" ,"#, "rows"));

        // With whitespace before closing brace
        assert!(check_json_context(r#""data": "{rows}" }"#, "rows"));

        // Nested in object
        assert!(check_json_context(
            r#"{"items": "{rows}", "count": 5}"#,
            "rows"
        ));

        // Multiple levels of nesting
        assert!(check_json_context(
            r#"{"outer": {"inner": "{rows}"}}"#,
            "rows"
        ));

        // Different variable names
        assert!(check_json_context(r#""items": "{data}"}"#, "data"));
        assert!(check_json_context(r#""result": "{result}"}"#, "result"));
        assert!(check_json_context(r#""count": "{count}"}"#, "count"));
    }

    #[test]
    fn test_check_json_context_invalid_cases() {
        // Variable with text before it (string interpolation)
        assert!(!check_json_context(r#""data": "prefix {rows}""#, "rows"));

        // Variable with text after it (string interpolation)
        assert!(!check_json_context(r#""data": "{rows} suffix""#, "rows"));

        // Variable with text on both sides
        assert!(!check_json_context(
            r#""data": "prefix {rows} suffix""#,
            "rows"
        ));

        // Missing quotes around variable
        assert!(!check_json_context(r#""data": {rows}"#, "rows"));

        // Not after a colon (not in value position)
        assert!(!check_json_context(r#""{rows}": "value""#, "rows"));

        // In middle of string with other content
        assert!(!check_json_context(
            r#""data": "Total: {rows} items""#,
            "rows"
        ));

        // Not followed by comma or closing brace
        assert!(!check_json_context(r#""data": "{rows}" "other""#, "rows"));

        // Variable not present
        assert!(!check_json_context(r#""data": "value""#, "rows"));

        // Variable without quotes
        assert!(!check_json_context(
            r#""data": {rows}, "other": "value""#,
            "rows"
        ));

        // Wrong variable name
        assert!(!check_json_context(r#""data": "{other}""#, "rows"));
    }

    #[test]
    fn test_check_json_context_edge_cases() {
        // Empty template
        assert!(!check_json_context("", "rows"));

        // Only the variable
        assert!(!check_json_context(r#""{rows}""#, "rows"));

        // Variable at start without proper JSON context
        assert!(!check_json_context(r#""{rows}", "other": "value""#, "rows"));

        // Multiple occurrences - should match the first valid one
        assert!(check_json_context(
            r#""data": "{rows}", "backup": "old {rows} data""#,
            "rows"
        ));

        // Tab characters instead of spaces
        assert!(check_json_context("\"data\":\t\"{rows}\"\t,", "rows"));

        // Newlines in template
        assert!(check_json_context("\"data\": \"{rows}\"\n,", "rows"));

        // Real-world webhook payload example
        assert!(check_json_context(
            r#"{"alert": "test", "rows": "{rows}", "count": 5}"#,
            "rows"
        ));

        // Array context (should still work)
        assert!(check_json_context(
            r#"{"items": [{"data": "{rows}"}]}"#,
            "rows"
        ));
    }

    #[test]
    fn test_check_json_context_special_characters() {
        // Variable name with underscores
        assert!(check_json_context(r#""data": "{row_data}"}"#, "row_data"));

        // Variable name with numbers
        assert!(check_json_context(r#""data": "{rows123}"}"#, "rows123"));

        // Escaped quotes in surrounding JSON (valid JSON)
        assert!(check_json_context(
            r#""data": "{rows}", "msg": "test\"quote""#,
            "rows"
        ));
    }

    #[test]
    fn test_check_json_context_with_limit() {
        // "{rows:1}" in JSON value position
        assert!(check_json_context(r#""fields": "{rows:1}"}"#, "rows"));

        // "{rows:10}" with larger number
        assert!(check_json_context(r#""data": "{rows:10}","#, "rows"));

        // "{rows:3}" nested in object
        assert!(check_json_context(
            r#"{"embeds": [{"fields": "{rows:3}"}]}"#,
            "rows"
        ));

        // "{rows:N}" not in value position — should be false
        assert!(!check_json_context(r#""{rows:2}": "value""#, "rows"));

        // "{rows:N}" with text around it — should be false
        assert!(!check_json_context(r#""data": "prefix {rows:1}""#, "rows"));
    }

    #[test]
    fn test_extract_rows_limit() {
        // Simple "{rows:1}"
        assert_eq!(extract_rows_limit(r#""fields": "{rows:1}""#), Some(1));

        // Larger limit
        assert_eq!(extract_rows_limit(r#""data": "{rows:25}""#), Some(25));

        // No limit — just "{rows}"
        assert_eq!(extract_rows_limit(r#""data": "{rows}""#), None);

        // No rows pattern at all
        assert_eq!(extract_rows_limit(r#""data": "something""#), None);
    }

    #[tokio::test]
    async fn test_process_dest_template_json_rows_single_objects() {
        // JSON row template producing single objects: "{rows}" → [obj1, obj2]
        let dest_tpl = r#"{"alert": "{alert_name}", "data": "{rows}"}"#;
        let rows_tpl_val = vec![
            json!({"user": "Alice", "score": 95}),
            json!({"user": "Bob", "score": 80}),
        ];
        let mut row1 = Map::new();
        row1.insert("user".to_string(), json!("Alice"));
        row1.insert("score".to_string(), json!(95));
        let mut row2 = Map::new();
        row2.insert("user".to_string(), json!("Bob"));
        row2.insert("score".to_string(), json!(80));
        let rows = vec![row1, row2];

        let alert = Alert::default();
        let options = ProcessTemplateOptions {
            rows_end_time: 0,
            start_time: None,
            evaluation_timestamp: 0,
            is_email: false,
            level: None,
            actual_value: None,
            episode_id: None,
            resolved: false,
        };

        let result = process_dest_template(
            "test_org",
            dest_tpl,
            &alert,
            &rows,
            &rows_tpl_val,
            options,
            &hashbrown::HashMap::new(),
            None,
        )
        .await;

        // The result should be valid JSON with rows as a JSON array of objects
        let parsed: Value = serde_json::from_str(&result).unwrap();
        let data = &parsed["data"];
        assert!(data.is_array());
        let arr = data.as_array().unwrap();
        assert_eq!(arr.len(), 2);
        assert_eq!(arr[0]["user"], "Alice");
        assert_eq!(arr[1]["user"], "Bob");
    }

    #[tokio::test]
    async fn test_process_dest_template_start_end_time_millis() {
        let dest_tpl = r#"{"from": "{alert_start_time_millis}", "to": "{alert_end_time_millis}"}"#;
        let mut row1 = Map::new();
        row1.insert(
            TIMESTAMP_COL_NAME.to_string(),
            json!(1_785_578_400_123_456_i64),
        );
        let mut row2 = Map::new();
        row2.insert(
            TIMESTAMP_COL_NAME.to_string(),
            json!(1_785_578_430_000_000_i64),
        );
        let options = ProcessTemplateOptions {
            rows_end_time: 0,
            start_time: None,
            evaluation_timestamp: 0,
            is_email: false,
            level: None,
            actual_value: None,
            episode_id: None,
            resolved: false,
        };

        let result = process_dest_template(
            "test_org",
            dest_tpl,
            &Alert::default(),
            &[row1, row2],
            &[],
            options,
            &hashbrown::HashMap::new(),
            None,
        )
        .await;

        // the end bound carries the one-minute pad of get_alert_start_end_time
        assert_eq!(
            result,
            r#"{"from": "1785578400123", "to": "1785578490000"}"#
        );
    }

    #[tokio::test]
    async fn test_process_dest_template_json_rows_with_limit() {
        // "{rows:1}" should limit to 1 row
        let dest_tpl = r#"{"data": "{rows:1}"}"#;
        let rows_tpl_val = vec![
            json!({"user": "Alice"}),
            json!({"user": "Bob"}),
            json!({"user": "Charlie"}),
        ];
        let mut row1 = Map::new();
        row1.insert("user".to_string(), json!("Alice"));
        let mut row2 = Map::new();
        row2.insert("user".to_string(), json!("Bob"));
        let mut row3 = Map::new();
        row3.insert("user".to_string(), json!("Charlie"));
        let rows = vec![row1, row2, row3];

        let alert = Alert::default();
        let options = ProcessTemplateOptions {
            rows_end_time: 0,
            start_time: None,
            evaluation_timestamp: 0,
            is_email: false,
            level: None,
            actual_value: None,
            episode_id: None,
            resolved: false,
        };

        let result = process_dest_template(
            "test_org",
            dest_tpl,
            &alert,
            &rows,
            &rows_tpl_val,
            options,
            &hashbrown::HashMap::new(),
            None,
        )
        .await;

        let parsed: Value = serde_json::from_str(&result).unwrap();
        let data = &parsed["data"];
        assert!(data.is_array());
        let arr = data.as_array().unwrap();
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0]["user"], "Alice");
    }

    #[tokio::test]
    async fn test_process_dest_template_json_rows_array_row_template() {
        // Row template produces an array of objects per row — result is array of arrays
        let dest_tpl = r#"{"embeds": [{"fields": "{rows}"}]}"#;
        let rows_tpl_val = vec![json!([
            {"name": "URL", "value": "/api/test"},
            {"name": "Method", "value": "GET"}
        ])];
        let mut row1 = Map::new();
        row1.insert("url".to_string(), json!("/api/test"));
        row1.insert("method".to_string(), json!("GET"));
        let rows = vec![row1];

        let alert = Alert::default();
        let options = ProcessTemplateOptions {
            rows_end_time: 0,
            start_time: None,
            evaluation_timestamp: 0,
            is_email: false,
            level: None,
            actual_value: None,
            episode_id: None,
            resolved: false,
        };

        let result = process_dest_template(
            "test_org",
            dest_tpl,
            &alert,
            &rows,
            &rows_tpl_val,
            options,
            &hashbrown::HashMap::new(),
            None,
        )
        .await;

        let parsed: Value = serde_json::from_str(&result).unwrap();
        let fields = &parsed["embeds"][0]["fields"];
        assert!(fields.is_array());
        // Single row producing an array → result is [[obj, obj]]
        let outer = fields.as_array().unwrap();
        assert_eq!(outer.len(), 1);
        assert!(outer[0].is_array());
        let inner = outer[0].as_array().unwrap();
        assert_eq!(inner.len(), 2);
        assert_eq!(inner[0]["name"], "URL");
        assert_eq!(inner[1]["name"], "Method");
    }

    #[tokio::test]
    async fn test_process_dest_template_string_rows_unchanged() {
        // String row template values (Value::String) should use the old string replacement path
        let dest_tpl = r#"{"data": "{rows}"}"#;
        let rows_tpl_val = vec![
            Value::String("Alert 1: user Alice".to_string()),
            Value::String("Alert 2: user Bob".to_string()),
        ];
        let mut row1 = Map::new();
        row1.insert("user".to_string(), json!("Alice"));
        let mut row2 = Map::new();
        row2.insert("user".to_string(), json!("Bob"));
        let rows = vec![row1, row2];

        let alert = Alert::default();
        let options = ProcessTemplateOptions {
            rows_end_time: 0,
            start_time: None,
            evaluation_timestamp: 0,
            is_email: false,
            level: None,
            actual_value: None,
            episode_id: None,
            resolved: false,
        };

        let result = process_dest_template(
            "test_org",
            dest_tpl,
            &alert,
            &rows,
            &rows_tpl_val,
            options,
            &hashbrown::HashMap::new(),
            None,
        )
        .await;

        // String values should be joined with \n (non-email), not injected as JSON array
        assert!(result.contains("Alert 1: user Alice"));
        assert!(result.contains("Alert 2: user Bob"));
        // Should NOT be a JSON array
        assert!(!result.contains("[\"Alert 1"));
    }

    #[test]
    fn test_check_json_context_with_spread() {
        // "{...rows}" in JSON value position
        assert!(check_json_context(r#""fields": "{...rows}"}"#, "rows"));
        assert!(check_json_context(r#""fields": "{...rows}","#, "rows"));

        // "{...rows:N}" in JSON value position
        assert!(check_json_context(r#""fields": "{...rows:3}"}"#, "rows"));
        assert!(check_json_context(
            r#"{"embeds": [{"fields": "{...rows:1}"}]}"#,
            "rows"
        ));

        // Not in value position — should be false
        assert!(!check_json_context(r#""{...rows}": "value""#, "rows"));
        assert!(!check_json_context(r#""data": "prefix {...rows}""#, "rows"));
    }

    #[test]
    fn test_extract_spread_rows_limit() {
        assert_eq!(
            extract_spread_rows_limit(r#""fields": "{...rows:1}""#),
            Some(1)
        );
        assert_eq!(
            extract_spread_rows_limit(r#""data": "{...rows:10}""#),
            Some(10)
        );
        assert_eq!(extract_spread_rows_limit(r#""data": "{...rows}""#), None);
        assert_eq!(extract_spread_rows_limit(r#""data": "{rows:3}""#), None);
    }

    #[test]
    fn test_has_spread_rows() {
        assert!(has_spread_rows(r#""fields": "{...rows}""#));
        assert!(has_spread_rows(r#""fields": "{...rows:2}""#));
        assert!(!has_spread_rows(r#""fields": "{rows}""#));
        assert!(!has_spread_rows(r#""fields": "{rows:2}""#));
    }

    #[tokio::test]
    async fn test_process_dest_template_spread_rows_flattens_arrays() {
        // "{...rows}" should flatten array row templates into a single array
        let dest_tpl = r#"{"embeds": [{"fields": "{...rows}"}]}"#;
        let rows_tpl_val = vec![
            json!([
                {"name": "URL", "value": "/api/test"},
                {"name": "Method", "value": "GET"}
            ]),
            json!([
                {"name": "URL", "value": "/api/other"},
                {"name": "Method", "value": "POST"}
            ]),
        ];
        let mut row1 = Map::new();
        row1.insert("url".to_string(), json!("/api/test"));
        let mut row2 = Map::new();
        row2.insert("url".to_string(), json!("/api/other"));
        let rows = vec![row1, row2];

        let alert = Alert::default();
        let options = ProcessTemplateOptions {
            rows_end_time: 0,
            start_time: None,
            evaluation_timestamp: 0,
            is_email: false,
            level: None,
            actual_value: None,
            episode_id: None,
            resolved: false,
        };

        let result = process_dest_template(
            "test_org",
            dest_tpl,
            &alert,
            &rows,
            &rows_tpl_val,
            options,
            &hashbrown::HashMap::new(),
            None,
        )
        .await;

        let parsed: Value = serde_json::from_str(&result).unwrap();
        let fields = &parsed["embeds"][0]["fields"];
        assert!(fields.is_array());
        // Flattened: 2 rows x 2 objects each = 4 objects in a flat array
        let arr = fields.as_array().unwrap();
        assert_eq!(arr.len(), 4);
        assert_eq!(arr[0]["name"], "URL");
        assert_eq!(arr[0]["value"], "/api/test");
        assert_eq!(arr[1]["name"], "Method");
        assert_eq!(arr[1]["value"], "GET");
        assert_eq!(arr[2]["name"], "URL");
        assert_eq!(arr[2]["value"], "/api/other");
        assert_eq!(arr[3]["name"], "Method");
        assert_eq!(arr[3]["value"], "POST");
    }

    #[tokio::test]
    async fn test_process_dest_template_spread_rows_with_limit() {
        // "{...rows:1}" should limit to 1 row then flatten
        let dest_tpl = r#"{"fields": "{...rows:1}"}"#;
        let rows_tpl_val = vec![
            json!([
                {"name": "URL", "value": "/api/test"},
                {"name": "Method", "value": "GET"}
            ]),
            json!([
                {"name": "URL", "value": "/api/other"},
                {"name": "Method", "value": "POST"}
            ]),
        ];
        let mut row1 = Map::new();
        row1.insert("url".to_string(), json!("/api/test"));
        let mut row2 = Map::new();
        row2.insert("url".to_string(), json!("/api/other"));
        let rows = vec![row1, row2];

        let alert = Alert::default();
        let options = ProcessTemplateOptions {
            rows_end_time: 0,
            start_time: None,
            evaluation_timestamp: 0,
            is_email: false,
            level: None,
            actual_value: None,
            episode_id: None,
            resolved: false,
        };

        let result = process_dest_template(
            "test_org",
            dest_tpl,
            &alert,
            &rows,
            &rows_tpl_val,
            options,
            &hashbrown::HashMap::new(),
            None,
        )
        .await;

        let parsed: Value = serde_json::from_str(&result).unwrap();
        let fields = &parsed["fields"];
        assert!(fields.is_array());
        // Only 1 row (with 2 objects) flattened
        let arr = fields.as_array().unwrap();
        assert_eq!(arr.len(), 2);
        assert_eq!(arr[0]["name"], "URL");
        assert_eq!(arr[0]["value"], "/api/test");
        assert_eq!(arr[1]["name"], "Method");
        assert_eq!(arr[1]["value"], "GET");
    }

    #[tokio::test]
    async fn test_process_dest_template_spread_rows_single_objects() {
        // "{...rows}" with single object rows (no arrays) — works like "{rows}"
        let dest_tpl = r#"{"data": "{...rows}"}"#;
        let rows_tpl_val = vec![json!({"user": "Alice"}), json!({"user": "Bob"})];
        let mut row1 = Map::new();
        row1.insert("user".to_string(), json!("Alice"));
        let mut row2 = Map::new();
        row2.insert("user".to_string(), json!("Bob"));
        let rows = vec![row1, row2];

        let alert = Alert::default();
        let options = ProcessTemplateOptions {
            rows_end_time: 0,
            start_time: None,
            evaluation_timestamp: 0,
            is_email: false,
            level: None,
            actual_value: None,
            episode_id: None,
            resolved: false,
        };

        let result = process_dest_template(
            "test_org",
            dest_tpl,
            &alert,
            &rows,
            &rows_tpl_val,
            options,
            &hashbrown::HashMap::new(),
            None,
        )
        .await;

        let parsed: Value = serde_json::from_str(&result).unwrap();
        let data = &parsed["data"];
        assert!(data.is_array());
        let arr = data.as_array().unwrap();
        assert_eq!(arr.len(), 2);
        assert_eq!(arr[0]["user"], "Alice");
        assert_eq!(arr[1]["user"], "Bob");
    }

    // ── update_cron_expression ──────────────────────────────────────────────

    #[test]
    fn test_update_cron_expression_no_star_prefix() {
        // Does not start with '*' → unchanged
        let cron_exp = "30 * * * * *";
        let result = update_cron_expression(cron_exp, 15);
        assert_eq!(result, "30 * * * * *");
    }

    #[test]
    fn test_update_cron_expression_empty_string() {
        // Empty string starts with '*'? No, it is empty → unchanged
        let result = update_cron_expression("", 10);
        assert_eq!(result, "");
    }

    #[test]
    fn test_update_cron_expression_star_only() {
        // "*" alone — after split on '*' rest is "" which trims to ""
        let result = update_cron_expression("*", 7);
        assert_eq!(result, "7 ");
    }

    #[test]
    fn test_update_cron_expression_leading_whitespace_not_star() {
        // Leading space means it does NOT start with '*'
        let cron_exp = " * * * * *";
        let result = update_cron_expression(cron_exp, 5);
        // trim() removes leading space, but the trimmed string starts with '*'
        assert_eq!(result, "5 * * * *");
    }

    // ── format_variable_value ──────────────────────────────────────────────

    #[test]
    fn test_format_variable_value_single_quote() {
        assert_eq!(format_variable_value("'".to_string()), "\\\\'");
    }

    #[test]
    fn test_format_variable_value_mixed_unicode_and_control() {
        let input = "hi\x01\x02\x1fthere";
        let result = format_variable_value(input.to_string());
        assert_eq!(result, "hi\\u{1}\\u{2}\\u{1f}there");
    }

    #[test]
    fn test_format_variable_value_all_printable_ascii() {
        let input = "Hello, World! 123";
        assert_eq!(format_variable_value(input.to_string()), input);
    }

    // ── is_json_value_position ─────────────────────────────────────────────

    #[test]
    fn test_is_json_value_position_not_after_colon() {
        // Pattern present but not preceded by ':'
        assert!(!is_json_value_position(
            r#"some "{rows}" text"#,
            r#""{rows}""#
        ));
    }

    #[test]
    fn test_is_json_value_position_followed_by_other_char() {
        // Preceded by ':' but followed by a regular char, not ',' or '}'
        assert!(!is_json_value_position(
            r#""k": "{rows}" "other""#,
            r#""{rows}""#
        ));
    }

    #[test]
    fn test_is_json_value_position_pattern_absent() {
        assert!(!is_json_value_position(r#""k": "value"}"#, r#""{rows}""#));
    }

    #[test]
    fn test_is_json_value_position_valid_with_closing_brace() {
        assert!(is_json_value_position(r#""k": "{rows}"}"#, r#""{rows}""#));
    }

    // ── check_json_context_with_prefix ────────────────────────────────────

    #[test]
    fn test_check_json_context_with_prefix_non_numeric_suffix() {
        // Prefix found but the part between prefix and `}"` is not a number
        let tpl = r#""data": "{rows:abc}""#;
        assert!(!check_json_context_with_prefix(tpl, "\"{rows:"));
    }

    #[test]
    fn test_check_json_context_with_prefix_no_closing() {
        // Prefix present but no `}"` terminator
        let tpl = r#""data": "{rows:3"#;
        assert!(!check_json_context_with_prefix(tpl, "\"{rows:"));
    }

    #[test]
    fn test_check_json_context_with_prefix_valid() {
        let tpl = r#""data": "{rows:5}"}"#;
        assert!(check_json_context_with_prefix(tpl, "\"{rows:"));
    }

    // ── extract_limit_with_prefix ──────────────────────────────────────────

    #[test]
    fn test_extract_limit_with_prefix_no_prefix() {
        assert_eq!(
            extract_limit_with_prefix(r#""data": "{rows}""#, "\"{rows:"),
            None
        );
    }

    #[test]
    fn test_extract_limit_with_prefix_non_numeric() {
        // The value between prefix and `}"` is not a valid usize
        assert_eq!(
            extract_limit_with_prefix(r#""data": "{rows:xyz}""#, "\"{rows:"),
            None
        );
    }

    #[test]
    fn test_extract_limit_with_prefix_zero() {
        // "0" parses to 0 as usize
        assert_eq!(
            extract_limit_with_prefix(r#""data": "{rows:0}""#, "\"{rows:"),
            Some(0)
        );
    }

    #[test]
    fn test_extract_rows_limit_large_number() {
        assert_eq!(extract_rows_limit(r#""data": "{rows:1000}""#), Some(1000));
    }

    // ── process_variable_replace edge cases ───────────────────────────────

    #[test]
    fn test_process_variable_replace_with_zero_length_spec() {
        // {msg:0} → len is 0, which means no-op truncation (len guard: len > 0)
        let mut tpl = "Message: {msg:0}".to_string();
        process_variable_replace(&mut tpl, "msg", &VarValue::Str("hello"), false);
        // len == 0 parsed → no replacement (the guard `if len > 0` is false)
        assert_eq!(tpl, "Message: {msg:0}");
    }

    #[test]
    fn test_process_variable_replace_length_exceeds_value() {
        // Requested length larger than actual value length → full value
        let mut tpl = "Data: {val:100}".to_string();
        process_variable_replace(&mut tpl, "val", &VarValue::Str("short"), false);
        assert_eq!(tpl, "Data: short");
    }

    #[test]
    fn test_process_variable_replace_email_separator() {
        let values = vec![json!("a"), json!("b"), json!("c")];
        let mut tpl = "Items: {rows}".to_string();
        process_variable_replace(&mut tpl, "rows", &VarValue::JsonArray(&values), true);
        // email=true → empty separator
        assert_eq!(tpl, "Items: abc");
    }

    // ── VarValue edge cases ────────────────────────────────────────────────

    #[test]
    fn test_var_value_str_to_string_exact_length() {
        let val = VarValue::Str("abcde");
        assert_eq!(val.to_string_with_length(5, false), "abcde");
    }

    #[test]
    fn test_var_value_json_array_empty_to_string() {
        let empty: Vec<Value> = vec![];
        let val = VarValue::JsonArray(&empty);
        assert_eq!(val.to_string_with_length(0, false), "");
        assert_eq!(val.to_string_with_length(5, false), "");
    }

    #[test]
    fn test_var_value_json_null_and_bool() {
        let values = vec![json!(null), json!(true), json!(false)];
        let val = VarValue::JsonArray(&values);
        let result = val.to_string_with_length(3, false);
        // null → "null", true → "true", false → "false" (JSON serialisation)
        assert!(result.contains("null"));
        assert!(result.contains("true"));
        assert!(result.contains("false"));
    }

    // ── get_row_column_map with non-string values ──────────────────────────

    #[test]
    fn test_get_row_column_map_null_value() {
        let mut row = Map::new();
        row.insert("field".to_string(), json!(null));
        let result = get_row_column_map(&[row]);
        // null is not string / not f64 → value.to_string() → "null"
        assert!(result.get("field").unwrap().contains("null"));
    }

    #[test]
    fn test_get_row_column_map_bool_value() {
        let mut row = Map::new();
        row.insert("active".to_string(), json!(true));
        let result = get_row_column_map(&[row]);
        assert!(result.get("active").unwrap().contains("true"));
    }

    #[test]
    fn test_get_row_column_map_integer_value() {
        let mut row = Map::new();
        row.insert("count".to_string(), json!(42u64));
        let result = get_row_column_map(&[row]);
        // integers serialize as floats via as_f64: "42" or "42.0" depending on variant
        let set = result.get("count").unwrap();
        assert!(!set.is_empty());
    }

    // ── get_alert_start_end_time additional branches ───────────────────────

    #[test]
    fn test_get_alert_start_end_time_use_given_time_no_start() {
        // use_given_time=true, start_time=None → falls back to rows_end_time - period
        let vars = HashMap::new();
        let period = 10i64; // 10 minutes
        let rows_end_time = 1_000_000_000i64;
        let (start, end) = get_alert_start_end_time(&vars, period, rows_end_time, None, true);
        assert_eq!(end, rows_end_time);
        let expected_start = rows_end_time
            - Duration::try_minutes(period)
                .unwrap()
                .num_microseconds()
                .unwrap();
        assert_eq!(start, expected_start);
    }

    #[test]
    fn test_get_alert_start_end_time_only_min_time() {
        // Only zo_sql_min_time set, no max or timestamp.
        // alert_end_time stays 0 → falls back to rows_end_time.
        // Then end-start < 1 minute → start is reset to end - period_micros.
        let mut vars = HashMap::new();
        let mut min_times = HashSet::new();
        min_times.insert("5000000".to_string());
        vars.insert("zo_sql_min_time".to_string(), min_times);

        let period = 5i64;
        let rows_end_time = 10_000_000i64;
        let one_min_us = Duration::try_minutes(1)
            .unwrap()
            .num_microseconds()
            .unwrap();
        let period_us = Duration::try_minutes(period)
            .unwrap()
            .num_microseconds()
            .unwrap();

        let (start, end) = get_alert_start_end_time(&vars, period, rows_end_time, None, false);
        // end: alert_end_time==0 → rows_end_time
        assert_eq!(end, rows_end_time);
        // end - start must be >= 1 minute (code resets start when it's too small)
        assert!(end - start >= one_min_us);
        // with start_time=None the reset puts start = end - period_us
        assert_eq!(start, end - period_us);
    }

    #[test]
    fn test_get_alert_start_end_time_only_max_time() {
        // Only zo_sql_max_time set. Use a value that parses cleanly (no underscores in string).
        let mut vars = HashMap::new();
        let mut max_times = HashSet::new();
        // 9 million microseconds — write without underscores so .parse::<i64>() succeeds
        max_times.insert("9000000".to_string());
        vars.insert("zo_sql_max_time".to_string(), max_times);

        let period = 2i64; // 2 minutes
        let rows_end_time = 10_000_000i64;
        let one_min_us = Duration::try_minutes(1)
            .unwrap()
            .num_microseconds()
            .unwrap();
        let period_us = Duration::try_minutes(period)
            .unwrap()
            .num_microseconds()
            .unwrap();

        let (start, end) = get_alert_start_end_time(&vars, period, rows_end_time, None, false);
        // end = max_time + 1 minute = 9_000_000 + 60_000_000 = 69_000_000
        let expected_end = 9_000_000 + one_min_us;
        assert_eq!(end, expected_end);
        // end - start = period_us (reset because range < 1 min before adding 1 min)
        // Actually end-start = 69_000_000 - start. The code resets when end-start < one_min_us.
        // 69_000_000 - 9_000_000 = 60_000_000 = exactly one_min_us, NOT < one_min_us → no reset.
        // So start stays at alert_start_time=0 → reset to end - period_us.
        assert_eq!(start, expected_end - period_us);
    }

    // ── AlertError Display ─────────────────────────────────────────────────

    #[test]
    fn test_alert_error_display_messages() {
        assert_eq!(
            AlertError::AlertNameMissing.to_string(),
            "Alert name is required"
        );
        assert_eq!(AlertError::AlertNotFound.to_string(), "Alert not found");
        assert_eq!(
            AlertError::SqlMissingQuery.to_string(),
            "Alert with SQL mode should have a query"
        );
        assert_eq!(
            AlertError::PromqlMissingQuery.to_string(),
            "Alert with PromQL mode should have a query"
        );
        assert_eq!(
            AlertError::PromqlMissingCondition.to_string(),
            "Alert with PromQL mode needs query_condition.promql_condition (column, operator, value), unless promql_rule_mode is set"
        );
        assert_eq!(
            AlertError::SqlContainsSelectStar.to_string(),
            "Alert with SQL can not contain SELECT * in the SQL query"
        );
        assert_eq!(
            AlertError::RealtimeMissingCustomQuery.to_string(),
            "Realtime alert should use Custom query type"
        );
        assert_eq!(
            AlertError::AlertIdMissing.to_string(),
            "Alert ID is required"
        );
        assert_eq!(
            AlertError::AlertNameContainsForwardSlash.to_string(),
            "Alert name cannot contain '/'"
        );
    }

    #[test]
    fn test_alert_error_display_with_params() {
        let e = AlertError::AlertDestinationNotFound {
            dest: "slack_channel".to_string(),
        };
        assert_eq!(e.to_string(), "Alert destination slack_channel not found");

        let e = AlertError::StreamNotFound {
            stream_name: "my_stream".to_string(),
        };
        assert_eq!(e.to_string(), "Stream my_stream not found");

        let e = AlertError::AlertTemplateNotFound {
            template: "default_tpl".to_string(),
        };
        assert_eq!(e.to_string(), "Alert template default_tpl not found");

        let e = AlertError::PeriodExceedsMaxQueryRange {
            max_query_range_hours: 24,
            stream_name: "events".to_string(),
        };
        assert!(e.to_string().contains("24"));
        assert!(e.to_string().contains("events"));

        let e = AlertError::SendNotificationError {
            error_message: "timeout".to_string(),
        };
        assert_eq!(e.to_string(), "timeout");

        let e = AlertError::PermissionDenied;
        assert_eq!(e.to_string(), "Permission denied");

        let e = AlertError::UserNotFound;
        assert_eq!(e.to_string(), "User not found");

        let e = AlertError::CreateFolderNotFound;
        assert_eq!(
            e.to_string(),
            "Error creating alert in folder that cannot be found"
        );
    }

    // ── has_spread_rows additional branches ───────────────────────────────

    #[test]
    fn test_has_spread_rows_with_and_without_limit() {
        // Both forms detected
        assert!(has_spread_rows(r#""{...rows}""#));
        assert!(has_spread_rows(r#""{...rows:5}""#));
        // Neither form
        assert!(!has_spread_rows(r#""{rows}""#));
        assert!(!has_spread_rows("no rows here"));
    }

    // ── check_json_context spread patterns ────────────────────────────────

    #[test]
    fn test_check_json_context_spread_with_limit_not_in_json_pos() {
        // "{...rows:3}" preceded by text prefix — not pure JSON value position
        assert!(!check_json_context(r#""data": "prefix {rows:3}""#, "rows"));
    }

    #[test]
    fn test_check_json_context_spread_different_var() {
        // spread pattern for a different variable name
        assert!(check_json_context(r#""fields": "{...items}"}"#, "items"));
        // should not match "rows"
        assert!(!check_json_context(r#""fields": "{...items}"}"#, "rows"));
    }

    // ── {var:N} length-suffix bug fixes (regression tests) ────────────────

    /// Bug 2 (`process_variable_replace`): a template that contains *only*
    /// `{var:N}` (no bare `{var}`) must still get truncated.
    #[test]
    fn test_process_variable_replace_only_length_form() {
        let mut tpl = "stack: {exception_stacktrace:5}".to_string();
        process_variable_replace(
            &mut tpl,
            "exception_stacktrace",
            &VarValue::Str("NullPointerException at line 42"),
            false,
        );
        assert_eq!(tpl, "stack: NullP");
    }

    /// Bug 2: when both `{var}` and `{var:N}` appear in the same template,
    /// both forms must be replaced (the old code returned early after the
    /// bare-form replacement, leaving `{var:N}` untouched).
    #[test]
    fn test_process_variable_replace_both_forms_same_template() {
        let mut tpl = "full={msg} short={msg:5}".to_string();
        process_variable_replace(&mut tpl, "msg", &VarValue::Str("hello world"), false);
        assert_eq!(tpl, "full=hello world short=hello");
    }

    /// Two distinct length suffixes for the same variable in one template.
    #[test]
    fn test_process_variable_replace_multiple_length_specs() {
        let mut tpl = "a={msg:3} b={msg:7}".to_string();
        process_variable_replace(&mut tpl, "msg", &VarValue::Str("abcdefghij"), false);
        assert_eq!(tpl, "a=abc b=abcdefg");
    }

    /// Multiple occurrences of the same `{var:N}` are all replaced.
    #[test]
    fn test_process_variable_replace_repeated_length_spec() {
        let mut tpl = "x={msg:3} y={msg:3}".to_string();
        process_variable_replace(&mut tpl, "msg", &VarValue::Str("abcdef"), false);
        assert_eq!(tpl, "x=abc y=abc");
    }

    /// Malformed `{var:abc}` (non-numeric length) must not loop forever and
    /// must leave the original substring untouched.
    #[test]
    fn test_process_variable_replace_invalid_length_is_skipped() {
        let mut tpl = "bad={msg:abc} good={msg:5}".to_string();
        process_variable_replace(&mut tpl, "msg", &VarValue::Str("hello world"), false);
        assert_eq!(tpl, "bad={msg:abc} good=hello");
    }

    /// `{var:0}` is treated as no-op truncation (preserves prior behavior).
    #[test]
    fn test_process_variable_replace_zero_length_then_bare() {
        let mut tpl = "z={msg:0} b={msg}".to_string();
        process_variable_replace(&mut tpl, "msg", &VarValue::Str("hello"), false);
        // {msg:0} is left as-is; {msg} is replaced.
        assert_eq!(tpl, "z={msg:0} b=hello");
    }

    /// Bug 1 (`process_dest_template` guard): when the destination template
    /// contains *only* `{field:N}` (no bare `{field}`), the row-derived value
    /// must still be substituted with truncation. Mirrors the user's Lark
    /// card template scenario.
    #[tokio::test]
    async fn test_process_dest_template_length_only_field() {
        let dest_tpl = r#"{"text": "stacktrace: {exception_stacktrace:10}"}"#;
        let rows_tpl_val = vec![Value::String(
            "exception_stacktrace=NullPointerException at line 42".to_string(),
        )];
        let mut row = Map::new();
        row.insert(
            "exception_stacktrace".to_string(),
            json!("NullPointerException at line 42"),
        );
        let rows = vec![row];

        let alert = Alert::default();
        let options = ProcessTemplateOptions {
            rows_end_time: 0,
            start_time: None,
            evaluation_timestamp: 0,
            is_email: false,
            level: None,
            actual_value: None,
            episode_id: None,
            resolved: false,
        };

        let result = process_dest_template(
            "test_org",
            dest_tpl,
            &alert,
            &rows,
            &rows_tpl_val,
            options,
            &hashbrown::HashMap::new(),
            None,
        )
        .await;

        let parsed: Value = serde_json::from_str(&result).unwrap();
        assert_eq!(parsed["text"], "stacktrace: NullPointe");
    }

    /// Bug 1 + Bug 2 combined: destination template containing both `{field}`
    /// and `{field:N}` for the *same* variable. Both must be replaced.
    #[tokio::test]
    async fn test_process_dest_template_both_forms_same_field() {
        let dest_tpl = r#"{"full": "{msg}", "short": "{msg:5}"}"#;
        let rows_tpl_val = vec![Value::String("msg=hello world".to_string())];
        let mut row = Map::new();
        row.insert("msg".to_string(), json!("hello world"));
        let rows = vec![row];

        let alert = Alert::default();
        let options = ProcessTemplateOptions {
            rows_end_time: 0,
            start_time: None,
            evaluation_timestamp: 0,
            is_email: false,
            level: None,
            actual_value: None,
            episode_id: None,
            resolved: false,
        };

        let result = process_dest_template(
            "test_org",
            dest_tpl,
            &alert,
            &rows,
            &rows_tpl_val,
            options,
            &hashbrown::HashMap::new(),
            None,
        )
        .await;

        let parsed: Value = serde_json::from_str(&result).unwrap();
        assert_eq!(parsed["full"], "hello world");
        assert_eq!(parsed["short"], "hello");
    }

    /// §4.4c: hybrid evaluation samples only 100 payload rows but knows the
    /// exact count. `{alert_count}` must render the exact count, not the
    /// sample size.
    #[tokio::test]
    async fn test_alert_count_uses_exact_count_for_count_alerts() {
        let mut row = Map::new();
        row.insert("x".to_string(), json!(1));
        let rows = vec![row; 3]; // payload sample: 3 rows
        let alert = Alert::default(); // count family: no aggregation, no promql
        let options = ProcessTemplateOptions {
            rows_end_time: 0,
            start_time: None,
            evaluation_timestamp: 0,
            is_email: false,
            level: None,
            actual_value: Some(48213.0), // exact COUNT(*)
            episode_id: None,
            resolved: false,
        };
        let result = process_dest_template(
            "test_org",
            "count={alert_count}",
            &alert,
            &rows,
            &[Value::String("".into())],
            options,
            &hashbrown::HashMap::new(),
            None,
        )
        .await;
        assert_eq!(result, "count=48213");
    }

    /// Without an exact count (legacy single-query path may not set it),
    /// `{alert_count}` falls back to the payload length.
    #[tokio::test]
    async fn test_alert_count_falls_back_to_rows_len() {
        let mut row = Map::new();
        row.insert("x".to_string(), json!(1));
        let rows = vec![row; 3];
        let alert = Alert::default();
        let options = ProcessTemplateOptions {
            rows_end_time: 0,
            start_time: None,
            evaluation_timestamp: 0,
            is_email: false,
            level: None,
            actual_value: None,
            episode_id: None,
            resolved: false,
        };
        let result = process_dest_template(
            "test_org",
            "count={alert_count}",
            &alert,
            &rows,
            &[Value::String("".into())],
            options,
            &hashbrown::HashMap::new(),
            None,
        )
        .await;
        assert_eq!(result, "count=3");
    }

    /// PT-4/PT-9: priority and tags reach destination templates.
    #[tokio::test]
    async fn test_priority_and_tags_render_into_templates() {
        // `Alert` has private fields, so a functional-update literal is not
        // available outside the `config` crate.
        let mut alert = Alert::default();
        alert.priority = Some(config::meta::alerts::priority::AlertPriority::P2);
        alert.tags = vec!["prod".to_string(), "service:checkout".to_string()];
        let options = ProcessTemplateOptions {
            rows_end_time: 0,
            start_time: None,
            evaluation_timestamp: 0,
            is_email: false,
            level: None,
            actual_value: None,
            episode_id: None,
            resolved: false,
        };
        let result = process_dest_template(
            "test_org",
            "p={alert_priority} tags={alert_tags}",
            &alert,
            &[],
            &[Value::String("".into())],
            options,
            &hashbrown::HashMap::new(),
            None,
        )
        .await;
        // `P2`, not `2`: templates and UI use the human form (PT-4).
        assert_eq!(result, "p=P2 tags=prod,service:checkout");
    }

    /// Unset priority and empty tags render as EMPTY, never "P0" or "null" —
    /// a template that always interpolates them must still read cleanly.
    #[tokio::test]
    async fn test_unset_priority_and_empty_tags_render_empty() {
        let alert = Alert::default();
        let options = ProcessTemplateOptions {
            rows_end_time: 0,
            start_time: None,
            evaluation_timestamp: 0,
            is_email: false,
            level: None,
            actual_value: None,
            episode_id: None,
            resolved: false,
        };
        let result = process_dest_template(
            "test_org",
            "p=[{alert_priority}] tags=[{alert_tags}]",
            &alert,
            &[],
            &[Value::String("".into())],
            options,
            &hashbrown::HashMap::new(),
            None,
        )
        .await;
        assert_eq!(result, "p=[] tags=[]");
    }

    /// T-5: `{alert_threshold_crit}`/`{alert_threshold_warn}` resolve from the
    /// ACTIVE threshold family — for an aggregation alert that is
    /// `having.value`/`warning_value`, not the count pair.
    #[tokio::test]
    async fn test_threshold_vars_resolve_from_aggregation_family() {
        let mut alert = Alert::default();
        alert.trigger_condition.threshold = 1; // count gate — NOT the answer
        alert.query_condition.aggregation = Some(config::meta::alerts::Aggregation {
            group_by: None,
            function: config::meta::alerts::AggFunction::Avg,
            having: config::meta::alerts::Condition {
                column: "value".into(),
                operator: config::meta::alerts::Operator::GreaterThanEquals,
                value: json!(85.5),
                ignore_case: false,
                case_insensitive: None,
            },
            warning_value: Some(70.0),
            multi_alert: false,
        });
        let options = ProcessTemplateOptions {
            rows_end_time: 0,
            start_time: None,
            evaluation_timestamp: 0,
            is_email: false,
            level: None,
            actual_value: Some(91.2),
            episode_id: None,
            resolved: false,
        };
        let result = process_dest_template(
            "test_org",
            "crit={alert_threshold_crit} warn={alert_threshold_warn} count={alert_count}",
            &alert,
            &[],
            &[Value::String("".into())],
            options,
            &hashbrown::HashMap::new(),
            None,
        )
        .await;
        // aggregation family: crit/warn come from having/warning_value; and
        // alert_count stays payload-length (groups), NOT actual_value.
        assert_eq!(result, "crit=85.5 warn=70 count=0");
    }

    // ── M-4: group variables, and why position matters ──────────────────────

    #[tokio::test]
    async fn test_group_labels_render_as_prefixed_variables() {
        let mut alert = Alert::default();
        alert.name = "disk".into();
        let labels: std::collections::BTreeMap<String, String> =
            [("host".to_string(), "web-1".to_string())]
                .into_iter()
                .collect();

        let result = process_dest_template(
            "test_org",
            "host={group.host}",
            &alert,
            &[],
            &[Value::String("".into())],
            ProcessTemplateOptions {
                rows_end_time: 0,
                start_time: None,
                evaluation_timestamp: 0,
                is_email: false,
                level: None,
                actual_value: None,
                episode_id: None,
                resolved: false,
            },
            &hashbrown::HashMap::new(),
            Some(&labels),
        )
        .await;

        assert_eq!(result, "host=web-1");
    }

    #[tokio::test]
    async fn test_a_group_value_containing_a_variable_is_not_expanded() {
        // THE injection guarantee, and the reason group variables are
        // substituted LAST. Label values are user data — a pod really can be
        // named `{alert_name}`. Because nothing runs after this substitution,
        // the value is written literally; if group vars were applied earlier
        // (say through `context_attributes`, which is position 5 of 7), the
        // built-in pass would then rewrite it into the alert's own name.
        let mut alert = Alert::default();
        alert.name = "disk-usage".into();
        let labels: std::collections::BTreeMap<String, String> =
            [("pod".to_string(), "{alert_name}".to_string())]
                .into_iter()
                .collect();

        let result = process_dest_template(
            "test_org",
            "pod={group.pod}",
            &alert,
            &[],
            &[Value::String("".into())],
            ProcessTemplateOptions {
                rows_end_time: 0,
                start_time: None,
                evaluation_timestamp: 0,
                is_email: false,
                level: None,
                actual_value: None,
                episode_id: None,
                resolved: false,
            },
            &hashbrown::HashMap::new(),
            Some(&labels),
        )
        .await;

        assert_eq!(
            result, "pod={alert_name}",
            "a label value must render literally, never expand into another variable"
        );
        assert!(
            !result.contains("disk-usage"),
            "the alert name leaked into a user-controlled label value"
        );
    }

    #[tokio::test]
    async fn test_a_group_label_cannot_shadow_a_builtin_variable() {
        // A label literally called `alert_name` must not overwrite the alert's
        // own `{alert_name}`. The `group.` prefix is the whole defence.
        let mut alert = Alert::default();
        alert.name = "real-alert".into();
        let labels: std::collections::BTreeMap<String, String> =
            [("alert_name".to_string(), "spoofed".to_string())]
                .into_iter()
                .collect();

        let result = process_dest_template(
            "test_org",
            "name={alert_name}",
            &alert,
            &[],
            &[Value::String("".into())],
            ProcessTemplateOptions {
                rows_end_time: 0,
                start_time: None,
                evaluation_timestamp: 0,
                is_email: false,
                level: None,
                actual_value: None,
                episode_id: None,
                resolved: false,
            },
            &hashbrown::HashMap::new(),
            Some(&labels),
        )
        .await;

        assert_eq!(result, "name=real-alert");
    }

    #[tokio::test]
    async fn test_an_ungrouped_alert_renders_exactly_as_before() {
        // `None` must leave rendering byte-identical, or every existing alert's
        // notification changes on upgrade.
        let mut alert = Alert::default();
        alert.name = "legacy".into();
        let opts = || ProcessTemplateOptions {
            rows_end_time: 0,
            start_time: None,
            evaluation_timestamp: 0,
            is_email: false,
            level: None,
            actual_value: None,
            episode_id: None,
            resolved: false,
        };

        let result = process_dest_template(
            "test_org",
            "n={alert_name} g={group.host}",
            &alert,
            &[],
            &[Value::String("".into())],
            opts(),
            &hashbrown::HashMap::new(),
            None,
        )
        .await;

        assert_eq!(
            result, "n=legacy g={group.host}",
            "with no group context the placeholder is left untouched, as it is today"
        );
    }

    /// An SLO alert reaching the notification path must not PANIC.
    ///
    /// Found by live testing: the alert-URL builder matched `query_type` with
    /// `_ => unreachable!()`, so every evaluation of a real SLO alert killed
    /// the scheduler job — no notification, no state, no trigger record, just
    /// a panicking worker every cycle. Adding a fourth query type made that
    /// arm reachable.
    #[tokio::test]
    async fn rendering_a_notification_for_an_slo_alert_does_not_panic() {
        let mut alert = Alert::default();
        alert.name = "slo-alert".into();
        alert.org_id = "default".into();
        alert.query_condition.query_type = config::meta::alerts::QueryType::Slo;
        alert.query_condition.slo_condition = Some(config::meta::slo::condition::SloCondition {
            slo_id: "slo123".into(),
            kind: config::meta::slo::condition::SloAlertKind::BurnRate,
            operator: config::meta::alerts::Operator::GreaterThan,
            critical: 1.2,
            warning: None,
            long_window_secs: Some(3600),
            short_window_secs: Some(600),
            multi_alert: false,
        });

        let rendered = process_dest_template(
            "default",
            "{alert_name} {alert_url}",
            &alert,
            &[],
            &[Value::String("".into())],
            ProcessTemplateOptions {
                rows_end_time: 0,
                start_time: None,
                evaluation_timestamp: 0,
                is_email: false,
                level: None,
                actual_value: None,
                episode_id: None,
                resolved: false,
            },
            &hashbrown::HashMap::new(),
            None,
        )
        .await;

        // Reaching this line at all IS the assertion: before the fix the
        // call panicked and took the scheduler worker with it.
        assert!(rendered.contains("slo-alert"));
        // A link is still produced. Its target is the SLO page, but the
        // notification path runs it through the short-URL service, so the
        // rendered form is `/web/short/<hash>` rather than the raw link —
        // asserting the raw path here would pin the shortener, not this fix.
        assert!(
            rendered.contains("http"),
            "expected an alert_url to be rendered, got: {rendered}"
        );
    }

    // ── `{stream_name}` / `{stream_type}` for a stream-less family ──────────
    //
    // Every one of the eight shipped default destination templates
    // (`config/prebuilt-destinations.json`) carries a Stream row built from
    // `{stream_name}`, and `{stream_type}`. An SLO alert has neither: its
    // `stream_name` is `""` (save validation waives it) and its `stream_type`
    // is left at the `StreamType::Logs` default. Rendered verbatim that gives
    // every SLO notification a blank "Stream: " and a "Type: logs" that is
    // simply untrue — a Slack/PagerDuty payload that names the wrong thing.
    //
    // The SLO's NAME is not on the `Alert` at all (only `slo_condition.slo_id`
    // is), but `build_slo_eval_results` puts the resolved name on the payload
    // row, and that row is in scope at both substitution sites.

    /// The evaluation payload row an SLO alert actually notifies with.
    fn slo_payload_row(slo_name: &str) -> Map<String, Value> {
        let mut row = Map::new();
        row.insert("slo_id".to_string(), json!("slo123"));
        if !slo_name.is_empty() {
            row.insert("slo_name".to_string(), json!(slo_name));
        }
        row.insert("slo_window".to_string(), json!("30d"));
        row.insert("burn_rate".to_string(), json!(14.4));
        row
    }

    fn slo_alert_fixture() -> Alert {
        let mut alert = Alert::default();
        alert.name = "checkout-burn".into();
        alert.org_id = "default".into();
        alert.query_condition.query_type = config::meta::alerts::QueryType::Slo;
        alert.query_condition.slo_condition = Some(config::meta::slo::condition::SloCondition {
            slo_id: "slo123".into(),
            kind: config::meta::slo::condition::SloAlertKind::BurnRate,
            operator: config::meta::alerts::Operator::GreaterThan,
            critical: 1.2,
            warning: None,
            long_window_secs: Some(3600),
            short_window_secs: Some(600),
            multi_alert: false,
        });
        alert
    }

    fn default_template_options() -> ProcessTemplateOptions {
        ProcessTemplateOptions {
            rows_end_time: 0,
            start_time: None,
            evaluation_timestamp: 0,
            is_email: false,
            level: None,
            actual_value: None,
            episode_id: None,
            resolved: false,
        }
    }

    const STREAM_TPL: &str = "Stream: {stream_name} Type: {stream_type}";

    // The counterpart, and the reason the branch is on `query_type` rather than
    // on "stream_name is empty": an ordinary alert must be untouched, including
    // one that happens to carry a `slo_name` column in its result rows.
    #[tokio::test]
    async fn an_ordinary_alert_still_renders_its_own_stream() {
        let mut alert = Alert::default();
        alert.name = "cpu-high".into();
        alert.org_id = "default".into();
        alert.stream_name = "default".into();
        alert.stream_type = config::meta::stream::StreamType::Traces;

        let rendered = process_dest_template(
            "default",
            STREAM_TPL,
            &alert,
            &[slo_payload_row("checkout-availability")],
            &[Value::String("".into())],
            default_template_options(),
            &hashbrown::HashMap::new(),
            None,
        )
        .await;

        assert_eq!(rendered, "Stream: default Type: traces");
    }

    #[tokio::test]
    async fn a_hostile_slo_name_does_not_expand_through_the_template() {
        let alert = slo_alert_fixture();
        let rows = vec![slo_payload_row("{alert_name}")];

        let rendered = process_dest_template(
            "default",
            "Stream: {stream_name}",
            &alert,
            &rows,
            &[Value::String("".into())],
            default_template_options(),
            &hashbrown::HashMap::new(),
            None,
        )
        .await;

        // `checkout-burn` is the alert's name — seeing it here would mean the
        // SLO name had been re-read as a placeholder by the `{alert_name}` pass.
        assert!(!rendered.contains("checkout-burn"), "got: {rendered}");
    }

    #[test]
    fn a_row_template_leaves_an_ordinary_alert_alone() {
        let mut alert = Alert::default();
        alert.stream_name = "default".into();
        alert.stream_type = config::meta::stream::StreamType::Metrics;
        let mut row = Map::new();
        row.insert("k".to_string(), json!("v"));

        let out = process_row_template(
            "default",
            STREAM_TPL,
            &alert,
            RowTemplateType::String,
            &[row],
        );

        assert_eq!(out[0].as_str().unwrap(), "Stream: default Type: metrics");
    }

    /// A forecast alert as the web form saves it: per series, `value` is days until 0.9.
    fn forecast_alert_fixture() -> Alert {
        let mut alert = Alert::default();
        alert.name = "disk-full".into();
        alert.org_id = "default".into();
        alert.stream_name = "node_filesystem_avail_bytes".into();
        alert.stream_type = config::meta::stream::StreamType::Metrics;
        alert.query_condition.query_type = config::meta::alerts::QueryType::PromQL;
        alert.query_condition.promql_condition = Some(config::meta::alerts::Condition {
            column: "value".into(),
            operator: config::meta::alerts::Operator::LessThanEquals,
            value: json!(7),
            ignore_case: false,
            case_insensitive: None,
        });
        alert.query_condition.promql = Some(
            "((disk_used) >= 0.9) * 0 or clamp_min(ceil((0.9 - (disk_used)) / (deriv((disk_used)[2d:15m]) > 0) / 8640 - 1e-6) / 10, 0) or ((disk_used) * 0 + 36500)".into(),
        );
        alert.query_condition.promql_multi_alert = true;
        alert.trigger_condition.threshold = 1;
        alert.trigger_condition.operator = config::meta::alerts::Operator::GreaterThanEquals;
        alert.row_template = "reaches 0.9 in {value} days".into();
        alert
    }

    fn forecast_row(device: &str, days: f64) -> Map<String, Value> {
        let mut row = Map::new();
        row.insert("device".to_string(), json!(device));
        row.insert("_timestamp".to_string(), json!(1_700_000_000_000_000_i64));
        row.insert("value".to_string(), json!(days));
        row
    }

    fn firing_devices(rows: &[Map<String, Value>]) -> Vec<String> {
        let classification = config::meta::alerts::grouping::classify_promql_series(
            rows,
            config::meta::alerts::Operator::LessThanEquals,
            7.0,
            None,
            100,
        );
        let mut firing: Vec<String> = classification
            .groups
            .into_iter()
            .filter(|group| group.level.is_some())
            .map(|group| group.labels["device"].clone())
            .collect();
        firing.sort();
        firing
    }

    #[tokio::test]
    async fn a_forecast_alert_fires_per_series_and_says_when_it_crosses() {
        let alert = forecast_alert_fixture();
        // Rising, 6.96 days out, already past 0.9, and moving away.
        let rows = vec![
            forecast_row("a", 5.0),
            forecast_row("b", 7.0),
            forecast_row("c", 0.0),
            forecast_row("d", 36500.0),
        ];
        assert_eq!(firing_devices(&rows), ["a", "b", "c"]);

        // Next evaluation: a's trend reversed and c stopped reporting.
        let next = vec![
            forecast_row("a", 36500.0),
            forecast_row("b", 7.0),
            forecast_row("d", 36500.0),
        ];
        assert_eq!(firing_devices(&next), ["b"]);

        let fired = &rows[..3];
        let rows_tpl = process_row_template(
            "default",
            &alert.row_template,
            &alert,
            RowTemplateType::String,
            fired,
        );
        let lines = [
            "reaches 0.9 in 5 days",
            "reaches 0.9 in 7 days",
            "reaches 0.9 in 0 days",
        ];
        assert_eq!(rows_tpl, lines.map(|line| Value::String(line.into())));

        let custom = process_dest_template(
            "default",
            "{rows}",
            &alert,
            fired,
            &rows_tpl,
            default_template_options(),
            &hashbrown::HashMap::new(),
            None,
        )
        .await;
        for line in lines {
            assert!(custom.contains(line), "{custom}");
        }

        let ctx = build_notification_context(
            "default",
            &alert,
            fired,
            &rows_tpl,
            default_template_options(),
            None,
        )
        .await;
        let spec = crate::alerts::notifications::default_template::compiled_default_content();
        let content = resolve_content(&spec, &ctx, ChannelFormat::Webhook.channel_family());
        let Ok(RenderedMessage::Http { body }) = render(ChannelFormat::Webhook, &content, &ctx)
        else {
            panic!("expected a webhook body");
        };
        // The default template ignores the row template: each fired series is its labels and days.
        let body: Value = serde_json::from_str(&body).unwrap();
        let rows: Vec<(&str, f64)> = body["rows"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| {
                (
                    row["device"].as_str().unwrap(),
                    row["value"].as_f64().unwrap(),
                )
            })
            .collect();
        assert_eq!(rows, [("a", 5.0), ("b", 7.0), ("c", 0.0)]);
    }

    // ── The SLO alert-level collapse (§6b.3, D34) ───────────────────────────

    use config::meta::slo::{condition::SloClassification, coverage::UnobservedReason};

    fn slo_eval(classification: SloClassification) -> crate::slo::evaluate::SloEvalResult {
        crate::slo::evaluate::SloEvalResult {
            classification,
            actual_value: None,
            group_key: None,
            sli: None,
            coverage: 0.0,
            slo_name: "s".into(),
            slo_target: 99.0,
            slo_window_secs: 604_800,
            error_budget_remaining: None,
        }
    }

    fn frozen_eval() -> crate::slo::evaluate::SloEvalResult {
        slo_eval(SloClassification::Frozen(
            UnobservedReason::BelowCoverageFloor,
        ))
    }

    fn observed(
        level: config::meta::alerts::level::AlertLevel,
    ) -> crate::slo::evaluate::SloEvalResult {
        slo_eval(SloClassification::Observed(level))
    }

    /// D34: only when EVERY group is frozen is the evaluation frozen.
    #[test]
    fn every_group_frozen_collapses_to_frozen() {
        let evals = vec![frozen_eval(), frozen_eval()];
        assert!(matches!(collapse_slo_evals(&evals), SloCollapse::Frozen));
    }

    /// Zero results means nothing was measured — same as all-frozen, and the
    /// safe direction for the degenerate case.
    #[test]
    fn no_results_collapses_to_frozen() {
        assert!(matches!(collapse_slo_evals(&[]), SloCollapse::Frozen));
    }

    /// One frozen group must not drag an observed-healthy alert to frozen —
    /// something WAS measured, and it was fine.
    #[test]
    fn a_frozen_group_does_not_drag_an_observed_ok_to_frozen() {
        use config::meta::alerts::level::AlertLevel;
        let evals = vec![frozen_eval(), observed(AlertLevel::Ok)];
        assert!(matches!(collapse_slo_evals(&evals), SloCollapse::Healthy));
    }

    /// The inverse direction: a frozen group must not suppress a firing one.
    #[test]
    fn a_frozen_group_does_not_suppress_a_firing_group() {
        use config::meta::alerts::level::AlertLevel;
        let evals = vec![frozen_eval(), observed(AlertLevel::Warning)];
        match collapse_slo_evals(&evals) {
            SloCollapse::Firing(e) => {
                assert_eq!(e.classification.level(), Some(AlertLevel::Warning));
            }
            other => panic!("expected Firing, got {other:?}"),
        }
    }

    /// The most severe observed level wins, regardless of order.
    #[test]
    fn the_most_severe_observed_level_wins() {
        use config::meta::alerts::level::AlertLevel;
        for evals in [
            vec![
                observed(AlertLevel::Warning),
                observed(AlertLevel::Critical),
            ],
            vec![
                observed(AlertLevel::Critical),
                observed(AlertLevel::Warning),
            ],
            vec![
                observed(AlertLevel::Ok),
                observed(AlertLevel::Critical),
                frozen_eval(),
            ],
        ] {
            match collapse_slo_evals(&evals) {
                SloCollapse::Firing(e) => {
                    assert_eq!(e.classification.level(), Some(AlertLevel::Critical));
                }
                other => panic!("expected Firing(Critical), got {other:?}"),
            }
        }
    }

    /// Observed-Ok alone is Healthy — a real measurement, categorically
    /// different from frozen.
    #[test]
    fn all_ok_collapses_to_healthy() {
        use config::meta::alerts::level::AlertLevel;
        let evals = vec![observed(AlertLevel::Ok), observed(AlertLevel::Ok)];
        assert!(matches!(collapse_slo_evals(&evals), SloCollapse::Healthy));
    }

    /// A `query_type: slo` alert with no stored condition is a configuration
    /// error and must surface as an ERROR — an empty result is a completed
    /// evaluation, which the scheduler would record as a healthy `Ok`.
    /// (Runs with no database: the bail must precede everything else.)
    #[tokio::test]
    async fn a_slo_alert_without_a_condition_errors_rather_than_reading_healthy() {
        let mut alert = Alert::default();
        alert.name = "broken".into();
        alert.query_condition.query_type = config::meta::alerts::QueryType::Slo;
        assert!(alert.query_condition.slo_condition.is_none());
        let err = evaluate_slo_alert(&alert, 0).await.unwrap_err();
        assert!(
            err.to_string().contains("no slo_condition"),
            "expected the missing-condition error, got: {err}"
        );
    }

    // ── Feature 5 save-path wiring (Gap 3) ──────────────────────────────────

    /// The invariant's forward direction is decided with NO lookup, so a
    /// misconfigured alert is rejected identically whether or not the caller
    /// has a database. (This test runs without one.)
    #[tokio::test]
    async fn saving_a_slo_alert_without_a_condition_is_rejected_without_a_lookup() {
        let mut alert = Alert::default();
        alert.query_condition.query_type = config::meta::alerts::QueryType::Slo;
        let err = validate_slo_alert_wiring("org", &alert, true)
            .await
            .unwrap_err();
        assert!(
            matches!(
                err,
                AlertError::InvalidSloAlert(
                    config::meta::slo::condition::SloAlertError::MissingCondition
                )
            ),
            "got: {err}"
        );
    }

    /// B3's payload. Without this, the infra-layer exclusion can be fully
    /// implemented and fully tested while the save path still passes `None` —
    /// every test green and the user-visible bug (editing an at-cap alert to a
    /// new window pair is rejected) completely unfixed.
    #[test]
    fn an_update_excludes_its_own_alert_from_the_pair_count() {
        use svix_ksuid::KsuidLike as _;
        let id = svix_ksuid::Ksuid::new(None, None);
        let mut alert = Alert::default();
        alert.id = Some(id);

        assert_eq!(
            slo_pair_exclusion_id(&alert, false),
            Some(id.to_string()),
            "an update must exclude itself, in the stored ksuid string form"
        );
    }

    /// A create must count every pair already in use — excluding one would
    /// hand the create path a free slot above the cap.
    #[test]
    fn a_create_excludes_nothing_from_the_pair_count() {
        let alert = Alert::default();
        assert!(alert.id.is_none());
        assert_eq!(slo_pair_exclusion_id(&alert, true), None);
    }

    /// A create may carry an id: `Alert::id` is `#[serde(default)]`, so a
    /// request body can supply one, and `prepare_alert` lets it through when
    /// `overwrite` is set. It still creates a NEW row (the infra layer only
    /// ever INSERTs), so nothing is being replaced and nothing may be
    /// excluded — otherwise an at-cap SLO would admit one pair too many.
    #[test]
    fn a_create_carrying_an_id_still_excludes_nothing() {
        use svix_ksuid::KsuidLike as _;
        let mut alert = Alert::default();
        alert.id = Some(svix_ksuid::Ksuid::new(None, None));

        assert_eq!(slo_pair_exclusion_id(&alert, true), None);
    }

    /// An ordinary alert must not pay a database round-trip for a feature it
    /// does not use — and must never be rejected by it.
    #[tokio::test]
    async fn an_ordinary_alert_passes_the_slo_wiring_without_a_lookup() {
        let alert = Alert::default();
        assert!(validate_slo_alert_wiring("org", &alert, true).await.is_ok());
    }

    /// The reverse direction, also lookup-free: a stray condition on a
    /// non-SLO alert is config that would be silently ignored.
    #[tokio::test]
    async fn a_condition_on_a_non_slo_alert_is_rejected_before_any_lookup() {
        let mut alert = Alert::default();
        // query_type stays Custom.
        alert.query_condition.slo_condition = Some(config::meta::slo::condition::SloCondition {
            slo_id: "slo1".into(),
            kind: config::meta::slo::condition::SloAlertKind::BurnRate,
            operator: config::meta::alerts::Operator::GreaterThan,
            critical: 14.4,
            warning: None,
            long_window_secs: Some(3600),
            short_window_secs: Some(300),
            multi_alert: false,
        });
        let err = validate_slo_alert_wiring("org", &alert, true)
            .await
            .unwrap_err();
        assert!(
            matches!(
                err,
                AlertError::InvalidSloAlert(
                    config::meta::slo::condition::SloAlertError::ConditionOnNonSloAlert
                )
            ),
            "got: {err}"
        );
    }

    /// Equal severity keeps the FIRST group seen — the notification's group
    /// identity must not flap between passes when two groups tie.
    #[test]
    fn equal_severity_keeps_the_first_group_seen() {
        use config::meta::alerts::level::AlertLevel;
        let mut a = observed(AlertLevel::Warning);
        a.group_key = Some("host=a".into());
        let mut b = observed(AlertLevel::Warning);
        b.group_key = Some("host=b".into());
        match collapse_slo_evals(&[a, b]) {
            SloCollapse::Firing(e) => assert_eq!(e.group_key.as_deref(), Some("host=a")),
            other => panic!("expected Firing, got {other:?}"),
        }
    }

    // ── build_slo_eval_results: the wiring the collapse feeds (§6b.3, §7) ──

    fn slo_cond(
        kind: config::meta::slo::condition::SloAlertKind,
    ) -> config::meta::slo::condition::SloCondition {
        config::meta::slo::condition::SloCondition {
            slo_id: "slo1".into(),
            kind,
            operator: config::meta::alerts::Operator::GreaterThan,
            critical: 14.4,
            warning: None,
            long_window_secs: None,
            short_window_secs: None,
            multi_alert: false,
        }
    }

    /// The D34 wiring itself: an all-frozen evaluation must come back with
    /// the `frozen` flag SET and no level — this is what the mutant test
    /// found unpinned (deleting `results.frozen = true` survived every test).
    #[test]
    fn a_fully_frozen_evaluation_sets_the_frozen_flag_and_no_level() {
        let r = build_slo_eval_results(
            &[frozen_eval(), frozen_eval()],
            &slo_cond(config::meta::slo::condition::SloAlertKind::ErrorBudget),
            5_000_000,
        );
        assert!(r.frozen, "the frozen flag is the whole point (D34)");
        assert_eq!(r.level, None);
        assert!(r.data.is_none());
        assert_eq!(r.end_time, 5_000_000);
    }

    #[test]
    fn a_healthy_evaluation_records_ok_and_is_not_frozen() {
        use config::meta::alerts::level::AlertLevel;
        let r = build_slo_eval_results(
            &[frozen_eval(), observed(AlertLevel::Ok)],
            &slo_cond(config::meta::slo::condition::SloAlertKind::ErrorBudget),
            0,
        );
        assert!(!r.frozen);
        assert_eq!(r.level, Some(AlertLevel::Ok));
        assert!(r.data.is_none());
    }

    /// §7: the template row IS the notification contract — every documented
    /// key must be present, with the kind-specific alias for the value.
    #[test]
    fn a_firing_burn_rate_evaluation_populates_the_template_row() {
        use config::meta::alerts::level::AlertLevel;
        let mut e = observed(AlertLevel::Critical);
        e.actual_value = Some(14.4);
        e.sli = Some(98.5);
        e.error_budget_remaining = Some(-40.0);
        e.group_key = Some("host=a".into());
        let r = build_slo_eval_results(
            &[e],
            &slo_cond(config::meta::slo::condition::SloAlertKind::BurnRate),
            0,
        );
        assert_eq!(r.level, Some(AlertLevel::Critical));
        assert_eq!(r.actual_value, Some(14.4));
        assert_eq!(r.group_label.as_deref(), Some("host=a"));
        let data = r.data.expect("a firing evaluation carries a payload row");
        let row = &data[0];
        for key in [
            "slo_id",
            "slo_name",
            "slo_window",
            "group",
            "slo_target",
            "value",
            "burn_rate",
            "sli",
            "error_budget_remaining",
        ] {
            assert!(row.contains_key(key), "template key `{key}` missing");
        }
        // VALUES, not just presence — a wrong-value mutant survived the
        // presence-only form of this test.
        assert_eq!(row["slo_id"], "slo1");
        assert_eq!(row["slo_name"], "s");
        assert_eq!(row["slo_window"], "7d");
        assert_eq!(row["group"], "host=a");
        assert_eq!(row["slo_target"], 99.0);
        assert_eq!(row["burn_rate"], 14.4);
        assert_eq!(row["value"], 14.4);
        assert_eq!(row["sli"], 98.5);
        assert_eq!(row["error_budget_remaining"], -40.0);
    }

    /// The alias follows the KIND: an error-budget alert's template speaks in
    /// `error_budget_consumed`, never `burn_rate`.
    #[test]
    fn the_kind_alias_matches_the_condition_kind() {
        use config::meta::alerts::level::AlertLevel;
        let mut e = observed(AlertLevel::Warning);
        e.actual_value = Some(85.0);
        let r = build_slo_eval_results(
            &[e],
            &slo_cond(config::meta::slo::condition::SloAlertKind::ErrorBudget),
            0,
        );
        let data = r.data.expect("firing");
        let row = &data[0];
        assert_eq!(row["error_budget_consumed"], 85.0);
        assert!(
            !row.contains_key("burn_rate"),
            "an error-budget alert must not emit a burn_rate variable"
        );
        assert!(
            !row.contains_key("group"),
            "an ungrouped evaluation must not emit a group variable"
        );
    }

    // Field assignment, not `..Default::default()`: Alert has private fields, so a struct
    // literal from outside the `config` crate is E0451. Matches the other fixtures here.
    fn manual_alert(name: &str, workflows: Vec<String>) -> Alert {
        let mut alert = Alert::default();
        alert.name = name.to_string();
        alert.org_id = "org1".to_string();
        alert.stream_name = "stream1".to_string();
        alert.stream_type = StreamType::Logs;
        alert.workflows = workflows;
        alert
    }

    #[test]
    fn a_suppressed_manual_trigger_answers_with_the_downtime_name() {
        let suppressed = ManualTrigger::Suppressed(config::meta::downtimes::ActiveDowntime {
            id: "dt-1".to_string(),
            name: "db upgrade".to_string(),
            ends_at: 0,
            incident_mode: Default::default(),
            ..Default::default()
        });
        assert_eq!(
            suppressed.response_message(),
            "Alert suppressed by downtime db upgrade"
        );
        let sent = ManualTrigger::Sent {
            success_message: String::new(),
            error_message: String::new(),
        };
        assert_eq!(sent.response_message(), "Alert triggered");
        assert_eq!(sent.warning(), None);
        assert_eq!(suppressed.warning(), None);
        let partial = ManualTrigger::Sent {
            success_message: String::new(),
            error_message: "not paged: On-Call is not included in your license".to_string(),
        };
        assert_eq!(
            partial.warning(),
            Some("not paged: On-Call is not included in your license")
        );
    }

    #[test]
    fn manual_trigger_row_carries_stream_alert_and_manual_marker() {
        let alert = manual_alert("my_alert", vec![]);
        let row = manual_trigger_row(&alert);
        assert_eq!(row.get("stream_name").unwrap(), "stream1");
        assert_eq!(row.get("alert_name").unwrap(), "my_alert");
        assert_eq!(row.get("trigger_type").unwrap(), "manual");
    }

    #[test]
    fn manual_trigger_row_marks_the_trigger_as_manual_not_scheduled() {
        let alert = manual_alert("my_alert", vec![]);
        let row = manual_trigger_row(&alert);
        assert_ne!(row.get("trigger_type").unwrap(), "scheduled");
        assert_ne!(row.get("trigger_type").unwrap(), "realtime");
    }

    #[test]
    fn manual_trigger_row_carries_alert_id_so_incident_correlation_can_label_it() {
        let mut alert = manual_alert("my_alert", vec![]);
        let id = <Ksuid as svix_ksuid::KsuidLike>::new(None, None);
        alert.id = Some(id);
        let row = manual_trigger_row(&alert);
        assert_eq!(row.get("alert_id").unwrap(), &id.to_string());
    }

    #[test]
    fn manual_trigger_row_omits_alert_id_for_an_unsaved_alert() {
        let alert = manual_alert("my_alert", vec![]);
        let row = manual_trigger_row(&alert);
        assert!(!row.contains_key("alert_id"));
    }

    #[test]
    fn manual_trigger_row_is_non_empty_so_alert_count_is_not_zero() {
        // send_notification is called with an empty row slice today, so metadata
        // alert_count is 0 and `data` is empty for every manual run.
        let alert = manual_alert("my_alert", vec!["wf1".to_string()]);
        let rows = [manual_trigger_row(&alert)];
        assert_eq!(rows.len(), 1);
        assert!(!rows[0].is_empty());
    }

    /// A Branch on `meta_alert_count >= 500` is a dead path unless the workflow
    /// receives the exact evaluated count instead of the 100-row payload sample.
    #[test]
    fn test_workflow_alert_count_uses_exact_count_for_count_alerts() {
        let alert = Alert::default();
        assert_eq!(
            workflow_alert_count(&alert, 100, Some(600.0)),
            json!(600u64)
        );
    }

    /// The workflow compares numerically, so the value must be a JSON number —
    /// a string would send `"1000" >= "500"` down the lexicographic path.
    #[test]
    fn test_workflow_alert_count_is_a_json_number_not_a_string() {
        let alert = Alert::default();
        let v = workflow_alert_count(&alert, 100, Some(1000.0));
        assert!(v.is_number(), "expected a JSON number, got {v:?}");
        assert_eq!(v.as_f64(), Some(1000.0));
        let v = workflow_alert_count(&alert, 25, None);
        assert!(v.is_number(), "expected a JSON number, got {v:?}");
    }

    /// Aggregation payloads are groups, not sampled rows, so their length is
    /// already the right answer and must not be replaced by `actual_value`.
    #[test]
    fn test_workflow_alert_count_keeps_rows_len_for_aggregation_alerts() {
        let mut alert = Alert::default();
        alert.query_condition.aggregation = Some(config::meta::alerts::Aggregation {
            group_by: None,
            function: config::meta::alerts::AggFunction::Avg,
            having: config::meta::alerts::Condition {
                column: "value".into(),
                operator: config::meta::alerts::Operator::GreaterThanEquals,
                value: json!(85.5),
                ignore_case: false,
                case_insensitive: None,
            },
            warning_value: None,
            multi_alert: false,
        });
        assert_eq!(workflow_alert_count(&alert, 4, Some(91.2)), json!(4u64));
    }

    /// Without an exact count the payload length stands, matching the
    /// notification path's fallback.
    #[test]
    fn test_workflow_alert_count_falls_back_to_rows_len() {
        let alert = Alert::default();
        assert_eq!(workflow_alert_count(&alert, 25, None), json!(25u64));
    }

    #[test]
    fn a_suppressed_run_is_recorded_with_its_downtime_and_counted() {
        use config::meta::self_reporting::usage::{RunOutcome, TriggerData};

        let org = "org_suppressed_run_record";
        let counter =
            || config::metrics::ALERT_RUNS_SUPPRESSED_TOTAL.with_label_values(&[org, "alerts"]);
        let before = counter().get();
        let mut data = TriggerData {
            org: org.to_string(),
            status: RunOutcome::Firing,
            ..Default::default()
        };
        record_suppressed_run(&mut data, "alerts", "dt-1".to_string());
        assert_eq!(data.status, RunOutcome::Suppressed);
        assert_eq!(data.downtime_id.as_deref(), Some("dt-1"));
        assert_eq!(data.delivery_attempted, Some(false));
        assert_eq!(counter().get(), before + 1);
    }

    /// A new alert with no id reaches the schedule checks before any DB read.
    async fn prepare_schedule(mutate: impl FnOnce(&mut Alert)) -> AlertError {
        let mut alert = Alert::default();
        mutate(&mut alert);
        prepare_alert("default", "logs", "sched", &mut alert, true, false)
            .await
            .unwrap_err()
    }

    /// Every check before the schema lookup passed; the lookup itself needs a database.
    fn reached_the_schema_lookup(err: &AlertError) -> bool {
        matches!(
            err,
            AlertError::StreamNotFound { .. } | AlertError::InfraError(_)
        )
    }

    #[tokio::test]
    async fn prepare_alert_saves_an_alert_with_nowhere_to_send() {
        let err = prepare_schedule(|a| a.trigger_condition.frequency = 60).await;
        assert!(reached_the_schema_lookup(&err), "{err:?}");
    }

    #[tokio::test]
    async fn prepare_alert_checks_a_joined_stream_range_by_its_own_type() {
        use infra::schema::{STREAM_SCHEMAS_LATEST, SchemaCache};

        let org_id = "test_org_alert_save_join_range";
        let logs_key = format!("{org_id}/{}/app", StreamType::Logs);
        let traces_key = format!("{org_id}/{}/spans", StreamType::Traces);
        STREAM_SCHEMAS_LATEST.write().await.insert(
            logs_key.clone(),
            SchemaCache::new(arrow_schema::Schema::new(vec![arrow_schema::Field::new(
                "id",
                DataType::Utf8,
                true,
            )])),
        );
        let settings = config::meta::stream::StreamSettings {
            max_query_range: 1,
            ..Default::default()
        };
        infra::schema::put_stream_settings_batch(vec![(
            traces_key.clone(),
            std::sync::Arc::new(settings),
        )])
        .await;

        let mut alert = Alert::default();
        alert.trigger_condition.frequency = 60;
        alert.trigger_condition.period = 120;
        alert.query_condition.query_type = QueryType::SQL;
        alert.query_condition.sql = Some(
            r#"SELECT a.id FROM "app" AS a JOIN "traces"."spans" AS b ON a.id = b.id"#.to_string(),
        );
        let res = prepare_alert(org_id, "app", "join", &mut alert, true, false).await;

        STREAM_SCHEMAS_LATEST.write().await.remove(&logs_key);
        infra::schema::remove_stream_settings(&traces_key).await;

        assert!(
            matches!(
                &res,
                Err(AlertError::PeriodExceedsMaxQueryRange { stream_name, .. }) if stream_name == "spans"
            ),
            "{res:?}"
        );
    }

    #[tokio::test]
    async fn prepare_alert_rejects_an_extended_operator_outside_the_condition_tree() {
        use config::meta::alerts::{AggFunction, Aggregation, Condition};

        let cond = |operator| Condition {
            column: "v".to_string(),
            operator,
            value: serde_json::json!(1),
            ignore_case: false,
            case_insensitive: None,
        };
        let err = prepare_schedule(|a| a.trigger_condition.operator = Operator::In).await;
        assert!(
            matches!(&err, AlertError::InvalidCondition(m) if m.contains("trigger condition")),
            "{err:?}"
        );
        let err = prepare_schedule(|a| {
            a.query_condition.promql_condition = Some(cond(Operator::ReMatch));
        })
        .await;
        assert!(
            matches!(&err, AlertError::InvalidCondition(m) if m.contains("PromQL condition")),
            "{err:?}"
        );
        let err = prepare_schedule(|a| {
            a.query_condition.aggregation = Some(Aggregation {
                group_by: None,
                function: AggFunction::Count,
                having: cond(Operator::StartsWith),
                warning_value: None,
                multi_alert: false,
            });
        })
        .await;
        assert!(
            matches!(&err, AlertError::InvalidCondition(m) if m.contains("aggregation having")),
            "{err:?}"
        );
        let err = prepare_schedule(|a| {
            a.trigger_condition.frequency = 60;
            a.query_condition.promql_condition = Some(cond(Operator::GreaterThan));
        })
        .await;
        assert!(!matches!(err, AlertError::InvalidCondition(_)), "{err:?}");
    }

    fn with_condition_operator(alert: &mut Alert, operator: &str) {
        alert.query_condition.conditions = Some(
            serde_json::from_value(serde_json::json!({"version": 2, "conditions": {
                "filterType": "group", "logicalOperator": "AND", "conditions": [
                    {"filterType": "condition", "column": "level", "operator": operator,
                     "value": ["error"], "logicalOperator": "AND"}]}}))
            .unwrap(),
        );
    }

    #[tokio::test]
    async fn prepare_alert_accepts_an_in_condition() {
        let err = prepare_schedule(|a| {
            a.trigger_condition.frequency = 60;
            with_condition_operator(a, "in");
        })
        .await;
        assert!(!matches!(err, AlertError::InvalidCondition(_)), "{err:?}");
    }

    fn with_case_insensitive_contains(alert: &mut Alert) {
        alert.query_condition.conditions = Some(
            serde_json::from_value(serde_json::json!({"version": 2, "conditions": {
                "filterType": "group", "logicalOperator": "AND", "conditions": [
                    {"filterType": "condition", "column": "level", "operator": "contains",
                     "value": "err", "case_insensitive": true, "logicalOperator": "AND"}]}}))
            .unwrap(),
        );
    }

    #[tokio::test]
    async fn prepare_alert_accepts_a_case_insensitive_condition() {
        let err = prepare_schedule(|a| {
            a.trigger_condition.frequency = 60;
            with_case_insensitive_contains(a);
        })
        .await;
        assert!(!matches!(err, AlertError::InvalidCondition(_)), "{err:?}");
    }

    #[tokio::test]
    async fn prepare_alert_passes_both_autoobserve_draft_shapes_through_the_operator_checks() {
        use config::meta::alerts::{Condition, QueryType};

        let err = prepare_schedule(|a| {
            a.trigger_condition.frequency = 60;
            a.trigger_condition.operator = Operator::GreaterThanEquals;
            a.trigger_condition.threshold = 1;
        })
        .await;
        assert!(reached_the_schema_lookup(&err), "{err:?}");
        let err = prepare_schedule(|a| {
            a.trigger_condition.frequency = 60;
            a.query_condition.query_type = QueryType::PromQL;
            a.query_condition.promql = Some("rate(http_requests_total[5m])".into());
            a.query_condition.promql_condition = Some(Condition {
                column: "value".to_string(),
                operator: Operator::GreaterThan,
                value: serde_json::json!(10),
                ignore_case: false,
                case_insensitive: None,
            });
            a.query_condition.promql_multi_alert = true;
        })
        .await;
        assert!(!matches!(err, AlertError::InvalidCondition(_)), "{err:?}");
    }

    #[tokio::test]
    async fn an_alert_on_the_digest_stream_with_an_accepted_in_condition_is_still_refused() {
        let mut alert = Alert::default();
        alert.name = "copy-findings".into();
        alert.trigger_condition.frequency = 60;
        with_condition_operator(&mut alert, "in");
        let err = prepare_alert(
            "ops",
            "_o2_alert_calibration_digests",
            "",
            &mut alert,
            true,
            false,
        )
        .await
        .unwrap_err();
        assert!(
            matches!(err, AlertError::ProtectedStream(ref s) if s == "_o2_alert_calibration_digests"),
            "{err:?}"
        );
    }

    #[tokio::test]
    async fn prepare_alert_rejects_an_out_of_range_frequency() {
        let err = prepare_schedule(|a| a.trigger_condition.frequency = i64::MAX).await;
        assert!(matches!(err, AlertError::FrequencyOutOfRange), "{err:?}");
        let err = prepare_schedule(|a| a.trigger_condition.frequency = -1).await;
        assert!(matches!(err, AlertError::FrequencyOutOfRange), "{err:?}");
    }

    #[tokio::test]
    async fn prepare_alert_rejects_an_out_of_range_silence() {
        let err = prepare_schedule(|a| a.trigger_condition.silence = i64::MAX).await;
        assert!(matches!(err, AlertError::SilenceOutOfRange), "{err:?}");
        let err = prepare_schedule(|a| a.trigger_condition.silence = -1).await;
        assert!(matches!(err, AlertError::SilenceOutOfRange), "{err:?}");
    }

    #[tokio::test]
    async fn prepare_alert_rejects_an_out_of_range_tolerance() {
        let err =
            prepare_schedule(|a| a.trigger_condition.tolerance_in_secs = Some(i64::MAX)).await;
        assert!(matches!(err, AlertError::ToleranceOutOfRange), "{err:?}");
    }

    #[tokio::test]
    async fn prepare_alert_rejects_a_full_day_tz_offset() {
        for tz_offset in [1440, -1440, i32::MAX, i32::MIN] {
            let err = prepare_schedule(|a| a.tz_offset = tz_offset).await;
            assert!(
                matches!(err, AlertError::TzOffsetOutOfRange),
                "{tz_offset}: {err:?}"
            );
        }
    }

    #[tokio::test]
    async fn prepare_alert_refuses_repeat_suppression_on_a_realtime_alert() {
        use infra::schema::{STREAM_SCHEMAS_LATEST, SchemaCache};

        let org_id = "test_org_alert_save_repeat_realtime";
        let key = format!("{org_id}/{}/app", StreamType::Logs);
        STREAM_SCHEMAS_LATEST.write().await.insert(
            key.clone(),
            SchemaCache::new(arrow_schema::Schema::new(vec![arrow_schema::Field::new(
                "id",
                DataType::Utf8,
                true,
            )])),
        );
        let mut alert = Alert::default();
        alert.trigger_condition.frequency = 60;
        alert.is_real_time = true;
        alert.suppress_repeats = true;
        let res = prepare_alert(org_id, "app", "realtime", &mut alert, true, false).await;
        STREAM_SCHEMAS_LATEST.write().await.remove(&key);

        assert!(
            matches!(res, Err(AlertError::RepeatSuppressionOnRealtimeAlert)),
            "{res:?}"
        );
    }

    #[tokio::test]
    async fn prepare_alert_names_a_multi_alert_field_the_stream_lacks() {
        use infra::schema::{STREAM_SCHEMAS_LATEST, SchemaCache};

        let org_id = "test_org_alert_save_missing_field";
        let key = format!("{org_id}/{}/spans", StreamType::Traces);
        STREAM_SCHEMAS_LATEST.write().await.insert(
            key.clone(),
            SchemaCache::new(arrow_schema::Schema::new(vec![
                arrow_schema::Field::new("_timestamp", DataType::Int64, false),
                arrow_schema::Field::new("trace_id", DataType::Utf8, true),
                arrow_schema::Field::new("gen_ai_usage_cost", DataType::Float64, true),
            ])),
        );
        let mut alert = Alert::default();
        alert.stream_type = StreamType::Traces;
        alert.trigger_condition.frequency = 60;
        alert.query_condition.query_type = QueryType::SQL;
        alert.query_condition.sql = Some(
            "SELECT feature_name, SUM(gen_ai_usage_cost) AS spent FROM \"spans\" \
             WHERE feature_name = 'x' GROUP BY feature_name"
                .to_string(),
        );
        alert.query_condition.aggregation = Some(config::meta::alerts::Aggregation {
            group_by: Some(vec![]),
            function: config::meta::alerts::AggFunction::Count,
            having: config::meta::alerts::Condition {
                column: "spent".into(),
                operator: config::meta::alerts::Operator::GreaterThanEquals,
                value: json!(10),
                ignore_case: false,
                case_insensitive: None,
            },
            warning_value: None,
            multi_alert: true,
        });
        let res = prepare_alert(org_id, "spans", "budget", &mut alert, true, false).await;
        STREAM_SCHEMAS_LATEST.write().await.remove(&key);

        assert!(
            matches!(
                &res,
                Err(AlertError::FieldNotFound { field, stream_name })
                    if field == "feature_name" && stream_name == "spans"
            ),
            "{res:?}"
        );
    }

    #[tokio::test]
    async fn prepare_alert_rejects_a_cron_with_no_future_occurrence() {
        let err = prepare_schedule(|a| {
            a.trigger_condition.frequency_type = FrequencyType::Cron;
            a.trigger_condition.cron = "0 0 0 1 1 * 2020".to_string();
        })
        .await;
        assert!(
            matches!(err, AlertError::CronHasNoFutureOccurrence { .. }),
            "{err:?}"
        );
    }

    fn legacy_alert_with_an_invalid_schedule() -> Alert {
        let mut alert = Alert::default();
        alert.trigger_condition.frequency = i64::MAX;
        alert.trigger_condition.silence = i64::MAX;
        alert.trigger_condition.tolerance_in_secs = Some(i64::MAX);
        alert.tz_offset = 1440;
        alert
    }

    #[test]
    fn toggling_enabled_on_a_legacy_invalid_schedule_is_not_revalidated() {
        let stored = legacy_alert_with_an_invalid_schedule();
        let mut toggled = stored.clone();
        toggled.enabled = !stored.enabled;
        assert!(check_schedule(Some(&stored), &toggled).is_ok());

        let mut stored = Alert::default();
        stored.trigger_condition.frequency_type = FrequencyType::Cron;
        stored.trigger_condition.cron = "0 0 0 1 1 * 2020".to_string();
        let mut toggled = stored.clone();
        toggled.enabled = !stored.enabled;
        assert!(check_schedule(Some(&stored), &toggled).is_ok());
    }

    #[test]
    fn editing_a_schedule_to_an_invalid_value_is_still_rejected() {
        let mut stored = Alert::default();
        stored.trigger_condition.frequency = 60;
        let mut edited = stored.clone();
        edited.tz_offset = 1440;
        let err = check_schedule(Some(&stored), &edited).unwrap_err();
        assert!(matches!(err, AlertError::TzOffsetOutOfRange), "{err:?}");

        let stored = legacy_alert_with_an_invalid_schedule();
        let mut edited = stored.clone();
        edited.trigger_condition.frequency -= 1;
        let err = check_schedule(Some(&stored), &edited).unwrap_err();
        assert!(matches!(err, AlertError::TzOffsetOutOfRange), "{err:?}");
    }

    #[tokio::test]
    async fn prepare_alert_accepts_schedule_values_at_their_bounds() {
        let err = prepare_schedule(|a| {
            a.tz_offset = -1439;
            a.trigger_condition.frequency = SCHEDULE_FIELD_MAX_SECS;
            a.trigger_condition.silence = SCHEDULE_FIELD_MAX_SECS / 60;
            a.trigger_condition.tolerance_in_secs = Some(SCHEDULE_FIELD_MAX_SECS);
        })
        .await;
        assert!(reached_the_schema_lookup(&err), "{err:?}");
        let err = prepare_schedule(|a| {
            a.tz_offset = 1439;
            a.trigger_condition.frequency_type = FrequencyType::Cron;
            a.trigger_condition.cron = "0 0 * * * *".to_string();
        })
        .await;
        assert!(reached_the_schema_lookup(&err), "{err:?}");
    }
}

/// Evaluate an SLO alert from stored status (`alerts_2.md` §6b.3).
///
/// A **frozen** classification returns `data: None` and `level: None`,
/// which is what makes the caller leave `level`, `level_since` and
/// `level_at` untouched (§7.6). That is the whole safety property: an
/// unmeasurable window must never be reported as a recovery, or a search
/// outage resolves every burn-rate alert in the org at once (D34).
async fn evaluate_slo_alert(
    alert: &Alert,
    end_time: i64,
) -> Result<TriggerEvalResults, anyhow::Error> {
    let Some(cond) = alert.query_condition.slo_condition.as_ref() else {
        // query_type says slo but no condition was stored — a misconfigured
        // alert, savable today because create/update validation is not yet
        // wired. This must be an ERROR, not an empty result: an empty result
        // is a completed evaluation, which the scheduler records as a healthy
        // `Ok` — inventing a level for an alert that cannot evaluate at all.
        // The error path records the outcome as Error and leaves the level
        // axis untouched, which is both visible and safe.
        anyhow::bail!(
            "alert {}/{} has query_type slo but no slo_condition stored",
            alert.org_id,
            alert.name
        );
    };

    let now_secs = end_time / 1_000_000;
    let evals = crate::slo::evaluate::evaluate(cond, &alert.org_id, now_secs).await?;
    Ok(build_slo_eval_results(&evals, cond, end_time))
}

/// Turn per-group SLO evaluations into the alert's `TriggerEvalResults` —
/// the collapse (§6b.3) plus the §7 template row.
///
/// Pure and synchronous, split from [`evaluate_slo_alert`] so the D34-critical
/// wiring is testable without a database: the mutation-test pass found that
/// deleting `results.frozen = true` survived every test while the logic lived
/// inside the async fn.
fn build_slo_eval_results(
    evals: &[crate::slo::evaluate::SloEvalResult],
    cond: &config::meta::slo::condition::SloCondition,
    end_time: i64,
) -> TriggerEvalResults {
    let mut results = TriggerEvalResults {
        end_time,
        ..Default::default()
    };

    let e = match collapse_slo_evals(evals) {
        SloCollapse::Frozen => {
            // Nothing was measured. `frozen` is what stops the scheduler from
            // collapsing this into `Ok` (`level_for_completed_evaluation`) —
            // without it, the handler records a healthy run and the level
            // resets (D34).
            results.frozen = true;
            return results;
        }
        SloCollapse::Healthy => {
            // Observed and healthy. A real measurement, categorically
            // different from frozen — the level is recorded as Ok.
            results.level = Some(config::meta::alerts::level::AlertLevel::Ok);
            return results;
        }
        SloCollapse::Firing(e) => e,
    };

    {
        results.level = e.classification.level();
        results.actual_value = e.actual_value;
        results.group_label = e.group_key.clone();
        // These keys become notification template variables verbatim —
        // `{slo_name}`, `{burn_rate}` and so on — because the template engine
        // substitutes from the row map.
        let mut row = Map::new();
        row.insert("slo_id".to_string(), Value::String(cond.slo_id.clone()));
        row.insert("slo_name".to_string(), Value::String(e.slo_name.clone()));
        row.insert(
            "slo_window".to_string(),
            Value::String(format!("{}d", e.slo_window_secs / 86_400)),
        );
        if let Some(g) = &e.group_key {
            row.insert("group".to_string(), Value::String(g.clone()));
        }

        let put = |row: &mut Map<String, Value>, key: &str, v: f64| {
            if let Some(n) = serde_json::Number::from_f64(v) {
                row.insert(key.to_string(), Value::Number(n));
            }
        };
        put(&mut row, "slo_target", e.slo_target);
        if let Some(v) = e.actual_value {
            put(&mut row, "value", v);
            // Also named for the kind, so a template written for a burn-rate
            // alert reads as one rather than referring to a generic `value`.
            match cond.kind {
                config::meta::slo::condition::SloAlertKind::BurnRate => {
                    put(&mut row, "burn_rate", v)
                }
                config::meta::slo::condition::SloAlertKind::ErrorBudget => {
                    put(&mut row, "error_budget_consumed", v)
                }
            }
        }
        if let Some(s) = e.sli {
            put(&mut row, "sli", s);
        }
        if let Some(b) = e.error_budget_remaining {
            put(&mut row, "error_budget_remaining", b);
        }
        results.data = Some(vec![row]);
    }
    results
}

/// Gather what only the database knows, then apply the pure Feature 5 rules
/// (`slo::condition::validate_slo_alert`).
///
/// Split this way so the rules themselves stay unit-tested without a database;
/// this function is only the lookup.
/// The alert id save-validation excludes from the SLO burn-pair count (B3).
///
/// `Some` on update, so the alert being edited does not count its own stored
/// pair against the cap it is about to vacate.
///
/// **Always `None` on create, even when the alert carries an id.** `Alert::id`
/// is `#[serde(default)]`, so a request body can supply one, and
/// `prepare_alert` accepts it when `overwrite` is set. A create still INSERTs a
/// new row — `infra::table::alerts::create` never upserts — so no existing row
/// is being replaced and excluding one would let an at-cap SLO admit a pair too
/// many. (Today that request dies on the primary key instead, but the cap must
/// be upheld by this check, not by a constraint elsewhere.)
///
/// Returned as the **stored** string form. The column holds `Ksuid::to_string`
/// (see `get_by_id_db`'s filter), so any other rendering would match no row
/// and silently degrade to "excludes nothing" — indistinguishable from the bug
/// this exists to fix.
fn slo_pair_exclusion_id(alert: &Alert, create: bool) -> Option<String> {
    if create {
        return None;
    }
    alert.id.map(|id| id.to_string())
}

async fn validate_slo_alert_wiring(
    org_id: &str,
    alert: &Alert,
    create: bool,
) -> Result<(), AlertError> {
    use config::meta::slo::condition::{SloFacts, validate_slo_alert};

    let is_slo = alert.query_condition.query_type == QueryType::Slo;
    let cond = alert.query_condition.slo_condition.as_ref();

    // Only a well-formed SLO alert needs anything looked up. Every other
    // case — an ordinary alert, a missing condition, a stray condition on a
    // non-SLO alert — is decided by the pure rules alone, so it costs no DB
    // round-trip AND cannot be masked by an infrastructure error.
    let Some(cond) = cond.filter(|_| is_slo) else {
        return validate_slo_alert(is_slo, cond, None, true, &[], 0)
            .map_err(AlertError::InvalidSloAlert);
    };

    let db = get_orm_client_ro().await;

    let slo = infra::table::slos::get(db, org_id, &cond.slo_id)
        .await
        .map_err(|e| AlertError::InfraError(infra::errors::Error::Message(e.to_string())))?;
    let facts = slo.as_ref().map(|s| SloFacts {
        target: s.target,
        window_secs: s.definition.window_secs,
        slice_interval_secs: s.definition.slice_interval_secs,
        is_grouped: s.is_grouped(),
    });

    // SA-4: the count gate must be untouched. `warning_threshold` counts as
    // part of the gate — a warning on a group-count gate has no meaning for a
    // family that has no gate at all.
    let default_gate = config::meta::alerts::TriggerCondition::default();
    let count_gate_is_default = alert.trigger_condition.threshold == default_gate.threshold
        && alert.trigger_condition.operator == default_gate.operator
        && alert.trigger_condition.warning_threshold.is_none();

    // SA-19 / D60: existing pairs come from the indexed column, never the
    // alert cache. The alert being edited is excluded (B3) so it does not
    // count its own stored pair against the cap it is about to vacate.
    // Bound to a local rather than inlined, so the borrow does not depend on
    // temporary-lifetime rules inside the call expression.
    let exclude_id = slo_pair_exclusion_id(alert, create);
    let existing: Vec<(i64, i64)> = if slo.is_some() {
        infra::table::alerts::list_slo_burn_window_pairs(
            db,
            org_id,
            &cond.slo_id,
            exclude_id.as_deref(),
        )
        .await
        .map_err(|e| AlertError::InfraError(infra::errors::Error::Message(e.to_string())))?
    } else {
        Vec::new()
    };

    validate_slo_alert(
        is_slo,
        Some(cond),
        facts,
        count_gate_is_default,
        &existing,
        get_config().slo.max_burn_window_pairs as usize,
    )
    .map_err(AlertError::InvalidSloAlert)
}

/// The outcome of collapsing per-group SLO evaluations to one alert-level
/// answer.
#[derive(Debug)]
enum SloCollapse<'a> {
    /// Nothing was measured at all: no level, no data, state untouched.
    Frozen,
    /// Something was measured and nothing is firing — records `Ok`.
    Healthy,
    /// The most severe firing result; owns the level and the template row.
    Firing(&'a crate::slo::evaluate::SloEvalResult),
}

/// Collapse per-group SLO evaluations to the alert level (§6b.3).
///
/// Pure, so the D34-critical rules are testable without a database:
/// * `Frozen` only when EVERY result is frozen (zero results included) — one frozen group must
///   neither drag an observed alert to no-level, nor read as Ok and dilute a firing group.
/// * Otherwise the most severe OBSERVED level wins; ties keep the first seen.
fn collapse_slo_evals(evals: &[crate::slo::evaluate::SloEvalResult]) -> SloCollapse<'_> {
    use config::meta::alerts::level::AlertLevel;

    let mut best: Option<&crate::slo::evaluate::SloEvalResult> = None;
    for e in evals {
        let Some(level) = e.classification.level() else {
            continue;
        };
        if level == AlertLevel::Ok {
            continue;
        }
        let better = match best.and_then(|b| b.classification.level()) {
            Some(AlertLevel::Critical) => false,
            Some(_) => level == AlertLevel::Critical,
            None => true,
        };
        if better {
            best = Some(e);
        }
    }
    if let Some(e) = best {
        return SloCollapse::Firing(e);
    }
    // `.all` on an empty slice is true, and that is the right reading: zero
    // results means nothing was measured.
    if evals.iter().all(|e| e.classification.is_frozen()) {
        return SloCollapse::Frozen;
    }
    SloCollapse::Healthy
}

#[cfg(test)]
mod modifier_tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn row_numeric_modifiers_numbers_strings_and_precedence() {
        let rows = vec![
            serde_json::from_value(json!({
                "ratio": 0.9123, "bytes": "1048576", "rate": 1234567,
                "latency": "3661.9", "alert_count": 1200, "pipe|humanize": "literal",
                "message": "abc\"def", "payload": "{ratio|humanizePercentage}"
            }))
            .unwrap(),
            serde_json::from_value(json!({
                "ratio": "0.5", "bytes": 1024, "rate": "2000", "latency": 0.25,
                "message": "second"
            }))
            .unwrap(),
        ];
        let mut alert = Alert::default();
        alert.context_attributes = Some([(String::from("rate"), String::from("10"))].into());
        let tpl = r#"{"ratio":"{ratio|humanizePercentage}","bytes":"{bytes|humanize1024}","rate":"{rate|humanize}","latency":"{latency|humanizeDuration}","count":"{alert_count|humanize}","pipe":"{pipe|humanize}","message":"{message:4}","payload":"{payload}"}"#.to_string();
        let rendered = process_row_template("default", &tpl, &alert, RowTemplateType::Json, &rows);
        assert_eq!(
            rendered[0],
            json!({"ratio":"91.23%", "bytes":"1Mi", "rate":"1.235M", "latency":"1h 1m 1s", "count":"1.2k", "pipe":"literal", "message":"abc\"", "payload":"{ratio|humanizePercentage}"})
        );
        assert_eq!(rendered[1]["count"], "2");
        assert_eq!(rendered[1]["ratio"], "50%");
        assert_eq!(rendered[1]["bytes"], "1ki");
        assert_eq!(rendered[1]["rate"], "2k");
        assert_eq!(rendered[1]["latency"], "250ms");
    }

    #[test]
    fn row_modifiers_fallback_special_values_and_injection() {
        let rows = vec![serde_json::from_value(json!({"bad": "oops", "nan": "NaN", "inf": "+Inf", "negative_inf": "-Inf", "payload": "{alert_count|humanizePercentage}"})).unwrap()];
        let tpl = "{bad|humanize} {missing|humanize} {nan|humanize} {inf|humanizeDuration} {negative_inf|humanizePercentage} {alert_count|unknown} {alert_count|humanize:2} {payload}".to_string();
        let rendered = process_row_template(
            "default",
            &tpl,
            &Alert::default(),
            RowTemplateType::String,
            &rows,
        );
        assert_eq!(rendered, vec![Value::String("{bad|humanize} {missing|humanize} NaN +Inf -Inf% {alert_count|unknown} {alert_count|humanize:2} {alert_count|humanizePercentage}".into())]);
        let ctx = NotificationContext {
            alert_count: "1".into(),
            rows_tpl_val: rendered,
            ..Default::default()
        };
        let embedded = apply_custom_template("{rows} {alert_count|humanizePercentage}", &ctx, true);
        assert!(embedded.ends_with("{alert_count|humanizePercentage} 100%"));
    }

    #[test]
    fn row_timestamp_and_size_modifiers() {
        let rows = vec![serde_json::from_value(json!({"t":1700000000123456_i64,"seconds":"-0.1","bytes":1536,"payload":"{t|formatTimestampMicros}","host":"expanded"})).unwrap()];
        let tpl = r#"{"timestamp":"{t|formatTimestampMicros}","seconds":"{seconds|formatTimestamp}","size":"{bytes|humanSize}","custom":"{t|formatTimestampMicros("{host} %Y%m%d%H%M%S%z \"quoted\"", "Asia/Shanghai")}","payload":"{payload}"}"#.to_string();
        let output = process_row_template(
            "default",
            &tpl,
            &Alert::default(),
            RowTemplateType::Json,
            &rows,
        );
        assert_eq!(
            output[0],
            json!({
                "timestamp":"2023-11-14T22:13:20.123456Z", "seconds":"1969-12-31T23:59:59.900Z",
                "size":"1.5 KiB", "custom":"{host} 20231115061320+0800 \"quoted\"", "payload":"{t|formatTimestampMicros}"
            })
        );
        let bad = r#"{seconds|formatTimestamp("%Q")} {t|formatTimestampMicros("%Y", "+25:00")} {bytes|humanSize()}"#.to_string();
        assert_eq!(
            process_row_template(
                "default",
                &bad,
                &Alert::default(),
                RowTemplateType::String,
                &rows
            ),
            vec![Value::String(bad)]
        );
    }

    #[test]
    fn row_rejects_lengths_and_preserves_literal_field_names() {
        let rows = vec![
            serde_json::from_value(
                json!({"bytes":1536,"metric:2":"1536","literal:2|humanSize":"literal value"}),
            )
            .unwrap(),
        ];
        let tpl = "{bytes:2|humanSize} {metric:2|humanSize} {literal:2|humanSize} {literal:2|humanSize:4} {bytes|humanSize} {alert_count:1|humanize}";
        assert_eq!(
            process_row_template(
                "default",
                tpl,
                &Alert::default(),
                RowTemplateType::String,
                &rows
            ),
            vec![Value::String(
                "{bytes:2|humanSize} 1.5 KiB literal value lite 1.5 KiB {alert_count:1|humanize}"
                    .into()
            )]
        );
    }

    #[test]
    fn row_rejected_modifiers_preserve_exact_source() {
        let rows =
            vec![serde_json::from_value(json!({"t":0,"host":"expanded","bad":"NaN"})).unwrap()];
        for tpl in [
            r#"{t|formatTimestamp("{host} %Q")}"#,
            r#"{t|formatTimestamp("{host} %Y", "invalid-zone")}"#,
            r#"{missing|formatTimestamp("{host} %Y")}"#,
            r#"{bad|formatTimestamp("{host} %Y")}"#,
            r#"{t|formatTimestamp("{host} %Y",)}"#,
            r#"{t|formatTimestamp({host})}"#,
            r#"{t|unknown("{host}")}"#,
        ] {
            for row_type in [RowTemplateType::String, RowTemplateType::Json] {
                assert_eq!(
                    process_row_template("default", tpl, &Alert::default(), row_type, &rows),
                    vec![Value::String(tpl.into())]
                );
            }
        }
        for (tpl, expected) in [
            (
                r#"{t|formatTimestamp("{host} %Q")} {host}"#,
                r#"{t|formatTimestamp("{host} %Q")} expanded"#,
            ),
            (
                r#"{t|formatTimestamp("{host} %Y)} {host} {t|formatTimestamp("%Y")}"#,
                r#"{t|formatTimestamp("expanded %Y)} expanded 1970"#,
            ),
            (
                "{t|formatTimestamp fired on {host} at {t}",
                "{t|formatTimestamp fired on expanded at 0",
            ),
        ] {
            assert_eq!(
                process_row_template(
                    "default",
                    tpl,
                    &Alert::default(),
                    RowTemplateType::String,
                    &rows
                ),
                vec![Value::String(expected.into())]
            );
        }
    }

    #[test]
    fn row_json_pipes_and_links_preserve_placeholders() {
        let rows = vec![serde_json::from_value(json!({"bytes":1536})).unwrap()];
        for prefix in ["a|b", "<https://example.com|View>"] {
            let tpl = format!(
                r#"{{"text":"{prefix}","count":"{{alert_count}}","size":"{{bytes|humanSize}}","invalid":"{{bytes:2|humanSize}}","unknown":"{{bytes|unknown}}"}}"#
            );
            assert_eq!(
                process_row_template(
                    "default",
                    &tpl,
                    &Alert::default(),
                    RowTemplateType::Json,
                    &rows
                ),
                vec![
                    json!({"text":prefix,"count":"1","size":"1.5 KiB","invalid":"{bytes:2|humanSize}","unknown":"{bytes|unknown}"})
                ]
            );
        }
    }

    #[test]
    fn row_nested_json_pipes_quotes_and_newlines() {
        let rows = vec![serde_json::from_value(json!({"ratio":0.9123,"host":"web\"1"})).unwrap()];
        let tpl = r#"{
            "text": "a|b \"quoted\"",
            "nested": { "link": "<https://example.com|View>",
                "host": "{host}", "ratio": "{ratio|humanizePercentage}",
                "fallback": "{missing|humanSize}" }
        }"#;
        assert_eq!(
            process_row_template(
                "default",
                tpl,
                &Alert::default(),
                RowTemplateType::Json,
                &rows
            ),
            vec![json!({
                "text":"a|b \"quoted\"", "nested":{"link":"<https://example.com|View>","host":"web\"1","ratio":"91.23%","fallback":"{missing|humanSize}"}
            })]
        );
    }
}

#[cfg(test)]
mod rule_notification_tests {
    use config::utils::json::json;

    use super::*;

    #[tokio::test]
    async fn rule_notifications_preserve_strings_and_render_empty_thresholds() {
        let mut alert = Alert::default();
        alert.query_condition.promql_rule_mode = true;
        alert.query_condition.query_type = QueryType::PromQL;
        alert.query_condition.promql_multi_alert = true;
        alert.query_condition.promql = Some("rate(foo[5m]) > 4".into());
        alert.stream_type = StreamType::Metrics;
        alert.stream_name = "foo".into();
        for value in ["NaN", "+Inf", "-Inf", "0.125"] {
            let rows = vec![Map::from_iter([("value".into(), json!(value))])];
            let options = || ProcessTemplateOptions {
                rows_end_time: 0,
                start_time: None,
                evaluation_timestamp: 0,
                is_email: false,
                level: Some(config::meta::alerts::level::AlertLevel::Critical),
                actual_value: Some(0.0),
                episode_id: None,
                resolved: false,
            };
            let context =
                build_notification_context("org", &alert, &rows, &[], options(), None).await;
            let url = if let Some((_, suffix)) = context.alert_url.split_once("/web/short/") {
                let id = suffix.split('?').next().unwrap();
                short_url::retrieve(&alert.org_id, id).await.unwrap()
            } else {
                context.alert_url
            };
            assert!(url.contains("/web/metrics?"));
            let query = url
                .split_once("&query=")
                .unwrap()
                .1
                .split('&')
                .next()
                .unwrap();
            assert_eq!(
                base64::decode_url(&query.replace("%2B", "+")).unwrap(),
                "rate(foo[5m]) > 4"
            );
            let result = process_dest_template("org", r#"{"value":"{value}","observed":"{alert_agg_value}","threshold":"{alert_threshold}"}"#,
                &alert, &rows, &[], options(), &hashbrown::HashMap::new(), None).await;
            let parsed: Value = serde_json::from_str(&result).unwrap();
            assert_eq!(parsed["value"], value);
            assert_eq!(parsed["observed"], value);
            assert_eq!(parsed["threshold"], "");
        }
    }
    #[tokio::test]
    async fn rule_opt_out_missing_condition_names_the_missing_field() {
        let mut alert = Alert::default();
        alert.name = "ordinary-promql".into();
        alert.query_condition.query_type = QueryType::PromQL;
        alert.query_condition.promql = Some("foo > 4".into());
        let error = prepare_alert("org", "foo", "ordinary-promql", &mut alert, true, false)
            .await
            .unwrap_err();
        assert!(matches!(error, AlertError::PromqlMissingCondition));
    }

    async fn notification_url_for_traces_alert(query_type: QueryType, sql: Option<&str>) -> String {
        let mut alert = Alert::default();
        alert.org_id = "org".into();
        alert.stream_type = StreamType::Traces;
        alert.stream_name = "default".into();
        alert.query_condition.query_type = query_type;
        alert.query_condition.sql = sql.map(Into::into);
        let options = ProcessTemplateOptions {
            rows_end_time: 0,
            start_time: None,
            evaluation_timestamp: 0,
            is_email: false,
            level: None,
            actual_value: None,
            episode_id: None,
            resolved: false,
        };
        let context = build_notification_context("org", &alert, &[], &[], options, None).await;
        if let Some((_, suffix)) = context.alert_url.split_once("/web/short/") {
            let id = suffix.split('?').next().unwrap();
            short_url::retrieve(&alert.org_id, id).await.unwrap()
        } else {
            context.alert_url
        }
    }

    fn assert_plain_traces_url(url: &str) {
        assert!(url.contains("/web/traces?stream=default&"));
        assert!(url.contains("&from=") && url.contains("&to="));
        assert!(url.contains("&org_identifier=org&"));
        assert!(url.ends_with("&tab=spans"));
        assert!(!url.contains("/web/logs"));
        assert!(!url.contains("sql_mode"));
        assert!(!url.contains("query="));
    }

    #[tokio::test]
    async fn recovered_alert_context_carries_the_resolved_event() {
        use config::meta::alerts::notification_kind::NotificationEvent;

        let mut alert = Alert::default();
        alert.org_id = "org".into();
        alert.stream_name = "default".into();
        for (resolved, want) in [
            (false, NotificationEvent::Firing),
            (true, NotificationEvent::Resolved),
        ] {
            let options = ProcessTemplateOptions {
                rows_end_time: 0,
                start_time: None,
                evaluation_timestamp: 0,
                is_email: false,
                level: None,
                actual_value: None,
                episode_id: None,
                resolved,
            };
            let ctx = build_notification_context("org", &alert, &[], &[], options, None).await;
            assert_eq!(ctx.event, want);
        }
    }

    fn link_options() -> ProcessTemplateOptions {
        ProcessTemplateOptions {
            rows_end_time: 0,
            start_time: None,
            evaluation_timestamp: 0,
            is_email: false,
            level: None,
            actual_value: None,
            episode_id: None,
            resolved: false,
        }
    }

    #[test]
    fn the_data_label_names_the_page_the_data_link_opens() {
        let label = |query_type, stream_type| {
            let mut alert = Alert::default();
            alert.query_condition.query_type = query_type;
            alert.stream_type = stream_type;
            data_link_label(&alert)
        };
        assert_eq!(label(QueryType::SQL, StreamType::Logs), "View logs");
        assert_eq!(label(QueryType::Custom, StreamType::Logs), "View logs");
        assert_eq!(label(QueryType::SQL, StreamType::Metrics), "View metrics");
        assert_eq!(
            label(QueryType::PromQL, StreamType::Metrics),
            "View metrics"
        );
        assert_eq!(label(QueryType::SQL, StreamType::Traces), "View traces");
        assert_eq!(label(QueryType::Slo, StreamType::Logs), "Open SLO");
    }

    #[tokio::test]
    async fn an_alert_gets_the_object_link_and_a_composite_opens_itself() {
        use svix_ksuid::KsuidLike as _;
        let id = svix_ksuid::Ksuid::new(None, None);
        let mut alert = Alert::default();
        alert.id = Some(id);
        alert.org_id = "org".into();
        alert.stream_name = "default".into();
        alert.query_condition.sql = Some("SELECT * FROM \"default\"".into());
        let cfg = get_config();
        let want = crate::alerts::notifications::context::alert_detail_url(
            &cfg.common.web_url,
            &cfg.common.base_uri,
            "org",
            &id.to_string(),
        );
        let ctx = build_notification_context("org", &alert, &[], &[], link_options(), None).await;
        assert_eq!(ctx.alert_url_label, "View logs");
        assert_eq!(ctx.alert_detail_url, want);
        assert_eq!(ctx.alert_detail_label.is_empty(), want.is_empty());

        let mut composite = Alert::default();
        composite.id = Some(id);
        composite.org_id = "org".into();
        let ctx =
            build_notification_context("org", &composite, &[], &[], link_options(), None).await;
        assert_eq!(ctx.alert_url, want, "no empty log search");
        assert_eq!(ctx.alert_url_label, "Open alert");
        assert!(ctx.alert_detail_url.is_empty());
    }

    #[tokio::test]
    async fn traces_alert_url_without_where_opens_the_traces_page() {
        let url = notification_url_for_traces_alert(
            QueryType::SQL,
            Some("SELECT span_id FROM \"default\""),
        )
        .await;
        assert_plain_traces_url(&url);
    }

    #[tokio::test]
    async fn traces_alert_url_keeps_the_where_filter() {
        let url = notification_url_for_traces_alert(
            QueryType::SQL,
            Some("SELECT count(*) AS cnt FROM \"default\" WHERE service_name = 'api' AND duration > 100"),
        )
        .await;
        assert!(url.contains("/web/traces?stream=default&"));
        assert!(url.contains("&org_identifier=org&"));
        assert!(url.contains("&tab=spans"));
        assert!(!url.contains("sql_mode"));
        let query = url
            .split_once("&query=")
            .unwrap()
            .1
            .split('&')
            .next()
            .unwrap();
        assert_eq!(
            base64::decode_url(query).unwrap(),
            "service_name = 'api' AND duration > 100"
        );
    }

    #[tokio::test]
    async fn traces_alert_url_skips_unparsable_or_non_sql_queries() {
        assert_plain_traces_url(
            &notification_url_for_traces_alert(QueryType::SQL, Some("not sql WHERE")).await,
        );
        assert_plain_traces_url(&notification_url_for_traces_alert(QueryType::SQL, None).await);
        assert_plain_traces_url(
            &notification_url_for_traces_alert(
                QueryType::Custom,
                Some("SELECT * FROM \"default\" WHERE service_name = 'api'"),
            )
            .await,
        );
    }
}

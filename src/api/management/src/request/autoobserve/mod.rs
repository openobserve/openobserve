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

//! AutoObserve engine routes: coverage, suggestions, and the marks the alert gate reads.

pub mod decisions;
pub mod fix_ports;
pub mod incidents;
pub mod paging;
pub mod review;
pub mod slack_feed;
pub mod viewer;

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    future::Future,
    str::FromStr,
};

use async_trait::async_trait;
use axum::{
    body::{Body, Bytes},
    extract::{Path, Query, RawQuery, rejection::QueryRejection},
    response::Response,
};
use config::{
    meta::{
        autoobserve::marks::ENTITY_TYPE_ALERT,
        folder::{DEFAULT_FOLDER, FolderType},
        stream::StreamType,
    },
    utils::time::now_micros,
};
use futures::{StreamExt, stream};
use infra::db::get_orm_client_ro;
use o2_enterprise::enterprise::autoobserve::{
    alert_findings::{AlertFindingsRead, DigestRun, RUN_LOOKBACK_US},
    api::{
        self, ApiError, CoverageView, DEFAULT_LIMIT, Deps, MarkFilter, MarkPut, MarkTarget, Page,
        STORAGE_FAILED, SuggestionFilter,
    },
    contract::EntityRef,
    coverage_scope::CoverageReader,
    marks::MarkSource,
    names::{dims, kinds},
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{
    alerts::alert,
    auth::try_check_permissions,
    authz::{
        StreamAccessChecker,
        list::{
            self, AuthzLatch, ListMode, SITE_AUTOOBSERVE_STREAMS, Scope, StreamSet,
            authz_unavailable_response,
        },
        unavailable::{
            AuthzUnavailable, SITE_PERMISSION_CHECK, list_unavailable, unavailable,
            unavailable_response,
        },
    },
    background_access::rbac_enforced,
};
use serde::{Deserialize, Serialize};
use svix_ksuid::Ksuid;
use utoipa::{IntoParams, ToSchema};

use crate::{
    common::meta::http::HttpResponse as MetaHttpResponse,
    request::{
        alert_calibration::digests::{latest_alert_findings, offer_reader_changes},
        alert_grants::{
            AlertAuthority, AlertGrants, LiveAuthority, VisibilityError, try_org_wide_allows,
        },
    },
    service::auth::UserEmail,
};

/// Only whether a DELETE carries a body matters, so reading stops here.
const MAX_DELETE_BODY: usize = 64 * 1024;
const PERMISSION_CHECK_CONCURRENCY: usize = 16;
const DISABLED_MESSAGE: &str = "AutoObserve is disabled (O2_AUTOOBSERVE_ENABLED=false)";

#[derive(ToSchema)]
pub struct AutoObserveUnavailableBody {
    #[schema(example = 503)]
    pub code: u16,
    #[schema(example = "Permission service unavailable, try again")]
    pub message: String,
    #[schema(example = "authz_unavailable")]
    pub error_code: Option<String>,
}

#[derive(Debug, Default, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct CoverageQuery {
    /// `strict` (default) or `weak`: the same rows, with weak cells read as covered by the client.
    pub view: Option<String>,
    /// Keeps only the service with this name or id.
    pub service: Option<String>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct HistoryQuery {
    /// Start of the first day, in microseconds.
    pub from: i64,
    /// Start of the last day, in microseconds; at most 90 days after `from`.
    pub to: i64,
}

#[derive(Debug, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct VolumeQuery {
    /// Comma-separated `stream_type/stream_name` ids, 1 to 50, e.g. `logs/default`.
    pub ids: String,
    /// Range start, in microseconds.
    pub from: i64,
    /// Range end, in microseconds; at most 7 days after `from`.
    pub to: i64,
}

#[derive(Debug, Default, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct SuggestionsQuery {
    pub entity_type: Option<String>,
    pub kind: Option<String>,
    /// `proposed`, `accepted`, `rejected` or `withdrawn`; all statuses when absent.
    pub status: Option<String>,
    /// A key-dim value of the subject, or `dim=value`.
    pub subject: Option<String>,
    /// `score` (the default) or `priority`: the panel's order of kinds, then score.
    pub sort: Option<String>,
    /// 1 to 500; 100 when absent.
    pub limit: Option<usize>,
    pub offset: Option<usize>,
}

#[derive(Debug, Default, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct MarksQuery {
    pub mark: Option<String>,
    pub entity_type: Option<String>,
    pub entity_id: Option<String>,
    /// 1 to 500; 100 when absent.
    pub limit: Option<usize>,
    pub offset: Option<usize>,
}

/// Unknown parameters are refused, so a misspelt `group_key` cannot unmark the ungrouped series.
#[derive(Debug, Default, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
#[serde(deny_unknown_fields)]
pub struct DeleteMarkQuery {
    /// The alert group's key; absent or empty names the ungrouped series.
    pub group_key: Option<String>,
}

/// An absent or null `group_key` names the ungrouped series; the engine has no all-groups scope.
#[derive(Debug, Default, PartialEq, Eq, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MarkBody {
    /// The alert group's key; empty for the ungrouped series.
    pub group_key: Option<String>,
    /// A note kept with the mark.
    pub reason: Option<String>,
}

impl MarkBody {
    /// Unknown fields are refused, so a misspelt `group_key` cannot mark the ungrouped series.
    fn parse(body: &[u8]) -> Result<Self, String> {
        if body.iter().all(u8::is_ascii_whitespace) {
            return Ok(Self::default());
        }
        serde_json::from_slice(body).map_err(|e| format!("invalid mark body: {e}"))
    }

    fn group_key(&self) -> &str {
        self.group_key.as_deref().unwrap_or_default()
    }
}

#[derive(Clone, Copy, Debug)]
struct Subject<'a> {
    resource: &'static str,
    alert_id: Option<&'a str>,
}

impl<'a> Subject<'a> {
    fn of(subject: &'a EntityRef) -> Self {
        // A stream subject quotes its log lines, so it needs org-wide logs read.
        let resource = match subject.kind.as_str() {
            kinds::SYNTHETIC => "synthetics",
            kinds::STREAM => "logs",
            _ => "alerts",
        };
        let alert_id = (subject.kind == ENTITY_TYPE_ALERT)
            .then(|| subject.key_dims.get(dims::ENTITY_ID).map(String::as_str))
            .flatten();
        Self { resource, alert_id }
    }
}

/// The coverage caller's rights as RBAC grants them; with RBAC off every check passes.
struct LiveReader<'a> {
    org_id: &'a str,
    user_id: &'a str,
    latch: &'a AuthzLatch,
}

impl LiveReader<'_> {
    /// An outage is latched, so the read answers 503 instead of a narrower view.
    async fn org_wide(&self, resource: &str) -> bool {
        match try_org_wide_allows(self.org_id, self.user_id, resource, "GET").await {
            Ok(allowed) => allowed,
            Err(err) => {
                self.latch.record(unavailable(SITE_PERMISSION_CHECK, err));
                false
            }
        }
    }
}

#[async_trait]
impl CoverageReader for LiveReader<'_> {
    async fn all_streams(&self, types: Vec<String>) -> bool {
        if !rbac_enforced().await {
            return true;
        }
        for t in &types {
            if !self.org_wide(t).await {
                return false;
            }
        }
        true
    }

    async fn streams(&self, ids: Vec<(String, String)>) -> Vec<bool> {
        let checker = openobserve_core::authz::active_checker();
        readable_streams(checker.as_ref(), self.org_id, self.user_id, ids, self.latch).await
    }

    async fn monitors(&self, subjects: Vec<EntityRef>) -> Vec<bool> {
        readable_subjects(self.org_id, self.user_id, subjects, self.latch).await
    }

    async fn all_monitors(&self) -> bool {
        if !rbac_enforced().await {
            return true;
        }
        for resource in ["alerts", "synthetics"] {
            if !self.org_wide(resource).await {
                return false;
            }
        }
        true
    }
}

/// A latched failure determines the 503 response, so later Checks can be skipped.
struct LatchedReader<'a, R> {
    inner: R,
    latch: &'a AuthzLatch,
}

#[async_trait]
impl<R: CoverageReader> CoverageReader for LatchedReader<'_, R> {
    async fn all_streams(&self, types: Vec<String>) -> bool {
        if self.latch.failure().is_some() {
            return false;
        }
        self.inner.all_streams(types).await
    }

    async fn streams(&self, ids: Vec<(String, String)>) -> Vec<bool> {
        if self.latch.failure().is_some() {
            return vec![false; ids.len()];
        }
        self.inner.streams(ids).await
    }

    async fn monitors(&self, subjects: Vec<EntityRef>) -> Vec<bool> {
        if self.latch.failure().is_some() {
            return vec![false; subjects.len()];
        }
        self.inner.monitors(subjects).await
    }

    async fn all_monitors(&self) -> bool {
        if self.latch.failure().is_some() {
            return false;
        }
        self.inner.all_monitors().await
    }
}

/// The calibration digest, searched only through calibration's protected reader (P5b-D-read).
struct LiveDigest;

#[async_trait]
impl AlertFindingsRead for LiveDigest {
    async fn latest(&self, org: &str, now: i64) -> Result<Option<DigestRun>, ApiError> {
        latest_alert_findings(org, None, now.saturating_sub(RUN_LOOKBACK_US), now)
            .await
            .map_err(|e| match e {
                VisibilityError::Unavailable(err) => {
                    ApiError::AuthzUnavailable(viewer::to_decision(err))
                }
                VisibilityError::Infra(e) => {
                    log::error!(
                        "[AUTOOBSERVE] org {org}: reading calibration findings failed: {e}"
                    );
                    ApiError::Storage(STORAGE_FAILED.into())
                }
            })
    }
}

/// [`LiveDigest`] with each no-destination finding's change as this reader may apply it.
struct ReaderDigest<'a>(&'a str);

#[async_trait]
impl AlertFindingsRead for ReaderDigest<'_> {
    async fn latest(&self, org: &str, now: i64) -> Result<Option<DigestRun>, ApiError> {
        let mut run = LiveDigest.latest(org, now).await?;
        if let Some(run) = run.as_mut() {
            offer_reader_changes(org, self.0, &mut run.records)
                .await
                .map_err(|err| ApiError::AuthzUnavailable(viewer::to_decision(err)))?;
        }
        Ok(run)
    }
}

/// Whether the caller may create an alert in each alert folder, keyed by folder id.
#[derive(Debug, PartialEq, Eq, Serialize, ToSchema)]
pub struct WritableFolders {
    pub folders: BTreeMap<String, bool>,
}

/// The check alert creation makes on its folder; tests answer it from a table.
trait FolderWrites {
    async fn enforced(&self) -> bool;
    async fn every_folder(&self) -> Result<bool, AuthzUnavailable>;
    async fn readable(&self, ids: &BTreeSet<String>) -> anyhow::Result<BTreeSet<String>>;
    async fn folder(&self, folder_id: &str) -> Result<bool, AuthzUnavailable>;
}

struct LiveFolderWrites<'a> {
    org_id: &'a str,
    user_id: &'a str,
}

impl FolderWrites for LiveFolderWrites<'_> {
    async fn enforced(&self) -> bool {
        rbac_enforced().await
    }

    async fn every_folder(&self) -> Result<bool, AuthzUnavailable> {
        try_org_wide_allows(self.org_id, self.user_id, "alert_folders", "POST").await
    }

    async fn readable(&self, ids: &BTreeSet<String>) -> anyhow::Result<BTreeSet<String>> {
        let objects =
            db::authz::list_permitted_objects(self.org_id, self.user_id, "GET", "afolder").await?;
        Ok(ids
            .iter()
            .filter(|id| {
                openobserve_core::auth::is_ofga_object_visible(
                    self.org_id,
                    "afolder",
                    id,
                    objects.as_deref(),
                )
            })
            .cloned()
            .collect())
    }

    // The `POST /v2/{org}/alerts` route row: the folder itself, with self-parent.
    async fn folder(&self, folder_id: &str) -> Result<bool, AuthzUnavailable> {
        try_check_permissions(
            folder_id,
            self.org_id,
            self.user_id,
            "alert_folders",
            "POST",
            None,
            false,
            false,
            true,
        )
        .await
    }
}

#[utoipa::path(
    get,
    path = "/v2/{org_id}/autoobserve/entity_types",
    context_path = "/api",
    tag = "AutoObserve",
    operation_id = "AutoObserveEntityTypes",
    summary = "List the engine's entity types",
    description = "The registered plugins with their capabilities and decision kinds, the analyzers with the suggestion kinds each raises, and the known marks.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "AutoObserve is disabled for this deployment", content_type = "application/json", body = Object),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = Object),
        (status = 503, description = "The engine is not running on this node", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoObserve", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "List the AutoObserve entity types, analyzers and marks", "category": "autoobserve"}))
    )
)]
pub async fn entity_types(Path(_org_id): Path<String>) -> Response {
    if let Some(disabled) = deployment_disabled() {
        return disabled;
    }
    respond(Deps::live().and_then(|deps| api::entity_types(&deps)))
}

#[utoipa::path(
    get,
    path = "/v2/{org_id}/autoobserve/coverage",
    context_path = "/api",
    tag = "AutoObserve",
    operation_id = "AutoObserveCoverage",
    summary = "Get the coverage matrix",
    description = "This region's newest coverage matrix: one row per watched service with the evidence for each signal class. `pass_at`, `refreshed_at` and `quality` are null, and `rows` is empty, when the engine has written no pass in the last day. `learning` is present unless the learning state could not be read, in which case it and every `learning_until` are left out: how many of the org's streams the stream watches still learn and how many have the `history_days_needed` days they need, with `next_ready_at` (microseconds) the soonest a learning stream is ready, null when none learns. Each listed stream's `learning_until` is when its history will be enough, null once it is or when no stream watch applies. Streams and monitors the caller may not read are left out, with each cell judged again from the monitors left, and a service with no readable stream is left out.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name"), CoverageQuery),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 400, description = "Unknown view", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "AutoObserve is disabled for this deployment", content_type = "application/json", body = Object),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = Object),
        (status = 503, description = "The engine or permission service is unavailable", body = inline(AutoObserveUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds for authorization failures"), ("X-O2-Authz" = String, description = "unavailable for authorization failures"))),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoObserve", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get the AutoObserve monitoring coverage matrix", "category": "autoobserve"}))
    )
)]
pub async fn coverage(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
    query: Result<Query<CoverageQuery>, QueryRejection>,
) -> Response {
    if let Some(disabled) = deployment_disabled() {
        return disabled;
    }
    let query = match parse_query(query) {
        Ok(query) => query,
        Err(refused) => return refused,
    };
    let view = match CoverageView::parse(query.view.as_deref()) {
        Ok(view) => view,
        Err(e) => return failed(&e),
    };
    let latch = AuthzLatch::default();
    read_with_latch(&latch, &org_id, &user.user_id, |reader| {
        let org_id = &org_id;
        serve(move |deps| async move {
            let service = query.service.as_deref().filter(|s| !s.is_empty());
            api::coverage_for(&deps, org_id, view, service, now_micros(), &reader).await
        })
    })
    .await
}

#[utoipa::path(
    get,
    path = "/v2/{org_id}/autoobserve/coverage/history",
    context_path = "/api",
    tag = "AutoObserve",
    operation_id = "AutoObserveCoverageHistory",
    summary = "Get daily coverage snapshots",
    description = "The daily coverage snapshot of each day whose start lies in [from, to]. Services with no stream the caller may read are left out, and each cell is judged again from the monitors the caller may read. A day stored before per-monitor states were kept cannot be judged again: unless the caller reads every stream and monitor, its rows are left out with the day's `unknown` set to true, or kept with the classes that name a monitor listed in the row's `unknown` instead of `cells`.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name"), HistoryQuery),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 400, description = "A missing bound, from after to, or a span over 90 days", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "AutoObserve is disabled for this deployment", content_type = "application/json", body = Object),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = Object),
        (status = 503, description = "The engine or permission service is unavailable", body = inline(AutoObserveUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds for authorization failures"), ("X-O2-Authz" = String, description = "unavailable for authorization failures"))),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoObserve", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get daily AutoObserve coverage snapshots", "category": "autoobserve"}))
    )
)]
pub async fn coverage_history(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
    query: Result<Query<HistoryQuery>, QueryRejection>,
) -> Response {
    if let Some(disabled) = deployment_disabled() {
        return disabled;
    }
    let query = match parse_query(query) {
        Ok(query) => query,
        Err(refused) => return refused,
    };
    let latch = AuthzLatch::default();
    read_with_latch(&latch, &org_id, &user.user_id, |reader| {
        let org_id = &org_id;
        serve(move |deps| async move {
            api::coverage_history_for(&deps, org_id, query.from, query.to, &reader).await
        })
    })
    .await
}

#[utoipa::path(
    get,
    path = "/v2/{org_id}/autoobserve/folders/writable",
    context_path = "/api",
    tag = "AutoObserve",
    operation_id = "AutoObserveWritableFolders",
    summary = "List the alert folders the caller may create alerts in",
    description = "Each alert folder the caller may list or create alerts in, and the default folder, with whether the caller may create an alert in it. The answer is the permission check alert creation makes, so a folder that reads false refuses the create.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = WritableFolders),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "AutoObserve is disabled for this deployment", content_type = "application/json", body = Object),
        (status = 500, description = "The alert folders could not be read", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoObserve", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn writable_folders(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    if let Some(disabled) = deployment_disabled() {
        return disabled;
    }
    let candidates = match infra::table::folders::list_folders(&org_id, FolderType::Alerts).await {
        Ok(candidates) => candidates,
        Err(e) => {
            log::error!("[AUTOOBSERVE] org {org_id}: listing alert folders failed: {e}");
            return MetaHttpResponse::internal_error("the alert folders could not be read");
        }
    };
    let auth = LiveFolderWrites {
        org_id: &org_id,
        user_id: &user.user_id,
    };
    let ids = candidates.into_iter().map(|f| f.folder_id).collect();
    match folder_writes(&auth, ids).await {
        Ok(folders) => MetaHttpResponse::json(WritableFolders { folders }),
        Err(e) => {
            if let Some(outage) = list_unavailable(&e) {
                return unavailable_response(SITE_PERMISSION_CHECK, outage);
            }
            log::error!("[AUTOOBSERVE] org {org_id}: reading folder grants failed: {e}");
            MetaHttpResponse::internal_error("the alert folder permissions could not be read")
        }
    }
}

#[utoipa::path(
    get,
    path = "/v2/{org_id}/autoobserve/streams/volume",
    context_path = "/api",
    tag = "AutoObserve",
    operation_id = "AutoObserveStreamVolume",
    summary = "Get stream volume series",
    description = "Each named stream's ingested records over [from, to) as the stream watch judged them, rebuilt from its stored daily presence and today's usage. Per stream: `status` (`volume`, `presence_only`, `warmup`, `irregular` for a trained stream too irregular to judge, or `no_data`), `width_secs`, `rows_per_day`, `exact` (false when a stored day was missing or a finding's stamped baseline differs), `days` (each UTC day with the `trained_day` that judged it and its `resolution` in seconds), `buckets` (`t`, `actual`, `expected`, `lower`, `upper`, `expected_present`, `class`: one of `low`, `high`, `normal`, `spread`, `quiet`, `missing`, `busy_missing`; null where unjudged), `forecast` for buckets after now, and `markers` for the stream's silence, drop and rise findings. Streams the caller may not read are listed in `denied` instead.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name"), VolumeQuery),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 400, description = "A malformed or unknown id, more than 50 ids, from not before to, or a span over 7 days", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "AutoObserve is disabled for this deployment", content_type = "application/json", body = Object),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = Object),
        (status = 503, description = "The engine or permission service is unavailable", body = inline(AutoObserveUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds for authorization failures"), ("X-O2-Authz" = String, description = "unavailable for authorization failures"))),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoObserve", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get AutoObserve stream volume series with their usual level", "category": "autoobserve"}))
    )
)]
pub async fn stream_volume(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
    query: Result<Query<VolumeQuery>, QueryRejection>,
) -> Response {
    if let Some(disabled) = deployment_disabled() {
        return disabled;
    }
    let query = match parse_query(query) {
        Ok(query) => query,
        Err(refused) => return refused,
    };
    if let Err(e) = api::check_series_request(&query.ids, query.from, query.to) {
        return failed(&e);
    }
    let latch = AuthzLatch::default();
    read_with_latch(&latch, &org_id, &user.user_id, |reader| {
        let org_id = &org_id;
        serve(move |deps| async move {
            let readable = |ids| reader.streams(ids);
            api::stream_volume_series(
                &deps,
                org_id,
                (&query.ids, query.from, query.to),
                now_micros(),
                readable,
            )
            .await
        })
    })
    .await
}

#[utoipa::path(
    get,
    path = "/v2/{org_id}/autoobserve/suggestions",
    context_path = "/api",
    tag = "AutoObserve",
    operation_id = "AutoObserveSuggestions",
    summary = "List suggestions",
    description = "Each suggestion's newest state from the last 7 days, highest score first, with a stored accept or reject applied. `total` counts the matches before paging; a decision made since the last engine pass can drop an item from a status-filtered page. `last_seen_at` is when the suggestion last changed or was confirmed (at most 24 h old while current). Where alert calibration owns alert findings, an alert's broken-definition finding is listed once as `alert_not_working` from the newest calibration run, and dismissed findings are left out. Where the deployment lists them, a source that stopped sending while its stream kept flowing is listed as `source_silence`, one per outage, until a day after every source of the outage sends again. Where issue context is on, an item that is an issue also carries `context`: what changed just before it and what it affects, limited to what the caller may read.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name"), SuggestionsQuery),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 400, description = "An unknown entity type or status, a malformed kind, or a limit outside 1 to 500", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "AutoObserve is disabled for this deployment", content_type = "application/json", body = Object),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = Object),
        (status = 503, description = "The engine is not running on this node", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoObserve", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "List AutoObserve suggestions", "category": "autoobserve"}))
    )
)]
pub async fn suggestions(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
    query: Result<Query<SuggestionsQuery>, QueryRejection>,
) -> Response {
    if let Some(disabled) = deployment_disabled() {
        return disabled;
    }
    let query = match parse_query(query) {
        Ok(query) => query,
        Err(refused) => return refused,
    };
    let page = page(query.limit, query.offset);
    let filter = SuggestionFilter {
        entity_type: query.entity_type,
        kind: query.kind,
        status: query.status,
        subject: query.subject,
        sort: query.sort,
    };
    let latch = AuthzLatch::default();
    let subjects_latch = &latch;
    let response = serve(|deps| async move {
        let readable =
            |subjects| readable_subjects(&org_id, &user.user_id, subjects, subjects_latch);
        let viewer = viewer::WebViewer {
            user_id: user.user_id.clone(),
        };
        api::suggestions(
            &deps,
            &org_id,
            &filter,
            page,
            now_micros(),
            readable,
            &ReaderDigest(&user.user_id),
            &viewer,
        )
        .await
    })
    .await;
    with_authz_failure(&latch, response)
}

#[utoipa::path(
    get,
    path = "/v2/{org_id}/autoobserve/marks",
    context_path = "/api",
    tag = "AutoObserve",
    operation_id = "AutoObserveListMarks",
    summary = "List marks",
    description = "Marks on entities the caller can read, in key order, narrowed by mark, entity type and entity id. `total` counts the matches before paging.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name"), MarksQuery),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 400, description = "An unknown mark or entity type, a malformed entity id, or a limit outside 1 to 500", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "AutoObserve is disabled for this deployment", content_type = "application/json", body = Object),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = Object),
        (status = 503, description = "The engine is not running on this node", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoObserve", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "List AutoObserve marks such as protected alerts", "category": "autoobserve"}))
    )
)]
pub async fn list_marks(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
    query: Result<Query<MarksQuery>, QueryRejection>,
) -> Response {
    if let Some(disabled) = deployment_disabled() {
        return disabled;
    }
    let query = match parse_query(query) {
        Ok(query) => query,
        Err(refused) => return refused,
    };
    let page = page(query.limit, query.offset);
    let filter = MarkFilter {
        mark: query.mark,
        entity_type: query.entity_type,
        entity_id: query.entity_id,
    };
    let latch = AuthzLatch::default();
    let subjects_latch = &latch;
    let response = serve(|deps| async move {
        let readable =
            |subjects| readable_subjects(&org_id, &user.user_id, subjects, subjects_latch);
        api::list_marks(&deps, &org_id, &filter, page, readable).await
    })
    .await;
    with_authz_failure(&latch, response)
}

#[utoipa::path(
    put,
    path = "/v2/{org_id}/autoobserve/marks/{mark}/{entity_type}/{entity_id}",
    context_path = "/api",
    tag = "AutoObserve",
    operation_id = "AutoObservePutMark",
    summary = "Set a mark",
    description = "Marks one series of an entity, for example protects an alert group. A missing or null `group_key` marks the ungrouped series (`\"\"`), never every group. A put equal to the stored mark writes nothing and answers `unchanged`.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("mark" = String, Path, description = "The mark, e.g. protected"),
        ("entity_type" = String, Path, description = "The entity type, e.g. alert"),
        ("entity_id" = String, Path, description = "The entity's id"),
    ),
    request_body(content = inline(MarkBody), description = "Optional; an empty body marks the ungrouped series", content_type = "application/json"),
    responses(
        (status = 200, description = "`change` is created, updated or unchanged", content_type = "application/json", body = Object),
        (status = 400, description = "An unknown mark or entity type, a malformed id, an over-long field, or an invalid body", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "AutoObserve is disabled for this deployment", content_type = "application/json", body = Object),
        (status = 500, description = "The write failed, or the mark changed but its history row was not written", content_type = "application/json", body = Object),
        (status = 503, description = "The engine is not running on this node", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoObserve", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Protect an alert group from AutoObserve investigation skips", "category": "autoobserve"}))
    )
)]
pub async fn put_mark(
    Path((org_id, mark, entity_type, entity_id)): Path<(String, String, String, String)>,
    Headers(user): Headers<UserEmail>,
    RawQuery(query): RawQuery,
    body: Bytes,
) -> Response {
    if let Some(disabled) = deployment_disabled() {
        return disabled;
    }
    if let Err(refused) = refuse_query(query.as_deref()) {
        return refused;
    }
    let body = match MarkBody::parse(&body) {
        Ok(body) => body,
        Err(e) => return MetaHttpResponse::bad_request(e),
    };
    let answer = try_may_change_mark(&org_id, &user.user_id, &entity_type, &entity_id).await;
    if let Err(res) =
        openobserve_core::authz::unavailable::require_permission(answer, "Unauthorized Access")
    {
        return res;
    }
    let put = MarkPut {
        target: MarkTarget {
            mark,
            entity_type,
            entity_id,
            group_key: body.group_key().to_string(),
        },
        reason: body.reason,
        source: MarkSource::Manual,
        suggestion_id: None,
    };
    serve(|deps| async move {
        api::put_mark(&deps, &org_id, &put, &user.user_id, now_micros()).await
    })
    .await
}

#[utoipa::path(
    delete,
    path = "/v2/{org_id}/autoobserve/marks/{mark}/{entity_type}/{entity_id}",
    context_path = "/api",
    tag = "AutoObserve",
    operation_id = "AutoObserveDeleteMark",
    summary = "Remove a mark",
    description = "Removes the mark from one series of an entity. The `group_key` query parameter names the series; absent or empty names the ungrouped series (`\"\"`), never every group. The request has no body. Removing an absent mark writes nothing and answers `absent`.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("mark" = String, Path, description = "The mark, e.g. protected"),
        ("entity_type" = String, Path, description = "The entity type, e.g. alert"),
        ("entity_id" = String, Path, description = "The entity's id"),
        DeleteMarkQuery,
    ),
    responses(
        (status = 200, description = "`change` is deleted or absent", content_type = "application/json", body = Object),
        (status = 400, description = "An unknown mark or entity type, a malformed id or query, or a request body", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "AutoObserve is disabled for this deployment", content_type = "application/json", body = Object),
        (status = 500, description = "The delete failed, or the mark was removed but its history row was not written", content_type = "application/json", body = Object),
        (status = 503, description = "The engine is not running on this node", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoObserve", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Remove an AutoObserve mark from an alert group", "category": "autoobserve", "requires_confirmation": true}))
    )
)]
pub async fn delete_mark(
    Path((org_id, mark, entity_type, entity_id)): Path<(String, String, String, String)>,
    Headers(user): Headers<UserEmail>,
    query: Result<Query<DeleteMarkQuery>, QueryRejection>,
    body: Body,
) -> Response {
    if let Some(disabled) = deployment_disabled() {
        return disabled;
    }
    let query = match parse_query(query) {
        Ok(query) => query,
        Err(refused) => return refused,
    };
    if let Err(refused) = refuse_body(body).await {
        return refused;
    }
    let answer = try_may_change_mark(&org_id, &user.user_id, &entity_type, &entity_id).await;
    if let Err(res) =
        openobserve_core::authz::unavailable::require_permission(answer, "Unauthorized Access")
    {
        return res;
    }
    let target = MarkTarget {
        mark,
        entity_type,
        entity_id,
        group_key: query.group_key.unwrap_or_default(),
    };
    serve(|deps| async move {
        api::delete_mark(&deps, &org_id, &target, &user.user_id, now_micros()).await
    })
    .await
}

pub(crate) async fn readable_streams(
    checker: &dyn StreamAccessChecker,
    org_id: &str,
    user_id: &str,
    ids: Vec<(String, String)>,
    latch: &AuthzLatch,
) -> Vec<bool> {
    if latch.failure().is_some() {
        return vec![false; ids.len()];
    }
    let typed = known_stream_ids(ids);
    let wanted = typed.iter().flatten().cloned().collect();
    // A type the list path cannot answer keeps today's Checks.
    let answer = if checker.list_settings(user_id).mode == ListMode::Off
        || typed
            .iter()
            .flatten()
            .any(|(stream_type, _)| list::listable_stream_type(stream_type.as_str()).is_none())
    {
        list::legacy_readable_or_outage(checker, SITE_AUTOOBSERVE_STREAMS, user_id, org_id, wanted)
            .await
    } else {
        list::answer_in_mode(
            checker,
            SITE_AUTOOBSERVE_STREAMS,
            user_id,
            &wanted,
            &Scope::every(),
            |wanted| list::legacy_readable_streams(checker, user_id, org_id, wanted),
            |wanted| async move {
                let mut types: Vec<_> =
                    wanted.iter().map(|(stream_type, _)| *stream_type).collect();
                types.sort_unstable_by_key(|stream_type| stream_type.as_str());
                types.dedup();
                let query = list::autoobserve_streams_query(org_id, user_id, &types);
                list::stream_answers_for_query(checker, &query, &wanted).await
            },
        )
        .await
        .map(|(readable, _)| readable)
    };
    match answer {
        Ok(readable) => readable_mask_of(&typed, readable),
        Err(err) => {
            latch.record(err);
            vec![false; typed.len()]
        }
    }
}

fn page(limit: Option<usize>, offset: Option<usize>) -> Page {
    Page {
        limit: limit.unwrap_or(DEFAULT_LIMIT),
        offset: offset.unwrap_or(0),
    }
}

/// Every route is a 404 while the deployment switch is off, as alert calibration's are.
fn deployment_disabled() -> Option<Response> {
    (!engine_enabled()).then(|| MetaHttpResponse::not_found(DISABLED_MESSAGE))
}

fn engine_enabled() -> bool {
    #[cfg(test)]
    if let Some(on) = tests::ENGINE_ON.with(std::cell::Cell::get) {
        return on;
    }
    o2_enterprise::enterprise::autoobserve::is_enabled()
}

/// Deps fail with `Unavailable` where the engine never initialised, such as on a router node.
async fn serve<T, F, Fut>(call: F) -> Response
where
    T: Serialize,
    F: FnOnce(Deps) -> Fut,
    Fut: Future<Output = Result<T, ApiError>>,
{
    match Deps::live() {
        Ok(deps) => respond(call(deps).await),
        Err(e) => failed(&e),
    }
}

fn respond<T: Serialize>(result: Result<T, ApiError>) -> Response {
    match result {
        Ok(body) => MetaHttpResponse::json(body),
        Err(e) => failed(&e),
    }
}

fn failed(e: &ApiError) -> Response {
    // ENT already logged the outage; this adds the retry headers a 503 for it carries.
    if let ApiError::AuthzUnavailable(err) = e {
        return authz_unavailable_response(AuthzUnavailable::from(*err));
    }
    error_response(e.status(), e)
}

fn with_authz_failure(latch: &AuthzLatch, response: Response) -> Response {
    match latch.failure() {
        Some(err) => authz_unavailable_response(err),
        None => response,
    }
}

/// Keeping the reader and failure response together prevents handlers from dropping either.
async fn read_with_latch<'a, F, Fut>(
    latch: &'a AuthzLatch,
    org_id: &'a str,
    user_id: &'a str,
    read: F,
) -> Response
where
    F: FnOnce(LatchedReader<'a, LiveReader<'a>>) -> Fut,
    Fut: Future<Output = Response>,
{
    let inner = LiveReader {
        org_id,
        user_id,
        latch,
    };
    read_latched(latch, inner, read).await
}

async fn read_latched<'a, R, F, Fut>(latch: &'a AuthzLatch, inner: R, read: F) -> Response
where
    R: CoverageReader + 'a,
    F: FnOnce(LatchedReader<'a, R>) -> Fut,
    Fut: Future<Output = Response>,
{
    let reader = LatchedReader { inner, latch };
    let response = read(reader).await;
    with_authz_failure(latch, response)
}

fn error_response(status: u16, message: impl ToString) -> Response {
    match status {
        400 => MetaHttpResponse::bad_request(message),
        503 => MetaHttpResponse::service_unavailable(message),
        _ => MetaHttpResponse::internal_error(message),
    }
}

/// Axum's own query rejection is plain text; these routes document a JSON 400.
fn parse_query<T>(query: Result<Query<T>, QueryRejection>) -> Result<T, Response> {
    query
        .map(|Query(q)| q)
        .map_err(|e| MetaHttpResponse::bad_request(format!("invalid query: {}", e.body_text())))
}

/// A body naming `group_key` would otherwise be ignored and unmark the ungrouped series.
async fn refuse_body(body: Body) -> Result<(), Response> {
    let empty = axum::body::to_bytes(body, MAX_DELETE_BODY)
        .await
        .is_ok_and(|b| b.iter().all(u8::is_ascii_whitespace));
    if empty {
        return Ok(());
    }
    Err(MetaHttpResponse::bad_request(
        "DELETE takes group_key as a query parameter and no body",
    ))
}

/// A query naming `group_key` would otherwise be ignored and mark the ungrouped series.
fn refuse_query(query: Option<&str>) -> Result<(), Response> {
    if query.is_none_or(str::is_empty) {
        return Ok(());
    }
    Err(MetaHttpResponse::bad_request(
        "PUT takes group_key in the body and no query string",
    ))
}

/// The newest calibration run, its `finding_ids` scoped as this reader's page lists them.
async fn run_read_by(
    org_id: &str,
    user_id: &str,
    now: i64,
) -> Result<Option<DigestRun>, AuthzUnavailable> {
    let since = now.saturating_sub(RUN_LOOKBACK_US);
    match latest_alert_findings(org_id, Some(user_id), since, now).await {
        Ok(run) => Ok(run),
        Err(VisibilityError::Unavailable(err)) => Err(err),
        Err(VisibilityError::Infra(e)) => {
            log::error!("[AUTOOBSERVE] org {org_id}: reading calibration findings failed: {e}");
            Ok(None)
        }
    }
}

/// An alert subject a role cannot read org-wide is still readable through its folder or own grant.
/// An outage is latched and hides every subject, so the caller answers 503.
async fn readable_subjects(
    org_id: &str,
    user_id: &str,
    subjects: Vec<EntityRef>,
    latch: &AuthzLatch,
) -> Vec<bool> {
    if latch.failure().is_some() {
        return vec![false; subjects.len()];
    }
    if !rbac_enforced().await {
        return vec![true; subjects.len()];
    }
    let subjects: Vec<Subject<'_>> = subjects.iter().map(Subject::of).collect();
    match readable_mask(&LiveAuthority { org_id, user_id }, &subjects).await {
        Ok(mask) => mask,
        Err(err) => {
            latch.record(unavailable(SITE_PERMISSION_CHECK, err));
            vec![false; subjects.len()]
        }
    }
}

/// Each stream needs the read right a search of it needs, decided by `try_readable_org_streams`.
async fn raw_readable_streams(
    org_id: &str,
    user_id: &str,
    ids: Vec<(String, String)>,
) -> Result<Vec<bool>, AuthzUnavailable> {
    let typed = known_stream_ids(ids);
    let wanted = typed.iter().flatten().cloned().collect();
    let readable =
        openobserve_core::authz::try_readable_org_streams(user_id, org_id, wanted).await?;
    Ok(readable_mask_of(&typed, readable))
}

fn known_stream_ids(ids: Vec<(String, String)>) -> Vec<Option<(StreamType, String)>> {
    // An unknown type name is refused, never read as the default type `from` falls back to.
    ids.into_iter()
        .map(|(stream_type, name)| {
            let parsed = StreamType::from(stream_type.as_str());
            let known = parsed != StreamType::default() || stream_type.eq_ignore_ascii_case("logs");
            known.then_some((parsed, name))
        })
        .collect()
}

fn readable_mask_of(
    typed: &[Option<(StreamType, String)>],
    readable: Option<StreamSet>,
) -> Vec<bool> {
    match readable {
        None => vec![true; typed.len()],
        Some(readable) => typed
            .iter()
            .map(|stream| stream.as_ref().is_some_and(|s| readable.contains(s)))
            .collect(),
    }
}

/// One org-wide check per resource, then one grant listing and one folder read for the alerts left.
async fn readable_mask<A: AlertAuthority>(
    auth: &A,
    subjects: &[Subject<'_>],
) -> Result<Vec<bool>, AuthzUnavailable> {
    let mut org_wide: HashMap<&'static str, bool> = HashMap::new();
    for subject in subjects {
        if !org_wide.contains_key(subject.resource) {
            let allowed = auth.org_wide(subject.resource).await?;
            org_wide.insert(subject.resource, allowed);
        }
    }
    let wide = |s: &Subject<'_>| org_wide.get(s.resource).copied().unwrap_or(false);
    let pending: BTreeSet<&str> = subjects
        .iter()
        .filter(|s| !wide(s))
        .filter_map(|s| s.alert_id)
        .collect();
    let grants = if pending.is_empty() {
        AlertGrants::default()
    } else {
        auth.grants().await?
    };
    let folders = if grants.is_empty() {
        HashMap::new()
    } else {
        let ids = pending.iter().map(|id| id.to_string()).collect();
        auth.folders_of(ids).await
    };
    Ok(subjects
        .iter()
        .map(|s| {
            wide(s)
                || s.alert_id.is_some_and(|id| {
                    folders
                        .get(id)
                        .is_some_and(|folder| grants.allows(id, folder))
                })
        })
        .collect())
}

/// A create grant need not include a read grant; unreadable, unwritable folders stay hidden.
async fn folder_writes<W: FolderWrites>(
    auth: &W,
    mut ids: BTreeSet<String>,
) -> anyhow::Result<BTreeMap<String, bool>> {
    // A draft with no team lands in the default folder, which a folder-scoped role may not list.
    ids.insert(DEFAULT_FOLDER.to_string());
    if !auth.enforced().await || auth.every_folder().await? {
        return Ok(ids.into_iter().map(|id| (id, true)).collect());
    }
    let readable = auth.readable(&ids).await?;
    let answers: Vec<_> = stream::iter(ids)
        .map(|id| {
            let readable = id == DEFAULT_FOLDER || readable.contains(&id);
            async move {
                let allowed = auth.folder(&id).await?;
                Ok::<_, AuthzUnavailable>((readable || allowed).then_some((id, allowed)))
            }
        })
        .buffer_unordered(PERMISSION_CHECK_CONCURRENCY)
        .collect()
        .await;
    let mut folders = BTreeMap::new();
    for answer in answers {
        folders.extend(answer?);
    }
    Ok(folders)
}

/// A mark whose alert is gone has no per-alert grant left, so it needs a grant over every alert.
/// An OpenFGA outage is `Err`, never a deny.
async fn try_may_change_mark(
    org_id: &str,
    user_id: &str,
    entity_type: &str,
    entity_id: &str,
) -> Result<bool, AuthzUnavailable> {
    #[cfg(test)]
    if let Some(allowed) = tests::MAY_CHANGE.with(std::cell::Cell::get) {
        return Ok(allowed);
    }
    if !rbac_enforced().await {
        return Ok(true);
    }
    if entity_type == ENTITY_TYPE_ALERT
        && let Some(allowed) = try_alert_allows(org_id, user_id, entity_id, "PUT").await?
    {
        return Ok(allowed);
    }
    Ok(try_org_wide_allows(org_id, user_id, "alerts", "PUT").await?
        || try_org_wide_allows(org_id, user_id, "alert_folders", "PUT").await?)
}

/// Alerts PUT org-wide, or PUT on every alert folder: `alert:_all_{org}` has no folder parent,
/// so a role granting all folders reaches every alert only through the folder check.
async fn changes_every_mark<F, Fut>(allows: F) -> bool
where
    F: Fn(&'static str, &'static str) -> Fut,
    Fut: Future<Output = bool>,
{
    allows("alerts", "PUT").await || allows("alert_folders", "PUT").await
}

/// The per-alert check the alert handlers make; `None` when no alert has this id.
/// An OpenFGA outage is `Err`, never a deny.
async fn try_alert_allows(
    org_id: &str,
    user_id: &str,
    alert_id: &str,
    method: &str,
) -> Result<Option<bool>, AuthzUnavailable> {
    let Ok(ksuid) = Ksuid::from_str(alert_id) else {
        return Ok(None);
    };
    let Ok((folder, _)) = alert::get_by_id(get_orm_client_ro().await, org_id, ksuid).await else {
        return Ok(None);
    };
    try_check_permissions(
        alert_id,
        org_id,
        user_id,
        "alerts",
        method,
        Some(&folder.folder_id),
        false,
        true,
        false,
    )
    .await
    .map(Some)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::Ordering;

    use axum::{
        Router,
        body::Body,
        http::{Request, StatusCode, Uri},
        routing,
    };
    use openobserve_core::authz::{
        FakeStreamChecker, TypedStream, fake_checker, list::UnavailableReason, within_budget,
    };
    use tower::ServiceExt;

    use super::*;
    use crate::request::{
        alert_grants::tests::CountingAuthority,
        service_streams::tests::{SHADOW_TESTS, shadow_list_counts},
    };

    thread_local! {
        /// The deployment switch as this test's thread sees it; None reads the config.
        pub(super) static ENGINE_ON: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
        /// The RBAC answer for a mark change on this test's thread; None asks RBAC.
        pub(super) static MAY_CHANGE: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
    }

    struct HangingReader<'a> {
        latch: &'a AuthzLatch,
    }

    #[async_trait]
    impl CoverageReader for HangingReader<'_> {
        async fn all_streams(&self, _types: Vec<String>) -> bool {
            std::future::pending().await
        }

        async fn streams(&self, ids: Vec<(String, String)>) -> Vec<bool> {
            self.latch.record(UnavailableReason::Timeout.into());
            vec![false; ids.len()]
        }

        async fn monitors(&self, _subjects: Vec<EntityRef>) -> Vec<bool> {
            std::future::pending().await
        }

        async fn all_monitors(&self) -> bool {
            std::future::pending().await
        }
    }

    fn stream_ids(ids: &[(&str, &str)]) -> Vec<(String, String)> {
        ids.iter()
            .map(|(kind, name)| (kind.to_string(), name.to_string()))
            .collect()
    }

    fn grant_stream(fake: &FakeStreamChecker, user: &str, kind: StreamType, name: &str) {
        fake.grant_read(
            user,
            &TypedStream {
                org_id: "o".into(),
                stream_type: kind,
                name: name.into(),
            },
        );
    }

    async fn assert_authz_unavailable(response: Response) {
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(response.headers()["retry-after"], "3");
        assert_eq!(response.headers()["x-o2-authz"], "unavailable");
        assert_eq!(response.headers()["content-type"], "application/json");
        let body = axum::body::to_bytes(response.into_body(), MAX_DELETE_BODY)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
            serde_json::json!({
                "code": 503,
                "error_code": "authz_unavailable",
                "message": "Permission service unavailable, try again",
            })
        );
    }

    async fn checked_streams(
        fake: &FakeStreamChecker,
        user: &str,
        ids: &[(String, String)],
        latch: &AuthzLatch,
    ) -> Vec<bool> {
        readable_streams(fake, "o", user, ids.to_vec(), latch).await
    }

    fn app() -> Router {
        Router::new()
            .route("/v2/{org_id}/autoobserve/coverage", routing::get(coverage))
            .route(
                "/v2/{org_id}/autoobserve/coverage/history",
                routing::get(coverage_history),
            )
            .route(
                "/v2/{org_id}/autoobserve/folders/writable",
                routing::get(writable_folders),
            )
            .route(
                "/v2/{org_id}/autoobserve/suggestions",
                routing::get(suggestions),
            )
            .route(
                "/v2/{org_id}/autoobserve/streams/volume",
                routing::get(stream_volume),
            )
            .route("/v2/{org_id}/autoobserve/marks", routing::get(list_marks))
            .route(
                "/v2/{org_id}/autoobserve/marks/{mark}/{entity_type}/{entity_id}",
                routing::put(put_mark).delete(delete_mark),
            )
    }

    async fn send(method: &str, uri: &str, body: &str) -> Response {
        let request = Request::builder()
            .method(method)
            .uri(uri)
            .header("user_id", "root@example.com")
            .body(Body::from(body.to_string()))
            .unwrap();
        app().oneshot(request).await.unwrap()
    }

    async fn status(method: &str, uri: &str, body: &str) -> StatusCode {
        send(method, uri, body).await.status()
    }

    fn is_json(response: &Response) -> bool {
        response
            .headers()
            .get(axum::http::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.starts_with("application/json"))
    }

    fn query<T: serde::de::DeserializeOwned>(uri: &str) -> Result<T, String> {
        let uri: Uri = uri.parse().unwrap();
        Query::<T>::try_from_uri(&uri)
            .map(|Query(q)| q)
            .map_err(|e| e.to_string())
    }

    // o2-enterprise#3642: an org-wide grant costs one question; single grants check each stream.
    #[tokio::test]
    async fn readable_streams_asks_org_wide_once_and_refuses_unknown_types() {
        let checker = FakeStreamChecker::default();
        let latch = AuthzLatch::default();
        let org = format!("ao_{}", config::ider::uuid());
        let wide = format!("wide_{}", config::ider::uuid());
        checker.grant_read_all(&wide, &org, StreamType::Logs);
        let ids: Vec<(String, String)> = (0..20)
            .map(|i| ("logs".to_string(), format!("s{i}")))
            .chain([
                ("nonsense".to_string(), "s0".to_string()),
                ("LOGS".to_string(), "s1".to_string()),
            ])
            .collect();
        let mut expected = vec![true; 20];
        expected.extend([false, true]);
        assert_eq!(
            readable_streams(&checker, &org, &wide, ids.clone(), &latch).await,
            expected
        );
        let calls = checker.calls(&wide);
        assert_eq!(calls.streams, 0);
        assert_eq!(calls.org_wide, vec![vec![StreamType::Logs]]);

        let single = format!("single_{}", config::ider::uuid());
        checker.grant_read(
            &single,
            &TypedStream {
                org_id: org.clone(),
                stream_type: StreamType::Logs,
                name: "s3".to_string(),
            },
        );
        let got = readable_streams(&checker, &org, &single, ids, &latch).await;
        assert_eq!(got.iter().filter(|r| **r).count(), 1);
        assert!(got[3]);
        assert_eq!(checker.calls(&single).streams, 20);
    }

    #[test]
    fn each_service_error_status_gets_its_own_response() {
        for (code, want) in [
            (400, StatusCode::BAD_REQUEST),
            (503, StatusCode::SERVICE_UNAVAILABLE),
            (500, StatusCode::INTERNAL_SERVER_ERROR),
        ] {
            assert_eq!(error_response(code, "x").status(), want, "{code}");
        }
    }

    #[test]
    fn coverage_routes_document_authz_unavailable_bodies_and_headers() {
        use utoipa::Path;

        for operation in [
            __path_coverage::operation(),
            __path_coverage_history::operation(),
            __path_stream_volume::operation(),
        ] {
            let docs = serde_json::to_value(operation).unwrap();
            let unavailable = &docs["responses"]["503"];
            assert!(unavailable["headers"]["Retry-After"].is_object());
            assert!(unavailable["headers"]["X-O2-Authz"].is_object());
            let schema = &unavailable["content"]["application/json"]["schema"];
            assert_eq!(
                schema["properties"]["error_code"]["example"],
                "authz_unavailable"
            );
            let required = schema["required"].as_array().unwrap();
            assert!(!required.contains(&serde_json::json!("error_code")));
        }
    }

    #[test]
    fn a_missing_or_null_group_key_is_the_ungrouped_series() {
        for body in [
            "",
            "  \n",
            "{}",
            r#"{"group_key":null}"#,
            r#"{"reason":"why"}"#,
        ] {
            let parsed = MarkBody::parse(body.as_bytes()).unwrap();
            assert_eq!(parsed.group_key(), "", "{body:?}");
        }
        let grouped = MarkBody::parse(br#"{"group_key":"host=a","reason":"r"}"#).unwrap();
        assert_eq!(
            (grouped.group_key(), grouped.reason.as_deref()),
            ("host=a", Some("r"))
        );
    }

    #[test]
    fn a_misspelt_or_malformed_mark_body_is_refused() {
        assert!(MarkBody::parse(br#"{"groupKey":"host=a"}"#).is_err());
        assert!(MarkBody::parse(b"{not json").is_err());
        assert!(MarkBody::parse(br#"{"group_key":7}"#).is_err());
    }

    #[test]
    fn paging_and_filters_read_from_the_query_string() {
        let q: SuggestionsQuery = query(
            "/x?entity_type=service&kind=coverage_gap&status=proposed&subject=checkout&sort=priority&limit=5&offset=10",
        )
        .unwrap();
        assert_eq!(q.sort.as_deref(), Some("priority"));
        assert_eq!(
            (
                q.entity_type.as_deref(),
                q.kind.as_deref(),
                q.status.as_deref(),
                q.subject.as_deref(),
                q.limit,
                q.offset
            ),
            (
                Some("service"),
                Some("coverage_gap"),
                Some("proposed"),
                Some("checkout"),
                Some(5),
                Some(10)
            )
        );
        let none: MarksQuery = query("/x").unwrap();
        assert_eq!((none.limit, none.offset, none.mark), (None, None, None));
        let marks: MarksQuery = query("/x?mark=protected&entity_id=a1&limit=2").unwrap();
        assert_eq!(
            (
                marks.mark.as_deref(),
                marks.entity_id.as_deref(),
                marks.limit
            ),
            (Some("protected"), Some("a1"), Some(2))
        );
        assert!(query::<MarksQuery>("/x?limit=abc").is_err());
        assert!(query::<SuggestionsQuery>("/x?offset=-1").is_err());
        assert!(query::<HistoryQuery>("/x?from=1").is_err());
    }

    #[test]
    fn a_rejected_query_is_a_json_400() {
        for uri in ["/x?limit=abc", "/x?offset=-3"] {
            let uri: Uri = uri.parse().unwrap();
            let Err(refused) = parse_query(Query::<MarksQuery>::try_from_uri(&uri)) else {
                panic!("{uri} parsed");
            };
            assert_eq!(refused.status(), StatusCode::BAD_REQUEST, "{uri}");
            assert!(is_json(&refused), "{uri}");
        }
        let uri: Uri = "/x?from=1".parse().unwrap();
        assert!(parse_query(Query::<HistoryQuery>::try_from_uri(&uri)).is_err());
        let uri: Uri = "/x?group_key=host%3Da".parse().unwrap();
        let q = parse_query(Query::<DeleteMarkQuery>::try_from_uri(&uri)).unwrap();
        assert_eq!(q.group_key.as_deref(), Some("host=a"));
    }

    #[test]
    fn a_misspelt_group_key_in_a_query_is_refused() {
        let uri: Uri = "/x?groupKey=host%3Da".parse().unwrap();
        let Err(refused) = parse_query(Query::<DeleteMarkQuery>::try_from_uri(&uri)) else {
            panic!("an unknown DELETE parameter was accepted");
        };
        assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
        assert!(is_json(&refused));
        assert!(refuse_query(None).is_ok());
        assert!(refuse_query(Some("")).is_ok());
        let Err(refused) = refuse_query(Some("group_key=host%3Da")) else {
            panic!("a PUT query string was accepted");
        };
        assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
        assert!(is_json(&refused));
    }

    /// Refused before the permission check, so the caller learns its request was wrong.
    #[tokio::test]
    async fn a_mark_route_refuses_a_group_key_it_would_ignore() {
        ENGINE_ON.with(|on| on.set(Some(true)));
        MAY_CHANGE.with(|may| may.set(Some(false)));
        let mark = "/v2/o/autoobserve/marks/protected/alert/a1";
        for (method, uri) in [
            ("DELETE", format!("{mark}?groupKey=host%3Da")),
            ("PUT", format!("{mark}?group_key=host%3Da")),
        ] {
            let response = send(method, &uri, "").await;
            assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{method}");
            assert!(is_json(&response), "{method}");
        }
    }

    #[tokio::test]
    async fn a_delete_takes_no_body() {
        assert!(refuse_body(Body::empty()).await.is_ok());
        assert!(refuse_body(Body::from(" \n")).await.is_ok());
        let Err(refused) = refuse_body(Body::from(r#"{"group_key":"host=a"}"#)).await else {
            panic!("a body was accepted");
        };
        assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
        assert!(is_json(&refused));
    }

    fn alert_subject(id: &str) -> Subject<'_> {
        Subject {
            resource: "alerts",
            alert_id: Some(id),
        }
    }

    #[tokio::test]
    async fn five_thousand_subjects_on_four_alerts_cost_constant_permission_calls() {
        let auth = CountingAuthority {
            org_wide: HashMap::from([("synthetics", true)]),
            folders: HashMap::from([
                ("a0".to_string(), "ops".to_string()),
                ("a1".to_string(), "pay".to_string()),
                ("a2".to_string(), "pay".to_string()),
            ]),
            grants: vec!["afolder:ops".into(), "alert:pay/a2".into()],
            ..Default::default()
        };
        let ids = ["a0", "a1", "a2", "gone"];
        let mut subjects: Vec<Subject<'_>> =
            (0..5_000).map(|i| alert_subject(ids[i % 4])).collect();
        subjects.push(Subject {
            resource: "synthetics",
            alert_id: None,
        });
        subjects.push(Subject {
            resource: "alerts",
            alert_id: None,
        });
        let mask = readable_mask(&auth, &subjects).await.unwrap();
        assert_eq!(&mask[..4], [true, false, true, false]);
        assert!(mask[..5_000].chunks(4).all(|c| c == &mask[..4]));
        assert_eq!(
            &mask[5_000..],
            [true, false],
            "synthetics org-wide; a kindless alert never"
        );
        assert_eq!(
            auth.org_wide_calls.load(Ordering::SeqCst),
            2,
            "one per resource"
        );
        assert_eq!(auth.grant_calls.load(Ordering::SeqCst), 1);
        assert_eq!(auth.folder_reads.load(Ordering::SeqCst), 1);
        assert_eq!(
            auth.alerts_read.load(Ordering::SeqCst),
            4,
            "deduped by alert id"
        );

        let ungranted = CountingAuthority {
            org_wide: HashMap::from([("synthetics", true)]),
            folders: auth.folders.clone(),
            ..Default::default()
        };
        let mask = readable_mask(&ungranted, &subjects).await.unwrap();
        assert!(mask[..5_000].iter().all(|ok| !ok));
        assert_eq!(&mask[5_000..], [true, false]);
        assert_eq!(
            (
                ungranted.grant_calls.load(Ordering::SeqCst),
                ungranted.folder_reads.load(Ordering::SeqCst),
            ),
            (1, 0),
            "no grant, so no alert's folder is read"
        );
    }

    #[tokio::test]
    async fn a_stream_subject_needs_org_wide_logs_read() {
        let stream = EntityRef::new(kinds::STREAM, &[(dims::STREAM_NAME, "app")]);
        let alert = EntityRef::new(ENTITY_TYPE_ALERT, &[(dims::ENTITY_ID, "a0")]);
        let subjects = [Subject::of(&stream), Subject::of(&alert)];
        let alerts_only = CountingAuthority {
            org_wide: HashMap::from([("alerts", true), ("logs", false)]),
            ..Default::default()
        };
        assert_eq!(
            readable_mask(&alerts_only, &subjects).await.unwrap(),
            [false, true]
        );
        let logs_too = CountingAuthority {
            org_wide: HashMap::from([("alerts", true), ("logs", true)]),
            ..Default::default()
        };
        assert_eq!(
            readable_mask(&logs_too, &subjects).await.unwrap(),
            [true, true]
        );
        let logs_only = CountingAuthority {
            org_wide: HashMap::from([("logs", true)]),
            ..Default::default()
        };
        assert_eq!(
            readable_mask(&logs_only, &subjects).await.unwrap(),
            [true, false],
            "an alert subject still needs alerts read"
        );
    }

    #[tokio::test]
    async fn an_org_wide_reader_lists_no_grants_and_reads_no_alerts() {
        let auth = CountingAuthority {
            org_wide: HashMap::from([("alerts", true)]),
            ..Default::default()
        };
        let subjects: Vec<Subject<'_>> = (0..1_000).map(|_| alert_subject("a0")).collect();
        assert!(
            readable_mask(&auth, &subjects)
                .await
                .unwrap()
                .iter()
                .all(|ok| *ok)
        );
        assert_eq!(auth.org_wide_calls.load(Ordering::SeqCst), 1);
        assert_eq!(auth.grant_calls.load(Ordering::SeqCst), 0);
        assert_eq!(auth.folder_reads.load(Ordering::SeqCst), 0);
        assert!(readable_mask(&auth, &[]).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_source_silence_stream_subject_needs_logs_read_org_wide() {
        let stream = EntityRef::new(
            kinds::STREAM,
            &[("stream_type", "logs"), ("stream_name", "k8s_events")],
        );
        let subject = Subject::of(&stream);
        assert_eq!((subject.resource, subject.alert_id), ("logs", None));
        let folder_reader = CountingAuthority {
            folders: HashMap::from([("a0".to_string(), "ops".to_string())]),
            grants: vec!["afolder:ops".into()],
            ..Default::default()
        };
        assert_eq!(
            readable_mask(&folder_reader, &[subject]).await.unwrap(),
            [false]
        );
        let org_reader = CountingAuthority {
            org_wide: HashMap::from([("logs", true)]),
            ..Default::default()
        };
        assert_eq!(
            readable_mask(&org_reader, &[subject]).await.unwrap(),
            [true]
        );
    }

    #[tokio::test]
    async fn a_grant_listing_outage_fails_the_mask_instead_of_hiding_the_alert() {
        let alert = EntityRef::new(ENTITY_TYPE_ALERT, &[(dims::ENTITY_ID, "a0")]);
        let auth = CountingAuthority {
            grants_unavailable: true,
            ..Default::default()
        };
        assert!(readable_mask(&auth, &[Subject::of(&alert)]).await.is_err());
    }

    #[tokio::test]
    async fn a_grant_on_every_alert_folder_changes_every_mark() {
        let every = &[
            ("alerts", "GET"),
            ("alerts", "PUT"),
            ("alert_folders", "GET"),
            ("alert_folders", "PUT"),
        ][..];
        let folder_admin = &[("alert_folders", "GET"), ("alert_folders", "PUT")][..];
        for (who, grants, want) in [
            ("root", every, true),
            ("base-role admin", every, true),
            (
                "custom-role admin with All on every folder",
                folder_admin,
                true,
            ),
            (
                "reader of every folder",
                &[("alert_folders", "GET")][..],
                false,
            ),
            ("plain user", &[][..], false),
        ] {
            let allows =
                |resource, method| std::future::ready(grants.contains(&(resource, method)));
            assert_eq!(changes_every_mark(allows).await, want, "{who}");
        }
    }

    /// Answers the create check per folder from `allowed`; `None` stands for RBAC switched off.
    struct Writes {
        every_folder: bool,
        allowed: Option<&'static [&'static str]>,
        readable: &'static [&'static str],
        read_lists: std::sync::atomic::AtomicUsize,
        folder_checks: std::sync::atomic::AtomicUsize,
    }

    impl FolderWrites for Writes {
        async fn enforced(&self) -> bool {
            self.allowed.is_some()
        }

        async fn every_folder(&self) -> Result<bool, AuthzUnavailable> {
            Ok(self.every_folder)
        }

        async fn readable(&self, ids: &BTreeSet<String>) -> anyhow::Result<BTreeSet<String>> {
            self.read_lists.fetch_add(1, Ordering::SeqCst);
            Ok(ids
                .iter()
                .filter(|id| self.readable.contains(&id.as_str()))
                .cloned()
                .collect())
        }

        async fn folder(&self, folder_id: &str) -> Result<bool, AuthzUnavailable> {
            self.folder_checks.fetch_add(1, Ordering::SeqCst);
            Ok(self.allowed.is_some_and(|ids| ids.contains(&folder_id)))
        }
    }

    #[tokio::test]
    async fn only_readable_or_writable_folders_report_the_create_check_answer() {
        let ids = [DEFAULT_FOLDER, "ops", "pay", "write_only", "hidden"];
        let candidates = || ids.iter().map(|id| id.to_string()).collect();
        for (name, every_folder, allowed, readable, want, checks) in [
            ("editor", true, Some(&[][..]), &[][..], [Some(true); 5], 0),
            (
                "one folder",
                false,
                Some(&["ops"][..]),
                &["ops", "pay"][..],
                [Some(false), Some(true), Some(false), None, None],
                5,
            ),
            (
                "viewer with create-only grant",
                false,
                Some(&["write_only"][..]),
                &["ops", "pay"][..],
                [Some(false), Some(false), Some(false), Some(true), None],
                5,
            ),
            (
                "viewer without create grant",
                false,
                Some(&[][..]),
                &["ops", "pay"][..],
                [Some(false), Some(false), Some(false), None, None],
                5,
            ),
            (
                "list_only_permitted off, no folder grants",
                false,
                Some(&[][..]),
                &[][..],
                [Some(false), None, None, None, None],
                5,
            ),
            ("RBAC off", false, None, &[][..], [Some(true); 5], 0),
        ] {
            let auth = Writes {
                every_folder,
                allowed,
                readable,
                read_lists: Default::default(),
                folder_checks: Default::default(),
            };
            let got = folder_writes(&auth, candidates()).await.unwrap();
            let want: BTreeMap<_, _> = ids
                .iter()
                .zip(want)
                .filter_map(|(id, allowed)| allowed.map(|allowed| (id.to_string(), allowed)))
                .collect();
            assert_eq!(got, want, "{name}");
            assert_eq!(auth.folder_checks.load(Ordering::SeqCst), checks, "{name}");
            assert_eq!(
                auth.read_lists.load(Ordering::SeqCst),
                usize::from(checks > 0),
                "{name}"
            );
        }
    }

    /// Calibration v1's convention: a switched-off deployment answers 404 before any other check.
    #[tokio::test]
    async fn every_route_is_a_404_while_the_deployment_switch_is_off() {
        ENGINE_ON.with(|on| on.set(Some(false)));
        MAY_CHANGE.with(|may| may.set(Some(false)));
        let mark = "/v2/o/autoobserve/marks/protected/alert/a1";
        for (method, uri, body) in [
            ("GET", "/v2/o/autoobserve/coverage", ""),
            ("GET", "/v2/o/autoobserve/coverage?view=loose", ""),
            ("GET", "/v2/o/autoobserve/coverage/history?from=0&to=1", ""),
            ("GET", "/v2/o/autoobserve/folders/writable", ""),
            ("GET", "/v2/o/autoobserve/suggestions?limit=abc", ""),
            (
                "GET",
                "/v2/o/autoobserve/streams/volume?ids=logs/a&from=0&to=1",
                "",
            ),
            ("GET", "/v2/o/autoobserve/streams/volume?ids=bad", ""),
            ("GET", "/v2/o/autoobserve/marks", ""),
            ("PUT", mark, ""),
            ("DELETE", mark, r#"{"group_key":"host=a"}"#),
        ] {
            let response = send(method, uri, body).await;
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{method} {uri}");
            assert!(is_json(&response), "{method} {uri}");
            let body = axum::body::to_bytes(response.into_body(), MAX_DELETE_BODY)
                .await
                .unwrap();
            assert!(
                String::from_utf8_lossy(&body).contains("O2_AUTOOBSERVE_ENABLED"),
                "{method} {uri}"
            );
        }
        assert_eq!(
            entity_types(Path("o".into())).await.status(),
            StatusCode::NOT_FOUND
        );
    }

    /// A real permission denial stays a 403 while the engine is on.
    #[tokio::test]
    async fn a_denied_mark_change_is_a_403_not_a_404() {
        ENGINE_ON.with(|on| on.set(Some(true)));
        MAY_CHANGE.with(|may| may.set(Some(false)));
        let mark = "/v2/o/autoobserve/marks/protected/alert/a1";
        for method in ["PUT", "DELETE"] {
            let response = send(method, mark, "").await;
            assert_eq!(response.status(), StatusCode::FORBIDDEN, "{method}");
            assert!(is_json(&response), "{method}");
        }
    }

    #[tokio::test]
    async fn without_the_engine_a_valid_request_is_a_503_and_a_bad_one_a_400() {
        ENGINE_ON.with(|on| on.set(Some(true)));
        // RBAC is on for the whole process once any test installs the fake checker.
        MAY_CHANGE.with(|may| may.set(Some(true)));
        let mark = "/v2/o/autoobserve/marks/protected/alert/a1";
        for (method, uri, body) in [
            ("GET", "/v2/o/autoobserve/coverage", ""),
            ("GET", "/v2/o/autoobserve/coverage/history?from=0&to=1", ""),
            ("GET", "/v2/o/autoobserve/suggestions?limit=5&offset=5", ""),
            (
                "GET",
                "/v2/o/autoobserve/streams/volume?ids=logs/a,metrics/b&from=0&to=3600000000",
                "",
            ),
            ("GET", "/v2/o/autoobserve/marks", ""),
            ("PUT", mark, ""),
            ("DELETE", mark, ""),
            (
                "DELETE",
                "/v2/o/autoobserve/marks/protected/alert/a1?group_key=host%3Da",
                "",
            ),
        ] {
            assert_eq!(
                status(method, uri, body).await,
                StatusCode::SERVICE_UNAVAILABLE,
                "{method} {uri}"
            );
        }
        for (method, uri, body) in [
            ("GET", "/v2/o/autoobserve/coverage?view=loose", ""),
            ("PUT", mark, r#"{"groupKey":"host=a"}"#),
            ("DELETE", mark, r#"{"group_key":"host=a"}"#),
            ("GET", "/v2/o/autoobserve/suggestions?limit=abc", ""),
            ("GET", "/v2/o/autoobserve/marks?offset=-3", ""),
            ("GET", "/v2/o/autoobserve/coverage/history?from=1", ""),
            ("GET", "/v2/o/autoobserve/streams/volume?from=0&to=1", ""),
            (
                "GET",
                "/v2/o/autoobserve/streams/volume?ids=a&from=0&to=1",
                "",
            ),
            (
                "GET",
                "/v2/o/autoobserve/streams/volume?ids=files/a&from=0&to=1",
                "",
            ),
            (
                "GET",
                "/v2/o/autoobserve/streams/volume?ids=logs/a&from=5&to=5",
                "",
            ),
            (
                "GET",
                "/v2/o/autoobserve/streams/volume?ids=logs/a&from=0&to=604800000001",
                "",
            ),
        ] {
            let response = send(method, uri, body).await;
            assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{method} {uri}");
            assert!(is_json(&response), "{method} {uri}");
        }
    }

    #[test]
    fn engine_errors_and_default_paging_map_as_documented() {
        for (e, want) in [
            (ApiError::Invalid("x".into()), StatusCode::BAD_REQUEST),
            (ApiError::Unavailable, StatusCode::SERVICE_UNAVAILABLE),
            (
                ApiError::Storage("x".into()),
                StatusCode::INTERNAL_SERVER_ERROR,
            ),
        ] {
            assert_eq!(failed(&e).status(), want, "{e:?}");
        }
        assert_eq!(page(None, None), Page::default());
        assert_eq!(
            page(Some(7), Some(14)),
            Page {
                limit: 7,
                offset: 14
            }
        );
    }

    #[tokio::test]
    async fn stream_lists_match_off_for_each_role() {
        let ids = stream_ids(&[
            ("logs", "allowed"),
            ("traces", "hidden"),
            ("metrics", "m"),
            ("logs", "allowed"),
            ("logs", "hidden"),
        ]);
        for (role, user, want) in [
            ("user", "reader", [true, false, true, true, false]),
            ("custom", "custom-reader", [true, false, true, true, false]),
            ("editor", "editor", [true; 5]),
            ("admin", "o", [true; 5]),
        ] {
            let fake = FakeStreamChecker::default();
            fake.set_role("o", user, role);
            if role == "admin" {
                fake.grant_admin("o", user);
            }
            grant_stream(&fake, user, StreamType::Logs, "allowed");
            grant_stream(&fake, user, StreamType::Metrics, "m");
            let latch = AuthzLatch::default();
            let off = within_budget(5, checked_streams(&fake, user, &ids, &latch)).await;
            assert_eq!(fake.calls(user).lists, 0);
            fake.set_list_mode(user, ListMode::On);
            let on = within_budget(10, checked_streams(&fake, user, &ids, &latch)).await;
            assert_eq!(on, off, "{role}");
            assert_eq!(on, want, "{role}");
            assert_eq!(latch.failure(), None, "{role}");
        }
    }

    #[tokio::test]
    async fn scoped_stream_reads_refuse_unknown_types_in_every_mode() {
        let ids = stream_ids(&[("nonsense", "a"), ("LOGS", "a"), ("logs", "a")]);
        for mode in [ListMode::Off, ListMode::Shadow, ListMode::On] {
            let fake = FakeStreamChecker::default();
            let user = "typed-reader";
            fake.set_list_mode(user, mode);
            grant_stream(&fake, user, StreamType::Logs, "a");
            let latch = AuthzLatch::default();
            let got = within_budget(4, checked_streams(&fake, user, &ids, &latch)).await;
            assert_eq!(got, [false, true, true], "{mode:?}");
            assert_eq!(latch.failure(), None, "{mode:?}");
        }
    }

    #[tokio::test]
    async fn unknown_stream_ids_keep_the_list_path() {
        let fake = FakeStreamChecker::default();
        let user = "unknown-type-reader";
        fake.set_list_mode(user, ListMode::On);
        grant_stream(&fake, user, StreamType::Logs, "a");
        let ids = stream_ids(&[("nonsense", "x"), ("logs", "a"), ("logs", "b")]);
        let latch = AuthzLatch::default();
        let got = within_budget(4, checked_streams(&fake, user, &ids, &latch)).await;
        assert_eq!(got, [false, true, false]);
        let calls = fake.calls(user);
        assert_eq!((calls.lists, calls.streams), (1, 0));
        assert_eq!(latch.failure(), None);

        fake.fail_list_once(user, UnavailableReason::Timeout);
        let got = within_budget(4, checked_streams(&fake, user, &ids, &latch)).await;
        assert_eq!(got, [false; 3]);
        assert_eq!(latch.failure(), Some(UnavailableReason::Timeout.into()));
    }

    #[tokio::test]
    async fn off_checks_each_unique_stream_and_latches_an_outage_without_a_list_call() {
        let fake = FakeStreamChecker::default();
        let user = "off-reader";
        let ids = stream_ids(&[("logs", "a"), ("metrics", "b"), ("logs", "a")]);
        grant_stream(&fake, user, StreamType::Logs, "a");
        grant_stream(&fake, user, StreamType::Metrics, "b");
        fake.fail_stream_read_once(user, "a");
        let latch = AuthzLatch::default();
        let got = within_budget(2, checked_streams(&fake, user, &ids, &latch)).await;
        assert_eq!(got, [false; 3]);
        let calls = fake.calls(user);
        assert_eq!((calls.streams, calls.types_access, calls.lists), (2, 0, 0));
        assert_eq!(latch.failure(), Some(UnavailableReason::Timeout.into()));

        let ids = stream_ids(&[("logs", "a"), ("logs", "denied")]);
        let latch = AuthzLatch::default();
        let got = checked_streams(&fake, user, &ids, &latch).await;
        assert_eq!(got, [true, false]);
        assert_eq!(latch.failure(), None);
    }

    #[tokio::test]
    async fn two_thousand_streams_use_one_list_per_type() {
        const KINDS: [StreamType; 3] = [StreamType::Traces, StreamType::Logs, StreamType::Metrics];
        const SHARED_C_PROBE: u32 = 1;
        const B_PROBES_AND_LIST_PER_TYPE: u32 = 2 + 1;
        const LIST_CALL_CAP: u32 = SHARED_C_PROBE + B_PROBES_AND_LIST_PER_TYPE * KINDS.len() as u32;

        let fake = FakeStreamChecker::default();
        let user = "budget-reader";
        fake.set_role("o", user, "custom");
        fake.set_list_mode(user, ListMode::On);
        let mut ids = Vec::new();
        let mut want = Vec::new();
        for i in 0..2_000 {
            let kind = KINDS[i % KINDS.len()];
            let name = format!("s{i}");
            let allowed = i % 7 == 0;
            if allowed {
                grant_stream(&fake, user, kind, &name);
            }
            ids.push((kind.as_str().to_string(), name));
            want.push(allowed);
        }
        ids.extend([ids[0].clone(), ids[1].clone()]);
        want.extend([true, false]);
        let latch = AuthzLatch::default();
        let got = within_budget(LIST_CALL_CAP, checked_streams(&fake, user, &ids, &latch)).await;
        assert_eq!(got, want);
        let calls = fake.calls(user);
        assert_eq!(calls.types_access, 1);
        assert_eq!(calls.org_wide_checks, 0);
        assert_eq!(calls.probe_c, SHARED_C_PROBE as usize);
        assert_eq!(calls.probe_b, 2 * KINDS.len());
        assert_eq!(calls.lists, KINDS.len());
        assert_eq!(calls.object_checks, 0);
        assert_eq!(calls.stored_email_types, 1);
        assert_eq!(latch.failure(), None);
    }

    #[tokio::test]
    async fn non_listable_stream_timeout_answers_an_outage_and_a_deny_keeps_other_grants() {
        let fake = FakeStreamChecker::default();
        let user = "mixed-stream-reader";
        fake.set_list_mode(user, ListMode::On);
        grant_stream(&fake, user, StreamType::Logs, "a");
        grant_stream(&fake, user, StreamType::EnrichmentTables, "e");
        // The fake needs an incomplete list to exercise the list path's object check.
        fake.fail_list_incomplete_once(user, StreamType::EnrichmentTables);
        fake.fail_object_check_once(user, UnavailableReason::Timeout);
        fake.fail_stream_read_once(user, "e");
        let ids = stream_ids(&[("logs", "a"), ("enrichment_tables", "e")]);
        let latch = AuthzLatch::default();
        let got = within_budget(8, checked_streams(&fake, user, &ids, &latch)).await;
        assert_eq!(got, [false, false]);
        assert_eq!(fake.calls(user).lists, 0);
        assert_eq!(latch.failure(), Some(UnavailableReason::Timeout.into()));

        let ids = stream_ids(&[("logs", "a"), ("enrichment_tables", "denied")]);
        let latch = AuthzLatch::default();
        let got = checked_streams(&fake, user, &ids, &latch).await;
        assert_eq!(got, [true, false]);
        assert!(latch.failure().is_none());
    }

    #[tokio::test]
    async fn stream_failure_discards_grants_and_stops_later_callbacks() {
        let fake = FakeStreamChecker::default();
        let user = "failed-reader";
        fake.set_list_mode(user, ListMode::On);
        fake.grant_read_all(user, "o", StreamType::Traces);
        fake.fail_list_once(user, UnavailableReason::Timeout);
        let ids = stream_ids(&[("traces", "t"), ("logs", "a")]);
        let latch = AuthzLatch::default();
        let got = within_budget(6, checked_streams(&fake, user, &ids, &latch)).await;
        assert_eq!(got, [false; 2]);
        assert_eq!(latch.failure(), Some(UnavailableReason::Timeout.into()));

        let calls = fake.calls(user);
        let got = within_budget(0, checked_streams(&fake, user, &ids, &latch)).await;
        assert_eq!(got, [false; 2]);
        assert_eq!(fake.calls(user), calls);
    }

    #[tokio::test]
    async fn shadow_keeps_the_legacy_mask_when_the_list_fails() {
        let _slot = SHADOW_TESTS.lock().await;
        let fake = FakeStreamChecker::default();
        let user = "shadow-reader";
        fake.set_list_mode(user, ListMode::Shadow);
        fake.set_shadow_sample(user, 1.0);
        fake.fail_list_once(user, UnavailableReason::Timeout);
        grant_stream(&fake, user, StreamType::Logs, "allowed");
        let ids = stream_ids(&[("logs", "allowed"), ("logs", "hidden")]);
        let latch = AuthzLatch::default();
        let got = within_budget(7, checked_streams(&fake, user, &ids, &latch)).await;
        assert_eq!(got, [true, false]);
        assert_eq!(latch.failure(), None);
    }

    #[tokio::test]
    async fn shadow_compares_a_disagreeing_list_without_changing_the_mask() {
        let _slot = SHADOW_TESTS.lock().await;
        let (compared, mismatches) = shadow_list_counts(SITE_AUTOOBSERVE_STREAMS, StreamType::Logs);
        let fake = FakeStreamChecker::default();
        let user = "shadow-disagreement-reader";
        fake.set_list_mode(user, ListMode::Shadow);
        fake.set_shadow_sample(user, 1.0);
        fake.list_extra_once(user, StreamType::Logs, "hidden");
        grant_stream(&fake, user, StreamType::Logs, "allowed");
        let ids = stream_ids(&[("logs", "allowed"), ("logs", "hidden")]);
        let latch = AuthzLatch::default();
        let got = within_budget(7, checked_streams(&fake, user, &ids, &latch)).await;
        assert_eq!(got, [true, false]);
        assert_eq!(latch.failure(), None);
        assert_eq!(
            shadow_list_counts(SITE_AUTOOBSERVE_STREAMS, StreamType::Logs),
            (compared + 1, mismatches + 1),
        );
    }

    #[tokio::test]
    async fn read_with_latch_turns_a_reader_stream_failure_into_the_typed_503() {
        let fake = fake_checker();
        let user = "autoobserve-read-with-latch-stream-failure";
        fake.set_list_mode(user, ListMode::On);
        fake.fail_list_once(user, UnavailableReason::Timeout);
        let latch = AuthzLatch::default();
        let response = read_with_latch(&latch, "o", user, |reader| async move {
            let mask = reader.streams(stream_ids(&[("logs", "a")])).await;
            MetaHttpResponse::json(mask)
        })
        .await;
        assert_authz_unavailable(response).await;
        assert_eq!(latch.failure(), Some(UnavailableReason::Timeout.into()));
    }

    #[tokio::test]
    async fn latched_failure_answers_503_without_waiting_on_later_checks() {
        let latch = AuthzLatch::default();
        let inner = HangingReader { latch: &latch };
        let read = read_latched(&latch, inner, |reader| async move {
            let streams = reader.streams(stream_ids(&[("logs", "a")])).await;
            let subject = EntityRef::new(ENTITY_TYPE_ALERT, &[(dims::ENTITY_ID, "x")]);
            let monitors = reader.monitors(vec![subject]).await;
            let all_streams = reader.all_streams(vec!["logs".into()]).await;
            let all_monitors = reader.all_monitors().await;
            MetaHttpResponse::json((streams, monitors, all_streams, all_monitors))
        });
        let response = tokio::time::timeout(std::time::Duration::from_secs(5), read)
            .await
            .expect("a latched failure must not wait on later Checks");
        assert_authz_unavailable(response).await;
        assert_eq!(latch.failure(), Some(UnavailableReason::Timeout.into()));
    }

    #[tokio::test]
    async fn read_with_latch_without_failure_keeps_the_reader_body() {
        let fake = fake_checker();
        let user = "autoobserve-read-with-latch-success";
        fake.set_list_mode(user, ListMode::On);
        grant_stream(&fake, user, StreamType::Logs, "a");
        let latch = AuthzLatch::default();
        let response = read_with_latch(&latch, "o", user, |reader| async move {
            let mask = reader.streams(stream_ids(&[("logs", "a")])).await;
            MetaHttpResponse::json(mask)
        })
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert!(!response.headers().contains_key("x-o2-authz"));
        let body = axum::body::to_bytes(response.into_body(), MAX_DELETE_BODY)
            .await
            .unwrap();
        assert_eq!(body.as_ref(), b"[true]");
        assert_eq!(latch.failure(), None);
    }

    #[tokio::test]
    async fn latched_stream_failure_replaces_response_with_exact_authz_503() {
        let fake = FakeStreamChecker::default();
        let user = "response-reader";
        fake.set_list_mode(user, ListMode::On);
        fake.fail_list_once(user, UnavailableReason::Timeout);
        let latch = AuthzLatch::default();
        let ids = stream_ids(&[("logs", "a")]);
        assert_eq!(checked_streams(&fake, user, &ids, &latch).await, [false]);
        let original = Response::builder()
            .status(StatusCode::OK)
            .body(Body::from("partial response"))
            .unwrap();
        let response = with_authz_failure(&latch, original);
        assert_authz_unavailable(response).await;
    }

    #[tokio::test]
    async fn no_latched_failure_preserves_the_original_response() {
        let latch = AuthzLatch::default();
        let original = Response::builder()
            .status(StatusCode::ACCEPTED)
            .header("content-type", "text/plain")
            .header("x-original", "kept")
            .extension(17_u32)
            .body(Body::from("original body"))
            .unwrap();
        let response = with_authz_failure(&latch, original);
        assert_eq!(response.status(), StatusCode::ACCEPTED);
        assert_eq!(response.headers()["content-type"], "text/plain");
        assert_eq!(response.headers()["x-original"], "kept");
        assert!(!response.headers().contains_key("x-o2-authz"));
        assert!(!response.headers().contains_key("retry-after"));
        assert_eq!(response.extensions().get::<u32>(), Some(&17));
        let body = axum::body::to_bytes(response.into_body(), MAX_DELETE_BODY)
            .await
            .unwrap();
        assert_eq!(body.as_ref(), b"original body");
    }
}

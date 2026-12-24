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

//! The org's AutoObserve mode and its pause: how much AutoObserve may change on its own.

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

use axum::{
    Json,
    body::Bytes,
    extract::Path,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use config::{
    meta::audit::{AuditChange, ChangeAction, Channel, ObjectType, audit_ctx},
    utils::time::now_micros,
};
use o2_enterprise::enterprise::autoobserve::org_mode::{
    self, AUDIT_OBJECT_ID, AoMode, AoOrgSettings, ModeChange, ModeError, Via,
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::authz::unavailable::{
    AuthzUnavailable, SITE_PERMISSION_CHECK, unavailable_response,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use utoipa::ToSchema;

use crate::{
    common::meta::http::HttpResponse as MetaHttpResponse,
    request::{
        alert_grants::try_org_wide_allows,
        autoobserve::{RESOURCE, engine_enabled},
    },
    service::auth::UserEmail,
};

/// The web keys on `error` to show the deployment-off note beside the mode.
pub const UNAVAILABLE_ERROR: &str = "autoobserve_unavailable";
const UNAVAILABLE_MESSAGE: &str = "AutoObserve is turned off for this deployment.";
const INVALID_REQUEST: &str = "This request isn't valid.";
const LOAD_FAILED: &str = "Couldn't load the AutoObserve setting.";
const SAVE_FAILED: &str = "Couldn't save the AutoObserve setting. Try again.";

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ModeBody {
    /// `advise`, `ask`, `auto` or `full`.
    pub mode: String,
    /// The `revision` the caller read; a save over a newer one is refused.
    pub revision: u64,
}

#[derive(Debug, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct PauseBody {
    /// At most 500 characters.
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ResumeBody {}

/// The setting as stored, what applies now, and what this caller may do with it.
#[derive(Debug, Serialize, ToSchema)]
pub struct AoModeView {
    #[schema(value_type = String)]
    pub mode: AoMode,
    /// Advise while paused, else `mode`.
    #[schema(value_type = String)]
    pub effective_mode: AoMode,
    pub paused: Option<PauseView>,
    pub mode_set_by: Option<String>,
    pub mode_set_by_name: Option<String>,
    /// Unix microseconds.
    pub mode_set_at: Option<i64>,
    pub revision: u64,
    /// Whether the AutoObserve engine runs on this deployment.
    pub available: bool,
    pub spans_regions: bool,
    pub can_change_mode: bool,
    pub can_pause: bool,
    /// Null where this node cannot read fixes.
    pub open_asks: Option<usize>,
    pub applying: Option<usize>,
    /// The request changed nothing because the org was already in that state.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub already: bool,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct PauseView {
    pub by: String,
    pub by_name: Option<String>,
    /// Unix microseconds.
    pub at: i64,
    #[schema(value_type = String)]
    pub via: Via,
    pub reason: Option<String>,
}

/// What a write closure saw: `apply`'s answer and the section it ran on.
type Outcome = (
    Result<Option<(AoOrgSettings, AoOrgSettings)>, ModeError>,
    AoOrgSettings,
);

#[utoipa::path(
    get,
    path = "/{org_id}/settings/autoobserve",
    context_path = "/api",
    tag = "AutoObserve",
    operation_id = "GetAutoObserveMode",
    summary = "Get the org's AutoObserve mode",
    description = "How much AutoObserve may do on its own in this organization, whether its changes are paused, and what the caller may change. An org that never saved a mode reads as Auto.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = AoModeView),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 500, description = "The setting could not be read", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get the organization's AutoObserve mode and pause state", "category": "autoobserve"}))
    )
)]
pub async fn get_mode(Path(org_id): Path<String>, Headers(user): Headers<UserEmail>) -> Response {
    match db::organization::read_org_setting(&org_id, |s| s.autoobserve.clone()).await {
        Ok(settings) => match permissions(|resource, method| {
            try_org_wide_allows(&org_id, &user.user_id, resource, method)
        })
        .await
        {
            Ok(can) => answer(&org_id, settings, can, false).await,
            Err(e) => unavailable_response(SITE_PERMISSION_CHECK, e),
        },
        Err(e) => {
            log::error!("[AUTOOBSERVE] org {org_id}: reading the mode failed: {e}");
            MetaHttpResponse::internal_error(LOAD_FAILED)
        }
    }
}

#[utoipa::path(
    put,
    path = "/{org_id}/settings/autoobserve",
    context_path = "/api",
    tag = "AutoObserve",
    operation_id = "PutAutoObserveMode",
    summary = "Set the org's AutoObserve mode",
    description = "Saves the mode AutoObserve runs in. `revision` must be the one last read, so a save over someone else's change is refused. Saving the current mode changes nothing.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = ModeBody, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = AoModeView),
        (status = 400, description = "Unknown mode or invalid body", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 409, description = "The setting changed since it was read, or AutoObserve is turned off for this deployment", content_type = "application/json", body = Object),
        (status = 500, description = "The setting could not be saved", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn put_mode(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
    body: Bytes,
) -> Response {
    let body: ModeBody = match parse(&body) {
        Ok(body) => body,
        Err(refused) => return refused,
    };
    let mode = match body.mode.parse::<AoMode>() {
        Ok(mode) => mode,
        Err(e) => return refusal(e),
    };
    // A save the deployment would ignore is refused, so the org never believes it applies.
    if !engine_enabled() {
        let body = serde_json::json!({"error": UNAVAILABLE_ERROR, "message": UNAVAILABLE_MESSAGE});
        return (StatusCode::CONFLICT, Json(body)).into_response();
    }
    let change = ModeChange::SetMode {
        mode,
        revision: body.revision,
    };
    write(org_id, user.user_id, change).await
}

#[utoipa::path(
    post,
    path = "/{org_id}/settings/autoobserve/pause",
    context_path = "/api",
    tag = "AutoObserve",
    operation_id = "PauseAutoObserve",
    summary = "Pause AutoObserve's changes",
    description = "Stops every AutoObserve change in this organization at once; it keeps watching and telling. Open asks are withdrawn and the saved mode applies again on resume. Pausing a paused org answers `already`.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = PauseBody, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = AoModeView),
        (status = 400, description = "Reason over 500 characters or invalid body", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 500, description = "The setting could not be saved", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn pause(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
    body: Bytes,
) -> Response {
    let body: PauseBody = match parse_or_empty(&body) {
        Ok(body) => body,
        Err(refused) => return refused,
    };
    let change = ModeChange::Pause {
        via: via(),
        reason: body.reason,
    };
    write(org_id, user.user_id, change).await
}

#[utoipa::path(
    post,
    path = "/{org_id}/settings/autoobserve/resume",
    context_path = "/api",
    tag = "AutoObserve",
    operation_id = "ResumeAutoObserve",
    summary = "Resume AutoObserve's changes",
    description = "Lifts the pause, so AutoObserve runs in the saved mode again. Resuming a running org answers `already`.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = ResumeBody, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = AoModeView),
        (status = 400, description = "Invalid body", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 500, description = "The setting could not be saved", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn resume(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
    body: Bytes,
) -> Response {
    if let Err(refused) = parse_or_empty::<ResumeBody>(&body) {
        return refused;
    }
    write(org_id, user.user_id, ModeChange::Resume { via: via() }).await
}

fn parse<T: DeserializeOwned>(body: &[u8]) -> Result<T, Response> {
    serde_json::from_slice(body).map_err(|_| MetaHttpResponse::bad_request(INVALID_REQUEST))
}

/// An empty body reads as `{}`, so a bare POST pauses or resumes.
fn parse_or_empty<T: DeserializeOwned + Default>(body: &[u8]) -> Result<T, Response> {
    if body.iter().all(u8::is_ascii_whitespace) {
        return Ok(T::default());
    }
    parse(body)
}

fn refusal(e: ModeError) -> Response {
    match e.status() {
        403 => MetaHttpResponse::forbidden(e),
        409 => MetaHttpResponse::conflict(e),
        _ => MetaHttpResponse::bad_request(e),
    }
}

/// A Slack button reaches the route through Slack's delegated token; a session cookie is the web.
fn via() -> Via {
    match audit_ctx::current().map(|ctx| ctx.channel) {
        Some(Channel::Slack) => Via::Slack,
        Some(Channel::Ui) => Via::Web,
        _ => Via::Api,
    }
}

/// Applies `change` under the store's lock, so the revision check and the write are one step.
async fn write(org_id: String, user_id: String, change: ModeChange) -> Response {
    if let Err(e) = org_mode::slack_allows(&org_id, &change, via()).await {
        return refusal(e);
    }
    let outcome: Arc<Mutex<Option<Outcome>>> = Arc::new(Mutex::new(None));
    let (slot, actor, now) = (outcome.clone(), user_id.clone(), now_micros());
    // A fix target reads the mode under this fence, so none begins once a pause has saved.
    let fence = match org_mode::fence(&org_id).await {
        Ok(fence) => fence,
        Err(e) => {
            log::error!("[AUTOOBSERVE] org {org_id}: taking the mode fence failed: {e}");
            return MetaHttpResponse::service_unavailable(SAVE_FAILED);
        }
    };
    let lost = Arc::new(AtomicBool::new(false));
    let (lost_slot, fenced) = (lost.clone(), &fence);
    // Awaited right before the settings update: a lost lease lets a target pass its check.
    let guard: db::organization::SaveGuard<'_> = Box::pin(async move {
        let owned = fenced.owned().await;
        lost_slot.store(!owned, Ordering::SeqCst);
        owned
    });
    let written =
        db::organization::update_org_setting_outboxed(&org_id, Some(guard), move |data| {
            let applied = org_mode::apply(&data.autoobserve, change, &actor, now);
            if let Ok(Some((_, after))) = &applied {
                data.autoobserve = after.clone();
            }
            let wrote = matches!(applied, Ok(Some(_)));
            *slot.lock().unwrap_or_else(|p| p.into_inner()) =
                Some((applied, data.autoobserve.clone()));
            wrote
        })
        .await;
    drop(fence);
    let taken = outcome.lock().unwrap_or_else(|p| p.into_inner()).take();
    let (applied, current) = match (written, taken) {
        (Ok(_), Some(seen)) => seen,
        (Ok(_), None) => return MetaHttpResponse::internal_error(SAVE_FAILED),
        (Err(_), _) if lost.load(Ordering::SeqCst) => {
            log::error!(
                "[AUTOOBSERVE] org {org_id}: the mode fence lease was lost before the save"
            );
            return MetaHttpResponse::service_unavailable(SAVE_FAILED);
        }
        (Err(e), _) => {
            log::error!("[AUTOOBSERVE] org {org_id}: saving the mode failed: {e}");
            return MetaHttpResponse::internal_error(SAVE_FAILED);
        }
    };
    let changed = match applied {
        Err(e) => return refusal(e),
        Ok(changed) => changed,
    };
    let already = changed.is_none();
    if let Some((before, after)) = changed {
        record(&org_id, &before, &after);
        let name = display_name(&org_id, &user_id).await;
        let org = org_id.clone();
        audit_ctx::spawn(async move { org_mode::announce(&org, &before, &after, &name).await });
    }
    // The write is done, so an OpenFGA outage only hides the buttons instead of failing it.
    let allows = |resource, method| try_org_wide_allows(&org_id, &user_id, resource, method);
    let can = permissions(allows).await.unwrap_or_else(|e| {
        log::warn!("[AUTOOBSERVE] org {org_id}: checking mode permissions failed: {e:?}");
        (false, false)
    });
    // The change row above is the record, so the request row carries no action of its own.
    AuditChange::default()
        .if_changed(false)
        .attach(answer(&org_id, current, can, already).await)
}

/// One change row per real change; a no-op records none.
fn record(org_id: &str, before: &AoOrgSettings, after: &AoOrgSettings) {
    audit::record_change(audit::Change {
        reason: Some(reason_of(before, after)),
        before: Some(state_of(before)),
        after: Some(state_of(after)),
        ..audit::Change::new(
            org_id,
            ObjectType::OrgSetting,
            AUDIT_OBJECT_ID,
            ChangeAction::Update,
        )
    });
}

fn reason_of(before: &AoOrgSettings, after: &AoOrgSettings) -> String {
    match (&before.paused, &after.paused) {
        (None, Some(pause)) => match &pause.reason {
            Some(reason) => format!("paused: {reason}"),
            None => "paused".to_string(),
        },
        (Some(_), None) => "resumed".to_string(),
        _ => format!("mode set to {}", after.mode.as_str()),
    }
}

fn state_of(settings: &AoOrgSettings) -> serde_json::Value {
    serde_json::json!({"mode": settings.mode, "paused": settings.paused})
}

/// `(can_change_mode, can_pause)` by the checks the PUT, resume and pause routes make.
async fn permissions<F, Fut>(allows: F) -> Result<(bool, bool), AuthzUnavailable>
where
    F: Fn(&'static str, &'static str) -> Fut,
    Fut: Future<Output = Result<bool, AuthzUnavailable>>,
{
    let (change, pause) = tokio::join!(allows("settings", "PUT"), allows(RESOURCE, "POST"));
    Ok((change?, pause?))
}

async fn answer(
    org_id: &str,
    settings: AoOrgSettings,
    (can_change_mode, can_pause): (bool, bool),
    already: bool,
) -> Response {
    let counts = org_mode::fix_counts(org_id).await;
    let paused = match &settings.paused {
        Some(p) => Some(PauseView {
            by: p.by.clone(),
            by_name: user_name(org_id, &p.by).await,
            at: p.at_us,
            via: p.via,
            reason: p.reason.clone(),
        }),
        None => None,
    };
    let mode_set_by_name = match &settings.mode_set_by {
        Some(by) => user_name(org_id, by).await,
        None => None,
    };
    MetaHttpResponse::json(AoModeView {
        mode: settings.mode,
        effective_mode: settings.effective_mode(),
        paused,
        mode_set_by: settings.mode_set_by,
        mode_set_by_name,
        mode_set_at: settings.mode_set_at_us,
        revision: settings.revision,
        available: engine_enabled(),
        spans_regions: o2_enterprise::enterprise::common::config::get_config()
            .super_cluster
            .enabled,
        can_change_mode,
        can_pause,
        open_asks: counts.map(|(open, _)| open),
        applying: counts.map(|(_, applying)| applying),
        already,
    })
}

/// A person's first and last name, `None` when the org knows no name for them.
async fn user_name(org_id: &str, email: &str) -> Option<String> {
    let user = openobserve_core::users::get_user(Some(org_id), email).await?;
    let name = format!("{} {}", user.first_name.trim(), user.last_name.trim());
    let name = name.trim();
    (!name.is_empty()).then(|| name.to_string())
}

async fn display_name(org_id: &str, email: &str) -> String {
    user_name(org_id, email)
        .await
        .unwrap_or_else(|| email.to_string())
}

#[cfg(test)]
mod tests {
    use config::meta::audit::{ActorKind, AuditCtx};
    use o2_enterprise::enterprise::autoobserve::decisions::SLACK_CHANGES_OFF;

    use super::*;
    use crate::request::autoobserve::tests::ENGINE_ON;

    async fn call(engine_on: bool, route: &str, org: &str, body: &str) -> (u16, serde_json::Value) {
        ENGINE_ON.with(|on| on.set(Some(engine_on)));
        let (path, user) = (
            Path(org.to_string()),
            Headers(UserEmail {
                user_id: "ann@example.com".to_string(),
            }),
        );
        let body = Bytes::from(body.to_string());
        let response = match route {
            "put" => put_mode(path, user, body).await,
            "pause" => pause(path, user, body).await,
            _ => resume(path, user, body).await,
        };
        let status = response.status().as_u16();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or_default())
    }

    #[tokio::test]
    async fn each_write_answers_its_status_and_only_a_real_change_records_a_row() {
        // `(can_change_mode, can_pause)` follow the grants the PUT and pause routes check.
        let admin = &[("settings", "PUT"), ("autoobserve", "POST")][..];
        for (who, grants, want) in [
            ("admin", admin, (true, true)),
            (
                "AutoObserve act only",
                &[("autoobserve", "POST")][..],
                (false, true),
            ),
            ("alert editor", &[("alerts", "PUT")][..], (false, false)),
            ("viewer", &[("autoobserve", "GET")][..], (false, false)),
        ] {
            let allows =
                |resource, method| std::future::ready(Ok(grants.contains(&(resource, method))));
            assert_eq!(permissions(allows).await.unwrap(), want, "{who}");
        }
        infra::db::create_table().await.unwrap();
        let org = format!("aomode{}", config::ider::generate().to_lowercase());
        let capture = audit::capture_changes();
        let long = format!(r#"{{"reason":"{}"}}"#, "x".repeat(501));
        // (engine on, route, body, status, change rows, field checked, its value)
        #[rustfmt::skip]
        let steps = [
            (true, "put", r#"{"mode":"later","revision":0}"#, 400, 0, "message", "Choose Advise, Ask, Auto or Full autopilot."),
            (true, "put", r#"{"mode":"ask"}"#, 400, 0, "message", "This request isn't valid."),
            (true, "put", r#"{"mode":"ask","revision":0,"x":1}"#, 400, 0, "message", "This request isn't valid."),
            (false, "put", r#"{"mode":"ask","revision":0}"#, 409, 0, "error", "autoobserve_unavailable"),
            (true, "pause", long.as_str(), 400, 0, "message", "Keep the reason to 500 characters or fewer."),
            (false, "pause", r#"{"reason":"deploy freeze"}"#, 200, 1, "effective_mode", "advise"),
            (false, "pause", "", 200, 0, "already", "true"),
            (true, "put", r#"{"mode":"ask","revision":0}"#, 409, 0, "message", "This setting changed since you opened it. Refresh and try again."),
            (true, "put", r#"{"mode":"ask","revision":1}"#, 200, 1, "mode", "ask"),
            (true, "put", r#"{"mode":"ask","revision":1}"#, 200, 0, "already", "true"),
            (true, "resume", "{}", 200, 1, "effective_mode", "ask"),
            (false, "resume", "", 200, 0, "already", "true"),
        ];
        for (on, route, body, status, rows, field, want) in steps {
            let (got, view) = call(on, route, &org, body).await;
            let step = format!("{route} {body} (engine on: {on})");
            assert_eq!(got, status, "{step}: {view}");
            let got_field = match &view[field] {
                serde_json::Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            assert_eq!(got_field, want, "{step}: {view}");
            let changes: Vec<_> = capture
                .take()
                .into_iter()
                .map(|row| row.v2)
                .filter(|r| r.object_type.as_deref() == Some("org_setting"))
                .collect();
            assert_eq!(changes.len(), rows, "{step}");
            if let Some(change) = changes.first() {
                assert_eq!(change.object_id.as_deref(), Some(AUDIT_OBJECT_ID), "{step}");
                assert_ne!(change.before, change.after, "{step}");
            }
        }
        // Changes from Slack are off by default, yet a pause from Slack still goes through.
        let slack = AuditCtx::new(ActorKind::User, "ann@example.com", Channel::Slack, "");
        #[rustfmt::skip]
        let from_slack = [
            ("pause", "", 200, "effective_mode", "advise"),
            ("resume", "", 403, "message", SLACK_CHANGES_OFF),
            ("put", r#"{"mode":"auto","revision":2}"#, 403, "message", SLACK_CHANGES_OFF),
        ];
        for (route, body, status, field, want) in from_slack {
            let (got, view) = audit_ctx::scope(slack.clone(), call(true, route, &org, body)).await;
            assert_eq!(
                (got, view[field].as_str()),
                (status, Some(want)),
                "{route} from Slack: {view}"
            );
        }
        // A fix target holding the fence keeps a pause from saving until its write is done.
        let held = org_mode::fence(&org).await.unwrap();
        let waited = std::time::Duration::from_millis(200);
        let blocked = tokio::time::timeout(waited, call(true, "pause", &org, "")).await;
        assert!(
            blocked.is_err(),
            "the pause saved while a target held the fence"
        );
        drop(held);
        let (got, view) = call(true, "pause", &org, "").await;
        assert_eq!((got, &view["effective_mode"]), (200, &"advise".into()));
    }
}

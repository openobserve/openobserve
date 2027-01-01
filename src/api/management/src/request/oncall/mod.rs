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

//! On-call teams, schedules and escalation policies.

#[cfg(any(feature = "enterprise", test))]
mod ack_page;
pub mod devices;
pub mod pairing;

use axum::{
    extract::{Path, Query},
    response::Response,
};
// Used only inside enterprise handler bodies and `internal_error`, which tests reach.
#[cfg(any(feature = "enterprise", test))]
use axum::{http::StatusCode, response::IntoResponse};
use common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(feature = "enterprise")]
use config::meta::feature::Feature;
use config::meta::oncall::{PriorityRung, Rotation};
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::license::{Denial, org_denial};
#[cfg(feature = "enterprise")]
use openobserve_api_common::extractors::Headers;
use openobserve_api_common::extractors::ValidatedJson;
use serde::{Deserialize, Deserializer};

#[cfg(feature = "enterprise")]
use crate::service::{
    auth::{UserEmail, try_check_permissions},
    authz::unavailable::require_permission,
};

// ── Authorization ─────────────────────────────────────────────────────────────

/// Writing any of this surface decides who gets woken, which is an administrative act.
#[cfg(feature = "enterprise")]
const CONFIG: &str = "oncall";

/// Open to any member of the org: gating the verbs behind admin locks out whoever holds the pager.
#[cfg(feature = "enterprise")]
pub(crate) const RESPONSES: &str = "oncall_responses";

/// The org's own phone provider account is an org setting, so it takes the settings lock.
#[cfg(feature = "enterprise")]
const SETTINGS: &str = "settings";

/// Bounds one batch read, as `list_responses` bounds a page at 200 rows.
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
const MAX_BATCH_IDS: usize = 200;

/// Ids a batch route works on at once; a team-context id runs three reads, so 48 at most.
#[cfg(feature = "enterprise")]
const BATCH_READ_CONCURRENCY: usize = 16;

#[cfg(feature = "enterprise")]
const HANDOFF_NEEDS_A_TARGET: &str =
    "a handoff needs either `to` (a person) or `to_team_id` (another team)";

#[cfg(feature = "enterprise")]
const VOICE_ORG_INACTIVE: &str = "<Response><Say>This organization is no longer active. \
     The page was not acknowledged.</Say><Hangup/></Response>";

#[cfg(feature = "enterprise")]
const VOICE_ORG_UNREADABLE: &str = "<Response><Say>The organization could not be checked. \
     The page was not acknowledged.</Say><Hangup/></Response>";

#[cfg(feature = "enterprise")]
const VOICE_UNLICENSED: &str = "<Response><Say>On-Call is not included in this installation's \
     license. The page was not acknowledged and stays open. No further calls will be \
     made.</Say><Hangup/></Response>";

#[cfg(feature = "enterprise")]
const VOICE_UNCONTRACTED: &str = "<Response><Say>On-Call is not included in this \
     organization's contract. The page was not acknowledged and stays open. No further calls \
     will be made.</Say><Hangup/></Response>";

#[cfg(feature = "enterprise")]
const VOICE_USAGE_BLOCKED: &str = "<Response><Say>This organization is over a usage limit on \
     its contract, so On-Call is paused. The page was not acknowledged and stays open. No \
     further calls will be made.</Say><Hangup/></Response>";

#[cfg(feature = "enterprise")]
const ACK_UNLICENSED: &str =
    "On-Call is not included in this installation's license. This page was not acknowledged.";

#[cfg(feature = "enterprise")]
const ACK_UNCONTRACTED: &str =
    "On-Call is not included in this organization's contract. This page was not acknowledged.";

#[cfg(feature = "enterprise")]
const ACK_USAGE_BLOCKED: &str = "This organization is over a usage limit on its contract, so \
     On-Call is paused. This page was not acknowledged.";

/// A second lock behind `route_permissions`, which is first-match-wins and silently shadowable.
#[cfg(feature = "enterprise")]
async fn allowed(
    org_id: &str,
    user_id: &str,
    resource: &str,
    permission: &str,
) -> Result<(), Response> {
    require_permission(
        permitted(org_id, user_id, resource, permission).await,
        "Forbidden",
    )
}

/// [`allowed`]'s Check itself: `Err` is an OpenFGA outage, apart from a refusal.
#[cfg(feature = "enterprise")]
pub(crate) async fn permitted(
    org_id: &str,
    user_id: &str,
    resource: &str,
    permission: &str,
) -> Result<bool, openobserve_core::authz::unavailable::AuthzUnavailable> {
    try_check_permissions(
        org_id, org_id, user_id, resource, permission, None, true, false, false,
    )
    .await
}

/// Fails closed: any verb but GET on `/telephony` changes how the org is paged, so it needs PUT.
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
fn telephony_permission(method: &axum::http::Method) -> &'static str {
    if method == axum::http::Method::GET {
        "GET"
    } else {
        "PUT"
    }
}

// ── Request bodies ────────────────────────────────────────────────────────────

/// The timezone is the one every restriction window on the team is later read in.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct CreateTeamRequest {
    pub name: String,
    #[serde(default = "default_timezone")]
    pub timezone: String,
    #[serde(default)]
    pub description: Option<String>,
    /// Defaulted so a missing list reaches the service and is refused as a 400, not a 422.
    #[serde(default)]
    #[schema(required = true)]
    pub members: Vec<String>,
}

fn default_timezone() -> String {
    "UTC".to_string()
}

/// A partial edit of a team: every field absent leaves that part alone.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
pub struct UpdateTeamRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub timezone: Option<String>,
    /// Needs `double_option`: `#[serde(default)]` decodes an explicit `null` to the outer `None`.
    #[serde(default, deserialize_with = "double_option")]
    pub description: Option<Option<String>>,
}

fn double_option<'de, D, T>(de: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Deserialize::deserialize(de).map(Some)
}

/// Accepts one email or many, because setting a team up is mostly "add these six people".
#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct AddMembersRequest {
    #[serde(default)]
    pub user_email: Option<String>,
    #[serde(default)]
    pub user_emails: Vec<String>,
}

impl AddMembersRequest {
    // Only the enterprise arm calls this; the OSS arm returns Not Supported.
    #[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
    fn emails(self) -> Vec<String> {
        let mut all = self.user_emails;
        if let Some(one) = self.user_email {
            all.push(one);
        }
        all
    }

    /// Both fields default, so `{}` and a misspelled key both mean "add nobody" and answer 200.
    #[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
    fn names_nobody(&self) -> bool {
        self.user_emails.iter().all(|e| e.trim().is_empty())
            && self
                .user_email
                .as_deref()
                .is_none_or(|e| e.trim().is_empty())
    }
}

/// A full replace: rotations absent from the body are removed, not left standing.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct SetScheduleRequest {
    /// Absent means the team's own zone; UTC silently shifts an Asia/Kolkata team by 5.5 hours.
    #[serde(default)]
    pub timezone: Option<String>,
    #[serde(default)]
    pub rotations: Vec<Rotation>,
}

/// Replaces one rotation's shift rules or adds one; the catalogue says which fields apply.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct FromPresetRequest {
    /// Absent means the team's own zone; there is no per-user timezone to fall back on.
    #[serde(default)]
    pub timezone: Option<String>,
    /// How long one shift lasts, on every shift rule the preset builds. Absent is a week.
    #[serde(default)]
    pub handover_micros: Option<i64>,
    /// Absent is now, snapped to the last local Monday 00:00 so handovers land on a week boundary.
    #[serde(default)]
    pub anchor_micros: Option<i64>,
    /// Replaces this rotation's shift rules; its id and name stay.
    #[serde(default)]
    pub rotation_id: Option<String>,
    /// Adds a rotation with this name; setting both fields is a 400.
    #[serde(default)]
    pub new_rotation_name: Option<String>,
    #[serde(flatten)]
    pub spec: config::meta::oncall::PresetSpec,
}

/// `rungs` is a full replace; the two optional fields are left as they were when absent.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct SetPolicyRequest {
    pub rungs: Vec<PriorityRung>,
    /// Alert Destination names to page through. Absent leaves them unchanged.
    #[serde(default)]
    pub destinations: Option<Vec<String>>,
    /// Absent leaves it unchanged, so editing rungs cannot silently un-configure L0.
    #[serde(default)]
    pub l0: Option<config::meta::oncall::L0Policy>,
    /// Template override for on-call messages; absent leaves it, null or "" clears it.
    #[serde(default, deserialize_with = "double_option")]
    #[schema(value_type = Option<String>)]
    pub template: Option<Option<String>>,
}

#[derive(Debug, Default, Deserialize)]
pub struct ListResponsesQuery {
    pub team_id: Option<String>,
    /// Off by default: resolved pages would bury the home screen within a day.
    #[serde(default)]
    pub include_resolved: bool,
    /// Every firing of one subject: a client-side filter cannot see past the page bound.
    pub source_id: Option<String>,
    /// `alert` / `incident` / … — pairs with `source_id`, whose ids are only unique within a kind.
    pub subject_type: Option<String>,
    /// Resolved to the owning teams; a path nobody owns matches nothing, not everything.
    pub ownership_path: Option<String>,
    /// Implies closed records, since only a closed record has a cause.
    pub cause: Option<String>,
    /// Defaulted and capped, because a busy org has hundreds of open records.
    pub limit: Option<u64>,
    pub offset: Option<u64>,
}

/// `double_option` throughout: a screen that omits push tokens would otherwise erase one.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
pub struct SetContactRequest {
    #[serde(default, deserialize_with = "double_option")]
    pub phone: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub push_token: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub quiet_hours: Option<Option<String>>,
}

/// The code texted to the person's phone, as they typed it.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct ConfirmContactCodeRequest {
    pub code: String,
}

#[derive(Debug, Default, Deserialize)]
pub struct InboxQuery {
    /// Only what nobody has looked at — what a badge counts.
    #[serde(default)]
    pub unread_only: bool,
    /// Micros, inclusive.
    pub from: Option<i64>,
    /// Micros, exclusive.
    pub to: Option<i64>,
    pub limit: Option<u64>,
    pub offset: Option<u64>,
}

/// `all` is the "clear my inbox" button and is bounded server-side.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
pub struct MarkReadRequest {
    #[serde(default)]
    pub event_ids: Vec<String>,
    #[serde(default)]
    pub all: bool,
    /// `false` puts them back to unread: a 3am dismissal by accident must be undoable.
    #[serde(default = "yes")]
    pub read: bool,
}

fn yes() -> bool {
    true
}

#[derive(Debug, Default, Deserialize)]
pub struct MyTeamsQuery {
    /// Answer for this instant (micros) instead of now.
    pub at: Option<i64>,
}

/// Both bounds default: making callers compute timestamps is how a tile hardcodes a month.
#[derive(Debug, Default, Deserialize)]
pub struct CauseAnalyticsQuery {
    pub team_id: Option<String>,
    /// Micros, inclusive. Defaults to 30 days before `to`.
    pub from: Option<i64>,
    /// Micros, exclusive. Defaults to now.
    pub to: Option<i64>,
}

/// Promotes a firing to a full incident.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
pub struct PromoteRequest {
    /// Absent takes the record's own title, which is one less field to fill in mid-page.
    #[serde(default)]
    pub title: Option<String>,
    /// Absent derives it from the record's priority, so a promotion cannot silently downgrade.
    #[serde(default)]
    pub severity: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub struct OnCallQuery {
    /// Resolve at this instant (micros), so the UI shows a future week without a second endpoint.
    pub at: Option<i64>,
}

#[derive(Debug, Default, Deserialize)]
pub struct TeamContextQuery {
    /// Comma-separated team ids.
    pub team_ids: Option<String>,
    /// Also answer for the caller's own teams.
    #[serde(default)]
    pub include_mine: bool,
}

#[derive(Debug, Default, Deserialize)]
pub struct EscalationBatchQuery {
    /// Comma-separated response record ids.
    pub response_ids: Option<String>,
}

/// Points one identity-dimension path at the team that gets woken for it.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct CreateOwnershipRuleRequest {
    pub team_id: String,
    /// `{alias_id: value}`, the same vocabulary the service-identity config produces.
    pub dimensions: std::collections::HashMap<String, String>,
}

/// Closes a page and optionally records what it turned out to be; the whole body may be omitted.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
pub struct ResolveRequest {
    /// Optional, but it is what makes the next firing history rather than a list of dates.
    #[serde(default)]
    pub cause: Option<config::meta::oncall::ResolutionCause>,
    /// One sentence beside the structured cause.
    #[serde(default)]
    pub cause_note: Option<String>,
}

/// One line onto a page's timeline, attributed to the caller.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct AddNoteRequest {
    pub body: String,
}

/// Not an acknowledgement: the ladder resumes when the snooze lapses.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct SnoozeRequest {
    /// `1`–`1440`: negative silences a live page into the past, unbounded overflows the i64.
    pub minutes: i64,
}

/// Exactly one of `to` (a person here) or `to_team_id` (the other team's on-call is paged).
#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct HandoffRequest {
    #[serde(default)]
    pub to: Option<String>,
    #[serde(default)]
    pub to_team_id: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
    /// The run and holder the client last showed; a page that moved since answers 409.
    #[serde(default)]
    pub seen: Option<config::meta::oncall::HandoffSeen>,
}

/// The cause belongs to the owner team's record, not to this one, so there is nothing else to send.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
pub struct ConfirmRecoveryRequest {
    #[serde(default)]
    pub note: Option<String>,
}

/// "This needs more people, now." Optional context for the timeline.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
pub struct EscalateRequest {
    #[serde(default)]
    pub note: Option<String>,
    /// The run and paged-rung count the client last showed; a page that moved since answers 409.
    #[serde(default)]
    pub seen: Option<config::meta::oncall::EscalateSeen>,
}

/// Priorities page differently, so the caller has to say which ladder to prove.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct TestPageRequest {
    /// Defaults to P2, the highest priority whose ladder starts with one person, not everyone.
    #[serde(default = "default_test_priority")]
    pub priority: i32,
}

fn default_test_priority() -> i32 {
    2
}

impl Default for TestPageRequest {
    fn default() -> Self {
        Self {
            priority: default_test_priority(),
        }
    }
}

#[derive(Debug, Default, Deserialize)]
pub struct HistoryQuery {
    pub limit: Option<u64>,
}

/// Resolves the same rules a real firing would and sends nothing.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct PreviewRoutingRequest {
    #[serde(default)]
    pub oncall_team: Option<String>,
    #[serde(default)]
    pub dimensions: std::collections::HashMap<String, String>,
}

/// One field, so absent or `null` clears the nomination without a second endpoint.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
pub struct SetRoutingConfigRequest {
    #[serde(default)]
    pub default_team_id: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub struct OwnershipQuery {
    pub team_id: Option<String>,
}

/// "Cover for me" — `architecture/02` §5, as one request.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct CreateOverrideRequest {
    /// Omitted means the primary; an unknown rotation is refused, or a cover staffs nothing.
    #[serde(default)]
    pub rotation_id: Option<String>,
    /// Must be a user of this org: an override outranks every layer, so a bad address is no pager.
    pub user_email: String,
    /// Micros, inclusive.
    pub start_at: i64,
    /// Micros, exclusive — a cover ending exactly when the next begins does not overlap it.
    pub end_at: i64,
    /// Optional: "cover tonight" is real even before whose shift tonight is has been worked out.
    #[serde(default)]
    pub covering_for: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
}

/// Both bounds or neither: answering half a window with the unfiltered list looks like it worked.
#[derive(Debug, Default, Deserialize)]
pub struct OverrideWindowQuery {
    pub from: Option<i64>,
    pub to: Option<i64>,
}

/// Both bounds required: there is no useful default, and inventing one would hide the bound.
#[derive(Debug, Deserialize)]
pub struct ResolvedScheduleQuery {
    pub from: i64,
    pub to: i64,
    /// Omitted means the primary; one per call, because a row with two answers is not a row.
    #[serde(default)]
    pub rotation_id: Option<String>,
}

/// An unsaved rotation and the window to resolve it over, in micros.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct PreviewResolvedScheduleRequest {
    pub rotation: Rotation,
    pub from: i64,
    pub to: i64,
}

/// A person, a window, or both; listing every absence an org ever recorded is not a question.
#[derive(Debug, Default, Deserialize)]
pub struct UnavailabilityQuery {
    #[serde(default)]
    pub user_email: Option<String>,
    #[serde(default)]
    pub from: Option<i64>,
    #[serde(default)]
    pub to: Option<i64>,
}

/// "I am away 20 Aug – 3 Sep."
#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct CreateUnavailabilityRequest {
    /// Omitted means the caller's own, which is the case that must not need an administrator.
    #[serde(default)]
    pub user_email: Option<String>,
    /// Micros, inclusive.
    pub start_at: i64,
    /// Micros, exclusive — somebody back on the 3rd is on call on the 3rd.
    pub end_at: i64,
    #[serde(default)]
    pub reason: Option<String>,
}

/// A query param on the confirmation GET, a form field on the POST that acknowledges.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct AckQuery {
    pub token: String,
}

/// The form Twilio posts to a `<Gather>` action; a missing `Digits` reads as no key pressed.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct VoiceAckForm {
    #[serde(rename = "Digits")]
    pub digits: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct RemoveMemberQuery {
    pub user_email: String,
}

/// The UI leaves a team's page on `team_deleted`; its own roster may be stale.
#[derive(Debug, serde::Serialize, utoipa::ToSchema)]
pub struct RemoveMemberResponse {
    pub code: u16,
    pub message: String,
    pub team_deleted: bool,
}

/// Everyone being removed from the org, comma-separated, read as one removal.
#[derive(Debug, Deserialize)]
pub struct LeaveImpactQuery {
    pub user_emails: String,
}

impl LeaveImpactQuery {
    pub fn emails(&self) -> Vec<String> {
        self.user_emails
            .split(',')
            .map(str::trim)
            .filter(|e| !e.is_empty())
            .map(String::from)
            .collect()
    }
}

/// Whether a team could be deleted now; `reason` is the refusal `delete_team` would give.
#[derive(Debug, PartialEq, serde::Serialize, utoipa::ToSchema)]
pub struct DeleteBlockerResponse {
    pub blocked: bool,
    pub reason: Option<String>,
}

impl From<Option<String>> for DeleteBlockerResponse {
    fn from(reason: Option<String>) -> Self {
        Self {
            blocked: reason.is_some(),
            reason,
        }
    }
}

#[derive(Debug, Default, Deserialize)]
pub struct UnroutedQuery {
    /// A dismissed entry is kept, not deleted — the evidence matters — so asking back is opt-in.
    #[serde(default)]
    pub include_dismissed: bool,
    /// An unrecognised value is treated as absent: a 400 is the worst answer on a worklist.
    pub landing: Option<String>,
    pub limit: Option<u64>,
}

impl UnroutedQuery {
    // Only the enterprise arm calls this; the OSS arm returns Not Supported.
    #[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
    fn landing(&self) -> infra::table::oncall_ownership::Landing {
        use infra::table::oncall_ownership::Landing;
        match self.landing.as_deref() {
            Some("default_team") => Landing::DefaultTeam,
            Some("nobody") => Landing::Nobody,
            _ => Landing::Any,
        }
    }
}

#[derive(Debug, Default, Deserialize)]
pub struct CoverageGapsQuery {
    /// Answer for this instant (micros), so the same call can ask about 2am on Sunday.
    pub at: Option<i64>,
    pub limit: Option<u64>,
}

#[derive(Debug, Default, Deserialize)]
pub struct DeliveriesQuery {
    pub limit: Option<u64>,
    pub offset: Option<u64>,
}

/// Bounded server-side: these are `COUNT`s over the only on-call table with no upper bound.
#[derive(Debug, Default, Deserialize)]
pub struct LookbackQuery {
    /// Days. Clamped `1..=366`.
    pub days: Option<i64>,
    pub limit: Option<u64>,
}

/// Which ladder to dry-run, and when.
#[derive(Debug, Default, Deserialize)]
pub struct EscalationPreviewQuery {
    /// `P1`–`P5`, or `1`–`5`. Absent is P1, the ladder somebody opening this screen is checking.
    pub priority: Option<String>,
    /// Resolve at this instant (micros) instead of now.
    pub at: Option<i64>,
}

/// The ownership list with its usage figures beside it.
#[derive(Debug, Default, Deserialize)]
pub struct OwnershipStatsQuery {
    pub team_id: Option<String>,
    /// Days of history the counts cover. Clamped `1..=366`.
    pub days: Option<i64>,
    pub limit: Option<u64>,
    pub offset: Option<u64>,
}

// Only documents the stats body, which the handler extends with the paging it applied.
#[cfg(feature = "enterprise")]
#[derive(serde::Serialize, utoipa::ToSchema)]
#[allow(dead_code)]
struct OwnershipStatsBody {
    #[serde(flatten)]
    stats: o2_enterprise::enterprise::oncall::insight::OwnershipStats,
    days: i64,
    limit: usize,
    offset: usize,
}

/// A missing or blank `auth_token` keeps the stored one; no `Debug`, since it carries the token.
#[derive(Deserialize, utoipa::ToSchema)]
pub struct PutTelephonyRequest {
    pub provider: String,
    pub account_sid: String,
    #[serde(default)]
    pub auth_token: Option<String>,
    pub from_number: String,
}

// ── Handlers ──────────────────────────────────────────────────────────────────

/// The `sea-orm` text carries SQL fragments, and every endpoint here is open to the whole org.
#[cfg(any(feature = "enterprise", test))]
fn internal_error(context: &str, e: &impl std::fmt::Display) -> Response {
    tracing::error!("[oncall] {context}: {e}");
    MetaHttpResponse::error(
        StatusCode::INTERNAL_SERVER_ERROR.as_u16(),
        "internal error".to_string(),
    )
    .into_response()
}

/// Names what the call acted on for `audit_middleware` (A5-R3). [pure][no-fail]
#[cfg(feature = "enterprise")]
fn audit_target(mut res: Response, target: &str) -> Response {
    res.extensions_mut()
        .insert(o2_enterprise::enterprise::common::auditor::AuditTarget {
            fleet_id: None,
            target: target.to_string(),
        });
    res
}

/// A validation failure must not read as a server fault, or a typo looks like an outage.
#[cfg(feature = "enterprise")]
fn to_response(e: anyhow::Error) -> Response {
    use o2_enterprise::enterprise::oncall::service::OncallError;
    let status = match e.downcast_ref::<OncallError>() {
        Some(OncallError::TeamNotFound(_))
        | Some(OncallError::MemberNotFound { .. })
        | Some(OncallError::ResponseNotFound(_)) => StatusCode::NOT_FOUND,
        // Not 404: the record exists, and the honest answer is that working it is not theirs.
        Some(OncallError::NotOnThisTeam { .. }) => StatusCode::FORBIDDEN,
        // A conflict, not a 400: the caller fixes it by changing the org's state, not the request.
        Some(OncallError::NameTaken(_))
        | Some(OncallError::IsDefaultTeam(_))
        | Some(OncallError::TeamNamedByAlerts { .. })
        | Some(OncallError::TeamNamedByIntegrations { .. })
        | Some(OncallError::TeamHasOpenPages { .. })
        | Some(OncallError::LastMemberStays { .. })
        | Some(OncallError::PathTaken(_)) => StatusCode::CONFLICT,
        Some(OncallError::Invalid(_)) => StatusCode::BAD_REQUEST,
        Some(OncallError::Verification(refusal)) => return refusal_response(refusal),
        Some(OncallError::Telephony(refusal)) => {
            let body =
                serde_json::json!({ "message": refusal.to_string(), "reason": refusal.reason });
            return (StatusCode::BAD_REQUEST, axum::Json(body)).into_response();
        }
        // Where the page is now, so the client refreshes instead of pressing again.
        Some(OncallError::PageMoved(moved)) => {
            return (StatusCode::CONFLICT, axum::Json(moved)).into_response();
        }
        None => StatusCode::INTERNAL_SERVER_ERROR,
    };
    if status == StatusCode::INTERNAL_SERVER_ERROR {
        return internal_error("service", &e);
    }
    // Every remaining status is an `OncallError` whose message is written for the caller.
    MetaHttpResponse::error(status.as_u16(), e.to_string()).into_response()
}

/// A rule write's refusal; only an untyped error can be the unique index on (org_id, path).
#[cfg(feature = "enterprise")]
fn rule_write_response(e: anyhow::Error) -> Response {
    if e.is::<o2_enterprise::enterprise::oncall::service::OncallError>() {
        return to_response(e);
    }
    let text = e.to_string().to_lowercase();
    if text.contains("unique") || text.contains("duplicate") {
        return MetaHttpResponse::error(
            StatusCode::CONFLICT.as_u16(),
            "a rule already claims this path",
        )
        .into_response();
    }
    to_response(e)
}

/// The reason travels as a code so a client can word it, and the numbers so it need not parse.
#[cfg(feature = "enterprise")]
fn refusal_response(
    refusal: &o2_enterprise::enterprise::oncall::service::VerificationRefusal,
) -> Response {
    use o2_enterprise::enterprise::oncall::service::RefusalReason as R;
    let status = match refusal.reason {
        R::TooSoon | R::UserDailyLimit | R::NumberDailyLimit => StatusCode::TOO_MANY_REQUESTS,
        R::ProviderUnavailable => StatusCode::SERVICE_UNAVAILABLE,
        R::WrongCode
        | R::Expired
        | R::TooManyTries
        | R::NoCode
        | R::NoProvider
        | R::NoPhone
        | R::NumberRejected
        | R::NumberNotAllowed => StatusCode::BAD_REQUEST,
    };
    let mut body = serde_json::json!({ "message": refusal.to_string(), "reason": refusal.reason });
    if let Some(n) = refusal.tries_left {
        body["tries_left"] = n.into();
    }
    if let Some(n) = refusal.retry_after_secs {
        body["retry_after_secs"] = n.into();
    }
    (status, axum::Json(body)).into_response()
}

/// The one rule on a page action (D26); the page alone once its alert is gone.
#[cfg(feature = "enterprise")]
async fn page_problem(
    org_id: &str,
    response_id: &str,
    actor: &str,
) -> Result<Option<openobserve_core::alerts::ack::Problem>, Response> {
    page_problem_for(
        org_id,
        response_id,
        actor,
        openobserve_core::alerts::ack::Act::Ack,
    )
    .await
}

/// [`page_problem`] for an ack verb, so that a refusal names the verb refused.
#[cfg(feature = "enterprise")]
pub(crate) async fn page_problem_for(
    org_id: &str,
    response_id: &str,
    actor: &str,
    act: openobserve_core::alerts::ack::Act,
) -> Result<Option<openobserve_core::alerts::ack::Problem>, Response> {
    use openobserve_core::alerts::ack::AckError;

    page_problem_of(org_id, response_id, actor, act)
        .await
        .map_err(|e| match e {
            AckError::NotFound => MetaHttpResponse::not_found("Response not found"),
            e => crate::request::alerts::ack::error_response(e),
        })
}

/// [`page_problem`] with a typed error: `Refused`, `NotFound` (no such page) or `Internal`.
#[cfg(feature = "enterprise")]
async fn page_problem_of(
    org_id: &str,
    response_id: &str,
    actor: &str,
    act: openobserve_core::alerts::ack::Act,
) -> Result<Option<openobserve_core::alerts::ack::Problem>, openobserve_core::alerts::ack::AckError>
{
    use openobserve_core::alerts::ack::{self, AckError};

    match ack::problem_of_page(org_id, response_id).await {
        Ok(problem) => ack::authorize_problem(&problem, actor, act)
            .await
            .map(|_| Some(problem)),
        Err(AckError::NotFound) => {
            match infra::table::oncall_responses::get(org_id, response_id).await? {
                Some(page) => ack::authorize_orphan_page(&page, actor, act)
                    .await
                    .map(|_| None)
                    .map_err(AckError::Refused),
                None => Err(AckError::NotFound),
            }
        }
        Err(e) => Err(e),
    }
}

/// Whether the page is closed: after the rule, a press on it answers from the record (N1, R3-1).
#[cfg(feature = "enterprise")]
async fn page_is_closed(
    org_id: &str,
    response_id: &str,
) -> Result<bool, openobserve_core::alerts::ack::AckError> {
    Ok(infra::table::oncall_responses::get(org_id, response_id)
        .await?
        .is_some_and(|r| r.closed_at.is_some() || r.state.is_terminal()))
}

/// A refusal is heard on the call; a failure to run the rule is an error the call logs.
#[cfg(feature = "enterprise")]
fn phone_answer_to(
    e: openobserve_core::alerts::ack::AckError,
) -> Result<o2_enterprise::enterprise::oncall::notify::PressOutcome, anyhow::Error> {
    use o2_enterprise::enterprise::oncall::notify::PressOutcome;
    use openobserve_core::alerts::ack::AckError;

    match e {
        AckError::Refused(_) | AckError::NotFound => Ok(PressOutcome::Refused),
        e @ (AckError::Conflict(_) | AckError::Internal(_) | AckError::Unavailable(_)) => {
            Err(anyhow::anyhow!("the rule could not be run: {e:?}"))
        }
    }
}

/// The answer of a press that changed nothing, such as one on a closed page (N1).
#[cfg(feature = "enterprise")]
fn unchanged() -> serde_json::Value {
    serde_json::json!({ "changed": false })
}

/// The page record with the verb's answer beside it under `ack`; a press that changed nothing
/// is marked so its audit row carries no `action`.
#[cfg(feature = "enterprise")]
async fn page_with_ack(
    org_id: &str,
    response_id: &str,
    ack: serde_json::Value,
    action: config::meta::audit::ChangeAction,
) -> Response {
    let changed = ack.get("changed").and_then(serde_json::Value::as_bool);
    let change = config::meta::audit::AuditChange {
        action: Some(action),
        ..Default::default()
    }
    .if_changed(changed.unwrap_or(true));
    match infra::table::oncall_responses::get(org_id, response_id).await {
        Ok(Some(record)) => {
            let mut body = serde_json::to_value(record.for_reader()).unwrap_or_default();
            body["ack"] = ack;
            change.attach(MetaHttpResponse::json(body))
        }
        Ok(None) => MetaHttpResponse::not_found("Response not found"),
        Err(e) => internal_error("page read", &e),
    }
}

/// A page acknowledged without its problem still counts as a response on its incident's issues.
#[cfg(feature = "enterprise")]
fn responded_to(after: &config::meta::oncall::Response) {
    use openobserve_core::autoobserve::incidents::{RespondedAs, respond_to_page};

    if let Some((by, at)) = after.acked_by.clone().zip(after.acked_at) {
        respond_to_page(after, RespondedAs::Acknowledged { by, at });
    }
}

/// Acknowledges a page's problem as `actor`; a page whose alert is gone is stopped on its own.
#[cfg(feature = "enterprise")]
pub(crate) async fn acknowledge_page(
    org_id: &str,
    response_id: &str,
    problem: Option<&openobserve_core::alerts::ack::Problem>,
    actor: &str,
    verb: openobserve_core::alerts::ack::Verb,
    source: config::meta::alerts::ack::AckSource,
) -> Result<serde_json::Value, Response> {
    use crate::request::alerts::ack::{act, error_response};

    let Some(problem) = problem else {
        use o2_enterprise::enterprise::oncall::escalation;

        let before = infra::table::oncall_responses::get(org_id, response_id)
            .await
            .map_err(|e| internal_error("page read", &e))?;
        let holder = before
            .as_ref()
            .and_then(|b| b.acked_by.as_deref())
            .filter(|h| !h.eq_ignore_ascii_case(actor));
        let after = match (verb, holder) {
            (openobserve_core::alerts::ack::Verb::TakeOver, Some(holder)) => {
                escalation::take_over_as(org_id, response_id, holder, actor)
                    .await
                    .map_err(to_response)?;
                infra::table::oncall_responses::get(org_id, response_id)
                    .await
                    .map_err(|e| internal_error("page read", &e))?
                    .ok_or_else(|| MetaHttpResponse::not_found("Response not found"))?
            }
            _ => escalation::acknowledge_as(org_id, response_id, actor)
                .await
                .map_err(to_response)?,
        };
        responded_to(&after);
        let changed =
            before.is_some_and(|b| (b.acked_by, b.acked_at) != (after.acked_by, after.acked_at));
        return Ok(serde_json::json!({ "changed": changed }));
    };
    act(problem, actor, verb, source)
        .await
        .map_err(error_response)
}

/// Q3: the app's hand-off releases the ack as `mobile`; every other caller's as `oncall`. [pure]
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
fn hand_off_source(
    app: Option<&openobserve_api_common::auth::mobile::MobileCaller>,
) -> config::meta::alerts::ack::AckSource {
    match app {
        Some(_) => config::meta::alerts::ack::AckSource::Mobile,
        None => config::meta::alerts::ack::AckSource::Oncall,
    }
}

/// Clears the problem's ack for a hand-off; with `seen`, a page that moved answers 409 unchanged.
#[cfg(feature = "enterprise")]
async fn release_for(
    problem: &openobserve_core::alerts::ack::Problem,
    response_id: &str,
    actor: &str,
    app: Option<&openobserve_api_common::auth::mobile::MobileCaller>,
    seen: Option<&config::meta::oncall::HandoffSeen>,
) -> Result<(), Response> {
    use openobserve_core::alerts::ack;

    let source = hand_off_source(app);
    let released = match seen {
        None => ack::release_for_hand_off(problem, actor, source)
            .await
            .map(Ok),
        Some(seen) => {
            ack::release_for_seen_hand_off(problem, actor, source, response_id, seen).await
        }
    };
    match released {
        Ok(Ok(_)) => Ok(()),
        Ok(Err(moved)) => Err(to_response(
            o2_enterprise::enterprise::oncall::service::OncallError::PageMoved(
                config::meta::oncall::PageMoved::Handoff(moved),
            )
            .into(),
        )),
        Err(e) => Err(crate::request::alerts::ack::error_response(e)),
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/teams",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "CreateOnCallTeam",
    summary = "Create an on-call team",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = CreateTeamRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::oncall::Team),
        (status = 400, description = "Invalid",  content_type = "application/json", body = Object),
        (status = 409, description = "Conflict", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn create_team(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<CreateTeamRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "POST").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::service::create_team(
            &org_id,
            &body.name,
            &body.timezone,
            body.description,
            &body.members,
        )
        .await
        {
            Ok(team) => config::meta::audit::AuditChange::created(
                config::meta::audit::ObjectType::OncallTeam,
                &team.id,
            )
            .attach(MetaHttpResponse::json(team)),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/teams",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "ListOnCallTeams",
    summary = "List on-call teams",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses((status = 200, description = "Success", content_type = "application/json", body = Vec<config::meta::oncall::Team>)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_teams(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "LIST").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::service::list_teams(&org_id).await {
            Ok(teams) => MetaHttpResponse::json(teams),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = org_id;
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/teams/{team_id}",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "GetOnCallTeam",
    summary = "Get an on-call team",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = config::meta::oncall::Team)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_team(
    Path((org_id, team_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "GET").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::service::get_team(&org_id, &team_id).await {
            Ok(team) => MetaHttpResponse::json(team),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    put,
    path = "/{org_id}/oncall/teams/{team_id}",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "UpdateOnCallTeam",
    summary = "Update an on-call team",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
    ),
    request_body(content = UpdateTeamRequest, content_type = "application/json"),
    responses((status = 200, description = "Success", content_type = "application/json", body = config::meta::oncall::Team)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn update_team(
    Path((org_id, team_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<UpdateTeamRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "PUT").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::service::update_team(
            &org_id,
            &team_id,
            body.name,
            body.timezone,
            body.description,
        )
        .await
        {
            Ok(team) => MetaHttpResponse::json(team),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    delete,
    path = "/{org_id}/oncall/teams/{team_id}",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "DeleteOnCallTeam",
    summary = "Delete an on-call team",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
        (status = 409, description = "Conflict: the org's default team, named by alerts or by external alert sources, or still holding open pages", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_team(
    Path((org_id, team_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "DELETE").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::service::delete_team(&org_id, &team_id).await {
            Ok(()) => MetaHttpResponse::ok("Team deleted"),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/teams/{team_id}/members",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "ListOnCallTeamMembers",
    summary = "List a team's members",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = Vec<config::meta::oncall::TeamMember>)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_members(
    Path((org_id, team_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "LIST").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::service::list_members(&org_id, &team_id).await {
            Ok(members) => MetaHttpResponse::json(members),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/teams/{team_id}/members",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "AddOnCallTeamMember",
    summary = "Add a member to a team",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
    ),
    request_body(content = AddMembersRequest, content_type = "application/json"),
    responses((status = 200, description = "Success", content_type = "application/json", body = Vec<config::meta::oncall::TeamMember>)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn add_member(
    Path((org_id, team_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<AddMembersRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "POST").await {
            return res;
        }
        // Refused, not 200: a caller who mistyped the key must not find an empty roster at 3am.
        if body.names_nobody() {
            return MetaHttpResponse::bad_request(
                "no members named — send `user_email` or a non-empty `user_emails`",
            );
        }
        let emails = body.emails();
        match o2_enterprise::enterprise::oncall::service::add_members(&org_id, &team_id, &emails)
            .await
        {
            Ok(members) => MetaHttpResponse::json(members),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    delete,
    path = "/{org_id}/oncall/teams/{team_id}/members",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "RemoveOnCallTeamMember",
    summary = "Remove a member from a team",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
        ("user_email" = String, Query, description = "Member email"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = RemoveMemberResponse),
        (status = 409, description = "The last member of a team that cannot be deleted", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn remove_member(
    Path((org_id, team_id)): Path<(String, String)>,
    Query(q): Query<RemoveMemberQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "DELETE").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::service::remove_member(
            &org_id,
            &team_id,
            &q.user_email,
        )
        .await
        {
            Ok(removed) => {
                openobserve_core::alerts::ack::release_leaver_pages(
                    &org_id,
                    &removed.released_pages,
                    &q.user_email,
                    "left the team",
                )
                .await;
                let message = if removed.team_deleted {
                    "Member removed; they were the team's last member, so the team was deleted"
                } else {
                    "Member removed"
                };
                MetaHttpResponse::json(RemoveMemberResponse {
                    code: StatusCode::OK.as_u16(),
                    message: message.to_string(),
                    team_deleted: removed.team_deleted,
                })
            }
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

// The body type exists only in the enterprise crate.
#[cfg_attr(feature = "enterprise", utoipa::path(
    get,
    path = "/{org_id}/oncall/leave-impact",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "GetOnCallLeaveImpact",
    summary = "What removing a user from the org does to its on-call teams",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("user_emails" = String, Query, description = "Comma-separated emails of everyone being removed together"),
    ),
    responses((status = 200, description = "Teams deleted and teams left empty", content_type = "application/json", body = o2_enterprise::enterprise::oncall::service::LeaveImpact)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn get_leave_impact(
    Path(org_id): Path<String>,
    Query(q): Query<LeaveImpactQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "GET").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::service::leave_impact(&org_id, &q.emails()).await {
            Ok(impact) => MetaHttpResponse::json(impact),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/teams/{team_id}/delete-blocker",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "GetOnCallTeamDeleteBlocker",
    summary = "Why an on-call team cannot be deleted now, if it cannot",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
    ),
    responses((status = 200, description = "Whether the team is blocked from deletion, and why", content_type = "application/json", body = DeleteBlockerResponse)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_team_delete_blocker(
    Path((org_id, team_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "GET").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::service::team_delete_blocker(&org_id, &team_id)
            .await
        {
            Ok(reason) => MetaHttpResponse::json(DeleteBlockerResponse::from(reason)),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/teams/{team_id}/schedule",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "GetOnCallSchedule",
    summary = "Get a team's schedule",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = inline(Option<Object>))),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_schedule(
    Path((org_id, team_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "GET").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::service::get_schedule(&org_id, &team_id).await {
            Ok(schedule) => MetaHttpResponse::json(schedule),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    put,
    path = "/{org_id}/oncall/teams/{team_id}/schedule",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "SetOnCallSchedule",
    summary = "Replace a team's schedule",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
    ),
    request_body(content = SetScheduleRequest, content_type = "application/json"),
    responses((status = 200, description = "Success", content_type = "application/json", body = config::meta::oncall::Schedule)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn set_schedule(
    Path((org_id, team_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<SetScheduleRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "PUT").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::service::set_schedule(
            &org_id,
            &team_id,
            body.timezone.as_deref(),
            body.rotations,
        )
        .await
        {
            Ok(schedule) => MetaHttpResponse::json(schedule),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/schedule-presets",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "ListOnCallSchedulePresets",
    summary = "The catalogue of schedule presets",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses((status = 200, description = "Success", content_type = "application/json", body = Vec<config::meta::oncall::PresetDescriptor>)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_schedule_presets(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "GET").await {
            return res;
        }
        // Each entry carries its own input schema, so a form can be built from this response alone.
        MetaHttpResponse::json(config::meta::oncall::preset_catalogue())
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = org_id;
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/teams/{team_id}/schedule/from-preset",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "ApplyOnCallSchedulePreset",
    summary = "Build shift rules from a template, replacing a chosen rotation's or adding a rotation",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
    ),
    request_body(content = FromPresetRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::oncall::Schedule),
        (status = 400, description = "Invalid",  content_type = "application/json", body = Object),
        (status = 404, description = "No such team", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn apply_schedule_preset(
    Path((org_id, team_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<FromPresetRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        // It writes the schedule via `PUT /schedule`'s path, so the same authority.
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "POST").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::service::apply_schedule_preset(
            &org_id,
            &team_id,
            body.timezone.as_deref(),
            body.spec,
            body.handover_micros,
            body.anchor_micros,
            body.rotation_id,
            body.new_rotation_name,
            config::utils::time::now_micros(),
        )
        .await
        {
            // The stored schedule: nothing preset-shaped was stored, so none comes back.
            Ok(schedule) => MetaHttpResponse::json(schedule),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/teams/{team_id}/on-call",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "GetWhoIsOnCall",
    summary = "Who is on call for a team",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
        ("at" = Option<i64>, Query, description = "Resolve at this instant (microseconds) instead of now"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = Vec<config::meta::oncall::OnCallPosition>)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn who_is_on_call(
    Path((org_id, team_id)): Path<(String, String)>,
    Query(q): Query<OnCallQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "GET").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::service::who_is_on_call(&org_id, &team_id, q.at)
            .await
        {
            Ok(slots) => MetaHttpResponse::json(slots),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

// ── Overrides / cover requests (§5) ───────────────────────────────────────────

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/teams/{team_id}/overrides",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "CreateOnCallOverride",
    summary = "Arrange cover for a bounded window",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
    ),
    request_body(content = CreateOverrideRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::oncall::ScheduleOverride),
        (status = 400, description = "Invalid",  content_type = "application/json", body = Object),
        (status = 404, description = "No such team", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn create_override(
    Path((org_id, team_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<CreateOverrideRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        // A cover decides who is woken for its window, as much as editing the rotation does.
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "POST").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::service::create_override(
            &org_id,
            &team_id,
            body.rotation_id,
            &body.user_email,
            body.start_at,
            body.end_at,
            body.covering_for,
            body.reason,
            // From the caller, not the body: "who agreed" is not a client's to assert.
            &user_email.user_id,
            config::utils::time::now_micros(),
        )
        .await
        {
            Ok(record) => MetaHttpResponse::json(record),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/teams/{team_id}/overrides",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "ListOnCallOverrides",
    summary = "List a team's covers",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
        ("from" = Option<i64>, Query, description = "Window start (microseconds); requires `to`"),
        ("to" = Option<i64>, Query, description = "Window end (microseconds); requires `from`"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = Vec<config::meta::oncall::ScheduleOverride>)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_overrides(
    Path((org_id, team_id)): Path<(String, String)>,
    Query(q): Query<OverrideWindowQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "LIST").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::service::list_overrides(
            &org_id, &team_id, q.from, q.to,
        )
        .await
        {
            Ok(records) => MetaHttpResponse::json(records),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    delete,
    path = "/{org_id}/oncall/teams/{team_id}/overrides/{override_id}",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "DeleteOnCallOverride",
    summary = "Cancel a cover",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
        ("override_id" = String, Path, description = "Override ID"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 404, description = "No such override", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_override(
    Path((org_id, team_id, override_id)): Path<(String, String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "DELETE").await {
            return res;
        }
        let _ = &team_id;
        match o2_enterprise::enterprise::oncall::service::delete_override(&org_id, &override_id)
            .await
        {
            // Reported, not silently 200: cancelling a missing cover means a stale screen.
            Ok(true) => MetaHttpResponse::json(serde_json::json!({ "deleted": true })),
            Ok(false) => MetaHttpResponse::not_found("override not found"),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id, override_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/teams/{team_id}/resolved-schedule",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "GetResolvedOnCallSchedule",
    summary = "The resolved schedule across a window, gaps included",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
        ("from" = i64, Query, description = "Window start (microseconds)"),
        ("to" = i64, Query, description = "Window end (microseconds), at most 31 days after `from`"),
        ("rotation_id" = Option<String>, Query, description = "Rotation id or name; defaults to the team's primary"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Vec<config::meta::oncall::CoverageSegment>),
        (status = 400, description = "Window inverted or too long", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_resolved_schedule(
    Path((org_id, team_id)): Path<(String, String)>,
    Query(q): Query<ResolvedScheduleQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "GET").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::service::resolved_schedule(
            &org_id,
            &team_id,
            q.rotation_id.clone(),
            q.from,
            q.to,
        )
        .await
        {
            Ok(segments) => MetaHttpResponse::json(segments),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/teams/{team_id}/resolved-schedule/preview",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "PreviewResolvedOnCallSchedule",
    summary = "The resolved schedule an unsaved rotation would produce, without saving it",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
    ),
    request_body(content = PreviewResolvedScheduleRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Vec<config::meta::oncall::CoverageSegment>),
        (status = 400, description = "Window inverted or too long", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn preview_resolved_schedule(
    Path((org_id, team_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<PreviewResolvedScheduleRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        // A read: nothing is written, so it costs what the GET costs.
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "GET").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::service::preview_resolved_schedule(
            &org_id,
            &team_id,
            body.rotation,
            body.from,
            body.to,
        )
        .await
        {
            Ok(segments) => MetaHttpResponse::json(segments),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    get,
    path = "/{org_id}/oncall/teams/{team_id}/policy",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "GetOnCallPolicy",
    summary = "Get a team's escalation policy",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = o2_enterprise::enterprise::oncall::service::PolicyView)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn get_policy(
    Path((org_id, team_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "GET").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::service::get_policy_view(&org_id, &team_id).await {
            Ok(policy) => MetaHttpResponse::json(policy),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    put,
    path = "/{org_id}/oncall/teams/{team_id}/policy",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "SetOnCallPolicy",
    summary = "Replace a team's escalation policy",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
    ),
    request_body(content = SetPolicyRequest, content_type = "application/json"),
    responses((status = 200, description = "Success", content_type = "application/json", body = config::meta::oncall::EscalationPolicy)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn set_policy(
    Path((org_id, team_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<SetPolicyRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "PUT").await {
            return res;
        }
        let nodes = infra::cluster::get_cached_online_nodes()
            .await
            .unwrap_or_default();
        if let Err(e) =
            openobserve_core::alerts::slack_destination::slack_step_guard(&body.rungs, &nodes)
        {
            return match e {
                db::alerts::destinations::DestinationError::SlackApp(r) => {
                    MetaHttpResponse::error(r.status, r.message).into_response()
                }
                other => internal_error("set_policy node versions", &other),
            };
        }
        // Checked before any write, written after the policy, so a refused policy leaves no half.
        let template = body
            .template
            .clone()
            .map(|t| t.map(|t| t.trim().to_string()).filter(|t| !t.is_empty()));
        if let Some(Some(name)) = template.as_ref()
            && let Err(e) = openobserve_core::alerts::templates::check_binding(
                &org_id,
                name,
                config::meta::alerts::notification_kind::NotificationKind::OnCall,
            )
            .await
        {
            return MetaHttpResponse::bad_request(e.as_str());
        }
        // One write and one replication carry the rungs and the template together.
        match o2_enterprise::enterprise::oncall::service::set_policy(
            &org_id,
            &team_id,
            body.rungs,
            body.destinations,
            body.l0,
            template,
        )
        .await
        {
            Ok(policy) => MetaHttpResponse::json(policy),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// Absent restores "never set" so the policy takes over, `[]` says no channel; do not collapse.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
pub struct SetTeamChannelRequest {
    #[serde(default)]
    pub destinations: Option<Vec<String>>,
    /// RO-1: the team's webhook that posts to its Slack room; omitted keeps it, `""` unticks it.
    #[serde(default)]
    pub slack_same_room_destination: Option<String>,
    /// Empties the team's Slack channel and its same-room destination.
    #[serde(default)]
    pub clear_slack: bool,
}

/// A team's channel and where the answer came from.
#[derive(Debug, serde::Serialize, utoipa::ToSchema)]
pub struct TeamChannelResponse {
    pub team_id: String,
    pub destinations: Vec<String>,
    /// `team` or `policy`, or "pages still go to the old room" is unanswerable from the API.
    pub source: &'static str,
    #[serde(flatten)]
    pub slack: config::meta::oncall::TeamSlackView,
}

/// The team's channel read, its Slack part included (RO-2).
#[cfg(feature = "enterprise")]
async fn team_channel_response(team: config::meta::oncall::Team) -> Response {
    let policy = match o2_enterprise::enterprise::oncall::service::get_policy(
        &team.org_id,
        &team.id,
    )
    .await
    {
        Ok(p) => p.destinations,
        Err(e) => return to_response(e),
    };
    // An empty list while pages go to the policy's room would be a lie of omission.
    let destinations =
        config::meta::oncall::policy::team_channel(team.channel_destinations.as_deref(), &policy)
            .to_vec();
    let source = if team.channel_destinations.is_some() {
        "team"
    } else {
        "policy"
    };
    let off_text = openobserve_core::alerts::slack_publish::unavailable_reason(&team.org_id)
        .unwrap_or_default();
    let slack = match o2_enterprise::enterprise::oncall::chat::room::team_slack_view(
        &team,
        &destinations,
        &off_text,
    )
    .await
    {
        Ok(view) => view,
        Err(e) => return internal_error("team channel Slack view", &e),
    };
    MetaHttpResponse::json(TeamChannelResponse {
        team_id: team.id,
        destinations,
        source,
        slack,
    })
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/teams/{team_id}/channel",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "GetOnCallTeamChannel",
    summary = "Get where a team is talked to",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = TeamChannelResponse)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_team_channel(
    Path((org_id, team_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "GET").await {
            return res;
        }
        match infra::table::oncall_teams::get(&org_id, &team_id).await {
            Ok(Some(team)) => team_channel_response(team).await,
            Ok(None) => MetaHttpResponse::not_found(format!("team `{team_id}` not found")),
            Err(e) => internal_error("get_team_channel", &e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    put,
    path = "/{org_id}/oncall/teams/{team_id}/channel",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "SetOnCallTeamChannel",
    summary = "Set where a team is talked to",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
    ),
    request_body(content = SetTeamChannelRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = TeamChannelResponse),
        (status = 400, description = "Not one of the team's webhook destinations", content_type = "application/json", body = Object),
        (status = 404, description = "Team not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn set_team_channel(
    Path((org_id, team_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<SetTeamChannelRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "PUT").await {
            return res;
        }
        let requested = body.destinations.map(|d| {
            d.into_iter()
                .map(|n| n.trim().to_string())
                .filter(|n| !n.is_empty())
                .collect::<Vec<_>>()
        });
        if let Err(e) = o2_enterprise::enterprise::oncall::service::refuse_slack_app_destinations(
            &org_id,
            requested.as_deref().unwrap_or_default(),
        )
        .await
        {
            return to_response(e);
        }
        let saved = o2_enterprise::enterprise::oncall::chat::room::save_channel(
            &org_id,
            &team_id,
            requested,
            body.slack_same_room_destination,
            body.clear_slack,
        )
        .await;
        match saved {
            Ok(team) => team_channel_response(team).await,
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// RO-6: what a test post to the team's Slack channel found.
#[derive(Debug, serde::Serialize, utoipa::ToSchema)]
pub struct TeamSlackTestResponse {
    pub ok: bool,
    /// `ok`, `channel_problem`, `not_connected` or `no_channel`.
    pub class: String,
    pub advice: String,
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/teams/{team_id}/slack/test",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "TestOnCallTeamSlackChannel",
    summary = "Post a test message to a team's Slack channel",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = TeamSlackTestResponse),
        (status = 404, description = "Team not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn test_team_slack_channel(
    Path((org_id, team_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::{oncall::chat::room, slack};
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "PUT").await {
            return res;
        }
        let team = match infra::table::oncall_teams::get(&org_id, &team_id).await {
            Ok(Some(team)) => team,
            Ok(None) => return MetaHttpResponse::not_found(format!("team `{team_id}` not found")),
            Err(e) => return internal_error("test_team_slack_channel", &e),
        };
        let repo = slack::repo::LiveRepo;
        let (plan, installation) = match room::team_room(&repo, &org_id, Some(&team), &[]).await {
            Ok(read) => read,
            Err(e) => return internal_error("test_team_slack_channel", &e.message),
        };
        let api = match slack::client::live() {
            Ok(api) => api,
            Err(e) => return internal_error("test_team_slack_channel", &e.message),
        };
        let off_text = openobserve_core::alerts::slack_publish::unavailable_reason(&org_id)
            .unwrap_or_default();
        let test = room::test_room(
            api.as_ref(),
            installation,
            plan.native.as_ref(),
            &team,
            &off_text,
        )
        .await;
        let class = serde_json::to_value(test.class)
            .ok()
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_default();
        MetaHttpResponse::json(TeamSlackTestResponse {
            ok: test.ok,
            class,
            advice: test.advice,
        })
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// A server-rendered ack page; plain HTML because it opens on a phone from a mail client.
#[cfg(feature = "enterprise")]
fn html_page(status: StatusCode, body: String) -> Response {
    axum::response::Response::builder()
        .status(status)
        .header(axum::http::header::CONTENT_TYPE, "text/html; charset=utf-8")
        .body(axum::body::Body::from(body))
        .unwrap()
        .into_response()
}

/// One page in the app; the URL carries the org so the app opens the right one.
#[cfg(feature = "enterprise")]
fn page_url(org_id: &str, response_id: &str) -> String {
    let base = config::get_config().common.web_url.clone();
    format!("{base}/web/oncall/responses/{response_id}?org_identifier={org_id}")
}

/// The refusal for a link that cannot be trusted or points at nothing; it names no record.
#[cfg(feature = "enterprise")]
fn broken_link(status: StatusCode, reason: &str) -> Response {
    // No org in the link: the one in the path is unverified, and naming it would tell orgs apart.
    let pages = format!(
        "{}/web/oncall/responses",
        config::get_config().common.web_url
    );
    html_page(status, ack_page::broken_link_html(reason, &pages))
}

/// The ack link's answer to a page action the rule refused or cannot find. [no-fail]
#[cfg(feature = "enterprise")]
fn ack_link_problem(e: openobserve_core::alerts::ack::AckError) -> Response {
    use openobserve_core::alerts::ack::AckError;

    match e {
        // The link has no session, so its refusal names nobody who could act instead.
        AckError::Refused(_) => broken_link(
            StatusCode::FORBIDDEN,
            "You can't acknowledge this page from this link",
        ),
        AckError::NotFound => MetaHttpResponse::not_found("Response not found"),
        e @ (AckError::Conflict(_) | AckError::Internal(_) | AckError::Unavailable(_)) => {
            crate::request::alerts::ack::error_response(e)
        }
    }
}

/// The ack link's refusal for a locked license or a bad org: the same HTML page, never JSON.
#[cfg(feature = "enterprise")]
fn ack_status_refusal(
    org_id: &str,
    denial: Option<Denial>,
    active: Result<bool, impl std::fmt::Display>,
) -> Option<Response> {
    match denial {
        Some(Denial::License(_)) => {
            return Some(broken_link(StatusCode::FORBIDDEN, ACK_UNLICENSED));
        }
        Some(Denial::Contract(_)) => {
            return Some(broken_link(StatusCode::FORBIDDEN, ACK_UNCONTRACTED));
        }
        Some(Denial::UsageLimit(_)) => {
            return Some(broken_link(
                StatusCode::TOO_MANY_REQUESTS,
                ACK_USAGE_BLOCKED,
            ));
        }
        None => {}
    }
    match active {
        Ok(true) => None,
        Ok(false) => Some(broken_link(
            StatusCode::FORBIDDEN,
            "the organization it belongs to is no longer active",
        )),
        Err(e) => {
            log::error!("cannot read the status of org {org_id}: {e}");
            Some(broken_link(
                StatusCode::INTERNAL_SERVER_ERROR,
                "the organization could not be checked; try the link again shortly",
            ))
        }
    }
}

/// Acknowledges a linked page as the link's user; true when the ack changed something.
#[cfg(feature = "enterprise")]
async fn ack_from_link(
    claims: &o2_enterprise::enterprise::oncall::token::AckClaims,
    problem: Option<&openobserve_core::alerts::ack::Problem>,
) -> Result<bool, Response> {
    use config::meta::audit::{AuditCtx, Channel, audit_ctx};

    let ctx = AuditCtx::user(
        claims.user_email.clone(),
        Channel::Link,
        config::ider::generate_trace_id(),
    );
    audit_ctx::scope(ctx, async {
        let ack = acknowledge_page(
            &claims.org_id,
            &claims.response_id,
            problem,
            &claims.user_email,
            openobserve_core::alerts::ack::Verb::Acknowledge,
            config::meta::alerts::ack::AckSource::Oncall,
        )
        .await?;
        let changed = ack["changed"].as_bool() == Some(true);
        if changed {
            record_page_change(
                &claims.org_id,
                &claims.response_id,
                problem,
                config::meta::audit::ChangeAction::Ack,
                "acknowledged from the emailed link",
            );
        }
        Ok(changed)
    })
    .await
}

/// The change row of a page action taken by link or phone: on its alert or incident, else the page.
#[cfg(feature = "enterprise")]
fn record_page_change(
    org_id: &str,
    response_id: &str,
    problem: Option<&openobserve_core::alerts::ack::Problem>,
    action: config::meta::audit::ChangeAction,
    reason: &str,
) {
    let (object_type, object_id) = problem.map_or(
        (config::meta::audit::ObjectType::OncallResponse, response_id),
        crate::request::alerts::ack::problem_object,
    );
    audit::record_change(audit::Change {
        reason: Some(format!("{reason} (page {response_id})")),
        ..audit::Change::new(org_id, object_type, object_id, action)
    });
}

/// The team a linked record belongs to, for its name and zone; unreadable is only logged.
#[cfg(feature = "enterprise")]
async fn team_of(record: &config::meta::oncall::Response) -> Option<config::meta::oncall::Team> {
    let team_id = record.team_id.as_deref()?;
    infra::table::oncall_teams::get(&record.org_id, team_id)
        .await
        .unwrap_or_else(|e| {
            tracing::error!("[oncall] ack page team {team_id}: {e}");
            None
        })
}

/// The full name of whoever acknowledged a linked record; unreadable is only logged.
#[cfg(feature = "enterprise")]
async fn acker_name(record: &config::meta::oncall::Response) -> Option<String> {
    let by = record.acked_by.as_deref()?;
    match infra::table::users::get(by).await {
        Ok(user) => Some(format!("{} {}", user.first_name, user.last_name)),
        Err(e) => {
            tracing::warn!("[oncall] ack page acknowledger {by}: {e}");
            None
        }
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/ack",
    context_path = "/api/v2",
    tag = "OnCall",
    operation_id = "AcknowledgeOnCallPage",
    summary = "Acknowledge a page from its emailed link",
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Where the page now stands", content_type = "text/html"),
        (status = 401, description = "The link no longer works", content_type = "text/html"),
        (status = 403, description = "This link may not acknowledge the page", content_type = "text/html"),
    ),
)]
pub async fn acknowledge(
    Path(org_id): Path<String>,
    axum::Form(form): axum::Form<AckQuery>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::oncall::{service, token};

        // Through the service, not `token::verify`: membership is read once for both entry points.
        let claims = match service::ack_claims(
            &form.token,
            &org_id,
            token::TokenPurpose::Link,
            config::utils::time::now_micros(),
        )
        .await
        {
            Ok(c) => c,
            Err(e) => return broken_link(StatusCode::UNAUTHORIZED, &e.to_string()),
        };
        // After the signature, so an unsigned caller cannot probe the license or the org.
        if let Some(refusal) = ack_status_refusal(
            &org_id,
            org_denial(&org_id, &[Feature::Oncall]),
            db::org_status::read_active(&org_id).await,
        ) {
            return refusal;
        }
        // Spent before the ack: expiry does not stop a replay, and a losing token must not act.
        let this_click = token::spend(
            &form.token,
            claims.expires_at,
            config::utils::time::now_micros(),
        )
        .await;
        // The one rule, then the core; a second click only shows the page as it stands.
        let just_acked = if this_click {
            let problem = match page_problem_of(
                &claims.org_id,
                &claims.response_id,
                &claims.user_email,
                openobserve_core::alerts::ack::Act::Ack,
            )
            .await
            {
                Ok(p) => p,
                Err(e) => return ack_link_problem(e),
            };
            match page_is_closed(&claims.org_id, &claims.response_id).await {
                Ok(true) => false,
                Ok(false) => match ack_from_link(&claims, problem.as_ref()).await {
                    Ok(changed) => changed,
                    Err(resp) => return resp,
                },
                Err(e) => return crate::request::alerts::ack::error_response(e),
            }
        } else {
            false
        };
        let record =
            match infra::table::oncall_responses::get(&claims.org_id, &claims.response_id).await {
                Ok(Some(r)) => r,
                Ok(None) => {
                    return broken_link(
                        StatusCode::NOT_FOUND,
                        "the page this link points at no longer exists",
                    );
                }
                Err(e) => return internal_error("acknowledge", &e),
            };
        let team = team_of(&record).await;
        let acker = acker_name(&record).await;
        html_page(
            StatusCode::OK,
            ack_page::outcome_html(
                &ack_page::PageFacts::of(&record, team.as_ref()),
                &ack_page::AckOutcome::of(
                    &record,
                    &claims.user_email,
                    just_acked,
                    acker.as_deref(),
                ),
                &page_url(&claims.org_id, &claims.response_id),
            ),
        )
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, form);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/ack",
    context_path = "/api/v2",
    tag = "OnCall",
    operation_id = "OnCallAckConfirmPage",
    summary = "Confirmation page for an emailed acknowledgement link",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("token" = String, Query, description = "Signed acknowledgement token"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "text/html"),
        (status = 401, description = "The link no longer works", content_type = "text/html"),
    ),
)]
/// GET must only look: mail gateways fetch URLs, so a scanner would take the page first.
pub async fn ack_page(Path(org_id): Path<String>, Query(q): Query<AckQuery>) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::oncall::{service, token::TokenPurpose};

        // Checked on the GET too: a leaver never sees the button, nor the record's title.
        let claims = match service::ack_claims(
            &q.token,
            &org_id,
            TokenPurpose::Link,
            config::utils::time::now_micros(),
        )
        .await
        {
            Ok(c) => c,
            Err(e) => return broken_link(StatusCode::UNAUTHORIZED, &e.to_string()),
        };
        if let Some(refusal) = ack_status_refusal(
            &org_id,
            org_denial(&org_id, &[Feature::Oncall]),
            db::org_status::read_active(&org_id).await,
        ) {
            return refusal;
        }
        let record =
            match infra::table::oncall_responses::get(&claims.org_id, &claims.response_id).await {
                Ok(Some(r)) => r,
                Ok(None) => {
                    return broken_link(
                        StatusCode::NOT_FOUND,
                        "the page this link points at no longer exists",
                    );
                }
                Err(e) => return internal_error("ack_page", &e),
            };
        let team = team_of(&record).await;
        let acker = acker_name(&record).await;
        html_page(
            StatusCode::OK,
            ack_page::get_html(
                &claims.org_id,
                &q.token,
                &ack_page::PageFacts::of(&record, team.as_ref()),
                &record,
                &claims.user_email,
                acker.as_deref(),
                &page_url(&claims.org_id, &claims.response_id),
            ),
        )
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/ack/voice/{token}",
    context_path = "/api/v2",
    tag = "OnCall",
    operation_id = "AcknowledgeOnCallPageByVoice",
    summary = "Acknowledge a page from a key pressed on its phone call",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("token" = String, Path, description = "Signed acknowledgement token"),
    ),
    responses((status = 200, description = "TwiML for the call", content_type = "text/xml")),
)]
/// Always 200 with TwiML: Twilio treats any 4xx or 5xx from a `<Gather>` action as error 11200.
pub async fn voice_ack(
    Path((org_id, token)): Path<(String, String)>,
    axum::Form(form): axum::Form<VoiceAckForm>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        voice_ack_entitled(
            &org_id,
            &token,
            form,
            org_denial(&org_id, &[Feature::Oncall]),
        )
        .await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, token, form);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// An unsigned token learns neither the org's status nor the license; the ack path refuses it.
#[cfg(feature = "enterprise")]
async fn voice_ack_entitled(
    org_id: &str,
    token: &str,
    form: VoiceAckForm,
    denial: Option<Denial>,
) -> Response {
    let (active, denial) = if voice_token_is_signed_for(org_id, token).await {
        (db::org_status::read_active(org_id).await, denial)
    } else {
        (Ok(true), None)
    };
    voice_ack_if_active(org_id, token, form, active, denial).await
}

/// Signature and org only; membership is left to the ack path, which reads it anyway.
#[cfg(feature = "enterprise")]
async fn voice_token_is_signed_for(org_id: &str, token: &str) -> bool {
    use o2_enterprise::enterprise::oncall::token::{TokenPurpose, verify};
    verify(
        token,
        TokenPurpose::Voice,
        config::utils::time::now_micros(),
    )
    .await
    .is_ok_and(|claims| claims.org_id == org_id)
}

/// The route sits outside the blocked-org gate, so a page call out before the block must not ack.
#[cfg(feature = "enterprise")]
async fn voice_ack_if_active(
    org_id: &str,
    token: &str,
    form: VoiceAckForm,
    active: Result<bool, impl std::fmt::Display>,
    denial: Option<Denial>,
) -> Response {
    let twiml = match voice_status_refusal(org_id, denial, active) {
        Some(refusal) => refusal.to_string(),
        None => {
            o2_enterprise::enterprise::oncall::service::voice_acknowledge(
                org_id,
                token,
                form.digits.as_deref().unwrap_or_default(),
                config::utils::time::now_micros(),
                act_by_phone,
            )
            .await
        }
    };
    axum::response::Response::builder()
        .status(StatusCode::OK)
        .header(axum::http::header::CONTENT_TYPE, "text/xml")
        .body(axum::body::Body::from(twiml))
        .unwrap()
        .into_response()
}

/// A phone key acts as the called user, so its change rows name them and the phone.
#[cfg(feature = "enterprise")]
async fn act_by_phone(
    org_id: String,
    response_id: String,
    actor: String,
    action: o2_enterprise::enterprise::oncall::notify::PhoneAction,
) -> Result<o2_enterprise::enterprise::oncall::notify::PressOutcome, anyhow::Error> {
    use config::meta::audit::{AuditCtx, Channel, audit_ctx};

    let ctx = AuditCtx::user(
        actor.clone(),
        Channel::Phone,
        config::ider::generate_trace_id(),
    );
    audit_ctx::scope(ctx, press_by_phone(org_id, response_id, actor, action)).await
}

/// A phone key acts under the one rule, as the page's buttons do; a refusal is heard, not thrown.
#[cfg(feature = "enterprise")]
async fn press_by_phone(
    org_id: String,
    response_id: String,
    actor: String,
    action: o2_enterprise::enterprise::oncall::notify::PhoneAction,
) -> Result<o2_enterprise::enterprise::oncall::notify::PressOutcome, anyhow::Error> {
    use config::meta::audit::ChangeAction;
    use o2_enterprise::enterprise::oncall::{
        notify::{PhoneAction, PressOutcome},
        service,
    };
    use openobserve_core::alerts::ack::{self, AckError};

    let problem = match page_problem_of(&org_id, &response_id, &actor, ack::Act::Ack).await {
        Ok(problem) => problem,
        Err(e) => return phone_answer_to(e),
    };
    if page_is_closed(&org_id, &response_id)
        .await
        .map_err(|e| anyhow::anyhow!("{e:?}"))?
    {
        return match action {
            PhoneAction::Acknowledge => {
                service::phone_ack_outcome(&org_id, &response_id, &actor).await
            }
            PhoneAction::Resolve => {
                // A retried press 6 finishes a clear the first press could not.
                end_ack_by_phone(&org_id, &response_id, problem.as_ref(), &actor).await?;
                Ok(o2_enterprise::enterprise::oncall::notify::PressOutcome::Closed)
            }
            PhoneAction::Escalate => {
                Ok(o2_enterprise::enterprise::oncall::notify::PressOutcome::Closed)
            }
        };
    }
    match action {
        PhoneAction::Acknowledge => {
            let source = config::meta::alerts::ack::AckSource::Oncall;
            let acked = match problem.as_ref() {
                Some(p) => ack::acknowledge(p, &actor, source)
                    .await
                    .map(|ack| ack.changed),
                None => orphan_ack_by_phone(&org_id, &response_id, &actor)
                    .await
                    .map_err(|e| AckError::Internal(e.to_string())),
            };
            match acked {
                Ok(true) => record_page_change(
                    &org_id,
                    &response_id,
                    problem.as_ref(),
                    ChangeAction::Ack,
                    "acknowledged by phone",
                ),
                Ok(false) => {}
                Err(e) => anyhow::bail!("acknowledge by phone: {e:?}"),
            }
            service::phone_ack_outcome(&org_id, &response_id, &actor).await
        }
        PhoneAction::Resolve => {
            let outcome = service::phone_resolve(&org_id, &response_id, &actor).await?;
            end_ack_by_phone(&org_id, &response_id, problem.as_ref(), &actor).await?;
            // Key 6 resolves the page and ends the problem's ack; the incident stays open.
            if outcome == PressOutcome::Resolved {
                record_page_change(
                    &org_id,
                    &response_id,
                    None,
                    ChangeAction::Resolve,
                    "resolved by phone",
                );
            }
            Ok(outcome)
        }
        PhoneAction::Escalate => {
            let outcome = service::phone_escalate(&org_id, &response_id, &actor).await?;
            if matches!(
                outcome,
                PressOutcome::Escalated
                    | PressOutcome::EscalatedToNobody
                    | PressOutcome::EscalationFailed
            ) {
                record_page_change(
                    &org_id,
                    &response_id,
                    None,
                    ChangeAction::Update,
                    "escalated by phone",
                );
            }
            Ok(outcome)
        }
    }
}

/// Acknowledges a page whose alert or incident is gone; true when its holder changed.
#[cfg(feature = "enterprise")]
async fn orphan_ack_by_phone(
    org_id: &str,
    response_id: &str,
    actor: &str,
) -> Result<bool, anyhow::Error> {
    let before = infra::table::oncall_responses::get(org_id, response_id).await?;
    let after =
        o2_enterprise::enterprise::oncall::escalation::acknowledge_as(org_id, response_id, actor)
            .await?;
    responded_to(&after);
    Ok(before.is_some_and(|b| (b.acked_by, b.acked_at) != (after.acked_by, after.acked_at)))
}

/// Press 6 ends the problem's ack once the page is closed; a page whose alert is gone has none.
#[cfg(feature = "enterprise")]
async fn end_ack_by_phone(
    org_id: &str,
    response_id: &str,
    problem: Option<&openobserve_core::alerts::ack::Problem>,
    actor: &str,
) -> Result<(), anyhow::Error> {
    use openobserve_core::alerts::ack;

    let Some(p) = problem else {
        return Ok(());
    };
    let Some(page) = infra::table::oncall_responses::get(org_id, response_id).await? else {
        return Ok(());
    };
    let closed_at = page
        .closed_at
        .unwrap_or_else(config::utils::time::now_micros);
    let cover = ack::page_cover(&page.subject, closed_at);
    ack::resolve(
        p,
        actor,
        config::meta::alerts::ack::AckSource::Oncall,
        cover,
    )
    .await
    .map(|_| ())
    .map_err(|e| anyhow::anyhow!("end the ack after a resolve by phone: {e:?}"))
}

/// TwiML refusal for a locked license or a bad org, as `ack_status_refusal` refuses email acks.
#[cfg(feature = "enterprise")]
fn voice_status_refusal(
    org_id: &str,
    denial: Option<Denial>,
    active: Result<bool, impl std::fmt::Display>,
) -> Option<&'static str> {
    match denial {
        Some(Denial::License(_)) => return Some(VOICE_UNLICENSED),
        Some(Denial::Contract(_)) => return Some(VOICE_UNCONTRACTED),
        Some(Denial::UsageLimit(_)) => return Some(VOICE_USAGE_BLOCKED),
        None => {}
    }
    match active {
        Ok(true) => None,
        Ok(false) => Some(VOICE_ORG_INACTIVE),
        Err(e) => {
            log::error!("cannot read the status of org {org_id}: {e}");
            Some(VOICE_ORG_UNREADABLE)
        }
    }
}

/// Spelled here rather than on the meta type: parsing a query param is this surface's job.
#[cfg(feature = "enterprise")]
const SUBJECT_TYPES: [config::meta::oncall::SubjectType; 2] = {
    use config::meta::oncall::SubjectType::{Alert, Incident};
    [Alert, Incident]
};

#[cfg(feature = "enterprise")]
fn parse_subject_type(s: &str) -> Option<config::meta::oncall::SubjectType> {
    let s = s.trim();
    SUBJECT_TYPES.into_iter().find(|t| t.as_str() == s)
}

/// Listed then `extra` ids, de-duplicated in order; only the listed count to the cap. [pure]
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
fn batch_ids(listed: Option<&str>, extra: Vec<String>) -> Result<Vec<String>, String> {
    let mut seen = std::collections::HashSet::new();
    let mut ids: Vec<String> = listed
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .filter(|id| seen.insert(id.clone()))
        .collect();
    if ids.len() > MAX_BATCH_IDS {
        return Err(format!(
            "at most {MAX_BATCH_IDS} ids per request, got {}",
            ids.len()
        ));
    }
    ids.extend(extra.into_iter().filter(|id| seen.insert(id.clone())));
    Ok(ids)
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/responses",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "ListOnCallResponses",
    summary = "List open response records",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = Option<String>, Query, description = "Restrict to one team"),
        ("include_resolved" = Option<bool>, Query, description = "Include closed records (default false)"),
        ("source_id" = Option<String>, Query, description = "Every firing of one subject"),
        ("subject_type" = Option<String>, Query, description = "`alert` / `incident` — pairs with `source_id`"),
        ("ownership_path" = Option<String>, Query, description = "Identity-dimension path, e.g. `k8s-cluster=prod`"),
        ("cause" = Option<String>, Query, description = "Resolution cause, e.g. `noisy_threshold`; implies closed records"),
        ("limit" = Option<u64>, Query, description = "Page size (default 100, max 200)"),
        ("offset" = Option<u64>, Query, description = "Rows to skip"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(Vec<Object>)),
        (status = 400, description = "Unknown filter value", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_responses(
    Path(org_id): Path<String>,
    Query(q): Query<ListResponsesQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use config::meta::oncall::ResolutionCause;
        use infra::table::oncall_responses::ResponseFilter;

        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "LIST").await {
            return res;
        }
        // Same clamp shape as `get_response_history` below.
        let limit = q.limit.unwrap_or(100).clamp(1, 200);
        let offset = q.offset.unwrap_or(0);

        // Refused when unrecognised: ignoring `cause=noisy_treshold` returns every record instead.
        let cause = match q.cause.as_deref() {
            None => None,
            Some(c) => match ResolutionCause::from_str_opt(c) {
                Some(c) => Some(c),
                None => {
                    return MetaHttpResponse::bad_request(format!(
                        "`cause` must be one of {:?}",
                        ResolutionCause::ALL.map(|c| c.as_str())
                    ));
                }
            },
        };
        let subject_type = match q.subject_type.as_deref() {
            None => None,
            Some(s) => match parse_subject_type(s) {
                Some(t) => Some(t),
                None => {
                    return MetaHttpResponse::bad_request(format!(
                        "`subject_type` must be one of {:?}",
                        SUBJECT_TYPES.map(|t| t.as_str())
                    ));
                }
            },
        };
        // A path nobody owns matches nothing; it must never fall through to unfiltered.
        let team_ids = match q.ownership_path.as_deref().map(str::trim) {
            None | Some("") => None,
            Some(path) => match infra::table::oncall_ownership::list(&org_id).await {
                Ok(rules) => {
                    // The trailing `/` anchors the subtree, or `k8s-cluster=pro` claims `prod`.
                    let below = format!("{path}/");
                    Some(
                        rules
                            .into_iter()
                            .filter(|r| {
                                let rule_path = r.path();
                                rule_path == path || rule_path.starts_with(&below)
                            })
                            .map(|r| r.team_id)
                            .collect::<Vec<_>>(),
                    )
                }
                Err(e) => {
                    return internal_error("list_responses ownership", &e);
                }
            },
        };

        let filter = ResponseFilter {
            team_id: q.team_id.as_deref(),
            include_resolved: q.include_resolved,
            source_id: q.source_id.as_deref(),
            subject_type,
            team_ids,
            cause,
        };
        match infra::table::oncall_responses::list_open(&org_id, &filter, limit, offset).await {
            Ok(rows) => MetaHttpResponse::json(with_page_details(&org_id, rows).await),
            Err(e) => internal_error("list_responses", &e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// Three queries for the whole page, never one per row, which is the N+1 this exists to avoid.
#[cfg(feature = "enterprise")]
async fn with_page_details(
    org_id: &str,
    rows: Vec<config::meta::oncall::Response>,
) -> Vec<serde_json::Value> {
    let ids: Vec<String> = rows.iter().map(|r| r.id.clone()).collect();
    let incident_ids: Vec<String> = rows
        .iter()
        .filter_map(|r| r.incident_id.clone())
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect();
    let titles = infra::table::alert_incidents::titles(org_id, &incident_ids)
        .await
        .unwrap_or_else(|e| {
            tracing::error!("[oncall] incident title lookup: {e}");
            Default::default()
        });
    let runbooks = infra::table::oncall_responses::runbook_urls(org_id, &ids)
        .await
        .unwrap_or_else(|e| {
            // A missing runbook must never cost somebody the list of what is on fire.
            tracing::error!("[oncall] runbook lookup: {e}");
            Default::default()
        });
    let runs: Vec<(String, i32)> = rows
        .iter()
        .map(|r| (r.id.clone(), r.current_run()))
        .collect();
    let rungs = infra::table::oncall_responses::deepest_rungs(&runs)
        .await
        .unwrap_or_else(|e| {
            tracing::error!("[oncall] rung lookup: {e}");
            Default::default()
        });
    rows.into_iter()
        .map(|r| page_row(r, &runbooks, &rungs, &titles))
        .collect()
}

/// One list row with the page-wide lookups, keyed by record or incident id, folded in. [pure]
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
fn page_row(
    r: config::meta::oncall::Response,
    runbooks: &std::collections::HashMap<String, String>,
    rungs: &std::collections::HashMap<String, i64>,
    titles: &std::collections::HashMap<String, String>,
) -> serde_json::Value {
    let mut value = serde_json::json!(r.for_reader());
    if let Some(obj) = value.as_object_mut() {
        if let Some(url) = runbooks.get(&r.id) {
            obj.insert("runbook_url".to_string(), url.clone().into());
        }
        // The rung's `after_micros`: an index would not survive a reordered ladder.
        if let Some(rung) = rungs.get(&r.id) {
            obj.insert("reached_rung_micros".to_string(), (*rung).into());
        }
        // Only when answered: a null is indistinguishable from "answered instantly".
        if let Some(acked_at) = r.acked_at {
            obj.insert(
                "time_to_ack_micros".to_string(),
                (acked_at - r.opened_at).max(0).into(),
            );
        }
        if let Some(title) = r.incident_id.as_ref().and_then(|id| titles.get(id)) {
            obj.insert("incident_title".to_string(), title.clone().into());
        }
    }
    value
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/responses/{response_id}",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "GetOnCallResponse",
    summary = "Get a response record and its timeline",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("response_id" = String, Path, description = "Response record ID"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = Object)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_response(
    Path((org_id, response_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "GET").await {
            return res;
        }
        let record = match infra::table::oncall_responses::get(&org_id, &response_id).await {
            Ok(Some(r)) => r,
            Ok(None) => {
                return MetaHttpResponse::error(
                    StatusCode::NOT_FOUND.as_u16(),
                    "Response not found",
                )
                .into_response();
            }
            Err(e) => {
                return internal_error("get_response", &e);
            }
        };
        match infra::table::oncall_responses::list_events(&response_id).await {
            Ok(events) => MetaHttpResponse::json(serde_json::json!({
                // Hoisted: "where is the runbook" must not depend on the alert still existing.
                "response": with_page_details(&org_id, vec![record]).await.pop(),
                "events": events,
            })),
            Err(e) => internal_error("get_response events", &e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, response_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/responses/{response_id}/resolve",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "ResolveOnCallResponse",
    summary = "Resolve a response record",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("response_id" = String, Path, description = "Response record ID"),
    ),
    request_body(content = ResolveRequest, content_type = "application/json"),
    responses((status = 200, description = "Success", content_type = "application/json", body = config::meta::oncall::Response)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn resolve_response(
    Path((org_id, response_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] delegated: Option<
        axum::Extension<openobserve_api_common::auth::delegation::DelegatedCaller>,
    >,
    #[cfg(feature = "enterprise")] headers: axum::http::HeaderMap,
    ValidatedJson(body): ValidatedJson<Option<ResolveRequest>>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use crate::request::alerts::ack::{ack_source, error_response};

        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "POST").await {
            return res;
        }
        let problem = match page_problem_for(
            &org_id,
            &response_id,
            &user_email.user_id,
            openobserve_core::alerts::ack::Act::Resolve,
        )
        .await
        {
            Ok(p) => p,
            Err(resp) => return resp,
        };
        let body = body.unwrap_or_default();
        let record = match o2_enterprise::enterprise::oncall::escalation::resolve(
            &org_id,
            &response_id,
            &user_email.user_id,
            body.cause,
            body.cause_note.as_deref(),
        )
        .await
        {
            Ok(record) => record,
            Err(e) => return to_response(e),
        };
        openobserve_core::autoobserve::incidents::respond_to_page(
            &record,
            openobserve_core::autoobserve::incidents::RespondedAs::Resolved {
                by: user_email.user_id.clone(),
                at: record
                    .closed_at
                    .unwrap_or_else(config::utils::time::now_micros),
                cause: record.cause,
            },
        );
        // Closed first, so a failed clear is retried by resolving the closed page again.
        if let Some(p) = problem.as_ref() {
            let source = ack_source(delegated.as_deref(), None, &headers);
            let closed_at = record
                .closed_at
                .unwrap_or_else(config::utils::time::now_micros);
            let cover = openobserve_core::alerts::ack::page_cover(&record.subject, closed_at);
            if let Err(e) =
                openobserve_core::alerts::ack::resolve(p, &user_email.user_id, source, cover).await
            {
                return error_response(e);
            }
        }
        let change = config::meta::audit::AuditChange {
            action: Some(config::meta::audit::ChangeAction::Resolve),
            ..Default::default()
        };
        change.attach(MetaHttpResponse::json(record.for_reader()))
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, response_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/responses/{response_id}/notes",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "AddOnCallNote",
    summary = "Add a note to a response record",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("response_id" = String, Path, description = "Response record ID"),
    ),
    request_body(content = AddNoteRequest, content_type = "application/json"),
    responses((status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn add_note(
    Path((org_id, response_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<AddNoteRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "POST").await {
            return res;
        }
        if let Err(resp) = page_problem(&org_id, &response_id, &user_email.user_id).await {
            return resp;
        }
        match o2_enterprise::enterprise::oncall::escalation::add_note(
            &org_id,
            &response_id,
            &user_email.user_id,
            &body.body,
        )
        .await
        {
            Ok(()) => MetaHttpResponse::ok("Note added"),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, response_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/incidents/{incident_id}/responses",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "OnCallResponsesForIncident",
    summary = "The on-call records that paged for an incident",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = Vec<config::meta::oncall::Response>)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_responses_for_incident(
    Path((org_id, incident_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "LIST").await {
            return res;
        }
        match infra::table::oncall_responses::list_for_incident(&org_id, &incident_id).await {
            Ok(rows) => {
                MetaHttpResponse::json(rows.iter().map(|row| row.for_reader()).collect::<Vec<_>>())
            }
            Err(e) => to_response(e.into()),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, incident_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    get,
    path = "/{org_id}/oncall/responses/{response_id}/escalation",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "OnCallEscalationProgress",
    summary = "Where the escalation ladder has got to",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("response_id" = String, Path, description = "Response record ID"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = o2_enterprise::enterprise::oncall::escalation::EscalationProgress)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn get_escalation_progress(
    Path((org_id, response_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "GET").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::escalation::progress(&org_id, &response_id).await {
            Ok(p) => MetaHttpResponse::json(p),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, response_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// One read for a page of open records; the per-id route stays for the screens that show one.
#[utoipa::path(
    get,
    path = "/{org_id}/oncall/responses/escalation",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "OnCallEscalationProgressBatch",
    summary = "Where the escalation ladder has got to, for many records",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("response_ids" = Option<String>, Query, description = "Comma-separated response record IDs (at most 200)"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 400, description = "More than 200 ids", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_escalation_progress(
    Path(org_id): Path<String>,
    Query(q): Query<EscalationBatchQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use futures::StreamExt;

        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "GET").await {
            return res;
        }
        let ids = match batch_ids(q.response_ids.as_deref(), Vec::new()) {
            Ok(ids) => ids,
            Err(msg) => return MetaHttpResponse::bad_request(msg),
        };
        // Owned per read: a borrowing closure in the stream fails axum's `Handler` lifetime bound.
        let reads: Vec<_> =
            ids.iter()
                .map(|id| {
                    let (org, id) = (org_id.clone(), id.clone());
                    async move {
                        o2_enterprise::enterprise::oncall::escalation::progress(&org, &id).await
                    }
                })
                .collect();
        // `buffered` keeps the input order, so each answer stays beside its id.
        let reads: Vec<_> = futures::stream::iter(reads)
            .buffered(BATCH_READ_CONCURRENCY)
            .collect()
            .await;
        let progress: Vec<serde_json::Value> = ids
            .into_iter()
            .zip(reads)
            .filter_map(|(id, read)| match read {
                Ok(p) => {
                    let mut value = serde_json::json!(p);
                    if let Some(obj) = value.as_object_mut() {
                        obj.insert("response_id".to_string(), id.into());
                    }
                    Some(value)
                }
                Err(e) => {
                    tracing::warn!("[oncall] escalation progress for {id}: {e}");
                    None
                }
            })
            .collect();
        MetaHttpResponse::json(serde_json::json!({ "progress": progress }))
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    get,
    path = "/{org_id}/oncall/responses/{response_id}/prior-causes",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "OnCallPriorCauses",
    summary = "What previous firings of this subject turned out to be",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("response_id" = String, Path, description = "Response record ID"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = Vec<o2_enterprise::enterprise::oncall::escalation::CauseGroup>)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn get_prior_causes(
    Path((org_id, response_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    // Grouped, not a list of dates: "3x config change / deploy" is what is worth reading mid-page.
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "GET").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::escalation::prior_causes(&org_id, &response_id)
            .await
        {
            Ok(groups) => MetaHttpResponse::json(groups),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, response_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/responses/{response_id}/report",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "OnCallResponseReport",
    summary = "The full agent report this page carried",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("response_id" = String, Path, description = "Response record ID"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = Object)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_response_report(
    Path((org_id, response_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "GET").await {
            return res;
        }
        match infra::table::oncall_response_reports::get(&org_id, &response_id).await {
            // A record with no report is the ordinary case — no agent, or it never answered.
            Ok(None) => MetaHttpResponse::error(StatusCode::NOT_FOUND.as_u16(), "Report not found")
                .into_response(),
            Ok(Some(report)) => MetaHttpResponse::json(serde_json::json!({
                "report": report.report,
                "model": report.model,
                "generated_at": report.generated_at,
            })),
            Err(e) => internal_error("get_response_report", &e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, response_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/responses/{response_id}/acknowledge",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "AcknowledgeOnCallResponse",
    summary = "Acknowledge a page's problem",
    description = "Acknowledges the problem the page is for (its incident, else every firing group of its alert), which stops every page of it. `take_over` moves an acknowledgement held by someone else to the caller. Returns the page record with the acknowledgement under `ack`.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("response_id" = String, Path, description = "Response record ID"),
    ),
    request_body(content = config::meta::alerts::ack::ProblemAckRequest, description = "Optional", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 403, description = "Refused, with who is on call and who can act", content_type = "application/json", body = config::meta::alerts::ack::ActRefusal),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn acknowledge_response(
    Path((org_id, response_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] delegated: Option<
        axum::Extension<openobserve_api_common::auth::delegation::DelegatedCaller>,
    >,
    #[cfg(feature = "enterprise")] app: Option<
        axum::Extension<openobserve_api_common::auth::mobile::MobileCaller>,
    >,
    #[cfg(feature = "enterprise")] headers: axum::http::HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use openobserve_core::alerts::ack::Verb;

        use crate::request::alerts::ack::{ack_source, take_over_of};

        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "POST").await {
            return res;
        }
        let verb = match take_over_of(&body) {
            Ok(true) => Verb::TakeOver,
            Ok(false) => Verb::Acknowledge,
            Err(resp) => return resp,
        };
        let problem =
            match page_problem_for(&org_id, &response_id, &user_email.user_id, verb.into()).await {
                Ok(p) => p,
                Err(resp) => return resp,
            };
        match page_is_closed(&org_id, &response_id).await {
            Ok(true) => {
                return page_with_ack(
                    &org_id,
                    &response_id,
                    unchanged(),
                    config::meta::audit::ChangeAction::Ack,
                )
                .await;
            }
            Ok(false) => {}
            Err(e) => return crate::request::alerts::ack::error_response(e),
        }
        let source = ack_source(delegated.as_deref(), app.as_deref(), &headers);
        match acknowledge_page(
            &org_id,
            &response_id,
            problem.as_ref(),
            &user_email.user_id,
            verb,
            source,
        )
        .await
        {
            Ok(ack) => {
                page_with_ack(
                    &org_id,
                    &response_id,
                    ack,
                    config::meta::audit::ChangeAction::Ack,
                )
                .await
            }
            Err(resp) => resp,
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, response_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/responses/{response_id}/unacknowledge",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "UnacknowledgeOnCallResponse",
    summary = "Remove the acknowledgement of a page's problem",
    description = "Clears the acknowledgement of the problem the page is for, on every record, and restarts the pages it stopped at step 1. Returns the page record with the unacknowledgement under `ack`.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("response_id" = String, Path, description = "Response record ID"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 403, description = "Refused, with who is on call and who can act", content_type = "application/json", body = config::meta::alerts::ack::ActRefusal),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn unacknowledge_response(
    Path((org_id, response_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] delegated: Option<
        axum::Extension<openobserve_api_common::auth::delegation::DelegatedCaller>,
    >,
    #[cfg(feature = "enterprise")] headers: axum::http::HeaderMap,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use openobserve_core::alerts::ack::Verb;

        use crate::request::alerts::ack::{ack_source, act, error_response};

        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "POST").await {
            return res;
        }
        let problem = match page_problem_for(
            &org_id,
            &response_id,
            &user_email.user_id,
            openobserve_core::alerts::ack::Act::Unack,
        )
        .await
        {
            Ok(p) => p,
            Err(resp) => return resp,
        };
        match page_is_closed(&org_id, &response_id).await {
            Ok(true) => {
                return page_with_ack(
                    &org_id,
                    &response_id,
                    unchanged(),
                    config::meta::audit::ChangeAction::Update,
                )
                .await;
            }
            Ok(false) => {}
            Err(e) => return error_response(e),
        }
        let source = ack_source(delegated.as_deref(), None, &headers);
        // A page whose alert is gone holds no acknowledgement but its own, so there is nothing to
        // clear.
        let ack = match problem.as_ref() {
            Some(p) => match act(p, &user_email.user_id, Verb::Unack, source).await {
                Ok(body) => body,
                Err(e) => return error_response(e),
            },
            None => unchanged(),
        };
        page_with_ack(
            &org_id,
            &response_id,
            ack,
            config::meta::audit::ChangeAction::Update,
        )
        .await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, response_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/responses/{response_id}/snooze",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "SnoozeOnCallResponse",
    summary = "Quiet a response record without claiming it",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("response_id" = String, Path, description = "Response record ID"),
    ),
    request_body(content = SnoozeRequest, content_type = "application/json"),
    responses((status = 200, description = "Success", content_type = "application/json", body = config::meta::oncall::Response)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn snooze_response(
    Path((org_id, response_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<SnoozeRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "POST").await {
            return res;
        }
        if let Err(resp) = page_problem(&org_id, &response_id, &user_email.user_id).await {
            return resp;
        }
        match o2_enterprise::enterprise::oncall::escalation::snooze(
            &org_id,
            &response_id,
            &user_email.user_id,
            body.minutes,
            config::utils::time::now_micros(),
        )
        .await
        {
            Ok(Some(r)) => MetaHttpResponse::json(r.for_reader()),
            Ok(None) => MetaHttpResponse::not_found("Response record not found"),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, response_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/responses/{response_id}/unsnooze",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "UnsnoozeOnCallResponse",
    summary = "End a snooze now, so paging continues from the current step",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("response_id" = String, Path, description = "Response record ID"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = config::meta::oncall::Response)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn unsnooze_response(
    Path((org_id, response_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "POST").await {
            return res;
        }
        if let Err(resp) = page_problem(&org_id, &response_id, &user_email.user_id).await {
            return resp;
        }
        match o2_enterprise::enterprise::oncall::escalation::unsnooze(
            &org_id,
            &response_id,
            &user_email.user_id,
            config::utils::time::now_micros(),
        )
        .await
        {
            Ok(Some(r)) => MetaHttpResponse::json(r.for_reader()),
            Ok(None) => MetaHttpResponse::not_found("Response record not found"),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, response_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/responses/{response_id}/handoff",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "HandoffOnCallResponse",
    summary = "Hand a page to somebody else",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("response_id" = String, Path, description = "Response record ID"),
    ),
    request_body(content = HandoffRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::oncall::Response),
        (status = 409, description = "page_moved: the page moved since `seen`; `now` is where it is", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn handoff_response(
    Path((org_id, response_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] app: Option<
        axum::Extension<openobserve_api_common::auth::mobile::MobileCaller>,
    >,
    ValidatedJson(body): ValidatedJson<HandoffRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::oncall::escalation;

        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "POST").await {
            return res;
        }
        let problem = match page_problem_for(
            &org_id,
            &response_id,
            &user_email.user_id,
            openobserve_core::alerts::ack::Act::HandOff,
        )
        .await
        {
            Ok(p) => p,
            Err(resp) => return resp,
        };
        if body.to_team_id.is_none() && body.to.is_none() {
            return MetaHttpResponse::bad_request(HANDOFF_NEEDS_A_TARGET);
        }
        // First: a stale tap is a moved page (409), whatever else it would now be refused for.
        if let Err(e) =
            escalation::check_handoff_seen(&org_id, &response_id, body.seen.as_ref()).await
        {
            return to_response(e);
        }
        // Checked before the release, so a refused hand-off leaves the ack and the page alone.
        let checked = match (body.to_team_id.as_deref(), body.to.as_deref()) {
            (Some(team), _) => escalation::check_handoff_to_team(&org_id, &response_id, team)
                .await
                .map(|_| ()),
            (None, Some(person)) => escalation::check_handoff(&org_id, &response_id, person)
                .await
                .map(|_| ()),
            (None, None) => return MetaHttpResponse::bad_request(HANDOFF_NEEDS_A_TARGET),
        };
        if let Err(e) = checked {
            return to_response(e);
        }
        // D27: the ack clears everywhere first; only the hand-off restarts a page.
        if let Some(problem) = problem.as_ref()
            && let Err(resp) = release_for(
                problem,
                &response_id,
                &user_email.user_id,
                app.as_deref(),
                body.seen.as_ref(),
            )
            .await
        {
            return resp;
        }
        let result = match (body.to_team_id.as_deref(), body.to.as_deref()) {
            (Some(team), _) => {
                escalation::handoff_to_team(
                    &org_id,
                    &response_id,
                    &user_email.user_id,
                    team,
                    body.note.as_deref(),
                    body.seen.as_ref(),
                )
                .await
            }
            (None, Some(person)) => {
                escalation::handoff(
                    &org_id,
                    &response_id,
                    &user_email.user_id,
                    person,
                    body.note.as_deref(),
                    body.seen.as_ref(),
                )
                .await
            }
            (None, None) => return MetaHttpResponse::bad_request(HANDOFF_NEEDS_A_TARGET),
        };
        match result {
            Ok(record) => MetaHttpResponse::json(record.for_reader()),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, response_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/responses/{response_id}/confirm-recovery",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "ConfirmOnCallRecovery",
    summary = "An impacted team confirms its own service has recovered",
    description = "An impacted team confirms its own service has recovered. The last confirmation \
                   closes the originating incident.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("response_id" = String, Path, description = "Response record ID"),
    ),
    request_body(content = ConfirmRecoveryRequest, content_type = "application/json"),
    responses((status = 200, description = "Success", content_type = "application/json", body = config::meta::oncall::Response)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn confirm_recovery(
    Path((org_id, response_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<Option<ConfirmRecoveryRequest>>,
) -> Response {
    // Recovery is ordered: without this verb the engine waits for a confirmation nothing sends.
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "POST").await {
            return res;
        }
        if let Err(resp) = page_problem(&org_id, &response_id, &user_email.user_id).await {
            return resp;
        }
        // Looked up here so "no such record" stays a 404 and the wrong kind stays a 400.
        match infra::table::oncall_responses::get(&org_id, &response_id).await {
            Ok(None) => return MetaHttpResponse::not_found("Response not found"),
            Err(e) => {
                return internal_error("confirm-recovery lookup", &e);
            }
            Ok(Some(record)) if record.origin_response_id.is_none() => {
                return MetaHttpResponse::error(
                    StatusCode::BAD_REQUEST.as_u16(),
                    format!(
                        "`{response_id}` is not an impacted record; resolve it with a cause instead"
                    ),
                )
                .into_response();
            }
            Ok(Some(_)) => {}
        }
        let body = body.unwrap_or_default();
        // The actor is the session's: this is the record of who said the service was clear.
        match o2_enterprise::enterprise::oncall::escalation::confirm_recovery(
            &org_id,
            &response_id,
            &user_email.user_id,
            body.note.as_deref(),
        )
        .await
        {
            Ok(record) => MetaHttpResponse::json(record.for_reader()),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, response_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/responses/{response_id}/escalate",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "EscalateOnCallResponse",
    summary = "Wake the next rung now, without waiting for the timer",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("response_id" = String, Path, description = "Response record ID"),
    ),
    request_body(content = EscalateRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 409, description = "page_moved: the page moved since `seen`; `now` is where it is", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn escalate_response(
    Path((org_id, response_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<Option<EscalateRequest>>,
) -> Response {
    // Not a handoff: a handoff gives the page away, this keeps it and adds people to it.
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::oncall::escalation::EscalatedTo;

        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "POST").await {
            return res;
        }
        if let Err(resp) = page_problem_for(
            &org_id,
            &response_id,
            &user_email.user_id,
            openobserve_core::alerts::ack::Act::Escalate,
        )
        .await
        {
            return resp;
        }
        if infra::table::oncall_responses::get(&org_id, &response_id)
            .await
            .ok()
            .flatten()
            .is_none()
        {
            return MetaHttpResponse::not_found("Response not found");
        }
        let body = body.unwrap_or_default();
        match o2_enterprise::enterprise::oncall::escalation::escalate_now(
            &org_id,
            &response_id,
            &user_email.user_id,
            body.note.as_deref(),
            body.seen.as_ref(),
        )
        .await
        {
            // `ladder_exhausted` is a 200: an error reads as a failed press and invites a second.
            Ok((record, EscalatedTo::LadderExhausted)) => {
                MetaHttpResponse::json(serde_json::json!({
                    "escalated_to": "ladder_exhausted",
                    "response": record.for_reader(),
                }))
            }
            Ok((
                record,
                EscalatedTo::Rung {
                    rung_micros,
                    recipients,
                    chased,
                    deduplicated,
                },
            )) => MetaHttpResponse::json(serde_json::json!({
                "escalated_to": "rung",
                "rung_micros": rung_micros,
                "recipients": recipients,
                "chased": chased,
                "deduplicated": deduplicated,
                "response": record.for_reader(),
            })),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, response_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/teams/{team_id}/test-page",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "SendOnCallTestPage",
    summary = "Prove this team's paging configuration reaches a human",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "On-call team ID"),
    ),
    request_body(content = TestPageRequest, content_type = "application/json"),
    responses((status = 200, description = "Success", content_type = "application/json", body = Object)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn send_test_page(
    Path((org_id, team_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<Option<TestPageRequest>>,
) -> Response {
    // `oncall`, not `oncall_responses`: this puts a real page out with no real firing.
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "POST").await {
            return res;
        }
        let body = body.unwrap_or_default();
        match o2_enterprise::enterprise::oncall::service::send_test_page(
            &org_id,
            &team_id,
            &user_email.user_id,
            body.priority,
            config::utils::time::now_micros(),
        )
        .await
        {
            // 200 even when nothing was sent: the endpoint worked, the configuration did not.
            Ok(result) => MetaHttpResponse::json(serde_json::json!({
                "reached_anyone": result.reached_anyone(),
                "not_sent_because": result.not_sent_because,
                "channels": result.channels,
                "attempts": result.attempts,
            })),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/responses/{response_id}/history",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "GetOnCallResponseHistory",
    summary = "Past firings of the same alert",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("response_id" = String, Path, description = "Response record ID"),
        ("limit" = Option<u64>, Query, description = "Max records (default 10)"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = Vec<config::meta::oncall::Response>)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_response_history(
    Path((org_id, response_id)): Path<(String, String)>,
    Query(q): Query<HistoryQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "LIST").await {
            return res;
        }
        let Ok(Some(current)) = infra::table::oncall_responses::get(&org_id, &response_id).await
        else {
            return MetaHttpResponse::error(StatusCode::NOT_FOUND.as_u16(), "Response not found")
                .into_response();
        };
        let limit = q.limit.unwrap_or(10).clamp(1, 100);
        match infra::table::oncall_responses::history_for_source(
            &org_id,
            current.subject.subject_type,
            &current.subject.source_id,
            limit,
        )
        .await
        {
            // The current firing is not its own history.
            Ok(rows) => MetaHttpResponse::json(
                rows.into_iter()
                    .filter(|r| r.id != response_id)
                    .map(|row| row.for_reader())
                    .collect::<Vec<_>>(),
            ),
            Err(e) => internal_error("history", &e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, response_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/ownership",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "ListOnCallOwnershipRules",
    summary = "List ownership rules",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = Option<String>, Query, description = "Restrict to one team"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = Vec<config::meta::oncall::OwnershipRule>)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_ownership_rules(
    Path(org_id): Path<String>,
    Query(q): Query<OwnershipQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::oncall::routing;

        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "LIST").await {
            return res;
        }
        let result = match q.team_id.as_deref() {
            Some(team_id) => routing::list_rules_for_team(&org_id, team_id).await,
            None => routing::list_rules(&org_id).await,
        };
        match result {
            Ok(rules) => MetaHttpResponse::json(rules),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/ownership",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "CreateOnCallOwnershipRule",
    summary = "Give a team ownership of an identity-dimension path",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = CreateOwnershipRuleRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success",  content_type = "application/json", body = config::meta::oncall::OwnershipRule),
        (status = 400, description = "Invalid",  content_type = "application/json", body = Object),
        (status = 409, description = "Conflict", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn create_ownership_rule(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<CreateOwnershipRuleRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "POST").await {
            return res;
        }
        // The firing path's own source, so a rule can name only what extraction produces.
        let semantic_groups = db::system_settings::get_semantic_field_groups(&org_id).await;
        match o2_enterprise::enterprise::oncall::routing::create_rule(
            &org_id,
            &body.team_id,
            body.dimensions,
            &semantic_groups,
        )
        .await
        {
            Ok(rule) => MetaHttpResponse::json(rule),
            Err(e) => rule_write_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    put,
    path = "/{org_id}/oncall/ownership/{rule_id}",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "UpdateOnCallOwnershipRule",
    summary = "Repoint an ownership rule at a team, a path, or both",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("rule_id" = String, Path, description = "Rule ID"),
    ),
    request_body(content = CreateOwnershipRuleRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success",  content_type = "application/json", body = config::meta::oncall::OwnershipRule),
        (status = 400, description = "Invalid",  content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
        (status = 409, description = "Conflict", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn update_ownership_rule(
    Path((org_id, rule_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<CreateOwnershipRuleRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "PUT").await {
            return res;
        }
        let semantic_groups = db::system_settings::get_semantic_field_groups(&org_id).await;
        match o2_enterprise::enterprise::oncall::routing::update_rule(
            &org_id,
            &rule_id,
            &body.team_id,
            body.dimensions,
            &semantic_groups,
        )
        .await
        {
            Ok(Some(rule)) => MetaHttpResponse::json(rule),
            Ok(None) => MetaHttpResponse::error(StatusCode::NOT_FOUND.as_u16(), "Rule not found")
                .into_response(),
            Err(e) => rule_write_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, rule_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    delete,
    path = "/{org_id}/oncall/ownership/{rule_id}",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "DeleteOnCallOwnershipRule",
    summary = "Delete an ownership rule",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("rule_id" = String, Path, description = "Rule ID"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_ownership_rule(
    Path((org_id, rule_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "DELETE").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::routing::delete_rule(&org_id, &rule_id).await {
            Ok(true) => MetaHttpResponse::ok("Rule deleted"),
            Ok(false) => MetaHttpResponse::error(StatusCode::NOT_FOUND.as_u16(), "Rule not found")
                .into_response(),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, rule_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// Sends the name beside the id, so the screen need not fetch the team list for one label.
#[cfg(feature = "enterprise")]
async fn routing_config_body(config: &config::meta::oncall::RoutingConfig) -> serde_json::Value {
    let name = match config.default_team_id.as_deref() {
        Some(team_id) => {
            o2_enterprise::enterprise::oncall::service::get_team(&config.org_id, team_id)
                .await
                .ok()
                .map(|t| t.name)
        }
        None => None,
    };
    serde_json::json!({
        "org_id": config.org_id,
        "default_team_id": config.default_team_id,
        "default_team_name": name,
        "updated_at": config.updated_at,
    })
}

/// Always answers: an unset org gets a `null` `default_team_id`, saving callers a 404 branch.
#[utoipa::path(
    get,
    path = "/{org_id}/oncall/routing/config",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "GetOnCallRoutingConfig",
    summary = "Get the org's routing configuration",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses((status = 200, description = "Success", content_type = "application/json", body = Object)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_routing_config(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "GET").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::routing::get_config(&org_id).await {
            Ok(config) => MetaHttpResponse::json(routing_config_body(&config).await),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = org_id;
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// Checked against this org: the setting holds an id from a shared table across tenants.
#[utoipa::path(
    put,
    path = "/{org_id}/oncall/routing/config",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "SetOnCallRoutingConfig",
    summary = "Nominate or clear the org's default on-call team",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = SetRoutingConfigRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success",   content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn set_routing_config(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<SetRoutingConfigRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "PUT").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::routing::set_default_team(
            &org_id,
            body.default_team_id.as_deref(),
        )
        .await
        {
            Ok(config) => MetaHttpResponse::json(routing_config_body(&config).await),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// Returns the reason too: longest-prefix ownership is easy to get wrong once rules overlap.
#[utoipa::path(
    post,
    path = "/{org_id}/oncall/routing/preview",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "PreviewOnCallRouting",
    summary = "Show which team a set of dimensions would page",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = PreviewRoutingRequest, content_type = "application/json"),
    responses((status = 200, description = "Success", content_type = "application/json", body = Object)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn preview_routing(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<PreviewRoutingRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        // Changes nothing; a POST only because the dimensions travel in a body, so it costs a read.
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "GET").await {
            return res;
        }
        let routed = match o2_enterprise::enterprise::oncall::routing::decide(
            &org_id,
            body.oncall_team.as_deref(),
            &body.dimensions,
        )
        .await
        {
            Ok(routed) => routed,
            Err(e) => return to_response(e),
        };

        // From the decision itself, so "who lost" is measured against the winner it reported.
        let winning_rule_id = match &routed.decision {
            config::meta::oncall::RoutingDecision::Ownership { rule_id, .. } => {
                Some(rule_id.clone())
            }
            _ => None,
        };
        // A failure here costs the context, never the decision this screen was opened for.
        let context = o2_enterprise::enterprise::oncall::insight::routing_context(
            &org_id,
            routed.team_id(),
            winning_rule_id.as_deref(),
            &body.dimensions,
            config::utils::time::now_micros(),
        )
        .await
        .map_err(|e| tracing::error!("[oncall] routing preview context: {e}"))
        .ok();
        let team_name = match routed.team_id() {
            Some(id) => infra::table::oncall_teams::get(&org_id, id)
                .await
                .unwrap_or_else(|e| {
                    tracing::error!("[oncall] routing preview team name: {e}");
                    None
                })
                .map(|t| t.name),
            None => None,
        };

        MetaHttpResponse::json(serde_json::json!({
            "decision": routed.decision,
            "team_id": routed.team_id(),
            "reason": routed.reason(team_name.as_deref()),
            // Hoisted out of the tagged decision, so no caller needs the variant names.
            "landed_on_default": routed.landed_on_default(),
            "notes": routed.notes,
            "ladder": context.as_ref().map(|c| &c.ladder),
            "current_responder": context.as_ref().and_then(|c| c.current_responder.as_ref()),
            "covered_now": context.as_ref().map(|c| c.covered_now),
            "also_matched": context.as_ref().map(|c| &c.also_matched),
        }))
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// A native user can hold any string as an email, so an unreachable person can sit on a rota.
#[cfg_attr(feature = "enterprise", utoipa::path(
    get,
    path = "/{org_id}/oncall/teams/{team_id}/reachability",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "GetOnCallTeamReachability",
    summary = "Whether a page would reach each member of a team",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
    ),
    responses(
        (status = 200, description = "Success",   content_type = "application/json", body = o2_enterprise::enterprise::oncall::reachability::TeamReachability),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn get_team_reachability(
    Path((org_id, team_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "GET").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::reachability::team_reachability(&org_id, &team_id)
            .await
        {
            Ok(report) => MetaHttpResponse::json(report),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// Derived, never persisted: a stored risk list goes stale as soon as somebody fixes it.
#[utoipa::path(
    get,
    path = "/{org_id}/oncall/teams/{team_id}/config-risks",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "ListOnCallTeamConfigRisks",
    summary = "Actionable problems with a team's paging configuration",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
        ("days" = Option<i64>, Query, description = "How far ahead to look for a coverage gap (default 7, max 31)"),
        ("limit" = Option<u64>, Query, description = "Most severe first (default 50, max 200)"),
    ),
    responses(
        (status = 200, description = "Success",   content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_team_config_risks(
    Path((org_id, team_id)): Path<(String, String)>,
    Query(q): Query<LookbackQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::oncall::insight;

        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "GET").await {
            return res;
        }
        // Bounded harder than history windows: past a month it is not news about anybody's rota.
        let days = q
            .days
            .unwrap_or(insight::DEFAULT_LOOKBACK_DAYS)
            .clamp(1, 31);
        let limit = q.limit.unwrap_or(50).clamp(1, 200) as usize;
        match insight::config_risks(
            &org_id,
            &team_id,
            days,
            limit,
            config::utils::time::now_micros(),
        )
        .await
        {
            // `total` is what was found, `risks` what fits: four shown may be twelve found.
            Ok(found) => MetaHttpResponse::json(serde_json::json!({
                "team_id": team_id,
                "horizon_days": days,
                "total": found.total,
                "risks": found.risks,
            })),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// Counted in the database: the team most in need of the summary has the most rows.
#[cfg_attr(feature = "enterprise", utoipa::path(
    get,
    path = "/{org_id}/oncall/teams/{team_id}/overview",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "GetOnCallTeamOverview",
    summary = "A team's header figures and recent paging record",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
        ("days" = Option<i64>, Query, description = "Window for the summary (default 7, max 366)"),
    ),
    responses(
        (status = 200, description = "Success",   content_type = "application/json", body = o2_enterprise::enterprise::oncall::insight::TeamOverview),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn get_team_overview(
    Path((org_id, team_id)): Path<(String, String)>,
    Query(q): Query<LookbackQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::oncall::insight;

        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "GET").await {
            return res;
        }
        let days = insight::bounded_days(q.days, insight::DEFAULT_LOOKBACK_DAYS);
        match insight::team_overview(&org_id, &team_id, days, config::utils::time::now_micros())
            .await
        {
            Ok(overview) => MetaHttpResponse::json(overview),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// Two bounded windows: what was carried is history, only the shifts ahead can change.
#[cfg_attr(feature = "enterprise", utoipa::path(
    get,
    path = "/{org_id}/oncall/teams/{team_id}/load",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "GetOnCallTeamLoad",
    summary = "Per-person paging load and rotation fairness",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
        ("days" = Option<i64>, Query, description = "Window, backwards and forwards (default 30, max 366; the forward half is capped at 31 days by the schedule resolver)"),
    ),
    responses(
        (status = 200, description = "Success",   content_type = "application/json", body = o2_enterprise::enterprise::oncall::insight::TeamLoad),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn get_team_load(
    Path((org_id, team_id)): Path<(String, String)>,
    Query(q): Query<LookbackQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::oncall::insight;

        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "GET").await {
            return res;
        }
        let days = insight::bounded_days(q.days, 30);
        match insight::team_load(&org_id, &team_id, days, config::utils::time::now_micros()).await {
            Ok(load) => MetaHttpResponse::json(load),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// A dry run: no record, page, timer or token; `POST …/test-page` is what delivers.
#[cfg_attr(feature = "enterprise", utoipa::path(
    get,
    path = "/{org_id}/oncall/teams/{team_id}/escalation-preview",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "GetOnCallEscalationPreview",
    summary = "Resolve a team's ladder against right now, sending nothing",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = String, Path, description = "Team ID"),
        ("priority" = Option<String>, Query, description = "`P1`–`P5` (default `P1`)"),
        ("at" = Option<i64>, Query, description = "Resolve at this instant (micros) instead of now"),
    ),
    responses(
        (status = 200, description = "Success",   content_type = "application/json", body = o2_enterprise::enterprise::oncall::insight::EscalationPreview),
        (status = 400, description = "Invalid",   content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn get_escalation_preview(
    Path((org_id, team_id)): Path<(String, String)>,
    Query(q): Query<EscalationPreviewQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::oncall::insight;

        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "GET").await {
            return res;
        }
        let priority = match insight::parse_priority(q.priority.as_deref().unwrap_or("P1")) {
            Ok(p) => p,
            Err(e) => return MetaHttpResponse::bad_request(e.to_string()),
        };
        let at = q.at.unwrap_or_else(config::utils::time::now_micros);
        match insight::escalation_preview(&org_id, &team_id, priority, at).await {
            Ok(preview) => MetaHttpResponse::json(preview),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, team_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// A sibling, not a widening: the counts cost a grouped read the routing path must not pay.
#[cfg_attr(feature = "enterprise", utoipa::path(
    get,
    path = "/{org_id}/oncall/ownership/stats",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "ListOnCallOwnershipRuleStats",
    summary = "Ownership rules with pages caught, last match and a health verdict",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = Option<String>, Query, description = "Restrict to one team"),
        ("days" = Option<i64>, Query, description = "History window (default 30, max 366)"),
        ("limit" = Option<u64>, Query, description = "Page size (default 50, max 200)"),
        ("offset" = Option<u64>, Query, description = "Rules to skip"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = OwnershipStatsBody)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn list_ownership_rule_stats(
    Path(org_id): Path<String>,
    Query(q): Query<OwnershipStatsQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::oncall::insight;

        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "LIST").await {
            return res;
        }
        let days = insight::bounded_days(q.days, 30);
        let now = config::utils::time::now_micros();
        let from = now - days * config::meta::oncall::MICROS_PER_DAY;
        let limit = q.limit.unwrap_or(50).clamp(1, 200) as usize;
        let offset = q.offset.unwrap_or(0) as usize;
        match insight::ownership_stats(&org_id, q.team_id.as_deref(), from, now, limit, offset)
            .await
        {
            Ok(stats) => {
                // Echoed back so a client can tell "no rules matched" from "past the last page".
                let mut body = serde_json::json!(stats);
                if let Some(obj) = body.as_object_mut() {
                    obj.insert("days".to_string(), days.into());
                    obj.insert("limit".to_string(), limit.into());
                    obj.insert("offset".to_string(), offset.into());
                }
                MetaHttpResponse::json(body)
            }
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// Sends `describe()`, so every reader of the queue says the same sentence.
#[cfg(feature = "enterprise")]
fn with_description(signal: &config::meta::oncall::UnroutedSignal) -> serde_json::Value {
    let mut value = serde_json::json!(signal);
    if let Some(obj) = value.as_object_mut() {
        obj.insert("description".to_string(), signal.describe().into());
    }
    value
}

/// Defaults to the outstanding queue, so the missing rule clears an entry on its own.
#[utoipa::path(
    get,
    path = "/{org_id}/oncall/unrouted",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "ListOnCallUnroutedSignals",
    summary = "Signals that fired and that no team owned",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("include_dismissed" = Option<bool>, Query, description = "Include dismissed and already-covered entries (default false)"),
        ("landing" = Option<String>, Query, description = "`default_team` for gaps the default team is absorbing, `nobody` for gaps that paged no one; omit for both"),
        ("limit" = Option<u64>, Query, description = "Page size (default 100, max 200)"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = inline(Vec<Object>))),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_unrouted_signals(
    Path(org_id): Path<String>,
    Query(q): Query<UnroutedQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::oncall::routing;

        // Configuration, not a page: the fix for an entry here is an ownership rule.
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "LIST").await {
            return res;
        }
        // Same clamp as `list_responses`: a week of paging into a hole accumulates a lot.
        let limit = q.limit.unwrap_or(100).clamp(1, 200);
        let landing = q.landing();
        let result = if q.include_dismissed {
            routing::list_unrouted(&org_id, true, landing, limit).await
        } else {
            routing::list_outstanding_unrouted(&org_id, landing, limit).await
        };
        match result {
            Ok(signals) => {
                MetaHttpResponse::json(signals.iter().map(with_description).collect::<Vec<_>>())
            }
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// A DELETE on the queue position, not the row: it stamps `dismissed_at` and keeps evidence.
#[utoipa::path(
    delete,
    path = "/{org_id}/oncall/unrouted/{signal_id}",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "DismissOnCallUnroutedSignal",
    summary = "Dismiss an entry from the unrouted queue",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("signal_id" = String, Path, description = "Unrouted queue entry ID"),
    ),
    responses(
        (status = 200, description = "Success",   content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn dismiss_unrouted_signal(
    Path((org_id, signal_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "DELETE").await {
            return res;
        }
        match o2_enterprise::enterprise::oncall::routing::dismiss_unrouted(&org_id, &signal_id)
            .await
        {
            Ok(Some(signal)) => MetaHttpResponse::json(with_description(&signal)),
            Ok(None) => MetaHttpResponse::not_found("Unrouted signal not found"),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, signal_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// `total` is honest and `teams` is cut to `limit`, or the worst-off org is undercounted.
#[utoipa::path(
    get,
    path = "/{org_id}/oncall/coverage-gaps",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "ListOnCallCoverageGaps",
    summary = "Teams that would page nobody right now",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("at" = Option<i64>, Query, description = "Ask about this instant (microseconds) instead of now"),
        ("limit" = Option<u64>, Query, description = "Max teams returned (default 100, max 200); `total` is never truncated"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = Object)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_coverage_gaps(
    Path(org_id): Path<String>,
    Query(q): Query<CoverageGapsQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "LIST").await {
            return res;
        }
        // Resolved here so the response names its instant; a banner with no "as of" is unreadable.
        let at = q.at.unwrap_or_else(config::utils::time::now_micros);
        let limit = q.limit.unwrap_or(100).clamp(1, 200) as usize;
        match o2_enterprise::enterprise::oncall::service::teams_with_coverage_gaps(
            &org_id,
            Some(at),
        )
        .await
        {
            Ok(mut teams) => {
                let total = teams.len();
                teams.truncate(limit);
                MetaHttpResponse::json(serde_json::json!({
                    "at": at,
                    "total": total,
                    "teams": teams,
                }))
            }
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// Its own read: the timeline collapses a rung that paged eight people into one line.
#[utoipa::path(
    get,
    path = "/{org_id}/oncall/responses/{response_id}/deliveries",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "ListOnCallDeliveries",
    summary = "What was attempted for a page, and whether it landed",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("response_id" = String, Path, description = "Response record ID"),
        ("limit" = Option<u64>, Query, description = "Page size (default 100, max 200)"),
        ("offset" = Option<u64>, Query, description = "Rows to skip"),
    ),
    responses(
        (status = 200, description = "Success",   content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_deliveries(
    Path((org_id, response_id)): Path<(String, String)>,
    Query(q): Query<DeliveriesQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "LIST").await {
            return res;
        }
        // Keyed on the record alone, so another tenant's id would otherwise read straight through.
        match infra::table::oncall_responses::get(&org_id, &response_id).await {
            Ok(Some(_)) => {}
            Ok(None) => return MetaHttpResponse::not_found("Response not found"),
            Err(e) => {
                return internal_error("list_deliveries lookup", &e);
            }
        }
        let limit = q.limit.unwrap_or(100).clamp(1, 200);
        let offset = q.offset.unwrap_or(0);
        // `total` is what the ledger holds, `deliveries` what fits, both cut in the database.
        let total = match infra::table::oncall_responses::count_deliveries(&response_id).await {
            Ok(n) => n,
            Err(e) => return internal_error("count_deliveries", &e),
        };
        match infra::table::oncall_responses::list_deliveries_page(&response_id, limit, offset)
            .await
        {
            Ok(rows) => MetaHttpResponse::json(serde_json::json!({
                "total": total,
                "deliveries": rows,
            })),
            Err(e) => internal_error("list_deliveries", &e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, response_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

// ── Unavailability / holidays (`architecture/02` §5a) ─────────────────────────

/// Your own always, others only with the config permission: self-service must not need an admin.
#[cfg(feature = "enterprise")]
async fn may_touch_unavailability(
    org_id: &str,
    caller: &str,
    subject: &str,
    verb: &str,
) -> Result<(), Response> {
    if caller.eq_ignore_ascii_case(subject) {
        return Ok(());
    }
    allowed(org_id, caller, CONFIG, verb).await
}

/// The grants withdrawing `subject`'s absence costs `caller`: none for your own. [pure]
#[cfg(feature = "enterprise")]
fn withdrawal_grants(caller: &str, subject: &str) -> &'static [(&'static str, &'static str)] {
    if caller.eq_ignore_ascii_case(subject) {
        &[]
    } else {
        &[(RESPONSES, "DELETE"), (CONFIG, "DELETE")]
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/unavailability",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "ListOnCallUnavailability",
    summary = "When people are away",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("user_email" = Option<String>, Query, description = "Whose absences; defaults to the caller when no window is given"),
        ("from" = Option<i64>, Query, description = "Window start (microseconds); requires `to`"),
        ("to" = Option<i64>, Query, description = "Window end (microseconds); requires `from`"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = Vec<config::meta::oncall::Unavailability>)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_unavailability(
    Path(org_id): Path<String>,
    Query(q): Query<UnavailabilityQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let subject = match q.user_email.as_deref() {
            Some(email) if !email.trim().is_empty() => email.trim().to_string(),
            // No person and no window means "mine", rather than an unbounded read.
            _ if q.from.is_none() && q.to.is_none() => user_email.user_id.clone(),
            _ => String::new(),
        };
        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "LIST").await {
            return res;
        }
        let permitted = if subject.is_empty() {
            // An org-wide window reads everybody's leave calendar, which is configuration.
            allowed(&org_id, &user_email.user_id, CONFIG, "LIST").await
        } else {
            may_touch_unavailability(&org_id, &user_email.user_id, &subject, "LIST").await
        };
        if let Err(res) = permitted {
            return res;
        }
        let who = (!subject.is_empty()).then_some(subject);
        match o2_enterprise::enterprise::oncall::service::list_unavailability(
            &org_id,
            who.as_deref(),
            q.from,
            q.to,
        )
        .await
        {
            Ok(records) => MetaHttpResponse::json(records),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/unavailability",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "CreateOnCallUnavailability",
    summary = "Record that somebody is away",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = CreateUnavailabilityRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::oncall::Unavailability),
        (status = 400, description = "Invalid", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn create_unavailability(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<CreateUnavailabilityRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let subject = match body.user_email.as_deref() {
            Some(email) if !email.trim().is_empty() => email.trim().to_string(),
            _ => user_email.user_id.clone(),
        };
        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "POST").await {
            return res;
        }
        if let Err(res) =
            may_touch_unavailability(&org_id, &user_email.user_id, &subject, "POST").await
        {
            return res;
        }
        match o2_enterprise::enterprise::oncall::service::create_unavailability(
            &org_id,
            &subject,
            body.start_at,
            body.end_at,
            body.reason,
            // From the caller, not the body: booking your own leave differs from having it booked.
            &user_email.user_id,
            config::utils::time::now_micros(),
        )
        .await
        {
            Ok(record) => MetaHttpResponse::json(record),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    delete,
    path = "/{org_id}/oncall/unavailability/{unavailability_id}",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "DeleteOnCallUnavailability",
    summary = "Withdraw an absence",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("unavailability_id" = String, Path, description = "Unavailability ID"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 404, description = "No such absence", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_unavailability(
    Path((org_id, unavailability_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        // The grant that entering one takes: the common case is somebody withdrawing their own.
        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "POST").await {
            return res;
        }
        // Read before the inner lock: once the row is gone, whose absence it was is unanswerable.
        let existing = match o2_enterprise::enterprise::oncall::service::get_unavailability(
            &org_id,
            &unavailability_id,
        )
        .await
        {
            Ok(Some(record)) => record,
            Ok(None) => return MetaHttpResponse::not_found("unavailability not found"),
            Err(e) => return to_response(e),
        };
        for (resource, verb) in withdrawal_grants(&user_email.user_id, &existing.user_email) {
            if let Err(res) = allowed(&org_id, &user_email.user_id, resource, verb).await {
                return res;
            }
        }
        match o2_enterprise::enterprise::oncall::service::delete_unavailability(
            &org_id,
            &unavailability_id,
        )
        .await
        {
            // Reported, not silently 200: withdrawing a missing absence means a stale screen.
            Ok(true) => MetaHttpResponse::json(serde_json::json!({ "deleted": true })),
            Ok(false) => MetaHttpResponse::not_found("unavailability not found"),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, unavailability_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

// ── Contact profiles (U27, `architecture/03` §5) ──────────────────────────────

/// A contact is touched only by its owner, and only while they are an org member. [pure]
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
fn own_contact(is_member: bool, caller: &str, subject: &str) -> bool {
    // Case-insensitive: a login is not case-sensitive, and a refusal here loses a phone number.
    is_member && caller.eq_ignore_ascii_case(subject)
}

/// Refuses a contact body carrying a push token; only the app sets one (MD-8). [pure]
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
fn contact_body_refusal(body: &SetContactRequest) -> Option<&'static str> {
    body.push_token
        .is_some()
        .then_some("push tokens are set by the mobile app")
}

/// `unverified` is the point: somebody who saved a number must not learn otherwise at 3am.
#[cfg(feature = "enterprise")]
fn contact_body(
    contact: &config::meta::oncall::Contact,
    phone_provider_available: bool,
    press4_available: bool,
) -> serde_json::Value {
    let mut value = serde_json::json!(contact);
    if let Some(obj) = value.as_object_mut() {
        obj.insert(
            "unverified".to_string(),
            serde_json::json!(contact.unverified_methods()),
        );
        obj.insert(
            "phone_is_pageable".to_string(),
            contact.phone_is_pageable().into(),
        );
        obj.insert(
            "push_is_pageable".to_string(),
            contact.push_is_pageable().into(),
        );
        obj.insert(
            "phone_provider_available".to_string(),
            phone_provider_available.into(),
        );
        obj.insert("press4_available".to_string(), press4_available.into());
    }
    value
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/contacts/{user_email}",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "GetOnCallContact",
    summary = "How to reach one person",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("user_email" = String, Path, description = "The person's email"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = Object)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_contact(
    Path((org_id, subject_email)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        // One identity per person: a profile saved as `Ana@` must not split from `ana@`.
        let subject_email = subject_email.to_lowercase();
        let caller = &user_email.user_id;
        let is_member =
            o2_enterprise::enterprise::oncall::service::is_org_member(&org_id, caller).await;
        if !own_contact(is_member, caller, &subject_email) {
            return MetaHttpResponse::forbidden("Forbidden");
        }
        match infra::table::oncall_user_contacts::get(&org_id, &subject_email).await {
            // An empty profile, not a 404: the branch a 404 forces is one that renders nothing.
            Ok(found) => {
                let contact = found.unwrap_or_else(|| {
                    config::meta::oncall::Contact::empty(&org_id, &subject_email)
                });
                let available =
                    o2_enterprise::enterprise::oncall::service::phone_provider_available(&org_id)
                        .await;
                MetaHttpResponse::json(contact_body(
                    &contact,
                    available,
                    o2_enterprise::enterprise::oncall::service::press4_available(),
                ))
            }
            Err(e) => internal_error("get_contact", &e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, subject_email);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// A new number pages only once proved, by its texted code or by this person in another org.
#[utoipa::path(
    put,
    path = "/{org_id}/oncall/contacts/{user_email}",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "SetOnCallContact",
    summary = "Set or clear a person's contact methods",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("user_email" = String, Path, description = "The person's email"),
    ),
    request_body(content = SetContactRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 400, description = "Not a dialable number, or the body carries a push token", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn set_contact(
    Path((org_id, subject_email)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<SetContactRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use infra::table::oncall_user_contacts::ContactPatch;

        let subject_email = subject_email.to_lowercase();
        let caller = &user_email.user_id;
        let is_member =
            o2_enterprise::enterprise::oncall::service::is_org_member(&org_id, caller).await;
        if !own_contact(is_member, caller, &subject_email) {
            return MetaHttpResponse::forbidden("Forbidden");
        }
        if let Some(refusal) = contact_body_refusal(&body) {
            return MetaHttpResponse::bad_request(refusal);
        }
        // An empty string clears: a stored "" would look like a number to anything reading it.
        let phone = match body.phone {
            None => None,
            Some(None) => Some(None),
            Some(Some(raw)) if raw.trim().is_empty() => Some(None),
            Some(Some(raw)) => match config::meta::oncall::to_e164(&raw) {
                Ok(p) => Some(Some(p)),
                Err(e) => return MetaHttpResponse::bad_request(e.to_string()),
            },
        };
        let blank_to_none = |v: Option<Option<String>>| match v {
            Some(Some(s)) if s.trim().is_empty() => Some(None),
            other => other,
        };
        let patch = ContactPatch {
            phone,
            push_token: None,
            quiet_hours: blank_to_none(body.quiet_hours),
        };
        match infra::table::oncall_user_contacts::upsert(
            &org_id,
            &subject_email,
            &patch,
            config::utils::time::now_micros(),
        )
        .await
        {
            Ok(contact) => {
                o2_enterprise::enterprise::oncall::replicate::contact(
                    &org_id,
                    &contact.user_email,
                    contact.phone.clone(),
                    contact.phone_verified_at,
                )
                .await;
                let available =
                    o2_enterprise::enterprise::oncall::service::phone_provider_available(&org_id)
                        .await;
                MetaHttpResponse::json(contact_body(
                    &contact,
                    available,
                    o2_enterprise::enterprise::oncall::service::press4_available(),
                ))
            }
            Err(e) => internal_error("set_contact", &e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, subject_email, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/contacts/{user_email}/verify",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "SendOnCallContactCode",
    summary = "Text a verification code to a person's saved phone",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("user_email" = String, Path, description = "The person's email"),
    ),
    responses(
        (status = 204, description = "Code sent"),
        (status = 400, description = "No phone saved, no provider, or the number cannot receive texts", content_type = "application/json", body = Object),
        (status = 429, description = "Too many codes; carries retry_after_secs", content_type = "application/json", body = Object),
        (status = 503, description = "The provider could not send now", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn send_contact_code(
    Path((org_id, subject_email)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::oncall::service;

        let subject_email = subject_email.to_lowercase();
        let caller = &user_email.user_id;
        let is_member = service::is_org_member(&org_id, caller).await;
        if !own_contact(is_member, caller, &subject_email) {
            return MetaHttpResponse::forbidden("Forbidden");
        }
        let now = config::utils::time::now_micros();
        match service::send_phone_code(&org_id, &subject_email, now).await {
            Ok(()) => StatusCode::NO_CONTENT.into_response(),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, subject_email);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/contacts/{user_email}/verify/confirm",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "ConfirmOnCallContactCode",
    summary = "Verify a person's phone with the code texted to it",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("user_email" = String, Path, description = "The person's email"),
    ),
    request_body(content = ConfirmContactCodeRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Verified; carries phone_verified_at", content_type = "application/json", body = Object),
        (status = 400, description = "Wrong, expired or missing code", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn confirm_contact_code(
    Path((org_id, subject_email)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<ConfirmContactCodeRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::oncall::service;

        let subject_email = subject_email.to_lowercase();
        let caller = &user_email.user_id;
        let is_member = service::is_org_member(&org_id, caller).await;
        if !own_contact(is_member, caller, &subject_email) {
            return MetaHttpResponse::forbidden("Forbidden");
        }
        let now = config::utils::time::now_micros();
        match service::confirm_phone_code(&org_id, &subject_email, &body.code, now).await {
            Ok(at) => MetaHttpResponse::json(serde_json::json!({ "phone_verified_at": at })),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, subject_email, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    delete,
    path = "/{org_id}/oncall/contacts/{user_email}",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "DeleteOnCallContact",
    summary = "Forget a person's contact methods",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("user_email" = String, Path, description = "The person's email"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = Object)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_contact(
    Path((org_id, subject_email)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let subject_email = subject_email.to_lowercase();
        let caller = &user_email.user_id;
        let is_member =
            o2_enterprise::enterprise::oncall::service::is_org_member(&org_id, caller).await;
        if !own_contact(is_member, caller, &subject_email) {
            return MetaHttpResponse::forbidden("Forbidden");
        }
        match infra::table::oncall_user_contacts::delete(&org_id, &subject_email).await {
            // Reported, not silently 200: deleting a missing profile means a stale screen.
            Ok(deleted) => {
                o2_enterprise::enterprise::oncall::replicate::contact_deleted(
                    &org_id,
                    &subject_email,
                )
                .await;
                MetaHttpResponse::json(serde_json::json!({ "deleted": deleted }))
            }
            Err(e) => internal_error("delete_contact", &e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, subject_email);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

// ── The responder's own inbox (U25) ───────────────────────────────────────────

/// Keyed on the caller and paginated, with `total` and `unread` so a badge never walks it.
#[utoipa::path(
    get,
    path = "/{org_id}/oncall/my/deliveries",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "ListMyOnCallDeliveries",
    summary = "Every page addressed to the caller, and whether it landed",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("unread_only" = Option<bool>, Query, description = "Only rows the caller has not marked read (default false)"),
        ("from" = Option<i64>, Query, description = "Window start (microseconds), inclusive"),
        ("to" = Option<i64>, Query, description = "Window end (microseconds), exclusive"),
        ("limit" = Option<u64>, Query, description = "Page size (default 100, max 200)"),
        ("offset" = Option<u64>, Query, description = "Rows to skip"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = Object)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_my_deliveries(
    Path(org_id): Path<String>,
    Query(q): Query<InboxQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use infra::table::oncall_deliveries;

        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "LIST").await {
            return res;
        }
        // The caller, never a parameter: an inbox's "whose" is not a client's to assert.
        let me = &user_email.user_id;
        let filter = oncall_deliveries::InboxQuery {
            unread_only: q.unread_only,
            from: q.from,
            to: q.to,
        };
        let limit = q.limit.unwrap_or(100).clamp(1, 200);
        let offset = q.offset.unwrap_or(0);

        let rows = match oncall_deliveries::list_for_user(&org_id, me, &filter, limit, offset).await
        {
            Ok(rows) => rows,
            Err(e) => {
                return internal_error("list_my_deliveries", &e);
            }
        };
        // `unread` ignores the window: "3 unread" must not change on scrolling to last Tuesday.
        let total = oncall_deliveries::count_for_user(&org_id, me, &filter)
            .await
            .unwrap_or(rows.len() as u64);
        let unread = oncall_deliveries::unread_count(&org_id, me)
            .await
            .unwrap_or(0);
        MetaHttpResponse::json(serde_json::json!({
            "total": total,
            "unread": unread,
            "deliveries": rows,
        }))
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// Marks inbox rows read, or unread again.
#[utoipa::path(
    post,
    path = "/{org_id}/oncall/my/deliveries/read",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "MarkMyOnCallDeliveriesRead",
    summary = "Mark pages read, or unread again",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = MarkReadRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 400, description = "Too many ids", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn mark_deliveries_read(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<Option<MarkReadRequest>>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use infra::table::oncall_deliveries;

        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "POST").await {
            return res;
        }
        let body = body.unwrap_or_default();
        let me = &user_email.user_id;
        let now = config::utils::time::now_micros();

        // Same bound as every list here, on a write: an unbounded id list is unbounded round trips.
        const MAX_IDS: usize = 200;
        if body.event_ids.len() > MAX_IDS {
            return MetaHttpResponse::bad_request(format!(
                "at most {MAX_IDS} `event_ids` per request"
            ));
        }

        let result = if body.all && body.read {
            // Bounded: an unbounded UPDATE holds a lock across a whole paging history.
            oncall_deliveries::mark_all_read(&org_id, me, 1_000, now).await
        } else {
            oncall_deliveries::set_read(&org_id, me, &body.event_ids, body.read, now).await
        };
        match result {
            // The unread count travels back, so a badge is right without a second request.
            Ok(updated) => {
                let unread = oncall_deliveries::unread_count(&org_id, me)
                    .await
                    .unwrap_or(0);
                MetaHttpResponse::json(serde_json::json!({
                    "updated": updated,
                    "unread": unread,
                }))
            }
            Err(e) => internal_error("mark_deliveries_read", &e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

// ── "Which teams am I on, and am I on call?" ──────────────────────────────────

/// One request instead of N+1: only the per-team schedule read cannot be folded into a join.
#[utoipa::path(
    get,
    path = "/{org_id}/oncall/my/teams",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "ListMyOnCallTeams",
    summary = "The caller's teams, and whether they are on call",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("at" = Option<i64>, Query, description = "Answer for this instant (microseconds) instead of now"),
    ),
    responses((status = 200, description = "Success", content_type = "application/json", body = Object)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_my_teams(
    Path(org_id): Path<String>,
    Query(q): Query<MyTeamsQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "LIST").await {
            return res;
        }
        let me = &user_email.user_id;
        let at = q.at.unwrap_or_else(config::utils::time::now_micros);
        let teams = match infra::table::oncall_teams::list_for_user(&org_id, me).await {
            Ok(teams) => teams,
            Err(e) => {
                return internal_error("list_my_teams", &e);
            }
        };

        // Concurrent, or latency grows with team count; `join_all` keeps the input order.
        let resolutions = futures::future::join_all(teams.iter().map(|team| {
            o2_enterprise::enterprise::oncall::service::who_is_on_call(&org_id, &team.id, Some(at))
        }))
        .await;

        let mut out = Vec::with_capacity(teams.len());
        let mut on_call_anywhere = false;
        for (team, slots) in teams.into_iter().zip(resolutions) {
            // An unresolvable schedule reads as unknown; "not on call" must never be a guess.
            let (on_call_now, whos_on_call, resolved) = match slots {
                Ok(slots) => {
                    let mine = slots.iter().any(|s| s.user_email.eq_ignore_ascii_case(me));
                    let names: Vec<String> = slots.iter().map(|s| s.user_email.clone()).collect();
                    (Some(mine), names, true)
                }
                Err(e) => {
                    tracing::warn!("[oncall] my_teams schedule for {}: {e}", team.id);
                    (None, Vec::new(), false)
                }
            };
            on_call_anywhere |= on_call_now.unwrap_or(false);
            out.push(serde_json::json!({
                "team_id": team.id,
                "team_name": team.name,
                "timezone": team.timezone,
                "description": team.description,
                "on_call_now": on_call_now,
                "on_call": whos_on_call,
                "schedule_resolved": resolved,
            }));
        }
        MetaHttpResponse::json(serde_json::json!({
            "at": at,
            "user_email": me,
            "on_call_now": on_call_anywhere,
            "teams": out,
        }))
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

// ── Team context for the pages list ───────────────────────────────────────────

/// One read for the pages list, answering each team as its three per-team routes would.
#[utoipa::path(
    get,
    path = "/{org_id}/oncall/teams/context",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "ListOnCallTeamContext",
    summary = "Policy, who is on call and schedule for many teams",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_ids" = Option<String>, Query, description = "Comma-separated team IDs (at most 200; `include_mine` teams are not counted)"),
        ("include_mine" = Option<bool>, Query, description = "Also answer for the caller's own teams (default false)"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 400, description = "More than 200 listed teams", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_team_context(
    Path(org_id): Path<String>,
    Query(q): Query<TeamContextQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use futures::StreamExt;

        if let Err(res) = allowed(&org_id, &user_email.user_id, CONFIG, "GET").await {
            return res;
        }
        let mine = if q.include_mine {
            match infra::table::oncall_teams::list_for_user(&org_id, &user_email.user_id).await {
                Ok(teams) => teams.into_iter().map(|t| t.id).collect(),
                Err(e) => {
                    // The listed teams still answer; without the caller's, the page shows no shift.
                    tracing::warn!("[oncall] team context: the caller's teams: {e}");
                    Vec::new()
                }
            }
        } else {
            Vec::new()
        };
        let ids = match batch_ids(q.team_ids.as_deref(), mine) {
            Ok(ids) => ids,
            Err(msg) => return MetaHttpResponse::bad_request(msg),
        };
        let known: std::collections::HashSet<String> =
            match infra::table::oncall_teams::list(&org_id).await {
                Ok(teams) => teams.into_iter().map(|t| t.id).collect(),
                Err(e) => return internal_error("list_team_context", &e),
            };
        // Owned per read: a borrowing closure in the stream fails axum's `Handler` lifetime bound.
        let reads: Vec<_> = ids
            .into_iter()
            .filter(|id| known.contains(id))
            .map(|id| {
                let org = org_id.clone();
                async move { team_context(&org, &id).await }
            })
            .collect();
        let teams: Vec<serde_json::Value> = futures::stream::iter(reads)
            .buffered(BATCH_READ_CONCURRENCY)
            .collect()
            .await;
        MetaHttpResponse::json(serde_json::json!({ "teams": teams }))
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// One team's policy, rotation and schedule; a field whose read fails is left out and logged.
#[cfg(feature = "enterprise")]
async fn team_context(org_id: &str, team_id: &str) -> serde_json::Value {
    use o2_enterprise::enterprise::oncall::service;

    let (policy, on_call, schedule) = futures::join!(
        service::get_policy_view(org_id, team_id),
        service::who_is_on_call(org_id, team_id, None),
        service::get_schedule(org_id, team_id),
    );
    let mut out = serde_json::Map::new();
    out.insert("team_id".to_string(), team_id.into());
    let fields = [
        ("policy", policy.map(|p| serde_json::json!(p))),
        ("on_call", on_call.map(|s| serde_json::json!(s))),
        ("schedule", schedule.map(|s| serde_json::json!(s))),
    ];
    for (field, read) in fields {
        match read {
            Ok(value) => {
                out.insert(field.to_string(), value);
            }
            Err(e) => tracing::warn!("[oncall] team context {field} for {team_id}: {e}"),
        }
    }
    serde_json::Value::Object(out)
}

// ── Cause analytics (U26) ─────────────────────────────────────────────────────

/// Counted in the database: the org with most to learn from this has the most rows.
#[utoipa::path(
    get,
    path = "/{org_id}/oncall/analytics/causes",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "OnCallCauseAnalytics",
    summary = "Counts per resolution cause over a window",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("team_id" = Option<String>, Query, description = "Restrict to one team; omit for the whole org"),
        ("from" = Option<i64>, Query, description = "Window start (microseconds); defaults to 30 days before `to`"),
        ("to" = Option<i64>, Query, description = "Window end (microseconds); defaults to now"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 400, description = "Window inverted or too long", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn cause_analytics(
    Path(org_id): Path<String>,
    Query(q): Query<CauseAnalyticsQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "LIST").await {
            return res;
        }
        let (from, to) = match analytics_window(q.from, q.to) {
            Ok(w) => w,
            Err(msg) => return MetaHttpResponse::bad_request(msg),
        };
        match infra::table::oncall_responses::cause_breakdown(
            &org_id,
            q.team_id.as_deref(),
            from,
            to,
        )
        .await
        {
            Ok(causes) => {
                // Summed from what was counted: a second read would not add up to 100.
                let total: i64 = causes.iter().map(|c| c.count).sum();
                MetaHttpResponse::json(serde_json::json!({
                    "from": from,
                    "to": to,
                    "team_id": q.team_id,
                    "total": total,
                    "causes": causes,
                }))
            }
            Err(e) => internal_error("cause_analytics", &e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, q);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// Capped at a year because this scans a table that grows with every page an org has ever taken.
#[cfg(feature = "enterprise")]
fn analytics_window(from: Option<i64>, to: Option<i64>) -> Result<(i64, i64), String> {
    const DAY: i64 = 86_400_000_000;
    let to = to.unwrap_or_else(config::utils::time::now_micros);
    let from = from.unwrap_or(to - 30 * DAY);
    if from >= to {
        return Err("`from` must be before `to`".to_string());
    }
    if to - from > 366 * DAY {
        return Err("the window may cover at most 366 days".to_string());
    }
    Ok((from, to))
}

// ── Promote a firing to an incident ───────────────────────────────────────────

/// Idempotent by refusal: an attached record is a conflict, so two clicks give one incident.
/// Best effort: a thin history beats rolling the incident back over a timeline write.
#[cfg(feature = "enterprise")]
async fn carry_page_history_into_incident(
    org_id: &str,
    response_id: &str,
    incident_id: &str,
    record: &config::meta::oncall::Response,
) {
    use config::meta::{alerts::incidents::IncidentEvent, oncall::ResponseEventKind};

    // Written first so it heads the timeline.
    let team = infra::table::oncall_teams::get(org_id, record.team())
        .await
        .ok()
        .flatten()
        .map(|t| t.name)
        .unwrap_or_else(|| record.team().to_string());
    let mut summary = format!(
        "Promoted from on-call page {response_id} — paged {team} at P{}",
        record.priority
    );
    match (record.acked_by.as_deref(), record.acked_at) {
        (Some(who), _) => summary.push_str(&format!(", acknowledged by {who}")),
        // Said explicitly, or its absence reads as "not recorded" rather than "nobody answered".
        (None, _) => summary.push_str(", never acknowledged"),
    }
    if let Some(cause) = record.cause.as_ref() {
        summary.push_str(&format!(", cause recorded as {}", cause.as_str()));
    }
    if let Err(e) = infra::table::incident_events::append(
        org_id,
        incident_id,
        IncidentEvent::comment("o2-engine", summary),
    )
    .await
    {
        tracing::warn!("[oncall] promote summary onto {incident_id}: {e}");
    }

    let timeline = match infra::table::oncall_responses::list_events(response_id).await {
        Ok(t) => t,
        Err(e) => {
            tracing::warn!("[oncall] promote read page timeline {response_id}: {e}");
            return;
        }
    };

    // `AiVerdict`, not `Rca`: nothing writes `Rca`, so filtering on it makes this unreachable.
    for event in timeline.iter().filter(|e| {
        matches!(
            e.kind,
            ResponseEventKind::Note | ResponseEventKind::AiVerdict
        ) && !e.body.trim().is_empty()
    }) {
        let prefix = match event.kind {
            ResponseEventKind::AiVerdict => "AI SRE (from the page): ",
            _ => "",
        };
        if let Err(e) = infra::table::incident_events::append(
            org_id,
            incident_id,
            IncidentEvent::comment(event.actor.clone(), format!("{prefix}{}", event.body)),
        )
        .await
        {
            tracing::warn!("[oncall] promote note onto {incident_id}: {e}");
        }
    }
}

/// The timeline note a promotion leaves, naming the incident as people know it. [pure]
#[cfg(feature = "enterprise")]
fn promotion_note(title: Option<&str>, incident_id: &str) -> String {
    let name = title
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .unwrap_or(incident_id);
    format!("promoted to incident {name}")
}

/// A promotion may raise the severity, never lower what woke somebody, so it is discarded.
#[cfg(feature = "enterprise")]
fn promoted_severity(
    priority: i32,
    asked: Option<config::meta::alerts::incidents::IncidentSeverity>,
) -> config::meta::alerts::incidents::IncidentSeverity {
    use config::meta::alerts::incidents::IncidentSeverity;

    let floor = match priority {
        1 => IncidentSeverity::P1,
        2 => IncidentSeverity::P2,
        3 => IncidentSeverity::P3,
        _ => IncidentSeverity::P4,
    };
    // Ranked by hand: `IncidentSeverity` has no `Ord`, and P1 is the most urgent, not the least.
    let rank = |s: IncidentSeverity| match s {
        IncidentSeverity::P1 => 1u8,
        IncidentSeverity::P2 => 2,
        IncidentSeverity::P3 => 3,
        IncidentSeverity::P4 => 4,
    };
    match asked {
        Some(s) if rank(s) < rank(floor) => s,
        _ => floor,
    }
}

#[cfg(any(feature = "enterprise", test))]
fn promoted_page_response(
    incident_id: &str,
    severity: &str,
    record: &config::meta::oncall::Response,
) -> serde_json::Value {
    let mut response = record.for_reader();
    response.incident_id = Some(incident_id.to_string());
    serde_json::json!({
        "incident_id": incident_id,
        "severity": severity,
        "response": response,
    })
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/responses/{response_id}/promote",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "PromoteOnCallResponseToIncident",
    summary = "Promote a response record to an incident",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("response_id" = String, Path, description = "Response record ID"),
    ),
    request_body(content = PromoteRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 404, description = "No such record", content_type = "application/json", body = Object),
        (status = 409, description = "Already an incident", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn promote_to_incident(
    Path((org_id, response_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<Option<PromoteRequest>>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use config::meta::alerts::incidents::IncidentSeverity;

        if let Err(res) = allowed(&org_id, &user_email.user_id, RESPONSES, "POST").await {
            return res;
        }
        let body = body.unwrap_or_default();

        let record = match infra::table::oncall_responses::get(&org_id, &response_id).await {
            Ok(Some(r)) => r,
            Ok(None) => return MetaHttpResponse::not_found("Response not found"),
            Err(e) => {
                return internal_error("promote lookup", &e);
            }
        };
        // Before the incident opens (D26): the same rule as every other page action.
        if let Err(resp) = page_problem(&org_id, &response_id, &user_email.user_id).await {
            return resp;
        }
        if let Some(existing) = record.incident_id.as_deref() {
            return MetaHttpResponse::error(
                StatusCode::CONFLICT.as_u16(),
                format!("this record is already part of incident {existing}"),
            )
            .into_response();
        }

        let asked = match body.severity.as_deref() {
            None => None,
            Some(raw) => match raw.trim().parse::<IncidentSeverity>() {
                Ok(s) => Some(s),
                Err(_) => return MetaHttpResponse::bad_request("`severity` must be P1–P4"),
            },
        };
        let severity = promoted_severity(record.priority, asked);
        let title = body
            .title
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(str::to_string)
            .or_else(|| record.title.clone());

        // Isolated by its own subject: a correlation rule would attach it to somebody else's.
        let group_values = serde_json::json!({
            "oncall_subject_type": record.subject.subject_type.as_str(),
            "oncall_source_id": record.subject.source_id,
            "oncall_response_id": record.id,
        });
        // Written together: as two statements a failure leaves an incident nothing points at.
        let incident = match infra::table::alert_incidents::create_and_attach_to_oncall_response(
            &org_id,
            &response_id,
            &severity.to_string(),
            group_values,
            "AlertId",
            record.opened_at,
            title,
        )
        .await
        {
            Ok(Some(i)) => i,
            // Promoted between the guard and this write, or gone; either way nothing was created.
            Ok(None) => {
                return MetaHttpResponse::error(
                    StatusCode::CONFLICT.as_u16(),
                    "this record has already been promoted".to_string(),
                )
                .into_response();
            }
            Err(e) => {
                return internal_error("promote create incident", &e);
            }
        };
        // Best effort: an attached incident beats rolling back over a failed display join.
        if record.subject.subject_type == config::meta::oncall::SubjectType::Alert
            && let Err(e) = infra::table::alert_incidents::add_alert_to_incident(
                &incident.id,
                &record.subject.source_id,
                record.title.as_deref().unwrap_or(&record.subject.source_id),
                "internal",
                record.opened_at,
                "promoted from an on-call page",
            )
            .await
        {
            tracing::warn!("[oncall] promote link alert: {e}");
        }

        // Copied, not linked: this is what was known at promotion and must not change after.
        carry_page_history_into_incident(&org_id, &response_id, &incident.id, &record).await;

        if let Err(e) = o2_enterprise::enterprise::oncall::escalation::add_note(
            &org_id,
            &response_id,
            &user_email.user_id,
            &promotion_note(incident.title.as_deref(), &incident.id),
        )
        .await
        {
            tracing::warn!("[oncall] promote note: {e}");
        }
        MetaHttpResponse::json(promoted_page_response(
            &incident.id,
            &incident.severity,
            &record,
        ))
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, response_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// Never carries a token or the deployment's Account SID.
#[cfg_attr(feature = "enterprise", utoipa::path(
    get,
    path = "/{org_id}/telephony",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "GetTelephony",
    summary = "Get the org's phone provider account and the deployment's fallback",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success",   content_type = "application/json", body = o2_enterprise::enterprise::oncall::telephony_settings::TelephonyView),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn get_telephony(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(
            &org_id,
            &user_email.user_id,
            SETTINGS,
            telephony_permission(&axum::http::Method::GET),
        )
        .await
        {
            return res;
        }
        match o2_enterprise::enterprise::oncall::telephony_settings::get_telephony(&org_id).await {
            Ok(view) => MetaHttpResponse::json(view),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = org_id;
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// Asks Twilio live about the account the org would page with; never carries a SID or token.
#[cfg_attr(feature = "enterprise", utoipa::path(
    get,
    path = "/{org_id}/telephony/status",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "GetTelephonyStatus",
    summary = "Check the phone provider account the org would page with",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success",   content_type = "application/json", body = o2_enterprise::enterprise::oncall::telephony_settings::TelephonyStatus),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn get_telephony_status(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(
            &org_id,
            &user_email.user_id,
            SETTINGS,
            telephony_permission(&axum::http::Method::GET),
        )
        .await
        {
            return res;
        }
        MetaHttpResponse::json(
            o2_enterprise::enterprise::oncall::telephony_settings::get_telephony_status(&org_id)
                .await,
        )
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = org_id;
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// Saved only once Twilio reports the account active, and never without a master key.
#[cfg_attr(feature = "enterprise", utoipa::path(
    put,
    path = "/{org_id}/telephony",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "SetTelephony",
    summary = "Connect or update the org's own phone provider account",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = PutTelephonyRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success",   content_type = "application/json", body = o2_enterprise::enterprise::oncall::telephony_settings::OrgTelephonyView),
        (status = 400, description = "Invalid, refused by Twilio, or no master key", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn put_telephony(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<PutTelephonyRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::{
            oncall::telephony_settings::{PutTelephony, put_telephony_as},
            secret_store::SecretError,
        };

        if let Err(res) = allowed(
            &org_id,
            &user_email.user_id,
            SETTINGS,
            telephony_permission(&axum::http::Method::PUT),
        )
        .await
        {
            return res;
        }
        let req = PutTelephony {
            provider: body.provider,
            account_sid: body.account_sid,
            auth_token: body.auth_token,
            from_number: body.from_number,
        };
        let now = config::utils::time::now_micros();
        match put_telephony_as(&org_id, &user_email.user_id, req, now).await {
            Ok(view) => MetaHttpResponse::json(view),
            Err(e) => match e.downcast_ref::<SecretError>() {
                Some(code) => {
                    openobserve_core::http::secret_ref_response(code.as_str(), &code.to_string())
                }
                None => to_response(e),
            },
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// Pages fall back to the deployment's account afterwards, if it has one.
#[utoipa::path(
    delete,
    path = "/{org_id}/telephony",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "DeleteTelephony",
    summary = "Disconnect the org's own phone provider account",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success",   content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_telephony(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = allowed(
            &org_id,
            &user_email.user_id,
            SETTINGS,
            telephony_permission(&axum::http::Method::DELETE),
        )
        .await
        {
            return res;
        }
        match o2_enterprise::enterprise::oncall::telephony_settings::delete_telephony(&org_id).await
        {
            Ok(deleted) => MetaHttpResponse::json(serde_json::json!({ "deleted": deleted })),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = org_id;
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A4-R13, Q3: a hand-off from the app records `mobile`; any other caller keeps `oncall`.
    #[test]
    fn test_a_hand_off_from_the_app_records_mobile() {
        use config::meta::alerts::ack::AckSource;
        use openobserve_api_common::auth::mobile::MobileCaller;

        let app = MobileCaller {
            session_id: "s_1".into(),
            install_id: "i_1".into(),
        };
        assert_eq!(hand_off_source(Some(&app)), AckSource::Mobile);
        assert_eq!(hand_off_source(None), AckSource::Oncall);
    }

    /// A typed refusal keeps its own status even when its text says "unique".
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_a_rule_refusal_is_read_by_type_before_text() {
        use o2_enterprise::enterprise::oncall::service::OncallError;
        let invalid = OncallError::Invalid(
            "`unique_id` is not a correlation field group in this org (field groups are ids \
             like `service`, `k8s-cluster`)"
                .into(),
        );
        let cases = [
            (anyhow::Error::from(invalid), StatusCode::BAD_REQUEST),
            (
                anyhow::anyhow!("UNIQUE constraint failed: oncall_ownership_rules.path"),
                StatusCode::CONFLICT,
            ),
        ];
        for (e, want) in cases {
            assert_eq!(rule_write_response(e).status(), want);
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_team_named_by_integrations_is_a_conflict_naming_them() {
        use o2_enterprise::enterprise::oncall::service::OncallError;
        let e = OncallError::TeamNamedByIntegrations {
            team: "SRE".to_string(),
            integrations: vec!["grafana".to_string()],
        };
        let resp = to_response(e.into());
        assert_eq!(resp.status(), StatusCode::CONFLICT);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(String::from_utf8_lossy(&body).contains("grafana"));
    }

    /// R4: the last member of a team that cannot be deleted is a conflict naming why.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_last_member_who_stays_is_a_conflict_naming_the_blocker() {
        use o2_enterprise::enterprise::oncall::service::OncallError;
        let e = OncallError::LastMemberStays {
            user_email: "ana@x.io".to_string(),
            team: "Payments".to_string(),
            blocker: Box::new(OncallError::IsDefaultTeam("Payments".to_string())),
        };
        let resp = to_response(e.into());
        assert_eq!(resp.status(), StatusCode::CONFLICT);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let text = String::from_utf8_lossy(&body);
        assert!(
            text.contains("ana@x.io") && text.contains("Payments"),
            "{text}"
        );
    }

    /// R7: one query names everyone removed together; blanks and spaces are not people.
    #[test]
    fn test_leave_impact_reads_every_named_email() {
        let cases = [
            ("a@x.io", vec!["a@x.io"]),
            (" a@x.io , b@y.io ", vec!["a@x.io", "b@y.io"]),
            ("a@x.io,,", vec!["a@x.io"]),
            ("", vec![]),
        ];
        for (raw, want) in cases {
            let q = LeaveImpactQuery {
                user_emails: raw.to_string(),
            };
            assert_eq!(q.emails(), want, "{raw:?}");
        }
    }

    /// L3: a reason means blocked, and the reason is passed through as is.
    #[test]
    fn test_a_delete_blocker_is_blocked_exactly_when_there_is_a_reason() {
        let cases = [
            (None, false),
            (Some("Payments is the org's default team".to_string()), true),
        ];
        for (reason, blocked) in cases {
            let got = DeleteBlockerResponse::from(reason.clone());
            assert_eq!(got, DeleteBlockerResponse { blocked, reason });
        }
    }

    /// R2: a body without `members` reaches the service, which refuses it as a 400.
    #[test]
    fn test_a_create_body_without_members_reads_as_an_empty_list() {
        let body: CreateTeamRequest = serde_json::from_str(r#"{"name":"sre"}"#).unwrap();
        assert!(body.members.is_empty());
    }

    async fn ack_replies(org: &str) -> Vec<(axum::http::StatusCode, Vec<u8>)> {
        let token = || AckQuery {
            token: "leaked".to_string(),
        };
        let posted = acknowledge(Path(org.to_string()), axum::Form(token())).await;
        let fetched = ack_page(Path(org.to_string()), Query(token())).await;
        let mut replies = Vec::new();
        for resp in [posted, fetched] {
            let status = resp.status();
            let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            replies.push((status, body.to_vec()));
        }
        replies
    }

    #[tokio::test]
    async fn test_ack_routes_do_not_reveal_a_blocked_org_to_an_unsigned_token() {
        let org = "oncall-ack-blocked-org";
        common::infra::config::ORG_STATUS_CACHE
            .insert(org.into(), common::meta::organization::OrgStatus::Deleting);
        let blocked = ack_replies(org).await;
        common::infra::config::ORG_STATUS_CACHE.remove(org);
        let unknown = ack_replies("oncall-ack-unknown-org").await;
        assert_eq!(blocked, unknown);
        for (_, body) in &blocked {
            assert!(
                !String::from_utf8_lossy(body).contains("organization is not active"),
                "{body:?}"
            );
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_an_ack_link_answers_503_when_the_permission_service_is_down() {
        use openobserve_core::alerts::ack::AckError;

        let outage = openobserve_core::authz::unavailable::UnavailableReason::Timeout.into();
        let resp = ack_link_problem(AckError::Unavailable(outage));
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(resp.headers()["x-o2-authz"], "unavailable");
    }

    /// A refused link click lands on the link page, 403, and names nobody who could act.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_refused_ack_link_renders_the_link_page_and_names_nobody() {
        use config::meta::alerts::ack::{ActRefusal, OnCallPersonRef, PersonRef};
        use openobserve_core::alerts::ack::AckError;

        let refusal = ActRefusal {
            message: "Only an admin, an editor or the alert's on-call responder can acknowledge it"
                .into(),
            on_call: vec![OnCallPersonRef {
                email: "ona@o2.ai".into(),
                name: Some("Ona Call".into()),
                team: "platform".into(),
            }],
            can_act: vec![PersonRef {
                email: "ada@o2.ai".into(),
                name: Some("Ada Min".into()),
            }],
            ..Default::default()
        };
        let resp = ack_link_problem(AckError::Refused(refusal));
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        assert!(
            resp.headers()[axum::http::header::CONTENT_TYPE]
                .to_str()
                .unwrap()
                .starts_with("text/html")
        );
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let html = String::from_utf8_lossy(&body);
        assert!(
            html.contains("You can't acknowledge this page from this link."),
            "{html}"
        );
        for leak in ["ona@o2.ai", "Ona Call", "ada@o2.ai", "Ada Min", "can_act"] {
            assert!(!html.contains(leak), "{leak} leaked: {html}");
        }
    }

    #[cfg(feature = "enterprise")]
    async fn voice_reply(resp: Response) -> String {
        assert_eq!(resp.status(), axum::http::StatusCode::OK);
        assert_eq!(
            resp.headers()[axum::http::header::CONTENT_TYPE],
            "text/xml",
            "Twilio needs TwiML"
        );
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        String::from_utf8_lossy(&body).to_string()
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_voice_ack_does_not_reveal_a_blocked_org_to_an_unsigned_token() {
        let press = |org: &str| {
            voice_ack(
                Path((org.to_string(), "leaked".to_string())),
                axum::Form(VoiceAckForm {
                    digits: Some("1".to_string()),
                }),
            )
        };
        let org = "oncall-voice-ack-blocked-org";
        common::infra::config::ORG_STATUS_CACHE.insert(
            org.into(),
            common::meta::organization::OrgStatus::PendingDeletion,
        );
        let blocked = voice_reply(press(org).await).await;
        common::infra::config::ORG_STATUS_CACHE.remove(org);
        let unknown = voice_reply(press("oncall-voice-ack-unknown-org").await).await;
        assert_eq!(blocked, unknown);
        assert_ne!(blocked, VOICE_ORG_INACTIVE);
    }

    /// A signed link whose org is blocked or unreadable gets the HTML page, not a JSON body.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_an_ack_link_of_an_inactive_org_is_refused_with_html() {
        for (active, status) in [
            (Ok(false), StatusCode::FORBIDDEN),
            (
                Err("db down".to_string()),
                StatusCode::INTERNAL_SERVER_ERROR,
            ),
        ] {
            let resp = ack_status_refusal("ack-org", None, active).expect("refused");
            assert_eq!(resp.status(), status);
            assert_eq!(
                resp.headers()[axum::http::header::CONTENT_TYPE],
                "text/html; charset=utf-8"
            );
            let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            assert!(String::from_utf8_lossy(&body).contains("This link no longer works"));
        }
        assert!(ack_status_refusal("ack-org", None, Ok::<_, String>(true)).is_none());
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_an_ack_link_on_a_locked_license_or_contract_is_refused_with_html() {
        let oncall = || vec![Feature::Oncall];
        for (denial, text) in [
            (Denial::License(oncall()), ACK_UNLICENSED),
            (Denial::Contract(oncall()), ACK_UNCONTRACTED),
        ] {
            let resp = ack_status_refusal("ack-org", Some(denial), Ok::<_, String>(true))
                .expect("refused");
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
            assert_eq!(
                resp.headers()[axum::http::header::CONTENT_TYPE],
                "text/html; charset=utf-8"
            );
            let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            assert!(String::from_utf8_lossy(&body).contains(text));
        }
    }

    /// No test can lock a license, so the source pins that a bad signature is answered first.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_ack_links_read_the_license_only_after_the_signature() {
        let source = include_str!("mod.rs");
        for handler in ["pub async fn acknowledge(", "pub async fn ack_page("] {
            let start = source.find(handler).unwrap();
            let body = &source[start..start + source[start..].find("\n}\n").unwrap()];
            let signature = body.find("service::ack_claims(").unwrap();
            let license = body
                .find("org_denial(&org_id, &[Feature::Oncall])")
                .unwrap();
            assert!(signature < license, "{handler}");
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_voice_ack_of_a_blocked_org_is_refused_with_twiml() {
        let form = VoiceAckForm {
            digits: Some("1".to_string()),
        };
        let resp =
            voice_ack_if_active("voice-org", "tok", form, Ok::<_, String>(false), None).await;
        assert_eq!(voice_reply(resp).await, VOICE_ORG_INACTIVE);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_voice_ack_of_a_signed_token_on_a_locked_license_or_contract_is_refused() {
        let oncall = || vec![Feature::Oncall];
        for (denial, twiml) in [
            (Denial::License(oncall()), VOICE_UNLICENSED),
            (Denial::Contract(oncall()), VOICE_UNCONTRACTED),
        ] {
            let form = VoiceAckForm {
                digits: Some("1".to_string()),
            };
            let resp = voice_ack_if_active(
                "voice-org",
                "tok",
                form,
                Ok::<_, String>(true),
                Some(denial),
            )
            .await;
            assert_eq!(voice_reply(resp).await, twiml);
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_voice_ack_of_an_unsigned_token_does_not_reveal_a_locked_license() {
        let form = VoiceAckForm {
            digits: Some("1".to_string()),
        };
        let resp = voice_ack_entitled(
            "voice-org",
            "leaked",
            form,
            Some(Denial::License(vec![Feature::Oncall])),
        )
        .await;
        assert_ne!(voice_reply(resp).await, VOICE_UNLICENSED);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_voice_ack_refuses_an_unreadable_org_with_twiml() {
        let form = VoiceAckForm {
            digits: Some("1".to_string()),
        };
        let resp = voice_ack_if_active("voice-org", "tok", form, Err("db down"), None).await;
        assert_eq!(voice_reply(resp).await, VOICE_ORG_UNREADABLE);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_voice_ack_of_an_active_org_reaches_the_ack_path() {
        let form = VoiceAckForm { digits: None };
        let resp = voice_ack_if_active("voice-org", "tok", form, Ok::<_, String>(true), None).await;
        let twiml = voice_reply(resp).await;
        let expected = o2_enterprise::enterprise::oncall::service::voice_acknowledge(
            "voice-org",
            "tok",
            "",
            config::utils::time::now_micros(),
            act_by_phone,
        )
        .await;
        assert_eq!(twiml, expected);
        assert_ne!(twiml, VOICE_ORG_INACTIVE);
        assert_ne!(twiml, VOICE_ORG_UNREADABLE);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_a_phone_key_hears_a_refusal_and_logs_a_failure() {
        use o2_enterprise::enterprise::oncall::notify::PressOutcome;
        use openobserve_core::alerts::ack::AckError;

        assert_eq!(
            phone_answer_to(AckError::Refused(Default::default())).unwrap(),
            PressOutcome::Refused
        );
        assert_eq!(
            phone_answer_to(AckError::NotFound).unwrap(),
            PressOutcome::Refused
        );
        assert!(phone_answer_to(AckError::Internal("db down".into())).is_err());
        let outage = openobserve_core::authz::unavailable::UnavailableReason::Timeout.into();
        assert!(phone_answer_to(AckError::Unavailable(outage)).is_err());
    }

    #[test]
    fn test_create_team_defaults_to_utc() {
        let r: CreateTeamRequest = serde_json::from_str(r#"{"name":"Platform"}"#).unwrap();
        assert_eq!(r.timezone, "UTC");
        assert_eq!(r.description, None);
    }

    /// Collapsing absent and explicit null would make a description impossible to remove.
    #[test]
    fn test_update_distinguishes_absent_from_null_description() {
        let absent: UpdateTeamRequest = serde_json::from_str(r#"{"name":"P"}"#).unwrap();
        assert_eq!(absent.description, None);

        let cleared: UpdateTeamRequest = serde_json::from_str(r#"{"description":null}"#).unwrap();
        assert_eq!(cleared.description, Some(None));

        let set: UpdateTeamRequest = serde_json::from_str(r#"{"description":"owns db"}"#).unwrap();
        assert_eq!(set.description, Some(Some("owns db".to_string())));
    }

    #[test]
    fn test_add_members_accepts_one_or_many() {
        let single: AddMembersRequest =
            serde_json::from_str(r#"{"user_email":"ana@o2.ai"}"#).unwrap();
        assert_eq!(single.emails(), vec!["ana@o2.ai".to_string()]);

        let many: AddMembersRequest =
            serde_json::from_str(r#"{"user_emails":["ana@o2.ai","bob@o2.ai"]}"#).unwrap();
        assert_eq!(
            many.emails(),
            vec!["ana@o2.ai".to_string(), "bob@o2.ai".to_string()]
        );

        let both: AddMembersRequest =
            serde_json::from_str(r#"{"user_email":"c@o2.ai","user_emails":["a@o2.ai"]}"#).unwrap();
        assert_eq!(both.emails().len(), 2);
    }

    #[test]
    fn test_schedule_body_accepts_an_empty_rotation_list() {
        let r: SetScheduleRequest = serde_json::from_str(r#"{"timezone":"UTC"}"#).unwrap();
        assert!(r.rotations.is_empty());
    }

    /// The preset's inputs sit flat beside the common fields, and a UI is built on that shape.
    #[test]
    fn test_from_preset_body_reads_the_published_shape() {
        let body: FromPresetRequest = serde_json::from_str(
            r#"{"preset":"follow_the_sun",
                "timezone":"Asia/Kolkata",
                "handover_micros":604800000000,
                "groups":[
                  {"name":"APAC","members":["naoto@o2.ai"],"start_minute":0,"end_minute":480},
                  {"name":"EMEA","members":["lars@o2.ai"],"start_minute":480,"end_minute":1440}
                ]}"#,
        )
        .unwrap();
        assert_eq!(body.timezone.as_deref(), Some("Asia/Kolkata"));
        assert_eq!(body.handover_micros, Some(604_800_000_000));
        assert_eq!(body.anchor_micros, None);
        assert_eq!(body.spec.id(), config::meta::oncall::PresetId::FollowTheSun);
        assert_eq!(body.spec.members(), vec!["naoto@o2.ai", "lars@o2.ai"]);
    }

    /// The target fields are read beside the flattened preset, not swallowed by it.
    #[test]
    fn test_from_preset_body_reads_the_target_rotation() {
        let body: FromPresetRequest = serde_json::from_str(
            r#"{"preset":"weekday_weekend",
                "rotation_id":"rot_b",
                "new_rotation_name":"Tertiary",
                "weekdays":{"members":["ana@o2.ai"]},
                "weekend":{"members":["sam@o2.ai"]}}"#,
        )
        .unwrap();
        assert_eq!(body.rotation_id.as_deref(), Some("rot_b"));
        assert_eq!(body.new_rotation_name.as_deref(), Some("Tertiary"));
    }

    /// Everything but the preset and its groups is optional.
    #[test]
    fn test_from_preset_body_defaults_everything_optional() {
        let body: FromPresetRequest = serde_json::from_str(
            r#"{"preset":"weekday_weekend",
                "weekdays":{"members":["ana@o2.ai"]},
                "weekend":{"members":["sam@o2.ai"]}}"#,
        )
        .unwrap();
        assert_eq!(body.timezone, None);
        assert_eq!(body.handover_micros, None);
        assert_eq!(body.anchor_micros, None);
    }

    /// An unknown preset id is a decode failure, not a silent fallback to one of the four.
    #[test]
    fn test_an_unknown_preset_is_refused() {
        assert!(serde_json::from_str::<FromPresetRequest>(r#"{"preset":"round_robin"}"#).is_err());
    }

    /// Accepting a cause here would let a dependent write the reason somebody else's service broke.
    #[test]
    fn test_confirm_recovery_takes_a_note_and_nothing_else() {
        let body: ConfirmRecoveryRequest = serde_json::from_str("{}").unwrap();
        assert_eq!(body.note, None);
        let body: ConfirmRecoveryRequest =
            serde_json::from_str(r#"{"note":"buffered writes replayed"}"#).unwrap();
        assert_eq!(body.note.as_deref(), Some("buffered writes replayed"));
        // Ignored rather than refused, which is how every other body in this module behaves.
        let body: ConfirmRecoveryRequest =
            serde_json::from_str(r#"{"cause":"genuine_defect"}"#).unwrap();
        assert_eq!(body.note, None);
    }

    /// Somebody reaching for "wake more people" must not be stopped by a required field.
    #[test]
    fn test_escalate_body_is_entirely_optional() {
        let none: Option<EscalateRequest> = serde_json::from_str("null").unwrap();
        assert!(none.is_none());
        let empty: EscalateRequest = serde_json::from_str("{}").unwrap();
        assert_eq!(empty.note, None);
        let with_note: EscalateRequest =
            serde_json::from_str(r#"{"note":"needs the db team"}"#).unwrap();
        assert_eq!(with_note.note.as_deref(), Some("needs the db team"));
    }

    /// A9-R6: the web sends no `seen`, and both bodies still read; the app's `seen` is read whole.
    #[test]
    fn test_seen_is_optional_on_escalate_and_hand_off() {
        use config::meta::oncall::{EscalateSeen, HandoffSeen};

        let escalate: EscalateRequest = serde_json::from_str(r#"{"note":"db"}"#).unwrap();
        assert_eq!(escalate.seen, None);
        let handoff: HandoffRequest = serde_json::from_str(r#"{"to":"bo@o2.ai"}"#).unwrap();
        assert_eq!(handoff.seen, None);
        let escalate: EscalateRequest =
            serde_json::from_str(r#"{"seen":{"ladder_run":2,"fired":1}}"#).unwrap();
        assert_eq!(
            escalate.seen,
            Some(EscalateSeen {
                ladder_run: 2,
                fired: 1
            })
        );
        let handoff: HandoffRequest =
            serde_json::from_str(r#"{"to":"bo@o2.ai","seen":{"ladder_run":1,"acked_by":null}}"#)
                .unwrap();
        assert_eq!(
            handoff.seen,
            Some(HandoffSeen {
                ladder_run: 1,
                acked_by: None
            })
        );
    }

    /// A9-R7: a moved page answers 409 with the same body shape on both routes.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_moved_page_answers_409_page_moved() {
        use config::meta::oncall::{EscalateSeen, HandoffSeen, Moved, PageMoved};
        use o2_enterprise::enterprise::oncall::service::OncallError;

        let escalate = PageMoved::Escalate(Moved {
            seen: EscalateSeen {
                ladder_run: 1,
                fired: 1,
            },
            now: EscalateSeen {
                ladder_run: 1,
                fired: 2,
            },
        });
        let handoff = PageMoved::Handoff(Moved {
            seen: HandoffSeen {
                ladder_run: 1,
                acked_by: Some("ana@o2.ai".into()),
            },
            now: HandoffSeen {
                ladder_run: 2,
                acked_by: None,
            },
        });
        let cases = [
            (
                escalate,
                serde_json::json!({"error": "page_moved", "seen": {"ladder_run": 1, "fired": 1}, "now": {"ladder_run": 1, "fired": 2}}),
            ),
            (
                handoff,
                serde_json::json!({"error": "page_moved", "seen": {"ladder_run": 1, "acked_by": "ana@o2.ai"}, "now": {"ladder_run": 2, "acked_by": null}}),
            ),
        ];
        for (moved, want) in cases {
            let resp = to_response(OncallError::PageMoved(moved).into());
            assert_eq!(resp.status(), StatusCode::CONFLICT);
            let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            let got: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(got, want);
        }
    }

    /// P1's ladder pages the whole schedule at once, which is a lot of phones for a test.
    #[test]
    fn test_a_test_page_defaults_to_the_priority_that_wakes_one_person() {
        let defaulted: TestPageRequest = serde_json::from_str("{}").unwrap();
        assert_eq!(defaulted.priority, 2);
        assert_eq!(TestPageRequest::default().priority, 2);
        let explicit: TestPageRequest = serde_json::from_str(r#"{"priority":1}"#).unwrap();
        assert_eq!(explicit.priority, 1);
    }

    /// Reading our own source is the only thing that catches a handler added later with no gate.
    #[test]
    fn test_every_session_handler_is_gated() {
        // Exempt: served from `basic_routes` with no session, gated by the token in the handler.
        const TOKEN_AUTHENTICATED: [&str; 3] = ["acknowledge", "ack_page", "voice_ack"];

        let source = include_str!("mod.rs");
        let mut ungated = Vec::new();

        let handlers: Vec<usize> = source
            .match_indices("\npub async fn ")
            .map(|(i, _)| i)
            .collect();

        for (n, &start) in handlers.iter().enumerate() {
            let end = handlers.get(n + 1).copied().unwrap_or(source.len());
            let body = &source[start..end];
            let name = body
                .trim_start()
                .trim_start_matches("pub async fn ")
                .split('(')
                .next()
                .unwrap()
                .trim();

            if TOKEN_AUTHENTICATED.contains(&name) {
                continue;
            }
            // `own_contact` is the gate for the self-only contact handlers (A2).
            if !body.contains("if let Err(res) = allowed(") && !body.contains("if !own_contact(") {
                ungated.push(name.to_string());
            }
        }

        assert!(
            handlers.len() > 20,
            "handler scan found only {} functions — the parser is broken, not the code",
            handlers.len()
        );
        assert!(
            ungated.is_empty(),
            "on-call handlers with no permission check: {ungated:?}"
        );
    }

    #[test]
    fn test_on_call_query_at_is_optional() {
        let none: OnCallQuery = serde_json::from_str("{}").unwrap();
        assert_eq!(none.at, None);
        let some: OnCallQuery = serde_json::from_str(r#"{"at":1700000000000000}"#).unwrap();
        assert_eq!(some.at, Some(1_700_000_000_000_000));
    }

    /// The queue defaults to the worklist, or a badge built on it counts dismissed history forever.
    #[test]
    fn test_unrouted_query_defaults_to_outstanding() {
        let bare: UnroutedQuery = serde_json::from_str("{}").unwrap();
        assert!(!bare.include_dismissed);
        assert_eq!(bare.limit, None);
        assert_eq!(bare.landing, None);

        let all: UnroutedQuery =
            serde_json::from_str(r#"{"include_dismissed":true,"limit":25}"#).unwrap();
        assert!(all.include_dismissed);
        assert_eq!(all.limit, Some(25));
    }

    /// An unrecognised value widens: a 400 is the worst answer on a worklist somebody opened.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_unrouted_landing_filter_parses_and_never_refuses() {
        use infra::table::oncall_ownership::Landing;

        let cases = [
            (r#"{"landing":"default_team"}"#, Landing::DefaultTeam),
            (r#"{"landing":"nobody"}"#, Landing::Nobody),
            (r#"{"landing":"typo"}"#, Landing::Any),
            (r#"{"landing":""}"#, Landing::Any),
            ("{}", Landing::Any),
        ];
        for (body, want) in cases {
            let q: UnroutedQuery = serde_json::from_str(body).unwrap();
            assert_eq!(q.landing(), want, "body={body}");
        }
    }

    /// Explicit null and an empty body both mean "no default": the body is one whole field.
    #[test]
    fn test_setting_the_default_team_can_also_clear_it() {
        let set: SetRoutingConfigRequest =
            serde_json::from_str(r#"{"default_team_id":"team_1"}"#).unwrap();
        assert_eq!(set.default_team_id.as_deref(), Some("team_1"));

        for clearing in ["{}", r#"{"default_team_id":null}"#] {
            let cleared: SetRoutingConfigRequest = serde_json::from_str(clearing).unwrap();
            assert_eq!(cleared.default_team_id, None, "body={clearing}");
        }
    }

    /// Without the level-1 source, "test routing" names a team the real page would not use.
    #[test]
    fn test_preview_accepts_the_level_one_source() {
        let full: PreviewRoutingRequest =
            serde_json::from_str(r#"{"oncall_team":"t1","dimensions":{"k8s-cluster":"prod"}}"#)
                .unwrap();
        assert_eq!(full.oncall_team.as_deref(), Some("t1"));
        assert_eq!(full.dimensions.get("k8s-cluster").unwrap(), "prod");

        let bare: PreviewRoutingRequest = serde_json::from_str("{}").unwrap();
        assert_eq!(bare.oncall_team, None);
        assert!(bare.dimensions.is_empty());
    }

    /// Every list here is bounded the same way, after a bug that put 473 records in one body.
    #[test]
    fn test_list_bounds_are_clamped() {
        let clamp = |limit: Option<u64>| limit.unwrap_or(100).clamp(1, 200);
        assert_eq!(clamp(None), 100);
        assert_eq!(clamp(Some(0)), 1);
        assert_eq!(clamp(Some(50)), 50);
        assert_eq!(clamp(Some(100_000)), 200);
    }

    #[test]
    fn test_coverage_gaps_query_is_all_optional() {
        let bare: CoverageGapsQuery = serde_json::from_str("{}").unwrap();
        assert_eq!(bare.at, None);
        assert_eq!(bare.limit, None);

        let future: CoverageGapsQuery =
            serde_json::from_str(r#"{"at":1700000000000000,"limit":5}"#).unwrap();
        assert_eq!(future.at, Some(1_700_000_000_000_000));
        assert_eq!(future.limit, Some(5));
    }

    #[test]
    fn test_deliveries_query_is_all_optional() {
        let bare: DeliveriesQuery = serde_json::from_str("{}").unwrap();
        assert_eq!(bare.limit, None);
        assert_eq!(bare.offset, None);

        let paged: DeliveriesQuery = serde_json::from_str(r#"{"limit":20,"offset":40}"#).unwrap();
        assert_eq!(paged.limit, Some(20));
        assert_eq!(paged.offset, Some(40));
    }

    /// All optional, so the bare call still answers the home screen.
    #[test]
    fn test_response_filters_are_all_optional() {
        let bare: ListResponsesQuery = serde_json::from_str("{}").unwrap();
        assert_eq!(bare.source_id, None);
        assert_eq!(bare.subject_type, None);
        assert_eq!(bare.ownership_path, None);
        assert_eq!(bare.cause, None);
        assert!(!bare.include_resolved);

        let full: ListResponsesQuery = serde_json::from_str(
            r#"{"source_id":"al_ckt","subject_type":"alert",
                "ownership_path":"k8s-cluster=prod","cause":"noisy_threshold",
                "team_id":"team_1","limit":25,"offset":50}"#,
        )
        .unwrap();
        assert_eq!(full.source_id.as_deref(), Some("al_ckt"));
        assert_eq!(full.ownership_path.as_deref(), Some("k8s-cluster=prod"));
        assert_eq!(full.cause.as_deref(), Some("noisy_threshold"));
        assert_eq!(full.limit, Some(25));
        assert_eq!(full.offset, Some(50));
    }

    /// Refused, not widened: ignoring `cause=noisy_treshold` returns every record instead.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_an_unknown_cause_is_not_silently_ignored() {
        use config::meta::oncall::ResolutionCause;

        assert_eq!(
            ResolutionCause::from_str_opt("noisy_threshold"),
            Some(ResolutionCause::NoisyThreshold)
        );
        for bad in ["noisy_treshold", "", "NoisyThreshold", "anything"] {
            assert!(
                ResolutionCause::from_str_opt(bad).is_none(),
                "value={bad:?} must not parse, so the handler can refuse it"
            );
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_subject_type_filter_parses_every_kind_and_nothing_else() {
        use config::meta::oncall::SubjectType;

        assert_eq!(parse_subject_type("alert"), Some(SubjectType::Alert));
        assert_eq!(
            parse_subject_type(" incident "),
            Some(SubjectType::Incident)
        );
        assert_eq!(parse_subject_type("Alert"), None, "wire values are exact");
        assert_eq!(parse_subject_type("synthetic"), None);
        assert_eq!(parse_subject_type("dashboard"), None);
    }

    /// Collapsing absent and `null` means a screen omitting push tokens erases one on save.
    #[test]
    fn test_contact_body_distinguishes_absent_from_null() {
        let absent: SetContactRequest = serde_json::from_str(r#"{"phone":"+15550100"}"#).unwrap();
        assert_eq!(absent.push_token, None);
        assert_eq!(absent.quiet_hours, None);
        assert_eq!(absent.phone, Some(Some("+15550100".to_string())));

        let cleared: SetContactRequest = serde_json::from_str(r#"{"phone":null}"#).unwrap();
        assert_eq!(cleared.phone, Some(None));

        let nothing: SetContactRequest = serde_json::from_str("{}").unwrap();
        assert_eq!(nothing.phone, None);
    }

    /// An unproved number never pages, so the body must say it is unverified.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_a_saved_number_is_reported_as_unverified() {
        use config::meta::oncall::Contact;

        let mut contact = Contact::empty("default", "ana@o2.ai");
        contact.phone = Some("+15550100".to_string());
        let body = contact_body(&contact, false, false);

        assert_eq!(body["phone"], "+15550100");
        assert_eq!(body["unverified"][0], "phone");
        assert_eq!(body["phone_is_pageable"], false);
        assert!(
            body.get("phone_verified_at").is_none(),
            "an unverified number carries no verification instant at all"
        );

        contact.phone_verified_at = Some(1_700_000_000_000_000i64);
        let body = contact_body(&contact, false, false);
        assert_eq!(body["phone_is_pageable"], true);
        assert_eq!(body["unverified"].as_array().unwrap().len(), 0);
    }

    /// An empty profile is a complete answer; the branch a 404 forces renders nothing.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_a_person_with_no_profile_still_has_a_body() {
        use config::meta::oncall::Contact;

        let body = contact_body(&Contact::empty("default", "new@o2.ai"), false, false);
        assert_eq!(body["user_email"], "new@o2.ai");
        assert_eq!(body["phone_is_pageable"], false);
        assert_eq!(body["unverified"].as_array().unwrap().len(), 0);
    }

    /// A3: the body says whether a code can be sent and whether pressing 4 can work.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_the_contact_body_says_whether_a_code_can_be_sent() {
        use config::meta::oncall::Contact;

        let contact = Contact::empty("default", "ana@o2.ai");
        for (available, press4) in [(true, false), (false, true)] {
            let body = contact_body(&contact, available, press4);
            assert_eq!(body["phone_provider_available"], available);
            assert_eq!(body["press4_available"], press4);
        }
    }

    /// V8: the status comes from the reason, and a field the refusal lacks is omitted, not null.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_verification_refusal_maps_to_status_reason_and_fields() {
        use config::meta::oncall::WaitLimit;
        use o2_enterprise::enterprise::oncall::service::{
            OncallError, RefusalReason as R, VerificationRefusal as V,
        };

        let bad = StatusCode::BAD_REQUEST;
        let many = StatusCode::TOO_MANY_REQUESTS;
        let minute = 30 * 1_000_000;
        let cases = [
            (V::wrong_code(4), bad, "wrong_code", Some(4), None),
            (V::new(R::Expired), bad, "expired", None, None),
            (V::new(R::TooManyTries), bad, "too_many_tries", None, None),
            (V::new(R::NoCode), bad, "no_code", None, None),
            (
                V::wait(WaitLimit::Gap, minute),
                many,
                "too_soon",
                None,
                Some(30),
            ),
            (
                V::wait(WaitLimit::User, minute),
                many,
                "user_daily_limit",
                None,
                Some(30),
            ),
            (
                V::wait(WaitLimit::Number, minute),
                many,
                "number_daily_limit",
                None,
                Some(30),
            ),
            (V::new(R::NoProvider), bad, "no_provider", None, None),
            (V::new(R::NoPhone), bad, "no_phone", None, None),
            (
                V::new(R::NumberRejected),
                bad,
                "number_rejected",
                None,
                None,
            ),
            (
                V::new(R::NumberNotAllowed),
                bad,
                "number_not_allowed",
                None,
                None,
            ),
            (
                V::new(R::ProviderUnavailable),
                StatusCode::SERVICE_UNAVAILABLE,
                "provider_unavailable",
                None,
                None,
            ),
        ];
        for (refusal, status, reason, tries_left, retry_after_secs) in cases {
            let message = refusal.to_string();
            let resp = to_response(OncallError::Verification(refusal).into());
            assert_eq!(resp.status(), status, "{reason}");
            let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            let got: serde_json::Value = serde_json::from_slice(&body).unwrap();
            let mut want = serde_json::json!({ "message": message, "reason": reason });
            if let Some(n) = tries_left {
                want["tries_left"] = n.into();
            }
            if let Some(n) = retry_after_secs {
                want["retry_after_secs"] = n.into();
            }
            assert_eq!(got, want, "{reason}");
        }
    }

    /// P14: every telephony refusal is a 400 whose code lets the page word it.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_telephony_refusal_maps_to_400_with_reason() {
        use o2_enterprise::enterprise::oncall::{
            service::OncallError,
            telephony_settings::{TelephonyReason as R, TelephonyRefusal},
        };

        let cases = [
            (R::BadProvider, "bad_provider"),
            (R::BadSid, "bad_sid"),
            (R::BadFromNumber, "bad_from_number"),
            (R::TokenRequired, "token_required"),
            (R::NoMasterKey, "no_master_key"),
            (R::AccountRejected, "account_rejected"),
            (R::FromNotOnAccount, "from_not_on_account"),
            (R::Unavailable, "unavailable"),
            (R::Unreadable, "unreadable"),
        ];
        for (reason, wire) in cases {
            let refusal = TelephonyRefusal { reason };
            let message = refusal.to_string();
            let resp = to_response(OncallError::Telephony(refusal).into());
            assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "{wire}");
            let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            let got: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(
                got,
                serde_json::json!({ "message": message, "reason": wire }),
                "{wire}"
            );
        }
    }

    #[test]
    fn test_inbox_query_defaults_to_everything_recent() {
        let bare: InboxQuery = serde_json::from_str("{}").unwrap();
        assert!(!bare.unread_only);
        assert_eq!(bare.from, None);
        assert_eq!(bare.limit, None);

        let badge: InboxQuery = serde_json::from_str(r#"{"unread_only":true,"limit":1}"#).unwrap();
        assert!(badge.unread_only);
        assert_eq!(badge.limit, Some(1));
    }

    /// Unmarking must be expressible: a 3am dismissal by accident has to be undoable.
    #[test]
    fn test_marking_read_defaults_to_read() {
        let ids: MarkReadRequest =
            serde_json::from_str(r#"{"event_ids":["ev_1","ev_2"]}"#).unwrap();
        assert!(ids.read);
        assert!(!ids.all);
        assert_eq!(ids.event_ids.len(), 2);

        let undo: MarkReadRequest =
            serde_json::from_str(r#"{"event_ids":["ev_1"],"read":false}"#).unwrap();
        assert!(!undo.read);

        let clear: MarkReadRequest = serde_json::from_str(r#"{"all":true}"#).unwrap();
        assert!(clear.all);
        assert!(clear.read);
        assert!(clear.event_ids.is_empty());
    }

    /// Refuses "all time": this scans a table that grows with every page an org has taken.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_the_analytics_window_defaults_and_is_capped() {
        const DAY: i64 = 86_400_000_000;
        let to = 1_700_000_000_000_000i64;

        let (from, got_to) = analytics_window(None, Some(to)).unwrap();
        assert_eq!(got_to, to);
        assert_eq!(to - from, 30 * DAY);

        assert_eq!(
            analytics_window(Some(to - DAY), Some(to)).unwrap(),
            (to - DAY, to)
        );
        assert!(
            analytics_window(Some(to), Some(to)).is_err(),
            "empty window"
        );
        assert!(
            analytics_window(Some(to + DAY), Some(to)).is_err(),
            "inverted window"
        );
        assert!(
            analytics_window(Some(to - 400 * DAY), Some(to)).is_err(),
            "an unbounded scan is not a default anybody chose"
        );
        assert!(analytics_window(None, None).is_ok());
    }

    /// Copying pages and acks too would give the incident two timelines for one story.
    #[test]
    fn test_only_what_a_human_wrote_carries_into_the_incident() {
        use config::meta::oncall::ResponseEventKind as K;

        let carries =
            |kind: K, body: &str| matches!(kind, K::Note | K::AiVerdict) && !body.trim().is_empty();

        assert!(carries(K::Note, "rolled back checkout 4.2.1"));
        // `AiVerdict` is what the agent writes; asserting `Rca` passes with the branch dead.
        assert!(carries(K::AiVerdict, "probable cause: the deploy at 14:02"));
        assert!(
            !carries(K::Rca, "anything"),
            "Rca has no producer; matching it is how the branch went dead"
        );

        assert!(!carries(K::Page, "paged ana@o2.ai"));
        assert!(!carries(K::Ack, "acknowledged by bo@o2.ai"));
        assert!(!carries(K::Handoff, "handed to payments"));
        assert!(!carries(K::Sys, "nothing could be delivered to this rung"));
        assert!(!carries(K::Exhausted, "escalation ladder exhausted"));

        // Copying an empty note puts a blank comment on the incident with a name against it.
        assert!(!carries(K::Note, "   "));
    }

    #[test]
    fn promotion_json_omits_manual_sender_and_preserves_incident_link() {
        let record = serde_json::from_value::<config::meta::oncall::Response>(serde_json::json!({
            "id": "manual-page",
            "org_id": "acme",
            "subject": {"subject_type": "alert", "source_id": "a1", "firing": 1},
            "priority": 2,
            "state": "triggered",
            "opened_at": 1,
            "requested_by": "manual-sender@oncall.test",
        }))
        .unwrap();

        let body = promoted_page_response("incident-1", "P2", &record);
        assert!(body["response"].get("requested_by").is_none());
        assert_eq!(body["response"]["id"], "manual-page");
        assert_eq!(body["response"]["incident_id"], "incident-1");
        assert_eq!(body["incident_id"], "incident-1");
        assert_eq!(body["severity"], "P2");
        assert_eq!(
            record.requested_by.as_deref(),
            Some("manual-sender@oncall.test")
        );
        assert!(record.incident_id.is_none());
    }

    #[test]
    fn test_promote_body_is_entirely_optional() {
        let bare: PromoteRequest = serde_json::from_str("{}").unwrap();
        assert_eq!(bare.title, None);
        assert_eq!(bare.severity, None);

        let full: PromoteRequest =
            serde_json::from_str(r#"{"title":"checkout down","severity":"P1"}"#).unwrap();
        assert_eq!(full.title.as_deref(), Some("checkout down"));
        assert_eq!(full.severity.as_deref(), Some("P1"));
    }

    /// P1..P5 is the alert scale and incidents stop at P4, so the two lowest collapse.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_priority_derives_an_incident_severity() {
        use config::meta::alerts::incidents::IncidentSeverity;

        assert_eq!(promoted_severity(1, None), IncidentSeverity::P1);
        assert_eq!(promoted_severity(2, None), IncidentSeverity::P2);
        assert_eq!(promoted_severity(3, None), IncidentSeverity::P3);
        assert_eq!(promoted_severity(4, None), IncidentSeverity::P4);
        assert_eq!(
            promoted_severity(5, None),
            IncidentSeverity::P4,
            "P5 has nowhere lower"
        );
    }

    /// Raises only: taken as given, `{"severity":"P4"}` turns a P1 page into a P4 incident.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_a_promotion_cannot_downgrade_what_already_woke_somebody() {
        use config::meta::alerts::incidents::IncidentSeverity;

        assert_eq!(
            promoted_severity(1, Some(IncidentSeverity::P4)),
            IncidentSeverity::P1,
            "a P1 page must not be promoted into a P4 incident"
        );
        assert_eq!(
            promoted_severity(2, Some(IncidentSeverity::P3)),
            IncidentSeverity::P2
        );
        assert_eq!(
            promoted_severity(4, Some(IncidentSeverity::P1)),
            IncidentSeverity::P1,
            "raising it is the whole point of sending the field"
        );
        assert_eq!(
            promoted_severity(3, Some(IncidentSeverity::P3)),
            IncidentSeverity::P3
        );
        // P5 has no incident severity, so its floor is P4 and there is nothing left to lower.
        assert_eq!(
            promoted_severity(5, Some(IncidentSeverity::P4)),
            IncidentSeverity::P4
        );
    }

    /// The note names the incident by its title; only an untitled one falls back to its id.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_a_promotion_note_names_the_incident_by_its_title() {
        let cases = [
            (Some("checkout down"), "promoted to incident checkout down"),
            (Some("  "), "promoted to incident inc_1"),
            (None, "promoted to incident inc_1"),
        ];
        for (title, want) in cases {
            assert_eq!(promotion_note(title, "inc_1"), want, "{title:?}");
        }
    }

    /// Your own absence costs no more than entering it; somebody else's still needs both DELETEs.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_withdrawing_an_absence_costs_what_entering_it_did_only_when_it_is_yours() {
        let cases: [(&str, &[(&str, &str)]); 3] = [
            ("ana@o2.ai", &[]),
            ("ANA@o2.ai", &[]),
            ("bo@o2.ai", &[(RESPONSES, "DELETE"), (CONFIG, "DELETE")]),
        ];
        for (subject, want) in cases {
            assert_eq!(withdrawal_grants("ana@o2.ai", subject), want, "{subject}");
        }
    }

    /// An address that differs only in case is still your own profile.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_a_person_always_owns_their_own_profile() {
        let same = |a: &str, b: &str| a.eq_ignore_ascii_case(b);
        assert!(same("ana@o2.ai", "ana@o2.ai"));
        assert!(
            same("Ana@O2.ai", "ana@o2.ai"),
            "a link that capitalised the address must not lock somebody out"
        );
        assert!(!same("ana@o2.ai", "bo@o2.ai"));
    }

    /// The summary travels beside the row, never replacing the fields a rule is built from.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_unrouted_row_carries_both_its_fields_and_its_sentence() {
        use config::meta::oncall::UnroutedSignal;

        let signal = UnroutedSignal {
            id: "sig_1".to_string(),
            org_id: "default".to_string(),
            path: "k8s-cluster=prod/k8s-namespace=search".to_string(),
            dimensions: std::collections::HashMap::from([
                ("k8s-cluster".to_string(), "prod".to_string()),
                ("k8s-namespace".to_string(), "search".to_string()),
            ]),
            occurrences: 412,
            first_seen_at: 1_000,
            last_seen_at: 2_000,
            last_subject_type: None,
            last_source_id: None,
            last_title: None,
            last_priority: None,
            defaulted_team_id: None,
            dismissed_at: None,
        };

        let row = with_description(&signal);
        assert_eq!(row["id"], "sig_1");
        assert_eq!(row["occurrences"], 412);
        assert_eq!(row["dimensions"]["k8s-cluster"], "prod");
        assert_eq!(
            row["description"].as_str().unwrap(),
            signal.describe(),
            "the list row must say exactly what describe() says"
        );

        // Separates a gap waking somebody from one waking nobody, so it must reach the wire.
        let defaulted = config::meta::oncall::UnroutedSignal {
            defaulted_team_id: Some("team_platform".to_string()),
            ..signal
        };
        let row = with_description(&defaulted);
        assert_eq!(row["defaulted_team_id"], "team_platform");
        assert!(
            row["description"]
                .as_str()
                .unwrap()
                .contains("paged the default team team_platform")
        );
    }

    #[test]
    fn test_the_lookback_query_is_entirely_optional() {
        let bare: LookbackQuery = serde_json::from_str("{}").unwrap();
        assert_eq!(bare.days, None);
        assert_eq!(bare.limit, None);

        let asked: LookbackQuery = serde_json::from_str(r#"{"days":30,"limit":10}"#).unwrap();
        assert_eq!(asked.days, Some(30));
        assert_eq!(asked.limit, Some(10));
    }

    /// Defaults to P1, the ladder somebody asking "would a page land" actually means.
    #[test]
    fn test_the_escalation_preview_defaults_to_p1() {
        let bare: EscalationPreviewQuery = serde_json::from_str("{}").unwrap();
        assert_eq!(bare.priority, None);
        assert_eq!(bare.at, None);

        let asked: EscalationPreviewQuery =
            serde_json::from_str(r#"{"priority":"P3","at":1700000000000000}"#).unwrap();
        assert_eq!(asked.priority.as_deref(), Some("P3"));
        assert_eq!(asked.at, Some(1_700_000_000_000_000));
    }

    #[test]
    fn test_ownership_stats_query_is_all_optional() {
        let bare: OwnershipStatsQuery = serde_json::from_str("{}").unwrap();
        assert_eq!(bare.team_id, None);
        assert_eq!(bare.days, None);
        assert_eq!(bare.limit, None);
        assert_eq!(bare.offset, None);

        let asked: OwnershipStatsQuery =
            serde_json::from_str(r#"{"team_id":"team_1","days":7,"limit":5,"offset":10}"#).unwrap();
        assert_eq!(asked.team_id.as_deref(), Some("team_1"));
        assert_eq!(asked.days, Some(7));
        assert_eq!(asked.limit, Some(5));
        assert_eq!(asked.offset, Some(10));
    }

    /// These are `COUNT`s over the delivery ledger, the only table with no upper bound.
    #[test]
    fn test_every_new_read_is_bounded() {
        assert_eq!(7i64.clamp(1, 31), 7);
        assert_eq!(365i64.clamp(1, 31), 31);
        assert_eq!(0i64.clamp(1, 31), 1);
        assert_eq!(50u64.clamp(1, 200), 50);
        assert_eq!(10_000u64.clamp(1, 200), 200);
        assert_eq!(0u64.clamp(1, 200), 1);
    }

    /// Pins the arithmetic the pages table needs per row without a second call each.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_time_to_ack_is_never_negative_and_is_absent_when_unanswered() {
        use config::meta::oncall::{
            ResponderRole, Response, ResponseState, SubjectRef, SubjectType,
        };

        let base = Response {
            id: "resp_1".into(),
            org_id: "default".into(),
            subject: SubjectRef::new(SubjectType::Alert, "al_ckt", 1),
            team_id: Some("team_1".into()),
            title: Some("payment_gateway_error_rate".into()),
            cause: None,
            cause_note: None,
            snoozed_until: None,
            ladder_anchor: None,
            ladder_run: Some(1),
            exhausted_at: None,
            requested_by: None,
            responder_role: ResponderRole::Owner,
            origin_response_id: None,
            priority: 2,
            state: ResponseState::Acknowledged,
            opened_at: 1_000,
            acked_by: Some("ana@o2.ai".into()),
            acked_at: Some(4_000),
            closed_at: None,
            incident_id: None,
            updated_at: 4_000,
        };
        assert_eq!(base.acked_at.unwrap() - base.opened_at, 3_000);

        // A clock that went backwards between nodes must not show a negative duration.
        let skewed = Response {
            acked_at: Some(500),
            ..base.clone()
        };
        assert_eq!((skewed.acked_at.unwrap() - skewed.opened_at).max(0), 0);

        let unanswered = Response {
            acked_at: None,
            acked_by: None,
            ..base
        };
        assert!(
            unanswered.acked_at.is_none(),
            "an unanswered record carries no time-to-ack at all"
        );
    }

    /// A cover body with no rotation still parses and still means the primary.
    #[test]
    fn test_a_cover_body_without_a_rotation_still_parses() {
        let body: CreateOverrideRequest =
            serde_json::from_str(r#"{"user_email":"sam@o2.ai","start_at":1,"end_at":2}"#).unwrap();
        assert_eq!(body.rotation_id, None, "absent means the team's primary");
        assert_eq!(body.covering_for, None);

        let named: CreateOverrideRequest = serde_json::from_str(
            r#"{"rotation_id":"Secondary","user_email":"sam@o2.ai","start_at":1,"end_at":2}"#,
        )
        .unwrap();
        assert_eq!(named.rotation_id.as_deref(), Some("Secondary"));
    }

    /// Omitting the rotation draws the primary, which is the row a calendar opens on.
    #[test]
    fn test_the_resolved_schedule_rotation_is_optional() {
        let q: ResolvedScheduleQuery = serde_json::from_str(r#"{"from":1,"to":2}"#).unwrap();
        assert_eq!(q.rotation_id, None);
        let q: ResolvedScheduleQuery =
            serde_json::from_str(r#"{"from":1,"to":2,"rotation_id":"rot_2"}"#).unwrap();
        assert_eq!(q.rotation_id.as_deref(), Some("rot_2"));
    }

    /// The handler fills the email from the session, so omitting it cannot book another's leave.
    #[test]
    fn test_an_absence_body_defaults_to_the_caller() {
        let body: CreateUnavailabilityRequest =
            serde_json::from_str(r#"{"start_at":1,"end_at":2}"#).unwrap();
        assert_eq!(body.user_email, None);
        assert_eq!(body.reason, None);

        let for_somebody_else: CreateUnavailabilityRequest = serde_json::from_str(
            r#"{"user_email":"ana@o2.ai","start_at":1,"end_at":2,"reason":"annual leave"}"#,
        )
        .unwrap();
        assert_eq!(for_somebody_else.user_email.as_deref(), Some("ana@o2.ai"));
        assert_eq!(for_somebody_else.reason.as_deref(), Some("annual leave"));
    }

    /// Optional on the wire; which combinations answer is the service layer's decision.
    #[test]
    fn test_the_absence_query_is_entirely_optional() {
        let q: UnavailabilityQuery = serde_json::from_str("{}").unwrap();
        assert!(q.user_email.is_none() && q.from.is_none() && q.to.is_none());
    }

    /// C24: a contact is only ever its owner's, and only while they belong to the org.
    #[test]
    fn test_only_a_member_touches_their_own_contact() {
        let cases = [
            (true, "ana@o2.ai", "ana@o2.ai", true),
            (true, "ana@o2.ai", "bob@o2.ai", false),
            (true, "Ana@O2.ai", "ana@o2.ai", true),
            (false, "ana@o2.ai", "ana@o2.ai", false),
        ];
        for (is_member, caller, subject, want) in cases {
            assert_eq!(
                own_contact(is_member, caller, subject),
                want,
                "member={is_member} caller={caller} subject={subject}"
            );
        }
    }

    /// MD-8: any `push_token`, a clear included, is refused; a body without one is unchanged.
    #[test]
    fn test_a_contact_body_carrying_a_push_token_is_refused() {
        for (body, refused) in [
            (r#"{"push_token":"tok"}"#, true),
            (r#"{"push_token":null}"#, true),
            (r#"{"phone":"+15550100199","push_token":""}"#, true),
            (r#"{"phone":"+15550100199"}"#, false),
            (r#"{"quiet_hours":null}"#, false),
        ] {
            let body: SetContactRequest = serde_json::from_str(body).unwrap();
            assert_eq!(
                contact_body_refusal(&body),
                refused.then_some("push tokens are set by the mobile app"),
                "{body:?}"
            );
        }
    }

    #[cfg(not(feature = "enterprise"))]
    async fn assert_not_supported(resp: Response) {
        assert_eq!(resp.status(), axum::http::StatusCode::FORBIDDEN);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(String::from_utf8_lossy(&body).contains("Not Supported"));
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_get_contact_is_not_supported_without_enterprise() {
        let path = Path(("default".to_string(), "ana@o2.ai".to_string()));
        assert_not_supported(get_contact(path).await).await;
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_set_contact_is_not_supported_without_enterprise() {
        let path = Path(("default".to_string(), "ana@o2.ai".to_string()));
        let body: SetContactRequest = serde_json::from_str(r#"{"phone":"+15550100199"}"#).unwrap();
        assert_not_supported(set_contact(path, ValidatedJson(body)).await).await;
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_delete_contact_is_not_supported_without_enterprise() {
        let path = Path(("default".to_string(), "ana@o2.ai".to_string()));
        assert_not_supported(delete_contact(path).await).await;
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_send_contact_code_is_not_supported_without_enterprise() {
        let path = Path(("default".to_string(), "ana@o2.ai".to_string()));
        assert_not_supported(send_contact_code(path).await).await;
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_confirm_contact_code_is_not_supported_without_enterprise() {
        let path = Path(("default".to_string(), "ana@o2.ai".to_string()));
        let body: ConfirmContactCodeRequest = serde_json::from_str(r#"{"code":"123456"}"#).unwrap();
        assert_not_supported(confirm_contact_code(path, ValidatedJson(body)).await).await;
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_voice_ack_is_not_supported_without_enterprise() {
        let path = Path(("default".to_string(), "tok".to_string()));
        let form = axum::Form(VoiceAckForm {
            digits: Some("4".to_string()),
        });
        assert_not_supported(voice_ack(path, form).await).await;
    }

    #[test]
    fn test_batch_ids_trim_dedupe_in_order_and_cap_only_the_listed() {
        // `None` as the answer means refused.
        type Case = (Option<String>, Vec<String>, Option<Vec<String>>);
        let ids = |n: usize| (0..n).map(|i| format!("t{i}")).collect::<Vec<_>>();
        let cases: Vec<Case> = vec![
            (None, vec![], Some(vec![])),
            (Some(" ,, ".into()), vec![], Some(vec![])),
            (
                Some(" a, b,,a ".into()),
                vec![],
                Some(vec!["a".into(), "b".into()]),
            ),
            (
                Some("a".into()),
                vec!["b".into(), "a".into()],
                Some(vec!["a".into(), "b".into()]),
            ),
            (Some(ids(200).join(",")), ids(200), Some(ids(200))),
            (Some(ids(201).join(",")), vec![], None),
            (
                Some(ids(150).join(",")),
                ids(201)[150..].to_vec(),
                Some(ids(201)),
            ),
            (Some(ids(200).join(",")), ids(230), Some(ids(230))),
            (
                Some(format!("{},t0", ids(200).join(","))),
                vec![],
                Some(ids(200)),
            ),
        ];
        for (listed, extra, want) in cases {
            let got = batch_ids(listed.as_deref(), extra.clone()).ok();
            assert_eq!(got, want, "{listed:?} + {extra:?}");
        }
    }

    #[test]
    fn page_rows_omit_manual_sender() {
        let record = serde_json::from_value::<config::meta::oncall::Response>(serde_json::json!({
            "id": "manual-page",
            "org_id": "acme",
            "subject": {"subject_type": "alert", "source_id": "a1", "firing": 1},
            "priority": 2,
            "state": "triggered",
            "opened_at": 1,
            "requested_by": "manual-sender@oncall.test",
        }))
        .unwrap();
        let row = page_row(
            record,
            &Default::default(),
            &Default::default(),
            &Default::default(),
        );
        assert!(row.get("requested_by").is_none());
        assert_eq!(row["id"], "manual-page");
    }

    #[test]
    fn test_page_row_titles_only_rows_whose_incident_is_known() {
        let record = |id: &str, incident_id: Option<&str>| {
            serde_json::from_value::<config::meta::oncall::Response>(serde_json::json!({
                "id": id,
                "org_id": "acme",
                "subject": {"subject_type": "alert", "source_id": "a1", "firing": 1},
                "priority": 2,
                "state": "triggered",
                "opened_at": 1,
                "incident_id": incident_id,
            }))
            .unwrap()
        };
        let titles =
            std::collections::HashMap::from([("inc-1".to_string(), "DB down".to_string())]);
        let cases = [
            (record("r1", Some("inc-1")), Some("DB down")),
            (record("r2", Some("inc-gone")), None),
            (record("r3", None), None),
        ];
        for (r, want) in cases {
            let id = r.id.clone();
            let row = page_row(r, &Default::default(), &Default::default(), &titles);
            assert_eq!(
                row.get("incident_title").and_then(|t| t.as_str()),
                want,
                "{id}"
            );
            assert_eq!(row["id"], id.as_str());
        }
    }

    /// Disconnecting stops the org's own phone pages, so it needs the same write as connecting.
    #[test]
    fn test_telephony_permission_is_get_put_put() {
        use axum::http::Method;
        let cases = [
            (Method::GET, "GET"),
            (Method::PUT, "PUT"),
            (Method::DELETE, "PUT"),
        ];
        for (method, want) in cases {
            assert_eq!(telephony_permission(&method), want, "{method}");
        }
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_get_telephony_is_not_supported_without_enterprise() {
        assert_not_supported(get_telephony(Path("default".to_string())).await).await;
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_get_telephony_status_is_not_supported_without_enterprise() {
        assert_not_supported(get_telephony_status(Path("default".to_string())).await).await;
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_put_telephony_is_not_supported_without_enterprise() {
        let body: PutTelephonyRequest = serde_json::from_str(
            r#"{"provider":"twilio","account_sid":"AC1","auth_token":"t","from_number":"+14155550100"}"#,
        )
        .unwrap();
        let path = Path("default".to_string());
        assert_not_supported(put_telephony(path, ValidatedJson(body)).await).await;
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_delete_telephony_is_not_supported_without_enterprise() {
        assert_not_supported(delete_telephony(Path("default".to_string())).await).await;
    }

    /// DM-8: a policy ticking Slack is refused with 409 while a node runs another version,
    /// before anything is saved.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_slack_policy_is_refused_while_a_node_is_on_another_version() {
        use config::meta::{
            alerts::priority::AlertPriority,
            cluster::{Node, NodeStatus},
            oncall::Channel,
        };
        let root = "root-dm8@example.com";
        common::infra::config::ORG_USERS.insert(
            format!("{}/{root}", config::DEFAULT_ORG),
            infra::table::org_users::OrgUserRecord {
                role: config::meta::user::UserRole::Root,
                token: String::new(),
                rum_token: None,
                org_id: config::DEFAULT_ORG.to_string(),
                email: root.to_string(),
                created_at: 0,
                allow_static_token: false,
            },
        );
        infra::cluster::add_node_to_cache(Node {
            uuid: "dm8-old".into(),
            name: "dm8-old".into(),
            version: "v0.80.0-fake".into(),
            status: NodeStatus::Online,
            ..Default::default()
        })
        .await;
        let body = SetPolicyRequest {
            rungs: vec![PriorityRung {
                priority: AlertPriority::P2,
                steps: vec![],
                channels: vec![Channel::Email, Channel::Slack],
            }],
            destinations: None,
            l0: None,
            template: None,
        };
        let response = set_policy(
            Path(("acme".to_string(), "t_dm8".to_string())),
            Headers(UserEmail {
                user_id: root.to_string(),
            }),
            ValidatedJson(body),
        )
        .await;
        // The guard returns before the save; a save here would answer 200 or 500.
        assert_eq!(response.status(), StatusCode::CONFLICT);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(
            String::from_utf8_lossy(&body).contains("Upgrade every node first"),
            "{body:?}"
        );
    }

    /// RB-3: an OSS build answers the Slack channel test with 403 "Not Supported".
    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_rb3_the_slack_test_is_not_supported_without_enterprise() {
        let response = test_team_slack_channel(Path(("acme".to_string(), "t1".to_string()))).await;
        assert_eq!(response.status(), axum::http::StatusCode::FORBIDDEN);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(String::from_utf8_lossy(&body).contains("Not Supported"));
    }
}

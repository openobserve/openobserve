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
pub mod audit;
#[cfg(feature = "enterprise")]
pub mod cases;
#[cfg(feature = "enterprise")]
pub mod content;
#[cfg(feature = "enterprise")]
pub mod detections;
#[cfg(feature = "enterprise")]
pub mod intel;
#[cfg(feature = "enterprise")]
pub mod intel_feeds;
#[cfg(feature = "enterprise")]
pub mod intel_inventory;
#[cfg(feature = "enterprise")]
pub mod intel_lists;
#[cfg(feature = "enterprise")]
pub mod intel_match;
#[cfg(feature = "enterprise")]
pub mod investigate;
#[cfg(feature = "enterprise")]
pub mod risk;
#[cfg(feature = "enterprise")]
pub mod sigma;
#[cfg(feature = "enterprise")]
pub mod sources;
#[cfg(feature = "enterprise")]
pub mod streams;
#[cfg(feature = "enterprise")]
pub mod triage;
#[cfg(feature = "enterprise")]
pub mod tuning;

use std::collections::HashSet;

use axum::{
    Json,
    extract::Path,
    response::{IntoResponse, Response},
};
pub use config::meta::alerts::alert::SIEM_ATTRIBUTE;
use hashbrown::HashMap;
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::security::ocsf::{self, OcsfPack};
#[cfg(feature = "enterprise")]
use openobserve_api_common::extractors::Headers;
#[cfg(feature = "enterprise")]
use openobserve_core::auth::UserEmail;
use openobserve_core::authz::unavailable::{AuthzUnavailable, require_permission};
#[cfg(feature = "enterprise")]
pub use openobserve_core::security::unreadable_streams;
use serde::Serialize;
#[cfg(feature = "enterprise")]
use utoipa::ToSchema;

#[cfg(feature = "enterprise")]
use crate::common::meta::http::HttpResponse as MetaHttpResponse;

#[cfg(feature = "enterprise")]
pub const BUILTIN_REFUSED: &str = "This detection comes with OpenObserve, so its query and schedule cannot be changed. You can choose where it sends messages, add exceptions, or turn it off.";
#[cfg(feature = "enterprise")]
const BUILTIN_COPY_REFUSED: &str = "This detection comes with OpenObserve and cannot be copied or created here. Security sets it up by itself.";

#[cfg(feature = "enterprise")]
#[derive(Debug, Serialize, ToSchema)]
pub struct OcsfPacksResponse {
    pub ocsf_version: String,
    pub packs: Vec<OcsfPack>,
}

/// The caller's own Security (SIEM) grants in an org.
#[derive(Debug, Default, PartialEq, Serialize)]
pub struct SecurityAccessResponse {
    pub read: bool,
    pub triage: bool,
    pub author: bool,
    pub admin: bool,
    /// Incidents POST, which escalating a case into a new incident needs.
    pub open_incident: bool,
    /// Incidents PUT, which linking a case to an existing incident needs.
    pub link_incident: bool,
}

/// True when the user holds `method` on the org's `security` module; always true without RBAC.
/// An OpenFGA outage is `Err`, not a refusal.
#[cfg(feature = "enterprise")]
pub async fn try_security_allowed(
    org_id: &str,
    user_id: &str,
    method: &str,
) -> Result<bool, AuthzUnavailable> {
    #[cfg(test)]
    if let Some(allowed) = tests::granted(user_id, method) {
        return Ok(allowed);
    }
    openobserve_core::security::try_security_allowed(org_id, user_id, method).await
}

#[cfg(not(feature = "enterprise"))]
pub async fn try_security_allowed(
    _org_id: &str,
    _user_id: &str,
    _method: &str,
) -> Result<bool, AuthzUnavailable> {
    Ok(true)
}

/// True when an alert's context attributes mark it as a SIEM detection.
pub fn marks_siem(attrs: Option<&HashMap<String, String>>) -> bool {
    config::meta::alerts::alert::is_siem_detection(attrs)
}

/// True when a stored composite's context attributes mark it as a SIEM detection.
pub fn composite_marks_siem(definition: &infra::table::entity::alert_composites::Model) -> bool {
    infra::table::alert_composites::marks_siem(definition.context_attributes.as_ref())
}

/// True when the stored alert `alert_id` is one of the org's SIEM detections.
pub async fn is_siem_alert(org_id: &str, alert_id: &str) -> bool {
    db::alerts::alert::any_siem_alert(org_id, [alert_id]).await
}

/// Refuses a request that touches a SIEM detection unless the user holds `method` on `security`.
pub async fn guard_siem(
    org_id: &str,
    user_id: &str,
    method: &str,
    touches_siem: bool,
) -> Result<(), Response> {
    guard_security(
        org_id,
        user_id,
        method,
        touches_siem,
        "Security detections need the Security permission",
    )
    .await
}

/// [`guard_siem`] for a request on a security case, refused in the case's own words.
pub async fn guard_siem_case(
    org_id: &str,
    user_id: &str,
    method: &str,
    is_case: bool,
) -> Result<(), Response> {
    guard_security(org_id, user_id, method, is_case, case_refusal(method)).await
}

/// Whether the user holds `method` on the org's incidents; a test grant spells it
/// `incidents:PUT`. An OpenFGA outage is `Err`, never a refusal.
#[cfg(feature = "enterprise")]
pub async fn try_incidents_allowed(
    org_id: &str,
    user_id: &str,
    method: &str,
) -> Result<bool, AuthzUnavailable> {
    #[cfg(test)]
    if let Some(allowed) = tests::granted(user_id, &format!("incidents:{method}")) {
        return Ok(allowed);
    }
    openobserve_core::auth::try_check_permissions(
        org_id,
        org_id,
        user_id,
        "incidents",
        method,
        None,
        true,
        false,
        false,
    )
    .await
}

/// Names the Security grant a case request lacks, as the role editor names it.
pub fn case_refusal(method: &str) -> &'static str {
    match method {
        "GET" => "Security cases need the Security read permission",
        "PUT" => "Security cases need the Security triage permission",
        "POST" => "Security cases need the Security write permission",
        _ => "Security cases need the Security admin permission",
    }
}

/// Like [`guard_siem`], for a request naming several stored alerts or composites.
pub async fn guard_siem_ids<'a>(
    org_id: &str,
    user_id: &str,
    method: &str,
    alert_ids: impl IntoIterator<Item = &'a str>,
) -> Result<(), Response> {
    let ids: Vec<&str> = alert_ids.into_iter().collect();
    let touches_siem = db::alerts::alert::any_siem_alert(org_id, ids.iter().copied()).await
        || any_siem_composite(org_id, &ids).await;
    guard_siem(org_id, user_id, method, touches_siem).await
}

/// [`guard_siem`] for a request on one stored composite.
pub async fn guard_siem_composite(
    definition: &infra::table::entity::alert_composites::Model,
    user_id: &str,
    method: &str,
) -> Result<(), Response> {
    let touches_siem = composite_marks_siem(definition);
    guard_siem(&definition.org, user_id, method, touches_siem).await
}

/// True when the incident carries the durable case marker; a failed read counts as a case.
#[cfg(feature = "enterprise")]
pub async fn incident_touches_siem(org_id: &str, incident_id: &str) -> bool {
    // A converted alert's old firings predate its detection, so the alert's kind cannot decide.
    // The primary, so a case marked a moment ago already reads as a case.
    let ids = [incident_id.to_string()];
    match infra::table::alert_incidents::security_cases_of(org_id, &ids).await {
        Ok(marked) => marked.get(incident_id).copied().unwrap_or(false),
        Err(e) => {
            log::error!("[SECURITY] reading the case marker of {org_id}/{incident_id}: {e}");
            true
        }
    }
}

/// Which incidents a user may list: security cases need the Security read grant.
pub async fn visible_cases(
    org_id: &str,
    user_id: &str,
) -> Result<infra::table::alert_incidents::CaseFilter, AuthzUnavailable> {
    if try_security_allowed(org_id, user_id, "GET").await? {
        Ok(infra::table::alert_incidents::CaseFilter::All)
    } else {
        Ok(infra::table::alert_incidents::CaseFilter::NoCases)
    }
}

/// [`guard_siem`] for a request on one incident: gated only when it is a security case.
#[cfg(feature = "enterprise")]
pub async fn guard_case(
    org_id: &str,
    user_id: &str,
    method: &str,
    incident_id: &str,
) -> Result<(), Response> {
    let is_case = incident_touches_siem(org_id, incident_id).await;
    guard_siem_case(org_id, user_id, method, is_case).await
}

/// Any incident but a case still needs `incidents_method`, since its route only checks a read.
#[cfg(feature = "enterprise")]
pub async fn guard_case_or_incidents(
    org_id: &str,
    user_id: &str,
    incident_id: &str,
    method: &str,
    incidents_method: &str,
) -> Result<(), Response> {
    if incident_touches_siem(org_id, incident_id).await {
        return guard_siem_case(org_id, user_id, method, true).await;
    }
    let answer = openobserve_core::auth::try_check_permissions(
        org_id,
        org_id,
        user_id,
        "incidents",
        incidents_method,
        None,
        true,
        false,
        false,
    )
    .await;
    require_permission(answer, "Unauthorized Access")
}

/// Refuses unless the caller may read every named logs stream, since the search service checks
/// none; Security read covers the org's Security sources.
#[cfg(feature = "enterprise")]
pub async fn guard_stream_reads<'a>(
    org_id: &str,
    user_id: &str,
    streams: impl IntoIterator<Item = &'a str>,
) -> Result<(), Response> {
    use openobserve_core::authz::{QuerySource, authorize_query_sources, stream_access_forbidden};

    let sources: Vec<QuerySource> = streams
        .into_iter()
        .map(|name| QuerySource::Stream {
            org_id: org_id.to_string(),
            stream_type: config::meta::stream::StreamType::Logs,
            name: name.to_string(),
        })
        .collect();
    let admitted = match authorize_query_sources(user_id, &sources).await {
        Ok(()) => Ok(()),
        Err(denied) => openobserve_core::security::admit_security_sources(user_id, denied).await,
    };
    admitted.map_err(|denied| stream_access_forbidden(org_id, &denied))
}

/// Refuses unless stream RBAC alone, without Security-source admission, lets the caller read it.
#[cfg(feature = "enterprise")]
pub async fn guard_own_stream_read(
    org_id: &str,
    user_id: &str,
    stream: &str,
) -> Result<(), Response> {
    use openobserve_core::authz::{QuerySource, authorize_query_sources, stream_access_forbidden};

    let source = QuerySource::Stream {
        org_id: org_id.to_string(),
        stream_type: config::meta::stream::StreamType::Logs,
        name: stream.to_string(),
    };
    authorize_query_sources(user_id, std::slice::from_ref(&source))
        .await
        .map_err(|denied| stream_access_forbidden(org_id, &denied))
}

/// Refuses a caller who may not read the alert in its folder, as the alert's own `GET` route does.
#[cfg(feature = "enterprise")]
pub async fn guard_alert_read(
    org_id: &str,
    user_id: &str,
    alert_id: &str,
    folder_id: &str,
) -> Result<(), Response> {
    let answer = openobserve_core::auth::try_check_permissions(
        alert_id,
        org_id,
        user_id,
        "alerts",
        "GET",
        Some(folder_id),
        false,
        true,
        false,
    )
    .await;
    require_permission(answer, "Unauthorized Access")
}

/// Refuses unplannable SQL or a taken name; `folder_id` is `None` on an update (stored folder).
#[cfg(feature = "enterprise")]
pub async fn validate_detection(
    org_id: &str,
    folder_id: Option<&str>,
    alert: &config::meta::alerts::alert::Alert,
) -> Result<(), Response> {
    if !marks_siem(alert.context_attributes.as_ref()) {
        return Ok(());
    }
    let own_id = alert.id.map(|id| id.to_string());
    let prefix = format!("{org_id}/");
    let message = {
        let cache = common::infra::config::ALERTS.read().await;
        let in_org: Vec<_> = cache
            .iter()
            .filter(|(key, _)| key.starts_with(&prefix))
            .map(|(_, (folder, other))| (folder, other))
            .collect();
        let folder = folder_id.map(str::to_string).or_else(|| {
            in_org
                .iter()
                .find(|(_, other)| other.id.map(|id| id.to_string()) == own_id)
                .map(|(folder, _)| folder.folder_id.clone())
        });
        folder.and_then(|folder| {
            let ids: Vec<(String, &str)> = in_org
                .iter()
                .filter(|(f, _)| f.folder_id == folder)
                .map(|(_, other)| {
                    (
                        other.id.map(|id| id.to_string()).unwrap_or_default(),
                        other.name.as_str(),
                    )
                })
                .collect();
            o2_enterprise::enterprise::security::detection::duplicate_name_error(
                &alert.name,
                own_id.as_deref(),
                ids.iter().map(|(id, name)| (id.as_str(), *name)),
            )
        })
    };
    if let Some(message) = message {
        return Err(MetaHttpResponse::bad_request(message));
    }
    let Some(sql) = alert
        .query_condition
        .sql
        .as_deref()
        .filter(|sql| !sql.trim().is_empty())
    else {
        return Ok(());
    };
    openobserve_core::alerts::alert::plan_sql(org_id, alert.stream_type, sql)
        .await
        .map_err(|e| MetaHttpResponse::bad_request(format!("The detection's SQL cannot run: {e}")))
}

/// Whether the attributes mark a detection we ship, whose query and schedule nobody edits.
#[cfg(feature = "enterprise")]
pub fn is_builtin(attrs: Option<&hashbrown::HashMap<String, String>>) -> bool {
    config::meta::alerts::alert::builtin_detection(attrs).is_some()
}

/// Refuses a new alert that claims to be a detection we ship; setup alone makes those.
#[cfg(feature = "enterprise")]
pub fn refuse_builtin_copy(alert: &config::meta::alerts::alert::Alert) -> Result<(), Response> {
    match is_builtin(alert.context_attributes.as_ref()) {
        true => Err(MetaHttpResponse::conflict(BUILTIN_COPY_REFUSED)),
        false => Ok(()),
    }
}

/// Refuses a core alerts edit to what a detection runs, so its SQL never drifts from its Sigma.
#[cfg(feature = "enterprise")]
pub async fn guard_detection_definition(
    org_id: &str,
    user_id: &str,
    alert_id: svix_ksuid::Ksuid,
    edited: &config::meta::alerts::alert::Alert,
) -> Result<(), Response> {
    let conn = infra::db::get_orm_client_ro().await;
    let Ok(Some((folder, stored))) = db::alerts::alert::get_by_id(conn, org_id, alert_id).await
    else {
        return Ok(());
    };
    // The edit right is checked first, so a refusal never reveals that the alert is a detection.
    let answer = openobserve_core::auth::try_check_permissions(
        &alert_id.to_string(),
        org_id,
        user_id,
        "alerts",
        "PUT",
        Some(&folder.folder_id),
        false,
        true,
        false,
    )
    .await;
    require_permission(answer, "Unauthorized Access")?;
    if !is_builtin(stored.context_attributes.as_ref()) {
        refuse_builtin_copy(edited)?;
    }
    if marks_siem(stored.context_attributes.as_ref())
        && o2_enterprise::enterprise::security::authoring::edits_definition(&stored, edited)
    {
        return Err(MetaHttpResponse::conflict(
            match is_builtin(stored.context_attributes.as_ref()) {
                true => BUILTIN_REFUSED,
                false => {
                    "This alert is a Security detection: its query is compiled from its Sigma rule. Edit the rule, stream or schedule in Security > Detections."
                }
            },
        ));
    }
    Ok(())
}

/// SIEM detection ids a user may not see, so alert lists and histories can drop them.
/// An OpenFGA outage is `Err`, never a silently shorter list.
#[cfg(feature = "enterprise")]
pub async fn hidden_siem_alert_ids(
    org_id: &str,
    user_id: &str,
) -> Result<HashSet<String>, AuthzUnavailable> {
    if try_security_allowed(org_id, user_id, "GET").await? {
        return Ok(HashSet::new());
    }
    Ok(db::alerts::alert::resolve_siem_alert_ids(org_id)
        .await
        .into_iter()
        .collect())
}

/// SIEM detection ids a user may not see, so alert lists and histories can drop them.
#[cfg(not(feature = "enterprise"))]
pub async fn hidden_siem_alert_ids(
    _org_id: &str,
    _user_id: &str,
) -> Result<HashSet<String>, AuthzUnavailable> {
    Ok(HashSet::new())
}

/// The SIEM detections and marked composites among `alert_ids` that the user may not read.
#[cfg(feature = "enterprise")]
pub async fn hidden_siem_among(
    org_id: &str,
    user_id: &str,
    alert_ids: &[&str],
) -> Result<HashSet<String>, AuthzUnavailable> {
    if alert_ids.is_empty() {
        return Ok(HashSet::new());
    }
    let (mut siem, uncached) = db::alerts::alert::cached_siem_alerts_among(org_id, alert_ids).await;
    siem.extend(siem_composites_among(org_id, &uncached).await);
    if siem.is_empty() || try_security_allowed(org_id, user_id, "GET").await? {
        return Ok(HashSet::new());
    }
    Ok(siem)
}

/// Drops the SIEM-marked composites from a list for a user without the Security read grant.
#[cfg(feature = "enterprise")]
pub async fn visible_composites(
    org_id: &str,
    user_id: &str,
    mut composites: Vec<infra::table::entity::alert_composites::Model>,
) -> Result<Vec<infra::table::entity::alert_composites::Model>, AuthzUnavailable> {
    if composites.iter().any(composite_marks_siem)
        && !try_security_allowed(org_id, user_id, "GET").await?
    {
        composites.retain(|composite| !composite_marks_siem(composite));
    }
    Ok(composites)
}

pub async fn get_security_access(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = org_id;
        Json(SecurityAccessResponse::default()).into_response()
    }
    #[cfg(feature = "enterprise")]
    {
        let user_id = user_email.user_id;
        let answers = tokio::try_join!(
            try_security_allowed(&org_id, &user_id, "GET"),
            try_security_allowed(&org_id, &user_id, "PUT"),
            try_security_allowed(&org_id, &user_id, "POST"),
            try_security_allowed(&org_id, &user_id, "DELETE"),
            try_incidents_allowed(&org_id, &user_id, "POST"),
            try_incidents_allowed(&org_id, &user_id, "PUT"),
        );
        let (read, triage, author, admin, open_incident, link_incident) = match answers {
            Ok(answers) => answers,
            Err(err) => {
                use openobserve_core::authz::unavailable as authz;
                return authz::unavailable_response(authz::SITE_PERMISSION_CHECK, err);
            }
        };
        Json(SecurityAccessResponse {
            read,
            triage,
            author,
            admin,
            open_incident,
            link_incident,
        })
        .into_response()
    }
}

/// ListOcsfPacks
#[cfg(feature = "enterprise")]
#[utoipa::path(
    get,
    path = "/{org_id}/security/ocsf/packs",
    context_path = "/api",
    tag = "Security",
    operation_id = "ListOcsfPacks",
    summary = "List the built-in OCSF mapping packs",
    description = "The OCSF version and every pack compiled into this build, with its VRL program; holds no org data",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = OcsfPacksResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Security", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "category": "security"}))
    ),
)]
pub async fn list_ocsf_packs() -> Json<OcsfPacksResponse> {
    Json(OcsfPacksResponse {
        ocsf_version: ocsf::OCSF_VERSION.to_string(),
        packs: ocsf::packs().to_vec(),
    })
}

async fn guard_security(
    org_id: &str,
    user_id: &str,
    method: &str,
    gated: bool,
    refusal: &str,
) -> Result<(), Response> {
    if !gated {
        return Ok(());
    }
    // Marked before the check: a refused Security write belongs in the Change log on any route.
    #[cfg(feature = "enterprise")]
    o2_enterprise::enterprise::security::audit::mark();
    require_permission(try_security_allowed(org_id, user_id, method).await, refusal)
}

/// Whether any of `ids` is a SIEM-marked composite of the org; a failed read counts as one.
#[cfg(feature = "enterprise")]
async fn any_siem_composite(org_id: &str, ids: &[&str]) -> bool {
    !siem_composites_among(org_id, ids).await.is_empty()
}

/// The SIEM-marked composites among `ids`, read from the store because another node's write
/// reaches this node's composite cache late; a failed read counts every id as one.
#[cfg(feature = "enterprise")]
async fn siem_composites_among(org_id: &str, ids: &[&str]) -> HashSet<String> {
    if ids.is_empty() {
        return HashSet::new();
    }
    let conn = infra::db::get_orm_client_ro().await;
    match infra::table::alert_composites::list_by_ids(conn, org_id, ids).await {
        Ok(composites) => composites
            .into_iter()
            .filter(composite_marks_siem)
            .map(|composite| composite.id)
            .collect(),
        Err(e) => {
            log::error!("[SECURITY] reading the composites of {org_id}: {e}");
            ids.iter().map(|id| id.to_string()).collect()
        }
    }
}

#[cfg(not(feature = "enterprise"))]
async fn any_siem_composite(_org_id: &str, _ids: &[&str]) -> bool {
    false
}

#[cfg(test)]
pub(crate) mod tests {
    #[cfg(feature = "enterprise")]
    use std::cell::RefCell;

    #[cfg(feature = "enterprise")]
    use axum::{body::to_bytes, http::StatusCode, response::IntoResponse};

    use super::*;

    #[cfg(feature = "enterprise")]
    thread_local! {
        static GRANTS: RefCell<HashMap<String, Vec<&'static str>>> = RefCell::new(HashMap::new());
    }

    /// Gives `user_id` exactly these Security grants on this test thread, as OpenFGA would.
    #[cfg(feature = "enterprise")]
    pub(crate) fn grant(user_id: &str, methods: &[&'static str]) {
        GRANTS.with(|g| g.borrow_mut().insert(user_id.to_string(), methods.to_vec()));
    }

    /// The migrated SQLite meta store, set up once per test process.
    pub(crate) async fn meta_store() {
        static READY: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
        READY
            .get_or_init(|| async {
                std::fs::create_dir_all(&config::get_config().common.data_db_dir).unwrap();
                infra::db_init().await.unwrap();
                infra::table::migrate().await.unwrap();
            })
            .await;
    }

    /// `None` leaves users without a [`grant`] to the real check.
    #[cfg(feature = "enterprise")]
    pub(super) fn granted(user_id: &str, method: &str) -> Option<bool> {
        GRANTS.with(|g| g.borrow().get(user_id).map(|m| m.contains(&method)))
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_security_access_is_closed_in_oss() {
        let response = get_security_access(Path("org".to_string())).await;
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let access: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            access,
            serde_json::to_value(SecurityAccessResponse::default()).unwrap()
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_the_guard_marks_a_refused_security_request_as_security() {
        use o2_enterprise::enterprise::security::audit::tracked;

        let (member, author) = ("guard_member@example.com", "guard_author@example.com");
        grant(member, &["GET"]);
        grant(author, &["GET", "POST", "DELETE"]);
        let guard = |user: &'static str, gated: bool| {
            tracked(guard_security("org", user, "DELETE", gated, "refused"))
        };
        let (refused, marked) = guard(member, true).await;
        assert_eq!(refused.unwrap_err().status(), StatusCode::FORBIDDEN);
        assert!(marked, "a refusal is a Security row");
        let (allowed, marked) = guard(author, true).await;
        assert!(allowed.is_ok() && marked);
        let (ungated, marked) = guard(member, false).await;
        assert!(
            ungated.is_ok() && !marked,
            "a request on no Security object"
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_security_access_reports_each_incident_grant_on_its_own() {
        let ask = |user_id: &str| {
            get_security_access(
                Path("org".to_string()),
                Headers(UserEmail {
                    user_id: user_id.to_string(),
                }),
            )
        };
        let analyst = "access_analyst@example.com";
        grant(analyst, &["GET", "PUT", "incidents:GET", "incidents:PUT"]);
        let body = to_bytes(ask(analyst).await.into_body(), usize::MAX)
            .await
            .unwrap();
        let access: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            access,
            serde_json::json!({
                "read": true, "triage": true, "author": false, "admin": false,
                "open_incident": false, "link_incident": true
            })
        );

        let opener = "access_opener@example.com";
        grant(opener, &["GET", "PUT", "incidents:POST"]);
        let body = to_bytes(ask(opener).await.into_body(), usize::MAX)
            .await
            .unwrap();
        let access: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(access["open_incident"], true);
        assert_eq!(access["link_incident"], false);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_list_ocsf_packs_returns_the_version_and_every_pack() {
        let response = list_ocsf_packs().await.into_response();
        assert_eq!(response.status(), StatusCode::OK);
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["ocsf_version"], "1.10.0");
        let packs = body["packs"].as_array().unwrap();
        assert_eq!(packs.len(), ocsf::packs().len());
        let entity = packs.iter().find(|p| p["id"] == "entity").unwrap();
        let mut keys = entity
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect::<Vec<_>>();
        keys.sort();
        assert_eq!(
            keys,
            [
                "id",
                "kind",
                "label",
                "ocsf_classes",
                "product_name",
                "requires_all",
                "source_type",
                "vendor_name",
                "version",
                "vrl"
            ]
        );
        assert_eq!(entity["kind"], "entity");
        assert_eq!(entity["version"], 1);
        assert!(entity["vrl"].as_str().unwrap().ends_with("\n."));
    }

    #[cfg(feature = "enterprise")]
    mod siem_detection_gate {
        use axum::extract::Query;
        use config::meta::{alerts::alert::Alert, folder::Folder};
        use openobserve_api_common::extractors::Headers;
        use openobserve_core::auth::UserEmail;
        use svix_ksuid::{Ksuid, KsuidLike};

        use super::*;
        use crate::{
            models::alerts::requests::EnableAlertQuery,
            request::alerts::{delete_alert, enable_alert},
        };

        const SIEM_REFUSAL: &str = "Security detections need the Security permission";

        async fn plant_siem_detection(org: &str) -> String {
            let id = Ksuid::new(None, None);
            let mut alert = Alert::default();
            alert.id = Some(id);
            alert.org_id = org.to_string();
            alert.context_attributes = Some(
                [(SIEM_ATTRIBUTE.to_string(), "true".to_string())]
                    .into_iter()
                    .collect(),
            );
            common::infra::config::ALERTS.write().await.insert(
                db::alerts::alert::cache_alert_key(org, &id.to_string()),
                (Folder::default(), std::sync::Arc::new(alert)),
            );
            id.to_string()
        }

        fn stranger() -> Headers<UserEmail> {
            Headers(UserEmail {
                user_id: format!("{}@example.com", config::ider::ksuid()),
            })
        }

        async fn refusal_message(response: Response) -> String {
            let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
            let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
            body["message"].as_str().unwrap_or_default().to_string()
        }

        #[tokio::test]
        async fn test_disabling_a_siem_detection_needs_the_security_grant() {
            let org = format!("gate_{}", config::ider::ksuid());
            let id = plant_siem_detection(&org).await;
            let resp = enable_alert(
                Path((org.clone(), id)),
                Query(EnableAlertQuery {
                    value: false,
                    folder: None,
                }),
                stranger(),
            )
            .await;
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        }

        #[tokio::test]
        async fn test_deleting_a_siem_detection_needs_the_security_grant() {
            let org = format!("gate_{}", config::ider::ksuid());
            let id = plant_siem_detection(&org).await;
            let resp = delete_alert(Path((org.clone(), id)), stranger()).await;
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        }

        #[tokio::test]
        async fn test_bulk_writes_are_gated_only_when_they_name_a_siem_detection() {
            tests::meta_store().await;
            let org = format!("gate_{}", config::ider::ksuid());
            let id = plant_siem_detection(&org).await;
            let other = Ksuid::new(None, None).to_string();
            let Headers(user) = stranger();
            let refused = guard_siem_ids(&org, &user.user_id, "DELETE", [other.as_str(), &id])
                .await
                .unwrap_err();
            assert_eq!(refused.status(), StatusCode::FORBIDDEN);
            assert!(
                guard_siem_ids(&org, &user.user_id, "DELETE", [other.as_str()])
                    .await
                    .is_ok()
            );
        }

        /// An ops-style incident a SIEM detection fired into, opened before the case marker.
        async fn unmarked_case(org: &str, detection: &str) -> String {
            tests::meta_store().await;
            let incident = infra::table::alert_incidents::create(
                org,
                "P2",
                serde_json::json!({}),
                "AlertId",
                1,
                Some("case".to_string()),
            )
            .await
            .unwrap();
            infra::table::alert_incidents::add_alert_to_incident(
                &incident.id,
                detection,
                "detection",
                "internal",
                1,
                "alert_id",
            )
            .await
            .unwrap();
            incident.id
        }

        async fn forget_detection(org: &str, id: &str) {
            common::infra::config::ALERTS
                .write()
                .await
                .remove(&db::alerts::alert::cache_alert_key(org, id));
        }

        #[tokio::test]
        async fn test_a_deleted_detections_case_still_needs_security_and_a_verdict() {
            use crate::request::alerts::incidents::{
                IncidentStatus, UpdatePayload, update_incident,
            };

            let org = format!("gate_{}", config::ider::ksuid());
            let id = plant_siem_detection(&org).await;
            let case = unmarked_case(&org, &id).await;
            // The case's insert, or the migration for an older one, sets the marker.
            infra::table::alert_incidents::mark_security_case(&org, &case)
                .await
                .unwrap();
            assert!(incident_touches_siem(&org, &case).await);
            forget_detection(&org, &id).await;

            assert!(
                incident_touches_siem(&org, &case).await,
                "the marker outlives the detection"
            );
            let Headers(outsider) = stranger();
            tests::grant(&outsider.user_id, &["GET"]);
            tests::grant(&format!("triager-{}", outsider.user_id), &["GET", "PUT"]);
            let ops = format!("ops-{}", outsider.user_id);
            tests::grant(&ops, &[]);
            let refused = guard_case(&org, &ops, "GET", &case).await.unwrap_err();
            assert_eq!(refused.status(), StatusCode::FORBIDDEN);
            let reader = &outsider.user_id;
            let refused = guard_case(&org, reader, "PUT", &case).await.unwrap_err();
            assert_eq!(
                refusal_message(refused).await,
                "Security cases need the Security triage permission"
            );
            let refused = guard_siem(&org, reader, "PUT", true).await.unwrap_err();
            assert_eq!(
                refusal_message(refused).await,
                "Security detections need the Security permission"
            );
            assert!(matches!(
                visible_cases(&org, &ops).await,
                Ok(infra::table::alert_incidents::CaseFilter::NoCases)
            ));

            let triager = Headers(UserEmail {
                user_id: format!("triager-{}", outsider.user_id),
            });
            let resp = update_incident(
                Path((org.clone(), case.clone())),
                triager,
                Json(UpdatePayload::Status {
                    status: IncidentStatus::Resolved,
                    verdict: None,
                    reason: None,
                }),
            )
            .await;
            assert_eq!(
                resp.status(),
                StatusCode::BAD_REQUEST,
                "closing still needs a verdict"
            );
        }

        /// A SIEM detection stored in the org's alert table and cache, readable by a root user.
        async fn stored_siem_detection(org: &str) -> (String, String) {
            stored_siem_detection_with(org, &[]).await
        }

        /// [`stored_siem_detection`] with extra context attributes.
        async fn stored_siem_detection_with(org: &str, extra: &[(&str, &str)]) -> (String, String) {
            let attrs: Vec<(&str, &str)> = [(SIEM_ATTRIBUTE, "true")]
                .iter()
                .chain(extra)
                .copied()
                .collect();
            let id = stored_alert(org, "brute_force", &attrs).await;
            (id, root_user(org))
        }

        /// An alert in the org's alert table and cache, tagged `tag_<name>`.
        async fn stored_alert(org: &str, name: &str, attrs: &[(&str, &str)]) -> String {
            use config::meta::folder::FolderType;

            tests::meta_store().await;
            let folder = Folder {
                folder_id: "siem".to_string(),
                name: "Security Detections".to_string(),
                ..Default::default()
            };
            infra::table::folders::put(org, None, folder, FolderType::Alerts)
                .await
                .unwrap();
            let mut alert = Alert::default();
            alert.name = name.to_string();
            alert.org_id = org.to_string();
            alert.stream_name = "web".to_string();
            alert.tags = vec![format!("tag_{name}")];
            alert.context_attributes = (!attrs.is_empty()).then(|| {
                attrs
                    .iter()
                    .map(|(k, v)| (k.to_string(), v.to_string()))
                    .collect()
            });
            let alert = infra::table::alerts::create(
                infra::db::get_orm_client_rw().await,
                org,
                "siem",
                alert,
                false,
            )
            .await
            .unwrap();
            let id = alert.id.unwrap().to_string();
            common::infra::config::ALERTS.write().await.insert(
                db::alerts::alert::cache_alert_key(org, &id),
                (Folder::default(), std::sync::Arc::new(alert)),
            );
            id
        }

        /// A root user, so alert RBAC admits them and only the Security grant decides.
        fn root_user(org: &str) -> String {
            let root = format!("root-{org}@example.com");
            common::infra::config::ORG_USERS.insert(
                format!("{}/{root}", config::DEFAULT_ORG),
                infra::table::org_users::OrgUserRecord::new(
                    config::DEFAULT_ORG,
                    &root,
                    config::meta::user::UserRole::Root,
                    "token",
                    None,
                ),
            );
            root
        }

        fn caller(user: &str) -> Headers<UserEmail> {
            Headers(UserEmail {
                user_id: user.to_string(),
            })
        }

        #[tokio::test]
        async fn test_a_definition_refusal_names_no_detection_to_a_stranger() {
            let org = format!("gate_{}", config::ider::ksuid());
            let (id, root) = stored_siem_detection(&org).await;
            let ksuid: Ksuid = id.parse().unwrap();
            let conn = infra::db::get_orm_client_ro().await;
            let (_, mut edited) = db::alerts::alert::get_by_id(conn, &org, ksuid)
                .await
                .unwrap()
                .unwrap();
            edited.query_condition.sql = Some("SELECT * FROM \"web\"".to_string());

            let refused = guard_detection_definition(&org, &root, ksuid, &edited)
                .await
                .unwrap_err();
            assert_eq!(refused.status(), StatusCode::CONFLICT);
            let stranger = stranger();
            let refused = guard_detection_definition(&org, &stranger.0.user_id, ksuid, &edited)
                .await
                .unwrap_err();
            assert_eq!(refused.status(), StatusCode::FORBIDDEN);
            assert!(!refusal_message(refused).await.contains("Security"));
        }

        #[tokio::test]
        async fn test_a_detections_groups_and_transitions_need_security_read() {
            use crate::request::alerts::{list_alert_group_transitions, list_alert_groups};

            let org = format!("gate_{}", config::ider::ksuid());
            let (id, root) = stored_siem_detection(&org).await;
            let path = || Path((org.clone(), id.clone()));
            let transitions = || async {
                list_alert_group_transitions(path(), Query(Default::default()), caller(&root)).await
            };

            tests::grant(&root, &[]);
            let groups = list_alert_groups(path(), caller(&root)).await;
            assert_eq!(groups.status(), StatusCode::FORBIDDEN);
            assert_eq!(transitions().await.status(), StatusCode::FORBIDDEN);

            tests::grant(&root, &["GET"]);
            let groups = list_alert_groups(path(), caller(&root)).await;
            assert_eq!(groups.status(), StatusCode::OK);
            assert_eq!(transitions().await.status(), StatusCode::OK);
        }

        #[tokio::test]
        async fn test_composites_referencing_a_detection_need_security_read() {
            use crate::request::alerts::get_composite_references;

            let org = format!("gate_{}", config::ider::ksuid());
            let (id, root) = stored_siem_detection(&org).await;

            tests::grant(&root, &[]);
            let refused =
                get_composite_references(Path((org.clone(), id.clone())), caller(&root)).await;
            assert_eq!(refused.status(), StatusCode::FORBIDDEN);
            tests::grant(&root, &["GET"]);
            let allowed = get_composite_references(Path((org.clone(), id)), caller(&root)).await;
            assert_eq!(allowed.status(), StatusCode::OK);
        }

        fn logs(org: &str, name: &str) -> openobserve_core::authz::TypedStream {
            openobserve_core::authz::TypedStream {
                org_id: org.to_string(),
                stream_type: config::meta::stream::StreamType::Logs,
                name: name.to_string(),
            }
        }

        #[tokio::test]
        async fn test_a_builtin_detection_is_read_like_any_other_but_never_edited() {
            use crate::request::security::{
                content::{get_detection_content, update_detection_content},
                detections::update_detection,
                sigma::{EvidenceParams, get_detection_evidence},
            };

            let checker = openobserve_core::authz::fake_checker();
            let org = format!("gate_{}", config::ider::ksuid());
            let builtin = [("siem_builtin", "vulnerabilities")];
            let (id, root) = stored_siem_detection_with(&org, &builtin).await;
            tests::grant(&root, &["GET", "POST"]);
            let path = || Path((org.clone(), id.clone()));
            let key = db::alerts::alert::cache_alert_key(&org, &id);
            if let Some((_, alert)) = common::infra::config::ALERTS.write().await.get_mut(&key) {
                let sql = "SELECT a FROM \"web\" UNION ALL SELECT a FROM \"edr\"";
                std::sync::Arc::make_mut(alert).query_condition.sql = Some(sql.to_string());
            }

            for (readable, status) in [("web", StatusCode::FORBIDDEN), ("edr", StatusCode::OK)] {
                checker.grant_read(&root, &logs(&org, readable));
                let params: EvidenceParams = serde_json::from_value(
                    serde_json::json!({"firing_time": 1, "start_time": 1, "end_time": 2}),
                )
                .unwrap();
                let evidence = get_detection_evidence(path(), Query(params), caller(&root)).await;
                assert_eq!(evidence.status(), status, "{readable}");
            }
            let content = get_detection_content(path(), caller(&root)).await;
            assert_eq!(content.status(), StatusCode::OK);

            let edit = serde_json::from_value(serde_json::json!({
                "rule_yaml": "title: t", "stream": "web", "period": 1, "frequency": 1, "silence": 0
            }));
            let edited = update_detection(path(), caller(&root), Ok(Json(edit.unwrap()))).await;
            let updated = update_detection_content(path(), caller(&root)).await;
            let ksuid: Ksuid = id.parse().unwrap();
            let conn = infra::db::get_orm_client_ro().await;
            let (_, mut sql) = db::alerts::alert::get_by_id(conn, &org, ksuid)
                .await
                .unwrap()
                .unwrap();
            assert!(refuse_builtin_copy(&sql).is_err());
            let plain: Ksuid = stored_alert(&org, "plain", &[]).await.parse().unwrap();
            let forged = guard_detection_definition(&org, &root, plain, &sql).await;
            assert_eq!(forged.unwrap_err().status(), StatusCode::CONFLICT);
            sql.query_condition.sql = Some("SELECT * FROM \"web\"".to_string());
            let sql = guard_detection_definition(&org, &root, ksuid, &sql).await;
            for refused in [edited, updated, sql.unwrap_err()] {
                assert_eq!(refused.status(), StatusCode::CONFLICT);
                assert_eq!(refusal_message(refused).await, BUILTIN_REFUSED);
            }
        }

        #[tokio::test]
        async fn test_detection_evidence_needs_the_alert_and_its_stream() {
            use crate::request::security::sigma::{EvidenceParams, get_detection_evidence};

            const RULE: &str = "title: t\nlogsource:\n  product: test\ndetection:\n  sel:\n    user: bob\n  condition: sel\n";
            let checker = openobserve_core::authz::fake_checker();
            let org = format!("gate_{}", config::ider::ksuid());
            let (id, root) = stored_siem_detection_with(&org, &[("sigma_yaml", RULE)]).await;
            let evidence = |user: String| {
                let path = Path((org.clone(), id.clone()));
                async move {
                    let params: EvidenceParams = serde_json::from_value(
                        serde_json::json!({"firing_time": 1, "start_time": 1, "end_time": 2}),
                    )
                    .unwrap();
                    get_detection_evidence(path, Query(params), caller(&user)).await
                }
            };
            tests::grant(&root, &["GET"]);
            assert_eq!(
                evidence(root.clone()).await.status(),
                StatusCode::FORBIDDEN,
                "no read on the detection's stream"
            );
            checker.grant_read(&root, &logs(&org, "web"));
            assert_eq!(evidence(root.clone()).await.status(), StatusCode::OK);

            let Headers(outsider) = stranger();
            tests::grant(&outsider.user_id, &["GET"]);
            checker.grant_read(&outsider.user_id, &logs(&org, "web"));
            assert_eq!(
                evidence(outsider.user_id).await.status(),
                StatusCode::FORBIDDEN,
                "no read on the detection in its folder"
            );
        }

        #[tokio::test]
        async fn test_a_case_from_an_event_needs_read_on_its_stream() {
            use crate::request::security::cases::{PromoteRequest, promote_to_case};

            tests::meta_store().await;
            let checker = openobserve_core::authz::fake_checker();
            let org = format!("gate_{}", config::ider::ksuid());
            let Headers(triager) = stranger();
            tests::grant(&triager.user_id, &["GET", "PUT"]);
            let promote = || async {
                let req: PromoteRequest = serde_json::from_value(serde_json::json!({
                    "event": {"stream": "okta", "timestamp": 1, "fields": {"actor": "bob@acme.io"}}
                }))
                .unwrap();
                promote_to_case(Path(org.clone()), caller(&triager.user_id), Json(req)).await
            };
            assert_eq!(promote().await.status(), StatusCode::FORBIDDEN);
            checker.grant_read(&triager.user_id, &logs(&org, "okta"));
            assert_eq!(promote().await.status(), StatusCode::OK);
        }

        #[tokio::test]
        async fn test_investigation_needs_read_on_every_planned_stream() {
            use crate::request::security::investigate::{EntitiesRequest, list_entities};

            let checker = openobserve_core::authz::fake_checker();
            let org = format!("gate_{}", config::ider::ksuid());
            let Headers(analyst) = stranger();
            tests::grant(&analyst.user_id, &["GET"]);
            checker.grant_read(&analyst.user_id, &logs(&org, "okta"));
            let now = chrono::Utc::now().timestamp_micros();
            let entities = |streams: &[&str]| {
                let req: EntitiesRequest = serde_json::from_value(serde_json::json!({
                    "startTime": now - 3_600_000_000_i64,
                    "endTime": now,
                    "plans": streams.iter().map(|s| serde_json::json!({"stream": s})).collect::<Vec<_>>(),
                }))
                .unwrap();
                list_entities(Path(org.clone()), caller(&analyst.user_id), Json(req))
            };
            assert_eq!(
                entities(&["okta", "edr"]).await.status(),
                StatusCode::FORBIDDEN
            );
            assert_eq!(entities(&["okta"]).await.status(), StatusCode::OK);
        }

        #[tokio::test]
        async fn test_stream_reads_follow_the_callers_grants() {
            let checker = openobserve_core::authz::fake_checker();
            let org = format!("gate_{}", config::ider::ksuid());
            let Headers(user) = stranger();
            checker.grant_read(&user.user_id, &logs(&org, "okta"));
            assert!(
                guard_stream_reads(&org, &user.user_id, ["okta"])
                    .await
                    .is_ok()
            );
            let refused = guard_stream_reads(&org, &user.user_id, ["okta", "edr"])
                .await
                .unwrap_err();
            assert_eq!(refused.status(), StatusCode::FORBIDDEN);
            checker.grant_admin(&org, &user.user_id);
            assert!(
                guard_stream_reads(&org, &user.user_id, ["edr"])
                    .await
                    .is_ok()
            );
        }

        #[tokio::test]
        async fn test_unreadable_streams_names_only_the_refused_ones() {
            let checker = openobserve_core::authz::fake_checker();
            let org = format!("gate_{}", config::ider::ksuid());
            let Headers(user) = stranger();
            assert_eq!(
                unreadable_streams(&org, &user.user_id, ["okta", "edr"]).await,
                Ok(HashSet::from(["okta".to_string(), "edr".to_string()])),
                "a Security grant alone reads no stream"
            );
            checker.grant_read(&user.user_id, &logs(&org, "okta"));
            assert_eq!(
                unreadable_streams(&org, &user.user_id, ["okta", "edr"]).await,
                Ok(HashSet::from(["edr".to_string()]))
            );
            checker.grant_admin(&org, &user.user_id);
            assert!(
                unreadable_streams(&org, &user.user_id, ["okta", "edr"])
                    .await
                    .unwrap()
                    .is_empty()
            );
        }

        #[tokio::test]
        async fn test_unreadable_streams_answers_an_outage_as_an_error_not_a_hidden_stream() {
            use openobserve_core::authz::unavailable::UnavailableReason;

            let checker = openobserve_core::authz::fake_checker();
            let org = format!("gate_{}", config::ider::ksuid());
            let Headers(user) = stranger();
            checker.fail_every_call(&user.user_id, UnavailableReason::Timeout);
            assert_eq!(
                unreadable_streams(&org, &user.user_id, ["okta", "edr"]).await,
                Err(UnavailableReason::Timeout.into())
            );
            assert!(checker.calls(&user.user_id).streams > 0);
        }

        // o2-enterprise#3642: a logs read-all grant costs one org-wide question, no Check.
        #[tokio::test]
        async fn test_unreadable_streams_asks_once_with_an_org_wide_grant() {
            use config::meta::stream::StreamType;

            let checker = openobserve_core::authz::fake_checker();
            let org = format!("gate_{}", config::ider::ksuid());
            let Headers(user) = stranger();
            checker.grant_read_all(&user.user_id, &org, StreamType::Logs);
            let names: Vec<String> = (0..50).map(|i| format!("s{i}")).collect();
            assert!(
                unreadable_streams(&org, &user.user_id, names.iter().map(String::as_str))
                    .await
                    .unwrap()
                    .is_empty()
            );
            let calls = checker.calls(&user.user_id);
            assert_eq!(calls.streams, 0, "no per-stream Check");
            assert_eq!(calls.org_wide, vec![vec![StreamType::Logs]]);
        }

        // A converted detection's old incident holds only ops firings, so only the marker decides.
        #[tokio::test]
        async fn test_an_unmarked_incident_is_no_case() {
            let org = format!("gate_{}", config::ider::ksuid());
            let id = plant_siem_detection(&org).await;
            let incident = unmarked_case(&org, &id).await;
            assert!(!incident_touches_siem(&org, &incident).await);
            let marked = infra::table::alert_incidents::security_case_of(&org, &incident).await;
            assert_eq!(marked.unwrap(), Some(false), "a read never marks");
            assert!(!incident_touches_siem(&org, "missing").await);
        }

        /// A composite stored in the org, SIEM-marked when `siem`, and a root user of the org.
        async fn stored_composite(org: &str, siem: bool) -> (String, String) {
            stored_composite_over(org, siem, &[]).await
        }

        /// [`stored_composite`] over these child alerts, tagged `tag_siem_composite` when marked
        /// and `tag_composite` otherwise.
        async fn stored_composite_over(
            org: &str,
            siem: bool,
            children: &[&str],
        ) -> (String, String) {
            use infra::table::{
                alert_composites, entity::alert_composite_children::ActiveModel as Child,
            };
            use sea_orm::ActiveValue::Set;

            tests::meta_store().await;
            let definition = composite_model(org, siem, children);
            let id = definition.id.clone();
            let children = children
                .iter()
                .enumerate()
                .map(|(order, child)| Child {
                    composite_id: Set(id.clone()),
                    child_alert_id: Set(child.to_string()),
                    child_kind: Set(alert_composites::ChildKind::Alert as i16),
                    display_order: Set(order as i32),
                })
                .collect();
            let conn = infra::db::get_orm_client_rw().await;
            alert_composites::create_with_children(conn, definition.into(), children)
                .await
                .unwrap();
            (id, root_user(org))
        }

        /// An unsaved composite of the org over these child alerts.
        fn composite_model(
            org: &str,
            siem: bool,
            children: &[&str],
        ) -> infra::table::entity::alert_composites::Model {
            let id = Ksuid::new(None, None).to_string();
            let operands: Vec<String> = children
                .iter()
                .map(|child| format!("{{{child}}}"))
                .collect();
            infra::table::entity::alert_composites::Model {
                id: id.clone(),
                org: org.to_string(),
                folder_id: "default".to_string(),
                name: format!("pair_{id}"),
                expression: if operands.is_empty() {
                    "a".to_string()
                } else {
                    operands.join(" && ")
                },
                destinations: serde_json::json!([]),
                context_attributes: siem.then(|| serde_json::json!({ (SIEM_ATTRIBUTE): "true" })),
                tags: Some(serde_json::json!([if siem {
                    "tag_siem_composite"
                } else {
                    "tag_composite"
                }])),
                enabled: true,
                ..Default::default()
            }
        }

        async fn json_body(response: Response) -> serde_json::Value {
            let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
            serde_json::from_slice(&body).unwrap()
        }

        fn composite_body<T: serde::de::DeserializeOwned>(siem: bool) -> Json<T> {
            let mut body = serde_json::json!({
                "alert_type": "composite",
                "name": "pair",
                "composite_condition": {"expression": "a"},
            });
            if siem {
                body["context_attributes"] = serde_json::json!({ (SIEM_ATTRIBUTE): "true" });
            }
            Json(serde_json::from_value(body).unwrap())
        }

        #[tokio::test]
        async fn test_an_id_guard_counts_a_siem_composite_as_a_detection() {
            let org = format!("gate_{}", config::ider::ksuid());
            let (siem, root) = stored_composite(&org, true).await;
            let (plain, _) = stored_composite(&org, false).await;

            tests::grant(&root, &[]);
            let refused = guard_siem_ids(&org, &root, "DELETE", [plain.as_str(), &siem])
                .await
                .unwrap_err();
            assert_eq!(refusal_message(refused).await, SIEM_REFUSAL);
            assert!(
                guard_siem_ids(&org, &root, "DELETE", [plain.as_str()])
                    .await
                    .is_ok()
            );
            let other_org = format!("gate_{}", config::ider::ksuid());
            assert!(
                guard_siem_ids(&other_org, &root, "DELETE", [siem.as_str()])
                    .await
                    .is_ok(),
                "another org's composite is no detection here"
            );
            tests::grant(&root, &["DELETE"]);
            assert!(
                guard_siem_ids(&org, &root, "DELETE", [siem.as_str()])
                    .await
                    .is_ok()
            );
        }

        #[tokio::test]
        async fn test_writes_naming_a_siem_composite_need_the_security_grant() {
            use crate::request::alerts::trigger_alert;

            let org = format!("gate_{}", config::ider::ksuid());
            let (id, root) = stored_composite(&org, true).await;
            let path = || Path((org.clone(), id.clone()));
            let disable = Query(EnableAlertQuery {
                value: false,
                folder: None,
            });

            tests::grant(&root, &[]);
            let refused = [
                enable_alert(path(), disable, caller(&root)).await,
                trigger_alert(path(), caller(&root)).await,
                delete_alert(path(), caller(&root)).await,
            ];
            for resp in refused {
                assert_eq!(refusal_message(resp).await, SIEM_REFUSAL);
            }
        }

        #[tokio::test]
        async fn test_creating_a_siem_composite_needs_the_security_grant() {
            use axum::extract::OriginalUri;

            use crate::request::alerts::create_alert;

            tests::meta_store().await;
            let org = format!("gate_{}", config::ider::ksuid());
            let root = root_user(&org);
            let create = |siem: bool| {
                let uri = OriginalUri("/api/org/v2/alerts".parse().unwrap());
                create_alert(Path(org.clone()), uri, caller(&root), composite_body(siem))
            };

            tests::grant(&root, &[]);
            assert_eq!(refusal_message(create(true).await).await, SIEM_REFUSAL);
            assert_ne!(refusal_message(create(false).await).await, SIEM_REFUSAL);
            tests::grant(&root, &["POST"]);
            assert_ne!(refusal_message(create(true).await).await, SIEM_REFUSAL);
        }

        #[tokio::test]
        async fn test_updating_a_composite_into_or_out_of_siem_needs_the_security_grant() {
            use crate::request::alerts::update_alert;

            let org = format!("gate_{}", config::ider::ksuid());
            let (siem, root) = stored_composite(&org, true).await;
            let (plain, _) = stored_composite(&org, false).await;
            let update = |id: &str, marked: bool| {
                let path = Path((org.clone(), id.to_string()));
                update_alert(
                    path,
                    caller(&root),
                    axum::http::HeaderMap::new(),
                    composite_body(marked),
                )
            };

            tests::grant(&root, &[]);
            let unmarking = update(&siem, false).await;
            assert_eq!(refusal_message(unmarking).await, SIEM_REFUSAL);
            let marking = update(&plain, true).await;
            assert_eq!(refusal_message(marking).await, SIEM_REFUSAL);
            let neither = update(&plain, false).await;
            assert_ne!(refusal_message(neither).await, SIEM_REFUSAL);
        }

        #[tokio::test]
        async fn test_reading_a_siem_composite_needs_security_read() {
            use crate::request::alerts::{
                get_alert, get_composite_references, get_composite_timeline,
            };

            let org = format!("gate_{}", config::ider::ksuid());
            let (id, root) = stored_composite(&org, true).await;
            let path = || Path((org.clone(), id.clone()));
            let window = || Query(Default::default());

            tests::grant(&root, &[]);
            let refused = [
                get_alert(path(), caller(&root)).await,
                get_composite_references(path(), caller(&root)).await,
                get_composite_timeline(path(), window(), caller(&root)).await,
            ];
            for resp in refused {
                assert_eq!(refusal_message(resp).await, SIEM_REFUSAL);
            }
            tests::grant(&root, &["GET"]);
            let allowed = get_composite_references(path(), caller(&root)).await;
            assert_eq!(allowed.status(), StatusCode::OK);
        }

        #[tokio::test]
        async fn test_cloning_a_siem_composite_needs_the_security_grant() {
            use crate::{
                models::alerts::requests::CloneAlertRequestBody, request::alerts::clone_alert,
            };

            let org = format!("gate_{}", config::ider::ksuid());
            let (id, root) = stored_composite(&org, true).await;
            let body = Json(CloneAlertRequestBody {
                name: None,
                folder_id: None,
            });

            tests::grant(&root, &[]);
            let refused = clone_alert(Path((org.clone(), id)), caller(&root), body).await;
            assert_eq!(refusal_message(refused).await, SIEM_REFUSAL);
        }

        #[tokio::test]
        async fn test_the_alert_list_hides_siem_composites_without_security_read() {
            use axum_extra::extract::Query as ExtraQuery;

            use crate::request::alerts::list_alerts;

            let org = format!("gate_{}", config::ider::ksuid());
            let (siem, root) = stored_composite(&org, true).await;
            let (plain, _) = stored_composite(&org, false).await;
            let listed = || async {
                let query = serde_json::json!({"alert_type": "composite"});
                let query = ExtraQuery(serde_json::from_value(query).unwrap());
                let resp = list_alerts(Path(org.clone()), query, caller(&root)).await;
                assert_eq!(resp.status(), StatusCode::OK);
                let body = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
                let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
                let mut ids: Vec<String> = body["list"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|item| item["alert_id"].as_str().unwrap().to_string())
                    .collect();
                ids.sort();
                ids
            };

            tests::grant(&root, &[]);
            assert_eq!(listed().await, vec![plain.clone()]);
            tests::grant(&root, &["GET"]);
            let mut both = vec![plain, siem];
            both.sort();
            assert_eq!(listed().await, both);
        }

        #[tokio::test]
        async fn test_a_siem_composite_is_a_hidden_parent_without_security_read() {
            use axum_extra::extract::Query as ExtraQuery;

            use crate::request::alerts::{get_composite_references, list_alerts};

            let org = format!("gate_{}", config::ider::ksuid());
            let child = stored_alert(&org, "cpu_high", &[]).await;
            let (parent, root) = stored_composite_over(&org, true, &[&child]).await;
            let path = || Path((org.clone(), child.clone()));
            let shown = |body: &serde_json::Value| {
                let named: Vec<String> = body["references"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|parent| parent["alert_id"].as_str().unwrap().to_string())
                    .collect();
                (named, body["hidden_reference_count"].as_u64().unwrap())
            };
            let listed_count = || async {
                let query = serde_json::json!({"alert_type": "scheduled"});
                let query = ExtraQuery(serde_json::from_value(query).unwrap());
                let body = json_body(list_alerts(Path(org.clone()), query, caller(&root)).await);
                body.await["list"][0]["referenced_by_composite_count"].clone()
            };

            tests::grant(&root, &[]);
            let references = get_composite_references(path(), caller(&root)).await;
            assert_eq!(shown(&json_body(references).await), (vec![], 1));
            let conflict = delete_alert(path(), caller(&root)).await;
            assert_eq!(conflict.status(), StatusCode::CONFLICT);
            assert_eq!(shown(&json_body(conflict).await), (vec![], 1));
            assert_eq!(listed_count().await, 0);

            tests::grant(&root, &["GET"]);
            let references = get_composite_references(path(), caller(&root)).await;
            assert_eq!(shown(&json_body(references).await), (vec![parent], 0));
            assert_eq!(listed_count().await, 1);
        }

        #[tokio::test]
        async fn test_a_detection_child_is_hidden_in_a_composite_without_security_read() {
            use axum_extra::extract::Query as ExtraQuery;

            use crate::request::alerts::{get_alert, list_alerts};

            let org = format!("gate_{}", config::ider::ksuid());
            let (detection, root) = stored_siem_detection(&org).await;
            let (composite, _) = stored_composite_over(&org, false, &[&detection]).await;
            let child = || async {
                let path = Path((org.clone(), composite.clone()));
                let detail = json_body(get_alert(path, caller(&root)).await).await;
                detail["children"][0].clone()
            };
            let summary = || async {
                let query = serde_json::json!({"alert_type": "composite"});
                let query = ExtraQuery(serde_json::from_value(query).unwrap());
                let body = json_body(list_alerts(Path(org.clone()), query, caller(&root)).await);
                body.await["list"][0]["expression_summary"].clone()
            };

            tests::grant(&root, &[]);
            let hidden = child().await;
            assert_eq!(hidden["accessible"], false);
            assert!(hidden["alert_id"].is_null(), "{hidden}");
            assert!(summary().await.is_null());

            tests::grant(&root, &["GET"]);
            let shown = child().await;
            assert_eq!(shown["alert_id"], detection);
            assert_eq!(shown["name"], "brute_force");
            assert_eq!(summary().await, "brute_force");
        }

        #[tokio::test]
        async fn test_a_detection_is_refused_as_a_composite_child_without_security_read() {
            use axum::extract::OriginalUri;

            use crate::request::alerts::{create_alert, update_alert, validate_composite_alert};

            let org = format!("gate_{}", config::ider::ksuid());
            let (detection, root) = stored_siem_detection(&org).await;
            let (existing, _) = stored_composite(&org, false).await;
            let body = || {
                serde_json::json!({
                    "alert_type": "composite",
                    "name": "over_a_detection",
                    "composite_condition": {"expression": format!("{{{detection}}}")},
                })
            };
            let refused_child = |response: Response| async {
                let body = json_body(response).await;
                (body["code"] == "child_not_accessible")
                    .then(|| body["children"][0]["alert_id"].clone())
            };
            let create = || {
                let uri = OriginalUri("/api/org/v2/alerts".parse().unwrap());
                let body = Json(serde_json::from_value(body()).unwrap());
                create_alert(Path(org.clone()), uri, caller(&root), body)
            };
            let update = || {
                let body = Json(serde_json::from_value(body()).unwrap());
                let path = Path((org.clone(), existing.clone()));
                update_alert(path, caller(&root), axum::http::HeaderMap::new(), body)
            };
            let validate = || {
                let body = Json(serde_json::from_value(body()).unwrap());
                validate_composite_alert(Path(org.clone()), caller(&root), body)
            };

            tests::grant(&root, &[]);
            let named = Some(serde_json::json!(detection));
            assert_eq!(refused_child(create().await).await, named);
            assert_eq!(refused_child(update().await).await, named);
            assert_eq!(refused_child(validate().await).await, named);

            tests::grant(&root, &["GET"]);
            assert_eq!(refused_child(create().await).await, None);
            assert_eq!(refused_child(validate().await).await, None);
        }

        #[tokio::test]
        async fn test_the_tags_facet_skips_detections_without_security_read() {
            use crate::request::alerts::list_alert_tags;

            let org = format!("gate_{}", config::ider::ksuid());
            let (_, root) = stored_siem_detection(&org).await;
            stored_alert(&org, "cpu_high", &[]).await;
            stored_composite(&org, true).await;
            stored_composite(&org, false).await;
            let tags = || async {
                let query = Query(serde_json::from_value(serde_json::json!({})).unwrap());
                let body =
                    json_body(list_alert_tags(Path(org.clone()), query, caller(&root)).await);
                let mut tags: Vec<String> = body
                    .await
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|count| count["tag"].as_str().unwrap().to_string())
                    .collect();
                tags.sort();
                tags
            };

            tests::grant(&root, &[]);
            assert_eq!(tags().await, ["tag_composite", "tag_cpu_high"]);
            tests::grant(&root, &["GET"]);
            assert_eq!(
                tags().await,
                [
                    "tag_brute_force",
                    "tag_composite",
                    "tag_cpu_high",
                    "tag_siem_composite"
                ]
            );
        }

        // Another node's write reaches this node's composite cache late, so the store decides.
        #[tokio::test]
        async fn test_a_marked_composite_missing_from_the_cache_is_still_hidden() {
            use sea_orm::ActiveModelTrait;

            tests::meta_store().await;
            let org = format!("gate_{}", config::ider::ksuid());
            let definition = composite_model(&org, true, &[]);
            let id = definition.id.clone();
            let active: infra::table::entity::alert_composites::ActiveModel = definition.into();
            active
                .insert(infra::db::get_orm_client_rw().await)
                .await
                .unwrap();
            let user = root_user(&org);

            tests::grant(&user, &[]);
            let hidden = hidden_siem_among(&org, &user, &[id.as_str(), "no_such_alert"])
                .await
                .unwrap();
            assert_eq!(hidden, HashSet::from([id.clone()]));
            tests::grant(&user, &["GET"]);
            assert!(
                hidden_siem_among(&org, &user, &[id.as_str()])
                    .await
                    .unwrap()
                    .is_empty()
            );
        }
    }
}

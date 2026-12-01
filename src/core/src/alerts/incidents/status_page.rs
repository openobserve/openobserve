// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

#[cfg(feature = "enterprise")]
use common::meta::incidents_v2::incidents_v2_enabled;
use config::meta::{
    alerts::incidents::{ActivityOrigin, ActivitySnapshot},
    status_pages::{Impact, NoticeAdminView, NoticeUpdateRequest},
    system_settings::{StatusPageMode, StatusPageSettings},
};
#[cfg(feature = "enterprise")]
use config::{
    ider,
    meta::{
        alerts::incidents::{ActorKind, IncidentSeverity, affected_services},
        feature::Feature,
        status_pages::{CreateNoticeRequest, FalseAlarm, NoticeKind},
        system_settings::STATUS_PAGE_SETTING_KEYS,
    },
    utils::time::now_micros,
};
use infra::table::entity::{
    incident_activity::Model as Activity, incident_status_posts::Model as Post,
};
#[cfg(feature = "enterprise")]
use infra::{
    db::get_orm_client_rw,
    table::{
        alert_incidents,
        entity::alert_incidents::Model as Incident,
        incident_activity,
        incident_status_posts::{self, ActivityPosition},
        status_pages as table, system_settings,
    },
};
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::status_pages::notices;
use serde::{Deserialize, Serialize};
#[cfg(any(feature = "enterprise", test))]
use sha2::{Digest, Sha256};
#[cfg(any(feature = "enterprise", test))]
use svix_ksuid::{Ksuid, KsuidLike};
use utoipa::ToSchema;

#[cfg(all(feature = "enterprise", test))]
tokio::task_local! {
    static NOTICE_ENTITLEMENT: ();
}

#[cfg(feature = "enterprise")]
const MAX_UPDATE_CHARS: usize = 4000;

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct PublishRequest {
    pub page_id: Option<String>,
    pub component_ids: Vec<String>,
    pub impact: Impact,
    pub title: String,
    pub body: String,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ResolveRequest {
    pub reason: String,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct RelinkRequest {
    pub confirm: bool,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct PreviewComponent {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct Preview {
    pub page_id: String,
    pub components: Vec<PreviewComponent>,
    pub impact: Impact,
    pub title: String,
    pub body: String,
}

#[cfg(feature = "enterprise")]
impl Preview {
    pub(super) fn into_request(self) -> PublishRequest {
        PublishRequest {
            page_id: Some(self.page_id),
            component_ids: self
                .components
                .into_iter()
                .map(|component| component.id)
                .collect(),
            impact: self.impact,
            title: self.title,
            body: self.body,
        }
    }
}

#[derive(Debug, Serialize, ToSchema)]
pub struct IncidentStatusPost {
    pub id: String,
    pub page_id: String,
    pub page_name: Option<String>,
    pub notice_id: String,
    pub mode: String,
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolve_rule: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub override_reason: Option<String>,
    pub created_by: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct StatusPageState {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub post: Option<IncidentStatusPost>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<NoticeAdminView>,
    pub page_removed: bool,
    pub configured: bool,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct Published {
    pub post: IncidentStatusPost,
    pub notice: NoticeAdminView,
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("Incidents v2 is off on this deployment")]
    Disabled,
    #[error("{0}")]
    NotFound(&'static str),
    #[error("{0}")]
    Forbidden(&'static str),
    #[error("{0}")]
    Invalid(&'static str),
    #[error("{0}")]
    Conflict(&'static str),
    #[error(transparent)]
    Internal(#[from] anyhow::Error),
}

impl From<sea_orm::DbErr> for Error {
    fn from(error: sea_orm::DbErr) -> Self {
        Self::Internal(error.into())
    }
}

impl From<infra::errors::Error> for Error {
    fn from(error: infra::errors::Error) -> Self {
        Self::Internal(error.into())
    }
}

#[cfg(not(feature = "enterprise"))]
pub fn licensed_only<T>() -> Result<T, anyhow::Error> {
    crate::status_pages::enterprise_required()
}

#[cfg(not(feature = "enterprise"))]
pub async fn preview(
    _org: &str,
    _id: &str,
    _page: &str,
    _settings: &StatusPageSettings,
) -> Result<Preview, Error> {
    licensed_only().map_err(Error::from)
}

#[cfg(not(feature = "enterprise"))]
pub async fn publish(
    _org: &str,
    _id: &str,
    _actor: &str,
    _request: PublishRequest,
    _mode: StatusPageMode,
) -> Result<Published, Error> {
    licensed_only().map_err(Error::from)
}

#[cfg(not(feature = "enterprise"))]
pub async fn add_update(
    _post: &Post,
    _actor: &str,
    _request: NoticeUpdateRequest,
) -> Result<StatusPageState, Error> {
    licensed_only().map_err(Error::from)
}

#[cfg(not(feature = "enterprise"))]
pub async fn resolve_override(
    _post: &Post,
    _actor: &str,
    _reason: &str,
) -> Result<StatusPageState, Error> {
    licensed_only().map_err(Error::from)
}

#[cfg(not(feature = "enterprise"))]
pub async fn relink(_post: &Post, _actor: &str, _confirm: bool) -> Result<StatusPageState, Error> {
    licensed_only().map_err(Error::from)
}

#[cfg(not(feature = "enterprise"))]
pub async fn get_state(
    _org: &str,
    _id: &str,
    _post: Option<Post>,
) -> Result<StatusPageState, Error> {
    licensed_only().map_err(Error::from)
}

#[cfg(not(feature = "enterprise"))]
pub(super) async fn publish_for_workflow(
    _trigger: &Activity,
    _snapshot: &ActivitySnapshot,
    _idempotency_key: &str,
    _origin: &ActivityOrigin,
) -> Result<Option<String>, Error> {
    Ok(None)
}

#[cfg(feature = "enterprise")]
pub async fn load_settings(org: &str) -> Result<StatusPageSettings, Error> {
    require_v2()?;
    let values = system_settings::incident_values_with(
        get_orm_client_rw().await,
        org,
        &STATUS_PAGE_SETTING_KEYS,
    )
    .await?;
    StatusPageSettings::parse(&values).map_err(|error| Error::Internal(anyhow::anyhow!(error)))
}

#[cfg(feature = "enterprise")]
pub async fn current_post(org: &str, id: &str) -> Result<Option<Post>, Error> {
    require_v2()?;
    Ok(
        incident_status_posts::list(get_orm_client_rw().await, org, id)
            .await?
            .into_iter()
            .next(),
    )
}

#[cfg(feature = "enterprise")]
pub async fn preview(
    org: &str,
    id: &str,
    page: &str,
    settings: &StatusPageSettings,
) -> Result<Preview, Error> {
    let incident = checked_incident(org, id).await?;
    let topology = incident
        .topology_context
        .and_then(|value| serde_json::from_value(value).ok());
    let services = affected_services(&incident.group_values, topology.as_ref());
    let severity = incident.severity.parse().map_err(anyhow::Error::msg)?;
    preview_for(org, page, settings, &services, severity).await
}

#[cfg(feature = "enterprise")]
pub async fn publish(
    org: &str,
    id: &str,
    actor: &str,
    request: PublishRequest,
    mode: StatusPageMode,
) -> Result<Published, Error> {
    require_person(actor)?;
    let incident = checked_incident(org, id).await?;
    ensure_writable(&incident)?;
    let now = now_micros();
    let page = request
        .page_id
        .as_deref()
        .ok_or(Error::Invalid("Select a status page"))?;
    let mut post = new_post(org, id, page, actor, mode, now);
    let (name, notice) = create(&post, request, None, None).await?;
    let notice = notice.ok_or(Error::Conflict(
        "This incident already has a post on that page",
    ))?;
    post.updated_at = notice.updated_at;
    Ok(Published {
        post: post_view(post, Some(name)),
        notice,
    })
}

#[cfg(feature = "enterprise")]
pub(super) async fn publish_for_workflow(
    trigger: &Activity,
    snapshot: &ActivitySnapshot,
    idempotency_key: &str,
    origin: &ActivityOrigin,
) -> Result<Option<String>, Error> {
    if snapshot.security_case || !notice_entitled() {
        return Ok(None);
    }
    let org = &trigger.org_id;
    let id = &trigger.incident_id;
    ensure_writable(&checked_incident(org, id).await?)?;
    let notice_id = workflow_notice_id(idempotency_key, trigger.occurred_at);
    let db = get_orm_client_rw().await;
    if incident_status_posts::get_by_notice(db, org, &notice_id)
        .await?
        .is_some()
    {
        return Ok(Some(notice_id));
    }
    let settings = load_settings(org).await?;
    let severity: IncidentSeverity = snapshot.severity.parse().map_err(anyhow::Error::msg)?;
    let Some(page) = settings.page_id.as_deref().filter(|_| {
        settings.mode == StatusPageMode::Auto && settings.auto_severities.contains(&severity)
    }) else {
        return Ok(None);
    };
    let preview = preview_for(org, page, &settings, &snapshot.services, severity).await?;
    if preview.components.is_empty() {
        return Ok(None);
    }
    let mut post = new_post(
        org,
        id,
        page,
        "system",
        StatusPageMode::Auto,
        trigger.occurred_at,
    );
    post.notice_id.clone_from(&notice_id);
    let activity = ActivityPosition {
        id: &trigger.id,
        n: trigger.n,
    };
    let (_, notice) = incident_activity::with_origin(
        org,
        id,
        origin,
        create(&post, preview.into_request(), Some(activity), None),
    )
    .await?;
    let published = notice.is_some()
        || incident_status_posts::get_by_notice(db, org, &notice_id)
            .await?
            .is_some();
    Ok(published.then_some(notice_id))
}

#[cfg(feature = "enterprise")]
pub async fn add_update(
    post: &Post,
    actor: &str,
    request: NoticeUpdateRequest,
) -> Result<StatusPageState, Error> {
    require_person(actor)?;
    validate_text(&request.body)?;
    validate_write(post).await?;
    if !is_open(post) {
        return Err(Error::Conflict("The status page post is no longer active"));
    }
    let result = notices::add_update_for_incident(&post.org_id, post, request, actor, now_micros())
        .await
        .map_err(seam_error)?;
    write_state(post, result).await
}

#[cfg(feature = "enterprise")]
pub async fn resolve_override(
    post: &Post,
    actor: &str,
    reason: &str,
) -> Result<StatusPageState, Error> {
    require_person(actor)?;
    validate_text(reason)?;
    validate_write(post).await?;
    if !is_open(post) {
        return Err(Error::Conflict("The status page post is no longer active"));
    }
    let now = now_micros();
    let result = resolve(post, now, now, "manual", Some(reason.trim()), actor, None).await?;
    write_state(post, result).await
}

#[cfg(feature = "enterprise")]
pub async fn relink(post: &Post, actor: &str, confirm: bool) -> Result<StatusPageState, Error> {
    require_person(actor)?;
    if !confirm {
        return Err(Error::Invalid("Relinking requires confirmation"));
    }
    validate_write(post).await?;
    if post.state != "detached" {
        return Err(Error::Conflict(
            "Only a detached status page post can be relinked",
        ));
    }
    let result = notices::relink_for_incident(&post.org_id, post, actor, now_micros())
        .await
        .map_err(seam_error)?;
    write_state(post, result).await
}

#[cfg(feature = "enterprise")]
pub async fn get_state(org: &str, id: &str, post: Option<Post>) -> Result<StatusPageState, Error> {
    checked_incident(org, id).await?;
    let configured = load_settings(org).await?.page_id.is_some();
    let Some(post) = post.filter(|post| post.org_id == org && post.incident_id == id) else {
        return Ok(StatusPageState {
            post: None,
            notice: None,
            page_removed: false,
            configured,
        });
    };
    let page =
        table::get_page_by_id_with(get_orm_client_rw().await, &post.org_id, &post.page_id).await?;
    let notice = if page.is_some() {
        load_notice(&post).await?
    } else {
        None
    };
    Ok(StatusPageState {
        post: Some(post_view(post, page.as_ref().map(|page| page.name.clone()))),
        notice,
        page_removed: page.is_none(),
        configured,
    })
}

#[cfg(feature = "enterprise")]
pub(super) async fn preview_for(
    org: &str,
    page: &str,
    settings: &StatusPageSettings,
    services: &[String],
    severity: IncidentSeverity,
) -> Result<Preview, Error> {
    page_name(org, page).await?;
    let components = table::list_components(get_orm_client_rw().await, &[page.to_owned()])
        .await?
        .into_iter()
        .filter(|component| component.org_id == org)
        .filter(|component| {
            settings.components.iter().any(|mapping| {
                mapping.component_id == component.id && services.contains(&mapping.service)
            })
        })
        .map(|component| PreviewComponent {
            id: component.id,
            name: component.name,
        })
        .collect::<Vec<_>>();
    let names = components
        .iter()
        .map(|component| component.name.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    let affected = if names.is_empty() {
        String::new()
    } else {
        format!(" {names}")
    };
    Ok(Preview {
        page_id: page.to_owned(),
        components,
        impact: settings
            .impact_by_severity
            .get(&severity)
            .copied()
            .unwrap_or(Impact::None),
        title: "Service disruption".to_owned(),
        body: format!("Some{affected} requests are failing. We are working on it."),
    })
}

#[cfg(feature = "enterprise")]
pub(super) async fn publish_automatically(
    org: &str,
    id: &str,
    request: PublishRequest,
    activity: ActivityPosition<'_>,
    severity: IncidentSeverity,
    at: i64,
) -> Result<(), Error> {
    let incident = checked_incident(org, id).await?;
    ensure_writable(&incident)?;
    let page = request
        .page_id
        .as_deref()
        .ok_or(Error::Invalid("Select a status page"))?;
    let mut post = new_post(org, id, page, "system", StatusPageMode::Auto, at);
    post.last_activity_id = Some(activity.id.to_owned());
    let policy = format!("Published automatically ({severity} policy)");
    create(&post, request, Some(activity), Some(&policy)).await?;
    Ok(())
}

#[cfg(feature = "enterprise")]
pub(super) async fn verify(
    post: &Post,
    activity: ActivityPosition<'_>,
    at: i64,
) -> Result<(), Error> {
    validate_write(post).await?;
    let request = NoticeUpdateRequest {
        body: "A fix is in place. We are verifying recovery.".into(),
    };
    notices::update_for_incident(&post.org_id, post, request, at, activity)
        .await
        .map_err(seam_error)?;
    Ok(())
}

#[cfg(feature = "enterprise")]
pub(super) async fn resolve_measured(
    post: &Post,
    activity: ActivityPosition<'_>,
    at: i64,
    resolved_at: i64,
    rule: &str,
) -> Result<(), Error> {
    validate_write(post).await?;
    resolve(post, at, resolved_at, rule, None, "system", Some(activity)).await?;
    Ok(())
}

#[cfg(feature = "enterprise")]
pub(super) async fn reopen(
    post: &Post,
    activity: ActivityPosition<'_>,
    at: i64,
    update: Option<NoticeUpdateRequest>,
) -> Result<(), Error> {
    validate_write(post).await?;
    notices::reopen_for_incident(&post.org_id, post, at, update, activity)
        .await
        .map_err(seam_error)?;
    Ok(())
}

#[cfg(feature = "enterprise")]
pub(super) async fn mirror_stakeholder_update(
    org: &str,
    id: &str,
    actor: &str,
    text: &str,
) -> Result<(), Error> {
    let Some(post) = current_post(org, id).await?.filter(is_open) else {
        return Ok(());
    };
    if !crate::auth::check_permissions(
        org,
        org,
        actor,
        "incidents",
        "POST",
        None,
        true,
        false,
        false,
    )
    .await
        || !crate::auth::check_permissions(
            &post.page_id,
            org,
            actor,
            "status_page",
            "PUT",
            None,
            false,
            false,
            false,
        )
        .await
    {
        return Err(Error::Forbidden(
            "The sender cannot post to this status page",
        ));
    }
    add_update(
        &post,
        actor,
        NoticeUpdateRequest {
            body: text.to_owned(),
        },
    )
    .await?;
    Ok(())
}

#[cfg(any(feature = "enterprise", test))]
pub(super) fn check_incident_scope(security_case: bool) -> Result<(), Error> {
    if security_case {
        return Err(Error::Forbidden(
            "Security cases cannot post to a status page",
        ));
    }
    Ok(())
}

#[cfg(feature = "enterprise")]
pub(super) fn notice_entitled() -> bool {
    #[cfg(test)]
    if NOTICE_ENTITLEMENT.try_with(|_| ()).is_ok() {
        return true;
    }
    o2_enterprise::enterprise::license::check_features(&[Feature::Synthetics])
}

#[cfg(all(feature = "enterprise", test))]
pub(super) async fn with_notice_entitlement<T>(future: impl std::future::Future<Output = T>) -> T {
    NOTICE_ENTITLEMENT.scope((), future).await
}

#[cfg(feature = "enterprise")]
pub(super) fn is_open(post: &Post) -> bool {
    matches!(post.state.as_str(), "active" | "verifying")
}

#[cfg(feature = "enterprise")]
fn require_v2() -> Result<(), Error> {
    if !incidents_v2_enabled() {
        return Err(Error::Disabled);
    }
    if !notice_entitled() {
        return Err(Error::Forbidden(
            "A Synthetics license is required for status page notices",
        ));
    }
    Ok(())
}

#[cfg(feature = "enterprise")]
fn require_person(actor: &str) -> Result<(), Error> {
    if ActorKind::of_user(Some(actor)).0 != ActorKind::Person {
        return Err(Error::Forbidden(
            "Only a person can write incident status page text",
        ));
    }
    Ok(())
}

#[cfg(feature = "enterprise")]
async fn checked_incident(org: &str, id: &str) -> Result<Incident, Error> {
    require_v2()?;
    let incident = alert_incidents::get_rw(org, id)
        .await?
        .ok_or(Error::NotFound("Incident not found"))?;
    check_incident_scope(incident.security_case)?;
    Ok(incident)
}

#[cfg(feature = "enterprise")]
fn ensure_writable(incident: &Incident) -> Result<(), Error> {
    if incident.archived_at.is_some() || incident.merged_into_id.is_some() {
        return Err(Error::Conflict("The incident is archived or merged"));
    }
    Ok(())
}

#[cfg(feature = "enterprise")]
async fn page_name(org: &str, page: &str) -> Result<String, Error> {
    table::get_page_by_id_with(get_orm_client_rw().await, org, page)
        .await?
        .map(|page| page.name)
        .ok_or(Error::NotFound("Status page not found"))
}

#[cfg(feature = "enterprise")]
async fn validate_write(post: &Post) -> Result<(), Error> {
    let incident = checked_incident(&post.org_id, &post.incident_id).await?;
    ensure_writable(&incident)?;
    page_name(&post.org_id, &post.page_id).await?;
    validate_components(
        &post.org_id,
        &post.page_id,
        &notice_component_ids(post).await?,
    )
    .await
}

#[cfg(feature = "enterprise")]
async fn validate_components(org: &str, page: &str, ids: &[String]) -> Result<(), Error> {
    let components = table::list_components(get_orm_client_rw().await, &[page.to_owned()]).await?;
    let allowed = components
        .iter()
        .filter(|component| component.org_id == org)
        .map(|component| component.id.as_str())
        .collect::<std::collections::HashSet<_>>();
    check_component_ids(ids, &allowed)
}

#[cfg(any(feature = "enterprise", test))]
fn check_component_ids(
    ids: &[String],
    allowed: &std::collections::HashSet<&str>,
) -> Result<(), Error> {
    if ids.iter().any(|id| !allowed.contains(id.as_str())) {
        return Err(Error::Invalid(
            "A component does not belong to the selected status page",
        ));
    }
    Ok(())
}

#[cfg(feature = "enterprise")]
fn validate_text(text: &str) -> Result<(), Error> {
    if text.trim().is_empty() || text.chars().nth(MAX_UPDATE_CHARS).is_some() {
        return Err(Error::Invalid("Provide text between 1 and 4000 characters"));
    }
    Ok(())
}

#[cfg(feature = "enterprise")]
fn new_post(org: &str, id: &str, page: &str, actor: &str, mode: StatusPageMode, at: i64) -> Post {
    Post {
        id: ider::uuid(),
        org_id: org.to_owned(),
        incident_id: id.to_owned(),
        page_id: page.to_owned(),
        notice_id: ider::uuid(),
        mode: mode.as_str().to_owned(),
        state: "active".to_owned(),
        resolve_rule: None,
        override_reason: None,
        last_activity_id: None,
        created_by: actor.to_owned(),
        created_at: at,
        updated_at: at,
    }
}

#[cfg(any(feature = "enterprise", test))]
fn workflow_notice_id(key: &str, occurred_at: i64) -> String {
    let digest = Sha256::digest(key);
    Ksuid::from_seconds(Some(occurred_at.div_euclid(1_000_000)), Some(&digest[..16])).to_string()
}

#[cfg(feature = "enterprise")]
async fn create(
    post: &Post,
    request: PublishRequest,
    activity: Option<ActivityPosition<'_>>,
    policy: Option<&str>,
) -> Result<(String, Option<NoticeAdminView>), Error> {
    if request.component_ids.is_empty() {
        return Err(Error::Invalid("Select at least one status page component"));
    }
    if request.title.trim().is_empty() || request.title.chars().nth(512).is_some() {
        return Err(Error::Invalid(
            "Provide a title between 1 and 512 characters",
        ));
    }
    validate_text(&request.body)?;
    let name = page_name(&post.org_id, &post.page_id).await?;
    validate_components(&post.org_id, &post.page_id, &request.component_ids).await?;
    let req = CreateNoticeRequest {
        kind: NoticeKind::Incident as i32,
        impact: request.impact as i32,
        title: request.title,
        body: request.body,
        component_ids: request.component_ids,
        starts_at: Some(post.created_at),
    };
    let notice = notices::create_for_incident(
        &post.org_id,
        &post.page_id,
        &post.incident_id,
        &post.notice_id,
        req,
        post,
        activity,
        policy,
    )
    .await
    .map_err(seam_error)?;
    Ok((name, notice))
}

#[cfg(feature = "enterprise")]
async fn resolve(
    post: &Post,
    at: i64,
    resolved_at: i64,
    rule: &str,
    reason: Option<&str>,
    actor: &str,
    activity: Option<ActivityPosition<'_>>,
) -> Result<Option<NoticeAdminView>, Error> {
    let mut resolution = post.clone();
    resolution.state = "resolved".into();
    resolution.resolve_rule = Some(rule.to_owned());
    resolution.override_reason = reason.map(str::to_owned);
    resolution.updated_at = at;
    notices::resolve_for_incident(&post.org_id, &resolution, resolved_at, actor, activity)
        .await
        .map_err(seam_error)
}

#[cfg(feature = "enterprise")]
async fn write_state(
    post: &Post,
    result: Option<NoticeAdminView>,
) -> Result<StatusPageState, Error> {
    if result.is_none() {
        return Err(Error::Conflict(
            "The status page post changed. Reload it and try again",
        ));
    }
    let stored = incident_status_posts::get(
        get_orm_client_rw().await,
        &post.org_id,
        &post.incident_id,
        &post.page_id,
    )
    .await?;
    get_state(&post.org_id, &post.incident_id, stored).await
}

#[cfg(feature = "enterprise")]
async fn notice_component_ids(post: &Post) -> Result<Vec<String>, Error> {
    Ok(table::list_notice_components(
        get_orm_client_rw().await,
        std::slice::from_ref(&post.notice_id),
    )
    .await?
    .into_iter()
    .filter(|link| link.org_id == post.org_id)
    .map(|link| link.component_id)
    .collect())
}

#[cfg(feature = "enterprise")]
async fn load_notice(post: &Post) -> Result<Option<NoticeAdminView>, Error> {
    let Some(notice) = table::get_notice_by_id_primary(&post.org_id, &post.notice_id).await? else {
        return Ok(None);
    };
    let false_alarm = notice
        .false_alarm_by
        .zip(notice.false_alarm_at)
        .zip(notice.false_alarm_reason)
        .map(|((by, at), reason)| FalseAlarm { by, at, reason });
    Ok(Some(NoticeAdminView {
        id: notice.id,
        kind: notice.kind,
        impact: notice.impact,
        source: notice.source,
        title: notice.title,
        body: notice.body,
        state: notice.state,
        starts_at: notice.starts_at,
        resolved_at: notice.resolved_at,
        excluded_from_uptime: notice.excluded_from_uptime,
        component_ids: notice_component_ids(post).await?,
        false_alarm,
        created_at: notice.created_at,
        updated_at: notice.updated_at,
    }))
}

#[cfg(feature = "enterprise")]
fn post_view(post: Post, page_name: Option<String>) -> IncidentStatusPost {
    IncidentStatusPost {
        id: post.id,
        page_id: post.page_id,
        page_name,
        notice_id: post.notice_id,
        mode: post.mode,
        state: post.state,
        resolve_rule: post.resolve_rule,
        override_reason: post.override_reason,
        created_by: post.created_by,
        created_at: post.created_at,
        updated_at: post.updated_at,
    }
}

#[cfg(feature = "enterprise")]
fn seam_error(error: anyhow::Error) -> Error {
    let message = error.to_string();
    if message.starts_with("enterprise: ") {
        return Error::Forbidden("Incident status page notices require an enterprise license");
    }
    if message.starts_with("forbidden: ") {
        return Error::Forbidden("This incident cannot write to the status page");
    }
    if message.starts_with("validation: ") {
        return Error::Invalid("The status page request is no longer valid");
    }
    if message == "not found" {
        return Error::NotFound("Status page notice not found");
    }
    Error::Internal(error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workflow_notice_id_is_stable_and_distinct_per_action() {
        let at = 1_799_539_200_000_000;
        let first = workflow_notice_id("run:0", at);
        assert_eq!(first, workflow_notice_id("run:0", at));
        assert_ne!(first, workflow_notice_id("run:1", at));
        assert_eq!(first.len(), 27);
    }

    #[test]
    fn refuses_components_from_another_page_and_security_cases() {
        let allowed = ["api"].into_iter().collect();
        assert!(check_component_ids(&["api".into()], &allowed).is_ok());
        assert!(matches!(
            check_component_ids(&["api".into(), "other".into()], &allowed),
            Err(Error::Invalid(_))
        ));
        assert!(matches!(
            check_incident_scope(true),
            Err(Error::Forbidden(_))
        ));
        assert!(check_incident_scope(false).is_ok());
    }
}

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

//! Security case queues: the org's teams and the saved views of its case list.

use axum::{Json, extract::Path, response::Response};
use o2_enterprise::enterprise::security::{
    audit,
    queue::{self, QueueView, SecurityTeam, ViewRequest},
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{auth::UserEmail, authz::unavailable::require_permission};
use serde::{Deserialize, Serialize};

use super::{guard_siem_case, try_security_allowed};
use crate::common::meta::http::HttpResponse as MetaHttpResponse;

/// The org's Security teams.
#[derive(Debug, Default, Serialize, Deserialize)]
pub struct TeamsBody {
    #[serde(default)]
    pub teams: Vec<SecurityTeam>,
}

/// The views the caller can open: built-in, their own and shared.
#[derive(Debug, Serialize)]
pub struct ViewsResponse {
    pub views: Vec<QueueView>,
}

pub async fn list_teams(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(resp) = guard_siem_case(&org_id, &user_email.user_id, "GET", true).await {
        return resp;
    }
    match db::organization::read_org_setting(&org_id, |s| s.security_queue.teams.clone()).await {
        Ok(teams) => MetaHttpResponse::json(TeamsBody { teams }),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

/// Replaces the org's teams; a team sent without an id is new.
pub async fn update_teams(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(body): Json<TeamsBody>,
) -> Response {
    if let Err(res) = require_permission(
        try_security_allowed(&org_id, &user_email.user_id, "DELETE").await,
        "Security teams need the Security admin permission",
    ) {
        return res;
    }
    let teams = match queue::checked_teams(body.teams, config::ider::uuid) {
        Ok(teams) => teams,
        Err(msg) => return MetaHttpResponse::bad_request(msg),
    };
    for member in teams.iter().flat_map(|t| t.members.iter()) {
        if !matches!(db::user::get(Some(&org_id), member).await, Ok(Some(_))) {
            return MetaHttpResponse::bad_request(format!("{member} is not a member of this org"));
        }
    }
    audit::mark();
    let saved = teams.clone();
    match db::organization::update_org_setting(&org_id, move |data| {
        data.security_queue.teams = teams;
        true
    })
    .await
    {
        Ok(_) => MetaHttpResponse::json(TeamsBody { teams: saved }),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

pub async fn list_views(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(resp) = guard_siem_case(&org_id, &user_email.user_id, "GET", true).await {
        return resp;
    }
    let user = user_email.user_id;
    match db::organization::read_org_setting(&org_id, |s| s.security_queue.views_for(&user)).await {
        Ok(views) => MetaHttpResponse::json(ViewsResponse { views }),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

pub async fn create_view(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<ViewRequest>,
) -> Response {
    let user = user_email.user_id;
    if let Err(resp) = guard_siem_case(&org_id, &user, "PUT", true).await {
        return resp;
    }
    let teams =
        match db::organization::read_org_setting(&org_id, |s| s.security_queue.clone()).await {
            Ok(settings) => settings,
            Err(e) => return MetaHttpResponse::internal_error(e),
        };
    let req = match queue::checked_view(&req, &teams.teams) {
        Ok(req) => req,
        Err(msg) => return MetaHttpResponse::bad_request(msg),
    };
    let view = QueueView {
        id: config::ider::uuid(),
        name: req.name,
        owner: user.clone(),
        shared: req.shared,
        builtin: false,
        filters: req.filters,
        updated_at: chrono::Utc::now().timestamp_micros(),
    };
    if let Some(msg) = teams.view_cap(&user, view.shared) {
        return MetaHttpResponse::bad_request(msg);
    }
    audit::mark();
    let stored = view.clone();
    // The cap is checked again on the stored views, so two racing saves cannot both pass it.
    match db::organization::update_org_setting(&org_id, move |data| {
        if data
            .security_queue
            .view_cap(&stored.owner, stored.shared)
            .is_some()
        {
            return false;
        }
        data.security_queue.views.push(stored);
        true
    })
    .await
    {
        Ok(true) => MetaHttpResponse::json(view),
        Ok(false) => {
            MetaHttpResponse::bad_request("The view limit was reached; remove a view first")
        }
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

pub async fn update_view(
    Path((org_id, view_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<ViewRequest>,
) -> Response {
    let user = user_email.user_id;
    let settings = match editable_view(&org_id, &view_id, &user).await {
        Ok(settings) => settings,
        Err(resp) => return resp,
    };
    let req = match queue::checked_view(&req, &settings.teams) {
        Ok(req) => req,
        Err(msg) => return MetaHttpResponse::bad_request(msg),
    };
    let Some(current) = settings.views.into_iter().find(|v| v.id == view_id) else {
        return MetaHttpResponse::not_found(format!("View {view_id} not found"));
    };
    let view = QueueView {
        name: req.name,
        shared: req.shared,
        filters: req.filters,
        updated_at: chrono::Utc::now().timestamp_micros(),
        ..current
    };
    audit::mark();
    let stored = view.clone();
    match db::organization::update_org_setting(&org_id, move |data| {
        match data
            .security_queue
            .views
            .iter_mut()
            .find(|v| v.id == stored.id)
        {
            Some(slot) => {
                *slot = stored;
                true
            }
            None => false,
        }
    })
    .await
    {
        Ok(true) => MetaHttpResponse::json(view),
        Ok(false) => MetaHttpResponse::not_found(format!("View {view_id} not found")),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

pub async fn delete_view(
    Path((org_id, view_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(resp) = editable_view(&org_id, &view_id, &user_email.user_id).await {
        return resp;
    }
    audit::mark();
    let id = view_id.clone();
    match db::organization::update_org_setting(&org_id, move |data| {
        let before = data.security_queue.views.len();
        data.security_queue.views.retain(|v| v.id != id);
        data.security_queue.views.len() < before
    })
    .await
    {
        Ok(true) => MetaHttpResponse::json(serde_json::json!({ "deleted": view_id })),
        Ok(false) => MetaHttpResponse::not_found(format!("View {view_id} not found")),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

/// The org's queue settings when `user` may change view `view_id`, or the refusal.
async fn editable_view(
    org_id: &str,
    view_id: &str,
    user: &str,
) -> Result<o2_enterprise::enterprise::security::queue::QueueSettings, Response> {
    guard_siem_case(org_id, user, "PUT", true).await?;
    if view_id.starts_with("builtin:") {
        return Err(MetaHttpResponse::forbidden(
            "Built-in views cannot be changed",
        ));
    }
    let settings = db::organization::read_org_setting_primary(org_id)
        .await
        .map_err(MetaHttpResponse::internal_error)?
        .security_queue;
    let Some(view) = settings.views.iter().find(|v| v.id == view_id) else {
        return Err(MetaHttpResponse::not_found(format!(
            "View {view_id} not found"
        )));
    };
    let admin =
        view.shared && matches!(try_security_allowed(org_id, user, "DELETE").await, Ok(true));
    if !queue::may_edit_view(view, user, admin) {
        return Err(MetaHttpResponse::forbidden(
            "Only its owner, or a Security admin for a shared view, can change this view",
        ));
    }
    Ok(settings)
}

#[cfg(test)]
mod tests {
    use axum::http::StatusCode;
    use o2_enterprise::enterprise::security::queue::QueueFilters;

    use super::*;
    use crate::request::security::tests::{grant, meta_store};

    fn caller(user: &str) -> Headers<UserEmail> {
        Headers(UserEmail {
            user_id: user.to_string(),
        })
    }

    async fn json_of(resp: Response) -> serde_json::Value {
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    fn view(name: &str, shared: bool) -> ViewRequest {
        ViewRequest {
            name: name.to_string(),
            shared,
            filters: QueueFilters {
                status: vec!["open".into()],
                sla: vec!["breached".into()],
                ..Default::default()
            },
        }
    }

    #[tokio::test]
    async fn views_are_their_owners_shared_ones_an_admins_and_builtins_nobodys() {
        meta_store().await;
        let org = format!("views_{}", config::ider::ksuid());
        let (owner, other, admin, reader) = (
            "owner@views.io",
            "other@views.io",
            "admin@views.io",
            "reader@views.io",
        );
        grant(owner, &["GET", "PUT"]);
        grant(other, &["GET", "PUT"]);
        grant(admin, &["GET", "PUT", "DELETE"]);
        grant(reader, &["GET"]);
        let create = |user: &'static str, req: ViewRequest| {
            create_view(Path(org.clone()), caller(user), Json(req))
        };
        let personal = json_of(create(owner, view("Mine", false)).await).await["id"]
            .as_str()
            .unwrap()
            .to_string();
        let shared = json_of(create(owner, view("Night", true)).await).await["id"]
            .as_str()
            .unwrap()
            .to_string();
        assert_eq!(
            create(reader, view("x", false)).await.status(),
            StatusCode::FORBIDDEN
        );
        let mut bad = view("bad", false);
        bad.filters.sla = vec!["late".into()];
        assert_eq!(create(owner, bad).await.status(), StatusCode::BAD_REQUEST);

        let listed = json_of(list_views(Path(org.clone()), caller(other)).await).await;
        let ids: Vec<&str> = listed["views"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids.len(), 5, "{ids:?}");
        assert!(ids.contains(&shared.as_str()) && !ids.contains(&personal.as_str()));

        let update = |user: &'static str, id: &str| {
            update_view(
                Path((org.clone(), id.to_string())),
                caller(user),
                Json(view("Renamed", true)),
            )
        };
        assert_eq!(update(other, &shared).await.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            update(admin, &personal).await.status(),
            StatusCode::FORBIDDEN
        );
        let renamed = update(admin, &shared).await;
        assert_eq!(renamed.status(), StatusCode::OK);
        let renamed = json_of(renamed).await;
        assert_eq!(
            (renamed["name"].as_str(), renamed["owner"].as_str()),
            (Some("Renamed"), Some(owner)),
            "an admin's edit keeps the owner"
        );
        let delete = |user: &'static str, id: &str| {
            delete_view(Path((org.clone(), id.to_string())), caller(user))
        };
        assert_eq!(
            delete(owner, queue::BUILTIN_MY_OPEN).await.status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(delete(owner, &personal).await.status(), StatusCode::OK);
        assert_eq!(
            delete(owner, &personal).await.status(),
            StatusCode::NOT_FOUND
        );
    }

    #[tokio::test]
    async fn teams_are_an_admins_to_change_and_name_only_org_members() {
        meta_store().await;
        let org = format!("teams_{}", config::ider::ksuid());
        let (triager, admin, member) = ("triager@teams.io", "admin@teams.io", "lee@teams.io");
        grant(triager, &["GET", "PUT"]);
        grant(admin, &["GET", "PUT", "DELETE"]);
        super::super::triage::tests::org_member(&org, member);
        let team = |members: &[&str]| TeamsBody {
            teams: vec![SecurityTeam {
                id: String::new(),
                name: "Cloud".into(),
                members: members.iter().map(|m| m.to_string()).collect(),
            }],
        };
        let put = |user: &'static str, body: TeamsBody| {
            update_teams(Path(org.clone()), caller(user), Json(body))
        };
        assert_eq!(
            put(triager, team(&[member])).await.status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            put(admin, team(&["stranger@else.io"])).await.status(),
            StatusCode::BAD_REQUEST
        );
        let saved = json_of(put(admin, team(&[member])).await).await;
        let id = saved["teams"][0]["id"].as_str().unwrap().to_string();
        assert!(!id.is_empty(), "a new team gets an id");
        let listed = json_of(list_teams(Path(org.clone()), caller(triager)).await).await;
        assert_eq!(listed["teams"][0]["id"], id.as_str());
        assert_eq!(listed["teams"][0]["members"][0], member);
    }
}

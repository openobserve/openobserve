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

//! Saved hunts and their bookmarks; these routes never search, a hunt's runner does.

use std::collections::HashSet;

use axum::{Json, extract::Path, response::Response};
use config::meta::alerts::incidents::IncidentEvent;
use infra::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors::{DbError, Error as InfraError},
    table::security_hunts::{self as store, Bookmark, BookmarkAdd, Hunt},
};
use o2_enterprise::enterprise::security::hunts::{
    BookmarkDraft, HuntDraft, HuntTemplate, LastRun, MAX_CASE_BOOKMARKS, templates,
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{
    alerts::{
        incidents::{CaseEvent, EventCaseOpening},
        scheduler::security_hunt::{self as job, StoredHunt},
    },
    auth::UserEmail,
    authz::unavailable::{authz_unavailable_response, require_permission},
};
use serde::Serialize;
use serde_json::{Map, Value};

use super::try_security_allowed;
use crate::common::meta::http::HttpResponse as MetaHttpResponse;

/// Most bookmarks one hunt keeps.
const MAX_BOOKMARKS: u64 = 1_000;
const EDIT_REFUSAL: &str = "Only the hunt's owner or a Security admin can change or delete it";
const EDITOR_READ_REFUSAL: &str = "Saving another user's hunt needs the Security read permission";

/// A hunt as the Hunts page reads it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HuntView {
    pub id: String,
    #[serde(flatten)]
    pub draft: HuntDraft,
    pub owner: String,
    pub last_run: Option<LastRun>,
    pub bookmark_count: u64,
    pub created_at: i64,
    pub updated_at: i64,
    /// The caller owns it or holds Security admin.
    pub can_edit: bool,
}

#[derive(Debug, Serialize)]
pub struct HuntList {
    pub hunts: Vec<HuntView>,
}

#[derive(Debug, Serialize)]
pub struct TemplateList {
    pub templates: &'static [HuntTemplate],
}

/// A bookmark as the Hunts page reads it; the snapshot is Security data, like every hunt route.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookmarkView {
    pub id: String,
    pub hunt_id: String,
    pub stream: String,
    pub event_ts: i64,
    pub event_id: Option<String>,
    pub fields: Value,
    pub note: String,
    pub created_by: String,
    pub created_at: i64,
    /// The caller added it, owns the hunt or holds Security admin.
    pub can_delete: bool,
}

#[derive(Debug, Serialize)]
pub struct BookmarkList {
    pub bookmarks: Vec<BookmarkView>,
}

/// What the case promote route hands over when it is given a hunt.
#[derive(Debug, Clone)]
pub struct HuntPromotion<'a> {
    pub hunt_id: &'a str,
    /// Empty takes every bookmark.
    pub bookmark_ids: &'a [String],
    pub case_id: Option<&'a str>,
    pub title: &'a str,
    pub opening: EventCaseOpening,
}

pub async fn list_hunts(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(resp) = guard(&org_id, &user_id, "GET").await {
        return resp;
    }
    let conn = get_orm_client_ro().await;
    let (rows, counts) = match futures::try_join!(
        store::list(conn, &org_id),
        store::bookmark_counts(conn, &org_id)
    ) {
        Ok(read) => read,
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    let admin = match try_security_allowed(&org_id, &user_id, "DELETE").await {
        Ok(admin) => admin,
        Err(e) => return authz_unavailable_response(e),
    };
    let mut hunts = Vec::with_capacity(rows.len());
    for row in rows {
        let count = counts.get(&row.id).copied().unwrap_or(0);
        match StoredHunt::parse(row) {
            Ok(hunt) => hunts.push(view(hunt, count, &user_id, admin)),
            Err(e) => log::error!("[security_hunts] skipping an unreadable hunt in {org_id}: {e}"),
        }
    }
    MetaHttpResponse::json(HuntList { hunts })
}

pub async fn list_hunt_templates(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(resp) = guard(&org_id, &user_email.user_id, "GET").await {
        return resp;
    }
    MetaHttpResponse::json(TemplateList {
        templates: templates(),
    })
}

pub async fn get_hunt(
    Path((org_id, hunt_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(resp) = guard(&org_id, &user_id, "GET").await {
        return resp;
    }
    let hunt = match load(&org_id, &hunt_id).await {
        Ok(hunt) => hunt,
        Err(resp) => return resp,
    };
    let count = match store::count_bookmarks(get_orm_client_ro().await, &org_id, &hunt_id).await {
        Ok(count) => count,
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    match try_security_allowed(&org_id, &user_id, "DELETE").await {
        Ok(admin) => MetaHttpResponse::json(view(hunt, count, &user_id, admin)),
        Err(e) => authz_unavailable_response(e),
    }
}

pub async fn create_hunt(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(mut draft): Json<HuntDraft>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(resp) = guard(&org_id, &user_id, "POST").await {
        return resp;
    }
    draft.normalize();
    if let Err(message) = draft.validate() {
        return MetaHttpResponse::bad_request(message);
    }
    if draft.runs_on_schedule()
        && let Err(resp) = owner_may_schedule(&org_id, &user_id, &draft).await
    {
        return resp;
    }
    let now = chrono::Utc::now().timestamp_micros();
    let base = Hunt {
        id: config::ider::ksuid(),
        org_id: org_id.clone(),
        name: String::new(),
        hypothesis: String::new(),
        techniques: String::new(),
        status: String::new(),
        outcome: None,
        owner: user_id.clone(),
        time_range: String::new(),
        queries: String::new(),
        schedule: None,
        last_run: None,
        template_id: None,
        created_at: now,
        updated_at: now,
    };
    let row = match StoredHunt::row_of(&draft, base) {
        Ok(row) => row,
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    let interval = draft
        .schedule
        .filter(|_| draft.runs_on_schedule())
        .map(|s| s.interval_minutes);
    let job = |_: Option<&Hunt>| job::job_write(&org_id, &row.id, None, interval, now);
    if let Err(e) = store::save_with_job(get_orm_client_rw().await, &row, true, job).await {
        return write_error(&draft.name, e);
    }
    respond(row, 0, &user_id, true)
}

pub async fn update_hunt(
    Path((org_id, hunt_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(mut draft): Json<HuntDraft>,
) -> Response {
    let user_id = user_email.user_id;
    let stored = match editable(&org_id, &hunt_id, &user_id).await {
        Ok(stored) => stored,
        Err(resp) => return resp,
    };
    draft.normalize();
    if let Err(message) = draft.validate() {
        return MetaHttpResponse::bad_request(message);
    }
    if stored.row.owner != user_id
        && let Err(resp) = editor_may_save(&org_id, &user_id, &draft).await
    {
        return resp;
    }
    if draft.runs_on_schedule()
        && let Err(resp) = owner_may_schedule(&org_id, &stored.row.owner, &draft).await
    {
        return resp;
    }
    let base = Hunt {
        updated_at: chrono::Utc::now().timestamp_micros(),
        ..stored.row.clone()
    };
    let row = match StoredHunt::row_of(&draft, base) {
        Ok(row) => row,
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    let next = draft
        .schedule
        .filter(|_| draft.runs_on_schedule())
        .map(|s| s.interval_minutes);
    // The job is written with the hunt, so a failed job leaves the stored schedule to retry.
    let job = |current: Option<&Hunt>| {
        let was = current.and_then(job::scheduled_interval);
        job::job_write(&org_id, &hunt_id, was, next, row.updated_at)
    };
    match store::save_with_job(get_orm_client_rw().await, &row, false, job).await {
        Ok(true) => {}
        Ok(false) => return MetaHttpResponse::not_found("Hunt not found"),
        Err(e) => return write_error(&draft.name, e),
    }
    let count = store::count_bookmarks(get_orm_client_ro().await, &org_id, &hunt_id)
        .await
        .unwrap_or(0);
    respond(row, count, &user_id, true)
}

pub async fn delete_hunt(
    Path((org_id, hunt_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(resp) = editable(&org_id, &hunt_id, &user_email.user_id).await {
        return resp;
    }
    match store::delete(get_orm_client_rw().await, &org_id, &hunt_id).await {
        Ok(true) => {}
        Ok(false) => return MetaHttpResponse::not_found("Hunt not found"),
        Err(e) => return MetaHttpResponse::internal_error(e),
    }
    if let Err(e) = job::disarm(&org_id, &hunt_id).await {
        log::error!("[security_hunts] the job of {org_id}/{hunt_id} outlived its hunt: {e}");
    }
    MetaHttpResponse::ok("Hunt deleted")
}

pub async fn list_bookmarks(
    Path((org_id, hunt_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(resp) = guard(&org_id, &user_id, "GET").await {
        return resp;
    }
    let hunt = match load(&org_id, &hunt_id).await {
        Ok(hunt) => hunt,
        Err(resp) => return resp,
    };
    let rows = match store::list_bookmarks(get_orm_client_ro().await, &org_id, &hunt_id).await {
        Ok(rows) => rows,
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    let admin = match try_security_allowed(&org_id, &user_id, "DELETE").await {
        Ok(admin) => admin,
        Err(e) => return authz_unavailable_response(e),
    };
    let bookmarks = rows
        .into_iter()
        .map(|b| {
            let can_delete = admin || b.created_by == user_id || hunt.row.owner == user_id;
            bookmark_view(b, can_delete)
        })
        .collect();
    MetaHttpResponse::json(BookmarkList { bookmarks })
}

pub async fn add_bookmark(
    Path((org_id, hunt_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(mut draft): Json<BookmarkDraft>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(resp) = guard(&org_id, &user_id, "PUT").await {
        return resp;
    }
    draft.normalize();
    if let Err(message) = draft.validate() {
        return MetaHttpResponse::bad_request(message);
    }
    if let Err(resp) = load(&org_id, &hunt_id).await {
        return resp;
    }
    if let Err(resp) = super::guard_stream_reads(&org_id, &user_id, [draft.stream.as_str()]).await {
        return resp;
    }
    let fields = Value::Object(draft.fields).to_string();
    let bookmark = Bookmark {
        id: config::ider::ksuid(),
        org_id,
        hunt_id,
        stream: draft.stream,
        event_ts: draft.event_ts,
        event_id: draft.event_id,
        fields,
        note: draft.note.unwrap_or_default(),
        created_by: user_id,
        created_at: chrono::Utc::now().timestamp_micros(),
    };
    let conn = get_orm_client_rw().await;
    match store::add_bookmark(conn, bookmark.clone(), MAX_BOOKMARKS).await {
        Ok(BookmarkAdd::Added) => MetaHttpResponse::json(bookmark_view(bookmark, true)),
        Ok(BookmarkAdd::HuntGone) => MetaHttpResponse::not_found("Hunt not found"),
        Ok(BookmarkAdd::Full) => {
            MetaHttpResponse::bad_request(format!("A hunt keeps at most {MAX_BOOKMARKS} bookmarks"))
        }
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

pub async fn delete_bookmark(
    Path((org_id, hunt_id, bookmark_id)): Path<(String, String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(resp) = guard(&org_id, &user_id, "PUT").await {
        return resp;
    }
    let hunt = match load(&org_id, &hunt_id).await {
        Ok(hunt) => hunt,
        Err(resp) => return resp,
    };
    let conn = get_orm_client_ro().await;
    let bookmark = match store::get_bookmark(conn, &org_id, &hunt_id, &bookmark_id).await {
        Ok(Some(bookmark)) => bookmark,
        Ok(None) => return MetaHttpResponse::not_found("Bookmark not found"),
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    if bookmark.created_by != user_id && hunt.row.owner != user_id {
        let admin = try_security_allowed(&org_id, &user_id, "DELETE").await;
        if let Err(resp) = require_permission(
            admin,
            "Only who added the bookmark, the hunt's owner or a Security admin can remove it",
        ) {
            return resp;
        }
    }
    let conn = get_orm_client_rw().await;
    match store::delete_bookmark(conn, &org_id, &hunt_id, &bookmark_id).await {
        Ok(true) => MetaHttpResponse::ok("Bookmark removed"),
        Ok(false) => MetaHttpResponse::not_found("Bookmark not found"),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

/// Opens or adds to a case from the hunt's bookmarks; the caller already holds Security triage.
pub async fn promote_hunt(org_id: &str, user_id: &str, promotion: HuntPromotion<'_>) -> Response {
    let hunt = match load(org_id, promotion.hunt_id).await {
        Ok(hunt) => hunt,
        Err(resp) => return resp,
    };
    let conn = get_orm_client_ro().await;
    let all = match store::list_bookmarks(conn, org_id, promotion.hunt_id).await {
        Ok(rows) => rows,
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    let chosen = match choose(all, promotion.bookmark_ids) {
        Ok(chosen) => chosen,
        Err(message) => return MetaHttpResponse::bad_request(message),
    };
    let streams: HashSet<&str> = chosen.iter().map(|b| b.stream.as_str()).collect();
    if let Err(resp) = super::guard_stream_reads(org_id, user_id, streams).await {
        return resp;
    }
    let first = &chosen[0];
    let title = if promotion.title.is_empty() {
        format!("Hunt: {}", hunt.row.name)
    } else {
        promotion.title.to_string()
    };
    let event = CaseEvent {
        stream: first.stream.clone(),
        at: first.event_ts,
        fields: snapshot(&first.fields),
        opening: promotion.opening,
    };
    o2_enterprise::enterprise::security::audit::mark();
    let case = match openobserve_core::alerts::incidents::attach_event_to_case(
        org_id,
        promotion.case_id,
        Some(&title),
        &event,
        user_id,
    )
    .await
    {
        Ok(case) => case,
        Err(e) if e.to_string().contains("not found") => {
            return MetaHttpResponse::not_found("Incident not found");
        }
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    let (from, to) = chosen.iter().fold((i64::MAX, i64::MIN), |(lo, hi), b| {
        (lo.min(b.event_ts), hi.max(b.event_ts))
    });
    let spanned = infra::table::alert_incidents::widen_case_span(org_id, &case.id, from, to)
        .await
        .inspect_err(|e| log::error!("[security_hunts] widening case {org_id}/{}: {e}", case.id))
        .is_ok();
    let mut unrecorded = Vec::new();
    for bookmark in &chosen {
        let entry = IncidentEvent::hunt_bookmark(
            user_id,
            (&hunt.row.id, &hunt.row.name),
            &bookmark.id,
            &bookmark.stream,
            bookmark.event_ts,
            Some(bookmark.note.clone()).filter(|n| !n.is_empty()),
        );
        if let Err(e) = openobserve_core::incidents::append_event(org_id, &case.id, entry).await {
            log::error!(
                "[security_hunts] recording a bookmark on {org_id}/{}: {e}",
                case.id
            );
            unrecorded.push(bookmark.id.as_str());
        }
    }
    match promotion_lost(&case.id, &unrecorded, spanned) {
        Some(message) => MetaHttpResponse::internal_error(message),
        None => MetaHttpResponse::json(case),
    }
}

/// Why a promotion is not a success; only a missing timeline entry is worth adding again.
fn promotion_lost(case_id: &str, unrecorded: &[&str], spanned: bool) -> Option<String> {
    match (unrecorded.is_empty(), spanned) {
        (true, true) => None,
        (true, false) => Some(format!(
            "Case {case_id} holds every bookmark, but its time span could not be widened to cover them"
        )),
        (false, _) => Some(format!(
            "Case {case_id} was saved without bookmarks {}; add them to it again",
            unrecorded.join(", ")
        )),
    }
}

/// Refuses callers without `method` on Security; a write, even refused, joins the Change log.
async fn guard(org_id: &str, user_id: &str, method: &str) -> Result<(), Response> {
    if method != "GET" {
        o2_enterprise::enterprise::security::audit::mark();
    }
    let refusal = match method {
        "GET" => "Saved hunts need the Security read permission",
        "PUT" => "Bookmarking needs the Security triage permission",
        _ => "Saving a hunt needs the Security author permission",
    };
    require_permission(try_security_allowed(org_id, user_id, method).await, refusal)
}

async fn load(org_id: &str, hunt_id: &str) -> Result<StoredHunt, Response> {
    match store::get(get_orm_client_ro().await, org_id, hunt_id).await {
        Ok(Some(row)) => StoredHunt::parse(row).map_err(MetaHttpResponse::internal_error),
        Ok(None) => Err(MetaHttpResponse::not_found("Hunt not found")),
        Err(e) => Err(MetaHttpResponse::internal_error(e)),
    }
}

/// Author at the route, then the owner or Security admin on this hunt.
async fn editable(org_id: &str, hunt_id: &str, user_id: &str) -> Result<StoredHunt, Response> {
    guard(org_id, user_id, "POST").await?;
    let hunt = load(org_id, hunt_id).await?;
    if hunt.row.owner != user_id {
        require_permission(
            try_security_allowed(org_id, user_id, "DELETE").await,
            EDIT_REFUSAL,
        )?;
    }
    Ok(hunt)
}

/// A schedule runs as the owner, so the owner must be able to run it now (D21 decision 5).
async fn owner_may_schedule(org_id: &str, owner: &str, draft: &HuntDraft) -> Result<(), Response> {
    match job::owner_refusal(org_id, owner, &draft.queries).await {
        Ok(None) => Ok(()),
        Ok(Some(reason)) => Err(MetaHttpResponse::forbidden(format!(
            "The schedule cannot run: {reason}"
        ))),
        Err(e) => Err(MetaHttpResponse::service_unavailable(e)),
    }
}

/// Another user's hunt runs as its owner, so its editor must read every queried source.
async fn editor_may_save(org_id: &str, editor: &str, draft: &HuntDraft) -> Result<(), Response> {
    require_permission(
        try_security_allowed(org_id, editor, "GET").await,
        EDITOR_READ_REFUSAL,
    )?;
    match job::unreadable_sources(org_id, editor, &draft.queries).await {
        Ok(names) if names.is_empty() => Ok(()),
        Ok(names) => Err(MetaHttpResponse::forbidden(format!(
            "Saving this hunt needs a read on every source it queries; you may not read {}",
            names.join(", ")
        ))),
        Err(e) => Err(MetaHttpResponse::service_unavailable(e)),
    }
}

/// The chosen bookmarks in event order; every named id must be the hunt's.
fn choose(all: Vec<Bookmark>, ids: &[String]) -> Result<Vec<Bookmark>, String> {
    let chosen: Vec<Bookmark> = if ids.is_empty() {
        all
    } else {
        let wanted: HashSet<&str> = ids.iter().map(String::as_str).collect();
        let found: Vec<Bookmark> = all
            .into_iter()
            .filter(|b| wanted.contains(b.id.as_str()))
            .collect();
        if found.len() != wanted.len() {
            return Err("Some bookmarks are not this hunt's".to_string());
        }
        found
    };
    if chosen.is_empty() {
        return Err("The hunt has no bookmarks to add".to_string());
    }
    if chosen.len() > MAX_CASE_BOOKMARKS {
        return Err(format!(
            "A case takes at most {MAX_CASE_BOOKMARKS} bookmarks at once"
        ));
    }
    Ok(chosen)
}

fn snapshot(fields: &str) -> Map<String, Value> {
    match serde_json::from_str(fields) {
        Ok(Value::Object(map)) => map,
        _ => Map::new(),
    }
}

fn view(hunt: StoredHunt, bookmark_count: u64, user_id: &str, admin: bool) -> HuntView {
    HuntView {
        can_edit: admin || hunt.row.owner == user_id,
        id: hunt.row.id,
        draft: hunt.draft,
        owner: hunt.row.owner,
        last_run: hunt.state.map(|s| s.last),
        bookmark_count,
        created_at: hunt.row.created_at,
        updated_at: hunt.row.updated_at,
    }
}

fn respond(row: Hunt, count: u64, user_id: &str, can_edit: bool) -> Response {
    match StoredHunt::parse(row) {
        Ok(hunt) => MetaHttpResponse::json(view(hunt, count, user_id, can_edit)),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

fn bookmark_view(bookmark: Bookmark, can_delete: bool) -> BookmarkView {
    BookmarkView {
        fields: Value::Object(snapshot(&bookmark.fields)),
        id: bookmark.id,
        hunt_id: bookmark.hunt_id,
        stream: bookmark.stream,
        event_ts: bookmark.event_ts,
        event_id: bookmark.event_id,
        note: bookmark.note,
        created_by: bookmark.created_by,
        created_at: bookmark.created_at,
        can_delete,
    }
}

fn write_error(name: &str, e: InfraError) -> Response {
    match e {
        InfraError::DbError(DbError::UniqueViolation) => {
            MetaHttpResponse::conflict(format!("A hunt named \"{name}\" already exists"))
        }
        e => MetaHttpResponse::internal_error(e),
    }
}

#[cfg(test)]
mod tests {
    use axum::{body::to_bytes, http::StatusCode};
    use serde_json::json;

    use super::{super::tests::grant, *};

    fn caller(user: &str) -> Headers<UserEmail> {
        Headers(UserEmail {
            user_id: user.to_string(),
        })
    }

    // The stream checker is process-wide, so each test grants the reads it needs.
    fn reads(org: &str, user: &str, stream: &str) {
        openobserve_core::authz::fake_checker().grant_read(
            user,
            &openobserve_core::authz::TypedStream {
                org_id: org.to_string(),
                stream_type: config::meta::stream::StreamType::Logs,
                name: stream.to_string(),
            },
        );
    }

    fn org() -> String {
        format!("hunts_{}", config::ider::ksuid().to_lowercase())
    }

    fn draft(name: &str) -> HuntDraft {
        serde_json::from_value(json!({
            "name": name,
            "hypothesis": "LOLBins on endpoints",
            "techniques": ["T1218"],
            "timeRange": {"relativeMinutes": 1440},
            "queries": [{"kind": "sql", "sql": "SELECT * FROM \"sysmon_process\"", "stream": "sysmon_process"}]
        }))
        .unwrap()
    }

    async fn body(resp: Response) -> (StatusCode, Value) {
        let status = resp.status();
        let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    async fn create(org: &str, user: &str, name: &str) -> (StatusCode, Value) {
        body(create_hunt(Path(org.to_string()), caller(user), Json(draft(name))).await).await
    }

    #[tokio::test]
    async fn authors_create_hunts_that_every_security_reader_sees() {
        super::super::tests::meta_store().await;
        let org = org();
        let (author, reader, outsider) = ("h_author@acme.io", "h_reader@acme.io", "h_out@acme.io");
        grant(author, &["GET", "POST"]);
        grant(reader, &["GET"]);
        grant(outsider, &[]);

        let (status, _) = create(&org, reader, "LOLBins").await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "creating needs Security author"
        );
        let (status, hunt) = create(&org, author, "LOLBins").await;
        assert_eq!(status, StatusCode::OK, "{hunt}");
        assert_eq!(hunt["owner"], author);
        assert_eq!(hunt["canEdit"], true);
        assert_eq!(hunt["status"], "active");
        let (status, taken) = create(&org, author, "LOLBins").await;
        assert_eq!(status, StatusCode::CONFLICT, "{taken}");

        let (status, listed) = body(list_hunts(Path(org.clone()), caller(reader)).await).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(listed["hunts"].as_array().unwrap().len(), 1);
        assert_eq!(
            listed["hunts"][0]["canEdit"], false,
            "a reader cannot edit it"
        );
        let resp = list_hunts(Path(org.clone()), caller(outsider)).await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let resp = list_hunt_templates(Path(org.clone()), caller(reader)).await;
        let (status, listed) = body(resp).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(listed["templates"].as_array().unwrap().len(), 5);

        let mut bad = draft("x");
        bad.queries.clear();
        let resp = create_hunt(Path(org.clone()), caller(author), Json(bad)).await;
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn only_the_owner_or_an_admin_edits_or_deletes_a_hunt() {
        super::super::tests::meta_store().await;
        let org = org();
        let (owner, other, admin) = ("e_owner@acme.io", "e_other@acme.io", "e_admin@acme.io");
        grant(owner, &["GET", "POST"]);
        grant(other, &["GET", "POST"]);
        grant(admin, &["GET", "POST", "PUT", "DELETE"]);
        reads(&org, admin, "sysmon_process");
        let (_, hunt) = create(&org, owner, "Spray").await;
        let id = hunt["id"].as_str().unwrap().to_string();
        let path = || Path((org.clone(), id.clone()));

        let mut edit = draft("Spray v2");
        edit.status = o2_enterprise::enterprise::security::hunts::HuntStatus::Closed;
        let resp = update_hunt(path(), caller(other), Json(edit.clone())).await;
        assert_eq!(
            resp.status(),
            StatusCode::FORBIDDEN,
            "another author may not edit"
        );
        let resp = update_hunt(path(), caller(owner), Json(edit.clone())).await;
        assert_eq!(
            resp.status(),
            StatusCode::BAD_REQUEST,
            "closing needs an outcome"
        );
        edit.outcome = Some(o2_enterprise::enterprise::security::hunts::HuntOutcome::NoFindings);
        let (status, updated) =
            body(update_hunt(path(), caller(owner), Json(edit.clone())).await).await;
        assert_eq!(status, StatusCode::OK, "{updated}");
        assert_eq!(
            (updated["name"].as_str(), updated["outcome"].as_str()),
            (Some("Spray v2"), Some("no_findings"))
        );
        let (status, by_admin) =
            body(update_hunt(path(), caller(admin), Json(draft("Spray v3"))).await).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(by_admin["owner"], owner, "an admin's edit keeps the owner");

        let resp = delete_hunt(path(), caller(other)).await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let resp = delete_hunt(path(), caller(admin)).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let resp = get_hunt(path(), caller(owner)).await;
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn an_admin_who_is_not_the_owner_saves_only_queries_on_sources_they_read() {
        super::super::tests::meta_store().await;
        openobserve_core::authz::fake_checker();
        let org = org();
        let (owner, admin) = ("r_owner@acme.io", "r_admin@acme.io");
        grant(owner, &["GET", "POST"]);
        grant(admin, &["GET", "POST", "PUT", "DELETE"]);
        let (status, hunt) = create(&org, owner, "Beacons").await;
        assert_eq!(status, StatusCode::OK, "{hunt}");
        let id = hunt["id"].as_str().unwrap().to_string();
        let path = || Path((org.clone(), id.clone()));
        let mut edit = draft("Beacons");
        edit.queries = serde_json::from_value(json!([
            {"kind": "sql", "sql": "SELECT * FROM \"edr_restricted\"", "stream": "edr_restricted"}
        ]))
        .unwrap();

        let (status, refused) =
            body(update_hunt(path(), caller(admin), Json(edit.clone())).await).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{refused}");
        assert!(refused.to_string().contains("edr_restricted"), "{refused}");
        let (_, kept) = body(get_hunt(path(), caller(owner)).await).await;
        assert_eq!(kept["queries"][0]["stream"], "sysmon_process");

        reads(&org, admin, "edr_restricted");
        let (status, saved) = body(update_hunt(path(), caller(admin), Json(edit)).await).await;
        assert_eq!(status, StatusCode::OK, "{saved}");
        assert_eq!(saved["owner"], owner);
        assert_eq!(saved["queries"][0]["stream"], "edr_restricted");
    }

    #[tokio::test]
    async fn bookmarks_need_triage_and_their_snapshots_need_security_read() {
        super::super::tests::meta_store().await;
        let org = org();
        let (owner, analyst, viewer, outsider) = (
            "b_owner@acme.io",
            "b_analyst@acme.io",
            "b_viewer@acme.io",
            "b_out@acme.io",
        );
        grant(owner, &["GET", "POST"]);
        grant(analyst, &["GET", "PUT"]);
        grant(viewer, &["GET"]);
        grant(outsider, &[]);
        reads(&org, analyst, "sysmon_process");
        let (_, hunt) = create(&org, owner, "Rare pairs").await;
        let id = hunt["id"].as_str().unwrap().to_string();
        let path = || Path((org.clone(), id.clone()));
        let mark = || -> BookmarkDraft {
            serde_json::from_value(json!({
                "stream": "sysmon_process", "eventTs": 1_700_000_000_000_000_i64,
                "fields": {"image": "mimikatz.exe", "parentimage": "cmd.exe"}, "note": "cmd started mimikatz"
            }))
            .unwrap()
        };

        let resp = add_bookmark(path(), caller(viewer), Json(mark())).await;
        assert_eq!(
            resp.status(),
            StatusCode::FORBIDDEN,
            "a viewer may not bookmark"
        );
        let (status, added) = body(add_bookmark(path(), caller(analyst), Json(mark())).await).await;
        assert_eq!(status, StatusCode::OK, "{added}");
        assert_eq!(added["fields"]["image"], "mimikatz.exe");
        let mut empty = mark();
        empty.stream.clear();
        let resp = add_bookmark(path(), caller(analyst), Json(empty)).await;
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

        let (status, listed) = body(list_bookmarks(path(), caller(viewer)).await).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(listed["bookmarks"][0]["note"], "cmd started mimikatz");
        assert_eq!(listed["bookmarks"][0]["canDelete"], false);
        let resp = list_bookmarks(path(), caller(outsider)).await;
        assert_eq!(
            resp.status(),
            StatusCode::FORBIDDEN,
            "snapshots need Security read"
        );
        let (_, got) = body(get_hunt(path(), caller(viewer)).await).await;
        assert_eq!(got["bookmarkCount"], 1);

        let bookmark = added["id"].as_str().unwrap().to_string();
        let one = || Path((org.clone(), id.clone(), bookmark.clone()));
        grant(viewer, &["GET", "PUT"]);
        let resp = delete_bookmark(one(), caller(viewer)).await;
        assert_eq!(
            resp.status(),
            StatusCode::FORBIDDEN,
            "not the author, owner or an admin"
        );
        let resp = delete_bookmark(one(), caller(analyst)).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let resp = delete_bookmark(one(), caller(analyst)).await;
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn bookmarks_promote_into_one_case_with_a_hunt_bookmark_entry_each() {
        use config::meta::alerts::incidents::IncidentEventType;

        use super::super::cases::{PromoteRequest, promote_to_case};

        super::super::tests::meta_store().await;
        let org = org();
        let (owner, analyst) = ("p_owner@acme.io", "p_analyst@acme.io");
        grant(owner, &["GET", "POST"]);
        grant(analyst, &["GET", "PUT"]);
        reads(&org, analyst, "vpc_flow");
        let (_, hunt) = create(&org, owner, "Exfil").await;
        let id = hunt["id"].as_str().unwrap().to_string();
        for (at, ip) in [(2_000_i64, "45.137.21.9"), (1_000, "10.0.2.21")] {
            let mark: BookmarkDraft = serde_json::from_value(json!({
                "stream": "vpc_flow", "eventTs": at, "fields": {"dstaddr": ip}, "note": format!("to {ip}")
            }))
            .unwrap();
            let resp =
                add_bookmark(Path((org.clone(), id.clone())), caller(analyst), Json(mark)).await;
            assert_eq!(resp.status(), StatusCode::OK);
        }
        let promote = |body: Value| {
            let req: PromoteRequest = serde_json::from_value(body).unwrap();
            promote_to_case(Path(org.clone()), caller(analyst), Json(req))
        };
        let (status, _) = body(promote(json!({"hunt_id": "missing"})).await).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, _) =
            body(promote(json!({"hunt_id": id, "bookmark_ids": ["nope"]})).await).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (status, case) = body(promote(json!({"hunt_id": id, "priority": "P2"})).await).await;
        assert_eq!(status, StatusCode::OK, "{case}");
        assert_eq!(case["title"], "Hunt: Exfil");
        let case_id = case["id"].as_str().unwrap();
        let events = infra::table::incident_events::get_rw(&org, case_id)
            .await
            .unwrap();
        let kept: Vec<(i64, String)> = events
            .iter()
            .filter_map(|e| match &e.event_type {
                IncidentEventType::HuntBookmark {
                    hunt_id,
                    event_at,
                    note,
                    ..
                } if *hunt_id == id => Some((*event_at, note.clone().unwrap_or_default())),
                _ => None,
            })
            .collect();
        assert_eq!(
            kept,
            [
                (1_000, "to 10.0.2.21".to_string()),
                (2_000, "to 45.137.21.9".to_string())
            ],
            "one entry per bookmark, oldest event first"
        );
    }

    #[test]
    fn a_promotion_that_lost_evidence_names_the_case_and_what_is_missing() {
        assert_eq!(promotion_lost("c1", &[], true), None);
        let lost = promotion_lost("c1", &["b2", "b3"], true).unwrap();
        assert!(lost.contains("c1") && lost.contains("b2, b3"), "{lost}");
    }

    #[test]
    fn a_failed_span_widening_never_asks_to_add_recorded_bookmarks_again() {
        let unspanned = promotion_lost("c1", &[], false).unwrap();
        assert!(
            unspanned.contains("c1") && unspanned.contains("time span"),
            "{unspanned}"
        );
        assert!(!unspanned.contains("add them"), "{unspanned}");
        let both = promotion_lost("c1", &["b2"], false).unwrap();
        assert!(both.contains("b2") && !both.contains("b1"), "{both}");
    }

    #[test]
    fn a_promotion_takes_the_named_bookmarks_of_this_hunt_only() {
        let mark = |id: &str, at: i64| Bookmark {
            id: id.to_string(),
            org_id: "o".into(),
            hunt_id: "h".into(),
            stream: "s".into(),
            event_ts: at,
            event_id: None,
            fields: r#"{"a":1}"#.into(),
            note: String::new(),
            created_by: "u".into(),
            created_at: at,
        };
        let all = || vec![mark("b1", 1), mark("b2", 2)];
        assert_eq!(choose(all(), &[]).unwrap().len(), 2);
        let picked = choose(all(), &["b2".to_string()]).unwrap();
        assert_eq!(picked[0].id, "b2");
        assert!(
            choose(all(), &["b9".to_string()])
                .unwrap_err()
                .contains("not this hunt's")
        );
        assert!(choose(vec![], &[]).unwrap_err().contains("no bookmarks"));
        assert_eq!(snapshot(r#"{"a":1}"#)["a"], 1);
        assert!(snapshot("[1]").is_empty());
    }
}

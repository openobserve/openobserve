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

//! Threat-intel feed routes (design 28); "sync now" only re-arms the feed's scheduler job.

use std::collections::HashMap;

use axum::{
    Json,
    extract::Path,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use config::{
    meta::triggers::{Trigger, TriggerModule},
    utils::time::now_micros,
};
use infra::{
    db::get_orm_client_rw,
    table::{
        security_intel_feeds::{self as feeds, Model as Feed},
        security_intel_indicators::{self as store, FeedFence},
    },
};
use o2_enterprise::enterprise::{
    secret_store::SecretError,
    security::intel::feeds::{
        FeedCredential, FeedHealth, FeedInput, FeedKind, FeedSettings, ListKind, Tlp, secrets,
    },
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{auth::UserEmail, authz::unavailable::require_permission};
use sea_orm::{DatabaseTransaction, TransactionTrait};
use serde::Serialize;

use super::try_security_allowed;
use crate::common::meta::http::HttpResponse as MetaHttpResponse;

const READ_REFUSAL: &str = "Threat-intel feeds need the Security read permission (security GET)";
const WRITE_REFUSAL: &str = "Managing threat-intel feeds needs the Security create permission";

/// A feed as the Feeds tab shows it; the credential is its secret reference, never a value.
#[derive(Debug, PartialEq, Serialize)]
pub struct FeedView {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub url: String,
    pub collection: Option<String>,
    pub credential: Option<FeedCredential>,
    pub cadence_minutes: i32,
    pub jitter_minutes: i32,
    pub enabled: bool,
    pub confidence: i16,
    pub severity: String,
    pub tlp: String,
    pub list_kind: Option<ListKind>,
    /// Microseconds; `None` when the feed has no scheduler row.
    pub next_run_at: Option<i64>,
    pub created_by: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub health: FeedHealth,
}

impl FeedView {
    fn of(feed: Feed, next_run_at: Option<i64>) -> Self {
        let credential = feed
            .auth_header
            .clone()
            .zip(feed.auth_value.clone())
            .map(|(header, value)| FeedCredential { header, value });
        Self {
            list_kind: FeedKind::parse(&feed.kind).map(FeedKind::list_kind),
            health: FeedHealth::read(feed.health.as_deref()),
            id: feed.id,
            name: feed.name,
            kind: feed.kind,
            url: feed.url,
            collection: feed.collection,
            credential,
            cadence_minutes: feed.cadence_minutes,
            jitter_minutes: feed.jitter_minutes,
            enabled: feed.enabled,
            confidence: feed.confidence,
            severity: feed.severity,
            tlp: feed.tlp,
            next_run_at,
            created_by: feed.created_by,
            created_at: feed.created_at,
            updated_at: feed.updated_at,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct FeedsResponse {
    pub feeds: Vec<FeedView>,
}

#[derive(Debug, Serialize)]
pub struct SyncResponse {
    pub next_run_at: i64,
}

/// `GET /{org}/security/intel/feeds`: every feed with its health.
pub async fn list_feeds(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(denied) = allowed(&org_id, &user_email.user_id, "GET", READ_REFUSAL).await {
        return denied;
    }
    let listed = match feeds::list(&org_id).await {
        Ok(listed) => listed,
        Err(e) => {
            log::error!("[SECURITY] listing the intel feeds of {org_id}: {e}");
            return MetaHttpResponse::internal_error("Failed to list the threat-intel feeds");
        }
    };
    let next = next_runs(&org_id).await;
    let feeds = listed
        .into_iter()
        .map(|feed| {
            let at = next.get(&feed.id).copied();
            FeedView::of(feed, at)
        })
        .collect();
    Json(FeedsResponse { feeds }).into_response()
}

/// `GET /{org}/security/intel/feeds/{feed_id}`.
pub async fn get_feed(
    Path((org_id, feed_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(denied) = allowed(&org_id, &user_email.user_id, "GET", READ_REFUSAL).await {
        return denied;
    }
    match feeds::get(&org_id, &feed_id).await {
        Ok(Some(feed)) => {
            let next = next_run(&org_id, &feed_id).await;
            Json(FeedView::of(feed, next)).into_response()
        }
        Ok(None) => not_found(&feed_id),
        Err(e) => read_failed(&org_id, e),
    }
}

/// `POST /{org}/security/intel/feeds`: saves the feed and arms its first sync now.
pub async fn create_feed(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(input): Json<FeedInput>,
) -> Response {
    let user = user_email.user_id;
    if let Err(denied) = allowed(&org_id, &user, "POST", WRITE_REFUSAL).await {
        return denied;
    }
    let settings = match FeedSettings::check(input) {
        Ok(settings) => settings,
        Err(message) => return MetaHttpResponse::bad_request(message),
    };
    let now = now_micros();
    let mut feed = Feed {
        id: config::ider::uuid(),
        org_id: org_id.clone(),
        created_by: user.clone(),
        created_at: now,
        cursor: None,
        last_full_sync_at: None,
        health: None,
        failures: 0,
        content_changed_at: None,
        ..blank()
    };
    apply(&mut feed, &settings, now);
    match save(&org_id, &user, &feed, None, Save::Create).await {
        Ok(()) => (StatusCode::CREATED, Json(FeedView::of(feed, Some(now)))).into_response(),
        Err(refused) => refused,
    }
}

/// `PUT /{org}/security/intel/feeds/{feed_id}`: a changed source starts over from a full read.
pub async fn update_feed(
    Path((org_id, feed_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(input): Json<FeedInput>,
) -> Response {
    let user = user_email.user_id;
    if let Err(denied) = allowed(&org_id, &user, "POST", WRITE_REFUSAL).await {
        return denied;
    }
    let settings = match FeedSettings::check(input) {
        Ok(settings) => settings,
        Err(message) => return MetaHttpResponse::bad_request(message),
    };
    let mut feed = match feeds::get_primary(&org_id, &feed_id).await {
        Ok(Some(feed)) => feed,
        Ok(None) => return not_found(&feed_id),
        Err(e) => return read_failed(&org_id, e),
    };
    let read = feed.clone();
    let enabling = settings.enabled && !feed.enabled;
    let now = now_micros();
    apply(&mut feed, &settings, now);
    let same_source = feeds::same_source(&read, &feed);
    if !same_source {
        feed.cursor = None;
        feed.last_full_sync_at = None;
    }
    let arm = if !same_source {
        Save::NewSource
    } else if enabling {
        Save::UpdateAndArm
    } else {
        Save::Update
    };
    match save(&org_id, &user, &feed, Some(&read), arm).await {
        Ok(()) => {
            openobserve_core::threat_intel::publish_change(&org_id).await;
            let next = next_run(&org_id, &feed_id).await;
            Json(FeedView::of(feed, next)).into_response()
        }
        Err(refused) => refused,
    }
}

/// `DELETE /{org}/security/intel/feeds/{feed_id}`: the feed, its job and its indicators.
pub async fn delete_feed(
    Path((org_id, feed_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(denied) = allowed(&org_id, &user_email.user_id, "POST", WRITE_REFUSAL).await {
        return denied;
    }
    match feeds::get_primary(&org_id, &feed_id).await {
        Ok(Some(_)) => {}
        Ok(None) => return not_found(&feed_id),
        Err(e) => return read_failed(&org_id, e),
    }
    // Taken first, so a sync still running writes nothing after the delete.
    let fence = match FeedFence::claim(&org_id, &feed_id).await {
        Ok(fence) => fence,
        Err(e) => {
            log::error!("[SECURITY] fencing intel feed {feed_id} of {org_id}: {e}");
            return MetaHttpResponse::service_unavailable("The feed is being written; try again");
        }
    };
    match delete(&org_id, &feed_id, &fence).await {
        Ok(true) => {
            openobserve_core::threat_intel::publish_change(&org_id).await;
            MetaHttpResponse::ok(format!("Deleted threat-intel feed {feed_id}"))
        }
        Ok(false) => {
            MetaHttpResponse::conflict("The feed was written meanwhile; try the delete again")
        }
        Err(e) => {
            log::error!("[SECURITY] deleting intel feed {feed_id} of {org_id}: {e}");
            MetaHttpResponse::internal_error("Failed to delete the threat-intel feed")
        }
    }
}

/// `POST /{org}/security/intel/feeds/{feed_id}/sync`: the job runs now, unless one is running.
pub async fn sync_feed(
    Path((org_id, feed_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(denied) = allowed(&org_id, &user_email.user_id, "POST", WRITE_REFUSAL).await {
        return denied;
    }
    match feeds::get_primary(&org_id, &feed_id).await {
        Ok(Some(feed)) if !feed.enabled => {
            return MetaHttpResponse::conflict("The feed is disabled; enable it to sync");
        }
        Ok(Some(_)) => {}
        Ok(None) => return not_found(&feed_id),
        Err(e) => return read_failed(&org_id, e),
    }
    let now = now_micros();
    let job = job(&org_id, &feed_id, now);
    let arm = infra::scheduler::arm_unless_running_with(get_orm_client_rw().await, &job).await;
    match arm {
        Ok(true) => (
            StatusCode::ACCEPTED,
            Json(SyncResponse { next_run_at: now }),
        )
            .into_response(),
        Ok(false) => MetaHttpResponse::conflict("A sync of this feed is running"),
        Err(e) => {
            log::error!("[SECURITY] arming intel feed {feed_id} of {org_id}: {e}");
            MetaHttpResponse::internal_error("Failed to start the sync")
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Save {
    Create,
    Update,
    UpdateAndArm,
    /// The source changed: the sync state starts over and the job runs now.
    NewSource,
}

async fn allowed(org_id: &str, user_id: &str, method: &str, refusal: &str) -> Result<(), Response> {
    require_permission(try_security_allowed(org_id, user_id, method).await, refusal)
}

/// The feed, its secret check and, when asked, its job armed now, in one transaction.
async fn save(
    org_id: &str,
    user: &str,
    feed: &Feed,
    read: Option<&Feed>,
    how: Save,
) -> Result<(), Response> {
    let txn = get_orm_client_rw()
        .await
        .begin()
        .await
        .map_err(|e| write_failed(org_id, e))?;
    let except = (how != Save::Create).then_some(feed.id.as_str());
    match feeds::name_taken_on(&txn, org_id, &feed.name, except).await {
        Ok(false) => {}
        Ok(true) => {
            return Err(MetaHttpResponse::conflict(format!(
                "A threat-intel feed named {} already exists",
                feed.name
            )));
        }
        Err(e) => return Err(write_failed(org_id, e)),
    }
    let credential = feed
        .auth_header
        .clone()
        .zip(feed.auth_value.clone())
        .map(|(header, value)| FeedCredential { header, value });
    secrets::validate(&txn, org_id, user, &feed.id, &feed.url, credential.as_ref())
        .await
        .map_err(|e| secret_refused(&e))?;
    let written = match read {
        None => feeds::insert_on(&txn, feed.clone()).await.map(|()| true),
        Some(read) => feeds::update_settings_on(&txn, read, feed).await,
    };
    match written {
        Ok(true) => {}
        Ok(false) => return Err(not_saved(&txn, org_id, &feed.id).await),
        Err(e) => return Err(write_failed(org_id, e)),
    }
    // A run that read the old source must not take the fence after this edit, nor keep writing.
    if how == Save::NewSource {
        FeedFence::advance_on(&txn, org_id, &feed.id)
            .await
            .map_err(|e| write_failed(org_id, e))?;
    }
    if how != Save::Update {
        infra::scheduler::arm_with(&txn, &job(org_id, &feed.id, now_micros()))
            .await
            .map_err(|e| write_failed(org_id, e))?;
    }
    txn.commit().await.map_err(|e| write_failed(org_id, e))
}

async fn delete(org_id: &str, feed_id: &str, fence: &FeedFence) -> Result<bool, anyhow::Error> {
    let txn = get_orm_client_rw().await.begin().await?;
    if !store::delete_by_feed_on(&txn, fence, feed_id).await? {
        txn.rollback().await?;
        return Ok(false);
    }
    feeds::delete_on(&txn, org_id, feed_id).await?;
    secrets::forget(&txn, org_id, feed_id).await?;
    infra::scheduler::delete_with(&txn, &job(org_id, feed_id, 0)).await?;
    txn.commit().await?;
    Ok(true)
}

fn apply(feed: &mut Feed, settings: &FeedSettings, now: i64) {
    let (auth_header, auth_value) = match &settings.credential {
        Some(credential) => (
            Some(credential.header.clone()),
            Some(credential.value.clone()),
        ),
        None => (None, None),
    };
    feed.name = settings.name.clone();
    feed.kind = settings.kind.as_str().to_string();
    feed.url = settings.url.clone();
    feed.collection = settings.collection.clone();
    feed.auth_header = auth_header;
    feed.auth_value = auth_value;
    feed.cadence_minutes = settings.cadence_minutes as i32;
    feed.jitter_minutes = settings.jitter_minutes as i32;
    feed.enabled = settings.enabled;
    feed.confidence = settings.confidence as i16;
    feed.severity = settings.severity.as_str().to_string();
    feed.tlp = settings.tlp.as_str().to_string();
    feed.updated_at = now;
}

fn blank() -> Feed {
    Feed {
        id: String::new(),
        org_id: String::new(),
        name: String::new(),
        kind: String::new(),
        url: String::new(),
        collection: None,
        auth_header: None,
        auth_value: None,
        cadence_minutes: 0,
        jitter_minutes: 0,
        enabled: true,
        confidence: 0,
        severity: String::new(),
        tlp: Tlp::Clear.as_str().to_string(),
        cursor: None,
        last_full_sync_at: None,
        health: None,
        failures: 0,
        content_changed_at: None,
        created_by: String::new(),
        created_at: 0,
        updated_at: 0,
    }
}

fn job(org_id: &str, feed_id: &str, next_run_at: i64) -> Trigger {
    Trigger {
        org: org_id.to_string(),
        module: TriggerModule::ThreatIntelFeed,
        module_key: feed_id.to_string(),
        next_run_at,
        ..Default::default()
    }
}

/// The next run of each of the org's feeds; an unreadable scheduler shows none.
async fn next_runs(org_id: &str) -> HashMap<String, i64> {
    match infra::scheduler::list_by_org(org_id, Some(TriggerModule::ThreatIntelFeed)).await {
        Ok(jobs) => jobs
            .into_iter()
            .map(|job| (job.module_key, job.next_run_at))
            .collect(),
        Err(e) => {
            log::warn!("[SECURITY] reading the intel feed jobs of {org_id}: {e}");
            HashMap::new()
        }
    }
}

async fn next_run(org_id: &str, feed_id: &str) -> Option<i64> {
    infra::scheduler::get(org_id, TriggerModule::ThreatIntelFeed, feed_id)
        .await
        .ok()
        .map(|job| job.next_run_at)
}

fn secret_refused(error: &SecretError) -> Response {
    openobserve_core::http::secret_ref_response(error.as_str(), &error.to_string())
}

/// Why an update matched no row: the feed is gone, or another edit changed its source meanwhile.
async fn not_saved(txn: &DatabaseTransaction, org_id: &str, feed_id: &str) -> Response {
    match feeds::get_on(txn, org_id, feed_id).await {
        Ok(None) => not_found(feed_id),
        Ok(Some(_)) => MetaHttpResponse::conflict(
            "The feed's source was changed meanwhile; reload it and try again",
        ),
        Err(e) => write_failed(org_id, e),
    }
}

fn not_found(feed_id: &str) -> Response {
    MetaHttpResponse::not_found(format!("No threat-intel feed {feed_id}"))
}

fn read_failed(org_id: &str, error: impl std::fmt::Display) -> Response {
    log::error!("[SECURITY] reading the intel feeds of {org_id}: {error}");
    MetaHttpResponse::internal_error("Failed to read the threat-intel feed")
}

fn write_failed(org_id: &str, error: impl std::fmt::Display) -> Response {
    log::error!("[SECURITY] saving an intel feed of {org_id}: {error}");
    MetaHttpResponse::internal_error("Failed to save the threat-intel feed")
}

#[cfg(test)]
mod tests {
    use o2_enterprise::enterprise::security::intel::IntelSeverity;

    use super::*;

    fn settings() -> FeedSettings {
        FeedSettings {
            name: "OTX".to_string(),
            kind: FeedKind::Otx,
            url: "https://otx.alienvault.com".to_string(),
            collection: None,
            credential: Some(FeedCredential {
                header: "X-OTX-API-KEY".to_string(),
                value: "{{secrets.OTX}}".to_string(),
            }),
            cadence_minutes: 30,
            jitter_minutes: 2,
            enabled: true,
            confidence: 60,
            severity: IntelSeverity::High,
            tlp: Tlp::Green,
        }
    }

    #[test]
    fn a_feed_view_shows_the_secret_reference_and_its_health() {
        let mut feed = blank();
        apply(&mut feed, &settings(), 7);
        feed.health = Some(r#"{"status": "warning", "added": 3, "warnings": ["w"]}"#.to_string());
        let view = FeedView::of(feed, Some(9));
        assert_eq!(
            view.credential.as_ref().map(|c| c.value.as_str()),
            Some("{{secrets.OTX}}")
        );
        assert_eq!(
            (view.list_kind, view.next_run_at),
            (Some(ListKind::Ioc), Some(9))
        );
        assert_eq!((view.health.added, view.health.warnings.len()), (3, 1));
        assert_eq!(
            (view.severity.as_str(), view.tlp.as_str(), view.updated_at),
            ("high", "green", 7)
        );
        let json = serde_json::to_value(&view).unwrap();
        assert_eq!(json["health"]["status"], "warning");
        assert_eq!(json["list_kind"], "ioc");
    }

    #[test]
    fn a_feed_job_is_keyed_by_the_feed_on_its_own_module() {
        let armed = job("o", "f1", 5);
        assert_eq!(
            (armed.module, armed.module_key.as_str(), armed.next_run_at),
            (TriggerModule::ThreatIntelFeed, "f1", 5)
        );
    }

    fn caller(user: &str, grants: &[&'static str]) -> Headers<UserEmail> {
        super::super::tests::grant(user, grants);
        Headers(UserEmail {
            user_id: user.to_string(),
        })
    }

    fn input(name: &str) -> FeedInput {
        serde_json::from_value(serde_json::json!({
            "name": name,
            "kind": "feodo",
            "url": "https://feodotracker.abuse.ch/downloads/ipblocklist.csv",
        }))
        .unwrap()
    }

    async fn body(response: Response) -> serde_json::Value {
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn a_reader_sees_feeds_but_cannot_manage_them() {
        super::super::tests::meta_store().await;
        let org = "feeds_reader_org".to_string();
        let reader = || caller("feed-reader@acme.io", &["GET"]);
        assert_eq!(
            list_feeds(Path(org.clone()), reader()).await.status(),
            StatusCode::OK
        );
        let create = create_feed(Path(org.clone()), reader(), Json(input("Feodo"))).await;
        assert_eq!(create.status(), StatusCode::FORBIDDEN);
        let id = (org.clone(), "f1".to_string());
        assert_eq!(
            sync_feed(Path(id.clone()), reader()).await.status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            delete_feed(Path(id), reader()).await.status(),
            StatusCode::FORBIDDEN
        );
    }

    #[tokio::test]
    async fn an_author_adds_syncs_disables_and_deletes_a_feed() {
        super::super::tests::meta_store().await;
        let org = format!("feeds_author_{}", config::ider::generate_trace_id());
        let author = || caller("feed-author@acme.io", &["GET", "POST"]);
        let created = create_feed(Path(org.clone()), author(), Json(input("Feodo"))).await;
        assert_eq!(created.status(), StatusCode::CREATED);
        let feed = body(created).await;
        let id = feed["id"].as_str().unwrap().to_string();
        assert_eq!(
            (
                feed["cadence_minutes"].as_i64(),
                feed["health"]["status"].as_str()
            ),
            (Some(60), Some("never"))
        );
        let again = create_feed(Path(org.clone()), author(), Json(input("Feodo"))).await;
        assert_eq!(again.status(), StatusCode::CONFLICT);
        let mut slow = input("Slow");
        slow.cadence_minutes = Some(5);
        let refused = create_feed(Path(org.clone()), author(), Json(slow)).await;
        assert_eq!(refused.status(), StatusCode::BAD_REQUEST);

        let listed = body(list_feeds(Path(org.clone()), author()).await).await;
        assert_eq!(listed["feeds"][0]["id"].as_str(), Some(id.as_str()));
        assert!(
            listed["feeds"][0]["next_run_at"].as_i64().is_some(),
            "the first sync is armed"
        );
        let path = || Path((org.clone(), id.clone()));
        assert_eq!(
            sync_feed(path(), author()).await.status(),
            StatusCode::ACCEPTED
        );

        let mut off = input("Feodo");
        off.enabled = Some(false);
        let updated = update_feed(path(), author(), Json(off)).await;
        assert_eq!(updated.status(), StatusCode::OK);
        assert_eq!(body(updated).await["enabled"], false);
        assert_eq!(
            sync_feed(path(), author()).await.status(),
            StatusCode::CONFLICT
        );

        assert_eq!(delete_feed(path(), author()).await.status(), StatusCode::OK);
        assert_eq!(
            get_feed(path(), author()).await.status(),
            StatusCode::NOT_FOUND
        );
        assert!(
            infra::scheduler::get(&org, TriggerModule::ThreatIntelFeed, &id)
                .await
                .is_err()
        );
    }
}

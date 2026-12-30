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

//! The org's paging opt-in (R5): whether a stopped stream opens an incident and pages on-call.

use std::num::NonZeroU32;

use axum::{
    Json,
    body::Bytes,
    extract::{Path, RawQuery},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use config::meta::audit::AuditChange;
use o2_enterprise::enterprise::autoobserve::{
    api::{ApiError, Deps},
    paging_settings::{self, NonProductionSource, PagingPut},
    plugins::stream::StreamPager,
};
use serde::{Deserialize, Deserializer, Serialize};

use super::{deployment_disabled, failed, serve};
use crate::common::meta::http::HttpResponse as MetaHttpResponse;

/// The web shows `message` beside the disabled toggle and keys on `error`.
pub const UNAVAILABLE_ERROR: &str = "paging_unavailable";
pub const UNAVAILABLE_MESSAGE: &str = "Paging is turned off for this deployment.";
const UNKNOWN_TEAM_MESSAGE: &str = "There is no on-call team with this id in this organization.";

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PagingBody {
    /// Left out, the saved switch is kept, so a list save never undoes another admin's toggle.
    #[serde(default)]
    pub page_on_stop: Option<bool>,
    /// Left out, the stored budget is kept; 0 is refused because `page_on_stop` is the off switch.
    #[serde(default)]
    pub pages_per_day: Option<NonZeroU32>,
    /// Left out, the saved team is kept; `null` or "" clears it.
    #[serde(default, deserialize_with = "present")]
    pub team_id: Option<Option<String>>,
    /// Unacknowledged pages of one alert in a day before a snooze is proposed; left out, kept.
    #[serde(default)]
    pub snooze_after_pages: Option<u32>,
    /// Sources whose stops, drops and rises never page; left out, kept; present, it replaces the
    /// list.
    #[serde(default)]
    pub non_production_sources: Option<Vec<NonProductionSource>>,
}

impl PagingBody {
    /// Whether the body sets a field that decides who is paged, as opposed to only the list.
    fn sets_paging(&self) -> bool {
        self.page_on_stop.is_some()
            || self.pages_per_day.is_some()
            || self.team_id.is_some()
            || self.snooze_after_pages.is_some()
    }
}

/// The setting as stored, with the paging team's name while that team exists.
#[derive(Serialize)]
struct PagingAnswer {
    #[serde(flatten)]
    setting: paging_settings::PagingView,
    #[serde(skip_serializing_if = "Option::is_none")]
    team_name: Option<String>,
}

/// Fewer than 2 would offer a snooze on an alert's first repeat, before anyone could answer it.
const MIN_SNOOZE_AFTER_PAGES: u32 = 2;

pub async fn get_paging_settings(Path(org_id): Path<String>) -> Response {
    if let Some(disabled) = deployment_disabled() {
        return disabled;
    }
    let deployment = StreamPager::shipped().is_some();
    serve(|deps| async move {
        let setting = paging_settings::get_paging(&deps, &org_id, deployment).await;
        with_team_name(&org_id, setting).await
    })
    .await
}

pub async fn put_paging_settings(
    Path(org_id): Path<String>,
    RawQuery(query): RawQuery,
    body: Bytes,
) -> Response {
    if let Some(disabled) = deployment_disabled() {
        return disabled;
    }
    if query.as_deref().is_some_and(|q| !q.is_empty()) {
        return MetaHttpResponse::bad_request("a paging settings PUT takes no query string");
    }
    let (put, sets_paging) = match parse_put(&body) {
        Ok(parsed) => parsed,
        Err(refused) => return refused,
    };
    if let Some(Some(team_id)) = put.team.as_ref().map(Option::as_deref) {
        match infra::table::oncall_teams::get(&org_id, team_id).await {
            Ok(Some(_)) => {}
            Ok(None) => return MetaHttpResponse::bad_request(UNKNOWN_TEAM_MESSAGE),
            Err(e) => {
                log::error!(
                    "[AUTOOBSERVE] org {org_id}: reading on-call team {team_id} failed: {e}"
                );
                return MetaHttpResponse::internal_error("reading the on-call team failed");
            }
        }
    }
    // A list-only save is kept while nothing pages: the list still decides which rows would page.
    let available = StreamPager::shipped().is_some();
    if sets_paging && !available {
        return unavailable();
    }
    let deps = match Deps::live() {
        Ok(deps) => deps,
        Err(e) => return failed(&e),
    };
    match save(&deps, &org_id, put, available).await {
        Ok((answer, change)) => change.attach(MetaHttpResponse::json(answer)),
        Err(e) => failed(&e),
    }
}

/// The save a body asks for and whether it sets a paging field, or the 400 refusing it.
fn parse_put(body: &[u8]) -> Result<(PagingPut, bool), Response> {
    let refuse = |why: &dyn std::fmt::Display| {
        MetaHttpResponse::bad_request(format!("invalid paging body: {why}"))
    };
    let body: PagingBody = serde_json::from_slice(body).map_err(|e| refuse(&e))?;
    if body
        .snooze_after_pages
        .is_some_and(|n| n < MIN_SNOOZE_AFTER_PAGES)
    {
        return Err(refuse(&format_args!(
            "snooze_after_pages must be at least {MIN_SNOOZE_AFTER_PAGES}"
        )));
    }
    let sets_paging = body.sets_paging();
    let sources = body
        .non_production_sources
        .map(paging_settings::check_sources)
        .transpose()
        .map_err(|why| refuse(&why))?;
    if !sets_paging && sources.is_none() {
        return Err(refuse(&"it sets no field"));
    }
    let team = body
        .team_id
        .map(|t| t.map(|t| t.trim().to_string()).filter(|t| !t.is_empty()));
    let put = PagingPut {
        page_on_stop: body.page_on_stop,
        pages_per_day: body.pages_per_day,
        snooze_after_pages: body.snooze_after_pages,
        team,
        non_production_sources: sources,
    };
    Ok((put, sets_paging))
}

/// The audit row carries the list before and after only when the save changed the list.
async fn save(
    deps: &Deps,
    org_id: &str,
    put: PagingPut,
    available: bool,
) -> Result<(PagingAnswer, AuditChange), ApiError> {
    let saved = paging_settings::put_paging(deps, org_id, put, available).await?;
    let after = &saved.view.non_production_sources;
    // `replaced` comes from the attempt that wrote, so a save racing this one never blurs `before`.
    let change = if saved.replaced == *after {
        AuditChange::default()
    } else {
        AuditChange {
            before: Some(serde_json::json!({ "non_production_sources": saved.replaced })),
            after: Some(serde_json::json!({ "non_production_sources": after })),
            ..Default::default()
        }
    }
    .if_changed(saved.written);
    Ok((with_team_name(org_id, saved.view).await?, change))
}

/// A failed read errs, because a missing `team_name` tells the caller the team was deleted.
async fn with_team_name(
    org_id: &str,
    setting: paging_settings::PagingView,
) -> Result<PagingAnswer, ApiError> {
    let team_name = match setting.team_id.as_deref() {
        Some(team_id) => infra::table::oncall_teams::get(org_id, team_id)
            .await
            .map_err(|e| ApiError::Storage(e.to_string()))?
            .map(|t| t.name),
        None => None,
    };
    Ok(PagingAnswer { setting, team_name })
}

/// Tells a `team_id` left out (keep the saved team) from an explicit `null` (clear it).
fn present<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

/// A save the deployment would ignore is refused, so the org never believes it pages.
fn unavailable() -> Response {
    let body = serde_json::json!({"error": UNAVAILABLE_ERROR, "message": UNAVAILABLE_MESSAGE});
    (StatusCode::CONFLICT, Json(body)).into_response()
}

#[cfg(test)]
mod tests {
    use axum::{
        Router,
        body::Body,
        http::{Request, StatusCode},
        routing,
    };
    use tower::ServiceExt;

    use super::*;

    async fn send(method: &str, uri: &str, body: &str) -> (StatusCode, String) {
        let app = Router::new().route(
            "/v2/{org_id}/autoobserve/settings/paging",
            routing::get(get_paging_settings).put(put_paging_settings),
        );
        let request = Request::builder()
            .method(method)
            .uri(uri)
            .body(Body::from(body.to_string()))
            .unwrap();
        let response = app.oneshot(request).await.unwrap();
        let status = response.status();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, String::from_utf8(body.to_vec()).unwrap())
    }

    fn entry(by: &str, value: &str) -> String {
        serde_json::json!({ "by": by, "value": value }).to_string()
    }

    fn sources(entries: &[String]) -> String {
        format!(r#"{{"non_production_sources":[{}]}}"#, entries.join(","))
    }

    #[tokio::test]
    async fn a_put_refuses_a_bad_body_or_a_query_before_the_engine_is_asked() {
        super::super::tests::ENGINE_ON.with(|on| on.set(Some(true)));
        let uri = "/v2/o/autoobserve/settings/paging";
        let many: Vec<String> = (0..101)
            .map(|i| entry("namespace", &format!("ns-{i}")))
            .collect();
        for (body, why) in [
            (String::new(), ""),
            ("{}".into(), "it sets no field"),
            (r#"{"page_on_stop":"yes"}"#.into(), ""),
            (r#"{"page_on_stop":true,"x":1}"#.into(), ""),
            (r#"{"page_on_stop":true,"pages_per_day":0}"#.into(), ""),
            (r#"{"page_on_stop":true,"pages_per_day":-1}"#.into(), ""),
            (r#"{"page_on_stop":true,"pages_per_day":"1"}"#.into(), ""),
            (r#"{"page_on_stop":true,"team_id":5}"#.into(), ""),
            (r#"{"page_on_stop":true,"snooze_after_pages":1}"#.into(), ""),
            (
                r#"{"page_on_stop":true,"snooze_after_pages":-3}"#.into(),
                "",
            ),
            (r#"{"non_production_sources":"dev"}"#.into(), ""),
            (sources(&[entry("service", "api")]), "unknown variant"),
            (
                sources(&[entry("namespace", "  ")]),
                "a source needs a value",
            ),
            (
                sources(&[entry("workload", &"w".repeat(257))]),
                "a source value is longer than 256 characters",
            ),
            (
                sources(&[entry("stream_prefix", "om")]),
                "a stream name prefix needs at least 3 characters",
            ),
            (sources(&many), "at most 100 sources can be listed"),
        ] {
            let (status, text) = send("PUT", uri, &body).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{body}: {text}");
            let want = format!("invalid paging body: {why}");
            assert!(text.contains(&want), "{body}: {text}");
        }
        let (status, _) = send("PUT", &format!("{uri}?x=1"), r#"{"page_on_stop":true}"#).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (status, text) = send("PUT", uri, r#"{"page_on_stop":true}"#).await;
        assert_eq!(
            status,
            StatusCode::CONFLICT,
            "paging is off by default: {text}"
        );
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&text).unwrap(),
            serde_json::json!({
                "error": "paging_unavailable",
                "message": "Paging is turned off for this deployment."
            })
        );
        let listed = sources(&[entry("namespace", "dev")]);
        let (status, text) = send("PUT", uri, &listed).await;
        assert!(
            !matches!(status, StatusCode::CONFLICT | StatusCode::BAD_REQUEST),
            "a list-only save passes while nothing pages: {status} {text}"
        );
        let with_switch = r#"{"page_on_stop":false,"non_production_sources":[]}"#;
        assert_eq!(send("PUT", uri, with_switch).await.0, StatusCode::CONFLICT);
        super::super::tests::ENGINE_ON.with(|on| on.set(Some(false)));
        for method in ["GET", "PUT"] {
            let (status, _) = send(method, uri, r#"{"page_on_stop":true}"#).await;
            assert_eq!(
                status,
                StatusCode::NOT_FOUND,
                "{method} on a switched-off deployment"
            );
        }
    }

    #[tokio::test]
    async fn a_put_naming_a_team_the_org_does_not_have_is_refused() {
        use sea_orm::{ConnectionTrait, Schema};

        super::super::tests::ENGINE_ON.with(|on| on.set(Some(true)));
        std::fs::create_dir_all(&config::get_config().common.data_db_dir).unwrap();
        let conn = infra::db::get_orm_client_rw().await;
        let backend = conn.get_database_backend();
        let mut table = Schema::new(backend)
            .create_table_from_entity(infra::table::entity::oncall_teams::Entity);
        conn.execute(backend.build(table.if_not_exists()))
            .await
            .unwrap();
        let org = format!("o{}", config::ider::generate().to_lowercase());
        let own = infra::table::oncall_teams::create(&org, "ao", "UTC", None)
            .await
            .unwrap();
        let other = infra::table::oncall_teams::create(&format!("{org}-other"), "ao", "UTC", None)
            .await
            .unwrap();
        let put = |team: &str| format!(r#"{{"page_on_stop":true,"team_id":{team}}}"#);
        // CONFLICT is the deployment's paging switch, reached only past the team check.
        let cases = [
            (put(r#""no-such-team""#), StatusCode::BAD_REQUEST),
            (put(&format!(r#""{}""#, other.id)), StatusCode::BAD_REQUEST),
            (put(&format!(r#""{}""#, own.id)), StatusCode::CONFLICT),
            (put("null"), StatusCode::CONFLICT),
            (put(r#""""#), StatusCode::CONFLICT),
        ];
        let uri = format!("/v2/{org}/autoobserve/settings/paging");
        for (body, want) in cases {
            let (status, text) = send("PUT", &uri, &body).await;
            assert_eq!(status, want, "{body}: {text}");
            if want == StatusCode::BAD_REQUEST {
                assert!(text.contains("no on-call team"), "{body}: {text}");
            }
        }
    }

    #[tokio::test]
    async fn a_list_save_while_nothing_pages_is_stored_and_audited_only_when_it_changes() {
        use std::sync::Arc;

        use o2_enterprise::enterprise::autoobserve::marks::TableKvReader;

        crate::request::security::tests::meta_store().await;
        let deps = Deps {
            ports: Arc::new(openobserve_core::autoobserve::ports::ports()),
            kv: Arc::new(TableKvReader),
            heartbeat: Default::default(),
            source_suggestions: false,
            learning: None,
        };
        let org = format!("o{}", config::ider::generate().to_lowercase());
        let body = sources(&[entry("namespace", " dev "), entry("namespace", "dev")]);
        let Ok((put, false)) = parse_put(body.as_bytes()) else {
            panic!("a list-only body is a save that sets no paging field");
        };
        let (answer, change) = save(&deps, &org, put.clone(), false).await.unwrap();
        let list = serde_json::json!([{ "by": "namespace", "value": "dev" }]);
        assert_eq!(
            serde_json::to_value(&answer.setting.non_production_sources).unwrap(),
            list
        );
        assert!(!answer.setting.available && !answer.setting.page_on_stop);
        let before = serde_json::json!({ "non_production_sources": [] });
        let after = serde_json::json!({ "non_production_sources": list });
        assert_eq!(
            (change.before, change.after, change.unchanged),
            (Some(before), Some(after), false)
        );
        let (_, again) = save(&deps, &org, put.clone(), false).await.unwrap();
        assert_eq!(again, AuditChange::default().if_changed(false));
        let other = PagingPut {
            non_production_sources: Some(vec![NonProductionSource {
                by: paging_settings::SourceBy::Namespace,
                value: "qa".into(),
            }]),
            ..Default::default()
        };
        paging_settings::put_paging(&deps, &org, other, false)
            .await
            .unwrap();
        let (_, over) = save(&deps, &org, put, false).await.unwrap();
        let replaced =
            serde_json::json!({ "non_production_sources": [{ "by": "namespace", "value": "qa" }] });
        assert_eq!((over.before, over.unchanged), (Some(replaced), false));
    }
}

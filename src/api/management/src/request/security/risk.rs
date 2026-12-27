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

//! Entity risk: the notable settings, and one entity's stored risk and recent contributions.

use axum::{
    Json,
    extract::{Path, Query},
    response::Response,
};
use config::{
    meta::self_reporting::usage::SIEM_RISK_STREAM,
    utils::{json::Value, sql::quote_sql_string},
};
use o2_enterprise::enterprise::security::{
    audit,
    investigate::{
        EntityKind,
        identity::{IdentityResolver, identity_of, short_identity},
    },
    risk::{
        score::{self, EntityRisk},
        settings::RiskSettings,
    },
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{auth::UserEmail, authz::unavailable::require_permission};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::try_security_allowed;
use crate::common::meta::http::HttpResponse as MetaHttpResponse;

/// Stored rows one read resolves against, latest contribution first.
const STORED_READ_LIMIT: u64 = 5_000;
/// Contributions one entity's history answers at most.
const HISTORY_LIMIT: i64 = 200;
const DEFAULT_HISTORY_DAYS: i64 = 7;
const MAX_HISTORY_DAYS: i64 = 30;
const DAY_MICROS: i64 = 24 * 3_600_000_000;
/// Two qualified identities of one name already make its bare spelling ambiguous.
const QUALIFIED_READ_LIMIT: u64 = 2;

#[derive(Debug, Deserialize)]
pub struct RiskHistoryQuery {
    #[serde(default)]
    pub days: Option<i64>,
}

/// One entity's risk: its stored state now and its latest contributions, newest first.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EntityRiskResponse {
    pub kind: String,
    /// The identity the value resolved to.
    pub identity: String,
    /// `None` when the entity has no stored risk.
    pub risk: Option<EntityRisk>,
    /// `_o2_siem_risk` rows: rule, points, reasons, tactics, source and the score they left.
    #[schema(value_type = Vec<Object>)]
    pub history: Vec<Value>,
    /// The history could not be read in full.
    pub partial: bool,
}

pub async fn get_risk_settings(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(res) = require_permission(
        try_security_allowed(&org_id, &user_email.user_id, "GET").await,
        "Risk settings need the Security read permission",
    ) {
        return res;
    }
    MetaHttpResponse::json(risk_settings(&org_id).await)
}

pub async fn update_risk_settings(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(settings): Json<RiskSettings>,
) -> Response {
    if let Err(res) = require_permission(
        try_security_allowed(&org_id, &user_email.user_id, "DELETE").await,
        "Risk settings need the Security admin permission",
    ) {
        return res;
    }
    if let Err(msg) = settings.validate() {
        return MetaHttpResponse::bad_request(msg);
    }
    audit::mark();
    match db::organization::update_org_setting(&org_id, move |data| {
        data.security_risk = settings;
        true
    })
    .await
    {
        Ok(_) => MetaHttpResponse::json(settings),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

/// GetSecurityEntityRisk
#[utoipa::path(
    get,
    path = "/{org_id}/security/risk/entities/{kind}/{value}",
    context_path = "/api",
    tag = "Security",
    operation_id = "GetSecurityEntityRisk",
    summary = "One Security entity's risk score and its latest risk contributions",
    description = "The decayed risk score of a user, IP or host, its points, tactics and sources within the notable windows, when it last raised a notable, and the detection firings that added its risk, newest first",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("kind" = String, Path, description = "user, ip or host"),
        ("value" = String, Path, description = "The entity as any source spells it"),
        ("days" = Option<i64>, Query, description = "Days of contributions, 1 to 30 (default 7)"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = EntityRiskResponse),
        (status = 400, description = "Bad Request", content_type = "application/json"),
        (status = 403, description = "Needs the Security read grant", content_type = "application/json"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "category": "security", "description": "A user, IP or host's risk: decayed score (24 h half-life), points, ATT&CK tactics and sources in the notable windows, last notable, and the detection firings that added risk, newest first; `days` 1 to 30"}))
    ),
)]
pub async fn get_entity_risk(
    Path((org_id, kind, value)): Path<(String, String, String)>,
    Query(query): Query<RiskHistoryQuery>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(res) = require_permission(
        try_security_allowed(&org_id, &user_id, "GET").await,
        "Entity risk needs the Security read permission",
    ) {
        return res;
    }
    let Some(kind) = score::kind_of(&kind) else {
        return MetaHttpResponse::bad_request("kind must be user, ip or host");
    };
    let value = value.trim();
    if value.is_empty() || value.chars().count() > score::MAX_IDENTITY_CHARS {
        return MetaHttpResponse::bad_request(format!(
            "value must be 1 to {} characters",
            score::MAX_IDENTITY_CHARS
        ));
    }
    let days = query.days.unwrap_or(DEFAULT_HISTORY_DAYS);
    if !(1..=MAX_HISTORY_DAYS).contains(&days) {
        return MetaHttpResponse::bad_request(format!("days must be 1 to {MAX_HISTORY_DAYS}"));
    }
    let settings = risk_settings(&org_id).await;
    let now = config::utils::time::now_micros();
    let stored = match stored_risk(&org_id, kind, &settings, now).await {
        Ok(stored) => with_exact_rows(&org_id, kind, value, &settings, now, stored).await,
        Err(e) => Err(e),
    };
    let stored = match stored {
        Ok(stored) => stored,
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    let (identity, matched) = resolve(kind, value, &stored);
    let risk = matched
        .iter()
        .filter_map(|id| stored.iter().find(|(s, _)| s == id).map(|(_, r)| r.clone()))
        .reduce(|a, b| a.merge(&b));
    let (history, partial) = if matched.is_empty() {
        (Vec::new(), false)
    } else {
        let last = risk.as_ref().map_or(0, |r| r.last_contribution_at);
        history(
            &org_id,
            &user_id,
            (kind, &matched, last),
            (now - days * DAY_MICROS, now),
        )
        .await
    };
    MetaHttpResponse::json(EntityRiskResponse {
        kind: kind.as_str().to_string(),
        identity,
        risk,
        history,
        partial,
    })
}

/// The org's risk settings; unreadable ones read as the defaults.
pub async fn risk_settings(org_id: &str) -> RiskSettings {
    db::organization::read_org_setting(org_id, |s| s.security_risk)
        .await
        .unwrap_or_else(|e| {
            log::warn!("[SECURITY] risk settings of org {org_id} unreadable, using defaults: {e}");
            RiskSettings::default()
        })
}

/// The org's stored risk of `kind`, as each identity reads at `now`.
pub async fn stored_risk(
    org_id: &str,
    kind: EntityKind,
    settings: &RiskSettings,
    now: i64,
) -> Result<Vec<(String, EntityRisk)>, infra::errors::Error> {
    let rows =
        infra::table::security_entity_risk::list(org_id, kind.as_str(), STORED_READ_LIMIT).await?;
    Ok(rows
        .iter()
        .map(|row| {
            let state = openobserve_core::alerts::entity_risk::state_of(row);
            (row.identity.clone(), state.summary(now, settings))
        })
        .collect())
}

/// `stored` plus `value`'s full and short rows and the qualified ones of its name, past any cap.
async fn with_exact_rows(
    org_id: &str,
    kind: EntityKind,
    value: &str,
    settings: &RiskSettings,
    now: i64,
    mut stored: Vec<(String, EntityRisk)>,
) -> Result<Vec<(String, EntityRisk)>, infra::errors::Error> {
    use infra::table::security_entity_risk::{get_many_with, list_prefixed_with};
    let full = identity_of(kind, value);
    let short = short_identity(kind, &full).to_string();
    let mut wanted = vec![short.clone(), full];
    wanted.dedup();
    wanted.retain(|id| !stored.iter().any(|(s, _)| s == id));
    let db = infra::db::get_orm_client_ro().await;
    let mut rows = get_many_with(db, org_id, kind.as_str(), &wanted).await?;
    // The resolver merges a bare name only when it sees every directory that name is qualified in.
    if let Some(prefix) = qualified_prefix(kind, &short) {
        let qualified =
            list_prefixed_with(db, org_id, kind.as_str(), &prefix, QUALIFIED_READ_LIMIT).await?;
        rows.extend(qualified);
    }
    for row in rows {
        if stored.iter().any(|(s, _)| *s == row.identity) {
            continue;
        }
        let state = openobserve_core::alerts::entity_risk::state_of(&row);
        stored.push((row.identity, state.summary(now, settings)));
    }
    Ok(stored)
}

/// How qualified identities of a bare `short` name begin; addresses have no qualified form.
fn qualified_prefix(kind: EntityKind, short: &str) -> Option<String> {
    match kind {
        _ if short.is_empty() => None,
        EntityKind::User => Some(format!("{short}@")),
        EntityKind::Host if short.parse::<std::net::IpAddr>().is_err() => Some(format!("{short}.")),
        _ => None,
    }
}

/// `value`'s identity and the stored identities the resolver makes the same entity.
fn resolve(
    kind: EntityKind,
    value: &str,
    stored: &[(String, EntityRisk)],
) -> (String, Vec<String>) {
    let resolver = IdentityResolver::new(
        stored
            .iter()
            .map(|(id, _)| (kind, id.as_str()))
            .chain(std::iter::once((kind, value))),
    );
    let identity = resolver.resolve(kind, value);
    let matched = stored
        .iter()
        .filter(|(id, _)| resolver.resolve(kind, id) == identity)
        .map(|(id, _)| id.clone())
        .collect();
    (identity, matched)
}

/// The latest contributions to `identities` within `window`; `partial` when unreadable.
async fn history(
    org_id: &str,
    user_id: &str,
    (kind, identities, last_contribution_at): (EntityKind, &[String], i64),
    (start, end): (i64, i64),
) -> (Vec<Value>, bool) {
    let schema = infra::schema::get(
        org_id,
        SIEM_RISK_STREAM,
        config::meta::stream::StreamType::Logs,
    )
    .await;
    match schema {
        // The stored risk and its history row are separate writes, so the history row may be lost.
        Ok(schema) if schema.fields().is_empty() => {
            return (Vec::new(), last_contribution_at >= start);
        }
        Ok(_) => {}
        Err(e) => {
            log::warn!("[SECURITY] risk history of {org_id} unreadable: {e}");
            return (Vec::new(), true);
        }
    }
    let names: Vec<String> = identities.iter().map(|id| quote_sql_string(id)).collect();
    let sql = format!(
        "SELECT * FROM \"{SIEM_RISK_STREAM}\" WHERE entity_kind = {} AND entity IN ({}) ORDER BY _timestamp DESC LIMIT {HISTORY_LIMIT}",
        quote_sql_string(kind.as_str()),
        names.join(", ")
    );
    super::sigma::search_rows_partial(
        org_id,
        user_id,
        SIEM_RISK_STREAM,
        sql,
        (start, end + 1),
        HISTORY_LIMIT,
    )
    .await
    .unwrap_or((Vec::new(), true))
}

#[cfg(test)]
mod tests {
    use axum::{body::to_bytes, http::StatusCode};

    use super::{super::tests::grant, *};

    fn risk(score: f64) -> EntityRisk {
        EntityRisk {
            score,
            window_points: 0,
            tactics: vec![],
            sources: vec![],
            last_contribution_at: 0,
            last_notable_at: None,
        }
    }

    fn caller(user: &str) -> Headers<UserEmail> {
        Headers(UserEmail {
            user_id: user.to_string(),
        })
    }

    async fn status_and_body(res: Response) -> (StatusCode, Value) {
        let status = res.status();
        let body = to_bytes(res.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
    }

    #[test]
    fn test_a_bare_name_resolves_to_the_one_qualified_identity_stored() {
        let stored = vec![
            ("dave@corp".to_string(), risk(40.0)),
            ("win-fin-07".to_string(), risk(5.0)),
        ];
        assert_eq!(
            resolve(EntityKind::User, "CORP\\dave", &stored),
            ("dave@corp".to_string(), vec!["dave@corp".to_string()])
        );
        assert_eq!(
            resolve(EntityKind::User, "dave", &stored).1,
            vec!["dave@corp".to_string()]
        );
        let two = vec![
            ("dave@corp".to_string(), risk(1.0)),
            ("dave@other.com".to_string(), risk(1.0)),
        ];
        assert!(resolve(EntityKind::User, "dave", &two).1.is_empty());
        let hosts = vec![("win-fin-07".to_string(), risk(5.0))];
        assert_eq!(
            resolve(EntityKind::Host, "WIN-FIN-07.corp.example", &hosts).1,
            vec!["win-fin-07".to_string()],
            "a stored short name is the host the full name names"
        );
    }

    #[tokio::test]
    async fn test_risk_settings_read_with_security_read_and_change_with_security_admin() {
        super::super::tests::meta_store().await;
        let org = "risk_settings_org";
        let (reader, admin, stranger) = ("reader@risk.io", "admin@risk.io", "stranger@risk.io");
        grant(reader, &["GET", "PUT"]);
        grant(admin, &["GET", "PUT", "DELETE"]);
        grant(stranger, &[]);
        let read = |user: &'static str| get_risk_settings(Path(org.to_string()), caller(user));
        let (status, _) = status_and_body(read(stranger).await).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, body) = status_and_body(read(reader).await).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["score_threshold"], 100);
        let changed = RiskSettings {
            score_threshold: 150,
            ..Default::default()
        };
        let put = |user: &'static str, settings: RiskSettings| {
            update_risk_settings(Path(org.to_string()), caller(user), Json(settings))
        };
        let (status, _) = status_and_body(put(reader, changed).await).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "triage is not admin");
        let bad = RiskSettings {
            window_hours: 0,
            ..Default::default()
        };
        let (status, _) = status_and_body(put(admin, bad).await).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (status, _) = status_and_body(put(admin, changed).await).await;
        assert_eq!(status, StatusCode::OK);
        let (_, body) = status_and_body(read(reader).await).await;
        assert_eq!(body["score_threshold"], 150);
    }

    #[tokio::test]
    async fn test_entity_risk_refuses_without_security_read_and_checks_its_input() {
        super::super::tests::meta_store().await;
        let org = "risk_entity_org";
        let (reader, stranger) = ("reader@entity.io", "stranger@entity.io");
        grant(reader, &["GET"]);
        grant(stranger, &[]);
        let ask = |user: &'static str, kind: &str, value: &str, days: Option<i64>| {
            get_entity_risk(
                Path((org.to_string(), kind.to_string(), value.to_string())),
                Query(RiskHistoryQuery { days }),
                caller(user),
            )
        };
        let (status, _) = status_and_body(ask(stranger, "host", "h1", None).await).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, _) = status_and_body(ask(reader, "service", "h1", None).await).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (status, _) = status_and_body(ask(reader, "host", "h1", Some(31)).await).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (status, body) = status_and_body(ask(reader, "host", "H1", None).await).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["identity"], "h1");
        assert!(body["risk"].is_null() && body["history"] == serde_json::json!([]));
    }

    #[tokio::test]
    async fn test_an_exact_entity_is_found_past_the_newest_identities_read() {
        use infra::table::security_entity_risk::{Model, RiskWrite, write_batch};
        super::super::tests::meta_store().await;
        let org = "risk_exact_org";
        let reader = "reader@exact.io";
        grant(reader, &["GET"]);
        let row = |identity: String, at: i64| RiskWrite {
            row: Model {
                org_id: org.to_string(),
                entity_kind: "ip".to_string(),
                identity,
                score: 40.0,
                score_at: at,
                tactics: "{}".to_string(),
                sources: "{}".to_string(),
                contributions: "[]".to_string(),
                last_contribution_at: at,
                last_notable_at: None,
                version: 0,
            },
            read_version: None,
        };
        let now = config::utils::time::now_micros();
        let mut writes = vec![row("10.9.9.9".to_string(), now - 3_600_000_000)];
        writes.extend(
            (0..STORED_READ_LIMIT).map(|i| row(format!("10.0.{}.{}", i / 256, i % 256), now)),
        );
        let db = infra::db::get_orm_client_rw().await;
        assert!(write_batch(db, &writes).await.unwrap().is_empty());
        let res = get_entity_risk(
            Path((org.to_string(), "ip".to_string(), "10.9.9.9".to_string())),
            Query(RiskHistoryQuery { days: None }),
            caller(reader),
        )
        .await;
        let (status, body) = status_and_body(res).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["identity"], "10.9.9.9");
        assert!(body["risk"]["score"].as_f64().unwrap() > 0.0, "{body}");
    }

    #[tokio::test]
    async fn test_a_bare_name_past_the_cap_never_merges_while_another_directory_holds_it() {
        use infra::table::security_entity_risk::{Model, RiskWrite, write_batch};
        super::super::tests::meta_store().await;
        let org = &format!("risk_ambiguous_{}", config::ider::generate_trace_id());
        let reader = "reader@ambiguous.io";
        grant(reader, &["GET"]);
        let now = config::utils::time::now_micros();
        let row = |identity: String, score: f64, at: i64| RiskWrite {
            row: Model {
                org_id: org.to_string(),
                entity_kind: "user".to_string(),
                identity,
                score,
                score_at: at,
                tactics: "{}".to_string(),
                sources: "{}".to_string(),
                contributions: "[]".to_string(),
                last_contribution_at: at,
                last_notable_at: None,
                version: 0,
            },
            read_version: None,
        };
        let old = now - 3_600_000_000;
        let mut writes = vec![
            row("dave".to_string(), 30.0, old),
            row("dave@other.com".to_string(), 30.0, old),
            row("erin".to_string(), 30.0, old),
            row("erin@corp".to_string(), 10.0, old),
        ];
        writes.push(row("dave@corp".to_string(), 10.0, now));
        writes.extend((1..STORED_READ_LIMIT).map(|i| row(format!("user{i}@corp"), 1.0, now)));
        let db = infra::db::get_orm_client_rw().await;
        assert!(write_batch(db, &writes).await.unwrap().is_empty());
        let ask = |value: &str| {
            get_entity_risk(
                Path((org.to_string(), "user".to_string(), value.to_string())),
                Query(RiskHistoryQuery { days: None }),
                caller(reader),
            )
        };
        let (status, body) = status_and_body(ask("dave@corp").await).await;
        assert_eq!(status, StatusCode::OK);
        let score = body["risk"]["score"].as_f64().unwrap();
        assert!(
            score < 20.0,
            "bare dave is also dave@other.com, so it is not dave@corp's: {body}"
        );
        let (_, body) = status_and_body(ask("erin").await).await;
        assert_eq!(
            body["identity"], "erin@corp",
            "one directory holds erin: {body}"
        );
    }

    #[tokio::test]
    async fn test_a_missing_history_stream_is_partial_once_risk_was_recorded_in_the_window() {
        use infra::table::security_entity_risk::{Model, RiskWrite, write_batch};
        super::super::tests::meta_store().await;
        let org = &format!("risk_lost_history_{}", config::ider::generate_trace_id());
        let reader = "reader@lost.io";
        grant(reader, &["GET"]);
        let now = config::utils::time::now_micros();
        let row = |identity: &str, at: i64| RiskWrite {
            row: Model {
                org_id: org.to_string(),
                entity_kind: "host".to_string(),
                identity: identity.to_string(),
                score: 40.0,
                score_at: at,
                tactics: "{}".to_string(),
                sources: "{}".to_string(),
                contributions: "[]".to_string(),
                last_contribution_at: at,
                last_notable_at: None,
                version: 0,
            },
            read_version: None,
        };
        let writes = vec![
            row("h-recent", now - 3_600_000_000),
            row("h-old", now - 3 * DAY_MICROS),
        ];
        let db = infra::db::get_orm_client_rw().await;
        assert!(write_batch(db, &writes).await.unwrap().is_empty());
        let ask = |value: &str| {
            get_entity_risk(
                Path((org.to_string(), "host".to_string(), value.to_string())),
                Query(RiskHistoryQuery { days: Some(1) }),
                caller(reader),
            )
        };
        let (status, body) = status_and_body(ask("h-recent").await).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["history"], serde_json::json!([]));
        assert_eq!(body["partial"], true, "risk was recorded today: {body}");
        let (_, body) = status_and_body(ask("h-old").await).await;
        assert_eq!(
            body["partial"], false,
            "nothing was recorded in the window: {body}"
        );
    }
}

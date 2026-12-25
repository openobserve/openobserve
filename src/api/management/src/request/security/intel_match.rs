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

//! Threat-intel matching routes (design 27): the read-time lookup and the org's match settings.

use axum::{
    Json,
    extract::Path,
    response::{IntoResponse, Response},
};
use config::utils::time::now_micros;
use infra::table::security_intel_indicators;
use o2_enterprise::enterprise::security::intel::{
    IndicatorType,
    matcher::{
        LookupHit, LookupRequest, LookupResponse, LookupSnapshot, MatchSettings, SourceKind,
        canonical_ip_text, check_lookup, lookup_hits,
    },
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{auth::UserEmail, authz::unavailable::require_permission, threat_intel};

use super::try_security_allowed;
use crate::common::meta::http::HttpResponse as MetaHttpResponse;

const READ_REFUSAL: &str = "Threat-intel matches need the Security read permission (security GET)";
const WRITE_REFUSAL: &str =
    "Changing threat-intel match settings needs the Security create permission";

/// `POST /{org}/security/intel/match`: which lists and feeds hold these values right now.
pub async fn lookup(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<LookupRequest>,
) -> Response {
    if let Err(denied) = allowed(&org_id, &user_email.user_id, "GET", READ_REFUSAL).await {
        return denied;
    }
    if let Err(message) = check_lookup(&req) {
        return MetaHttpResponse::bad_request(message);
    }
    let Some(intel) = held_or_built(&org_id).await else {
        return MetaHttpResponse::internal_error("Threat intel could not be read; try again");
    };
    let mut matches = lookup_hits(&intel.snapshot, &req.values, now_micros());
    for hit in &mut matches {
        fill_seen(&org_id, hit).await;
    }
    let stats = intel.snapshot.stats();
    Json(LookupResponse {
        matches,
        snapshot: LookupSnapshot {
            ready: true,
            indicators: stats.indicators,
            truncated: stats.truncated,
            built_at: stats.built_at,
            min_confidence: intel.settings.min_confidence,
        },
    })
    .into_response()
}

/// `GET /{org}/security/intel/match/settings`.
pub async fn get_settings(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(denied) = allowed(&org_id, &user_email.user_id, "GET", READ_REFUSAL).await {
        return denied;
    }
    match threat_intel::load_settings(&org_id).await {
        Ok(settings) => Json(settings).into_response(),
        Err(e) => {
            log::error!("[SECURITY] reading the intel match settings of {org_id}: {e}");
            MetaHttpResponse::internal_error("Failed to read the threat-intel match settings")
        }
    }
}

/// `PUT /{org}/security/intel/match/settings`; every node rebuilds with the new gate.
pub async fn update_settings(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(settings): Json<MatchSettings>,
) -> Response {
    o2_enterprise::enterprise::security::audit::mark();
    if let Err(denied) = allowed(&org_id, &user_email.user_id, "POST", WRITE_REFUSAL).await {
        return denied;
    }
    if let Err(message) = settings.validate() {
        return MetaHttpResponse::bad_request(message);
    }
    match threat_intel::save_settings(&org_id, &settings).await {
        Ok(()) => Json(settings).into_response(),
        Err(e) => {
            log::error!("[SECURITY] saving the intel match settings of {org_id}: {e}");
            MetaHttpResponse::internal_error("Failed to save the threat-intel match settings")
        }
    }
}

async fn allowed(org_id: &str, user_id: &str, method: &str, refusal: &str) -> Result<(), Response> {
    require_permission(try_security_allowed(org_id, user_id, method).await, refusal)
}

/// The node's snapshot, built here when this node has none yet.
async fn held_or_built(org_id: &str) -> Option<std::sync::Arc<threat_intel::OrgIntel>> {
    if let Some(intel) = threat_intel::current(org_id) {
        return Some(intel);
    }
    match threat_intel::build(org_id, threat_intel::max_indicators()).await {
        Ok(intel) => {
            threat_intel::install(org_id, intel);
            threat_intel::current(org_id)
        }
        Err(e) => {
            log::error!("[SECURITY] building the intel snapshot of {org_id}: {e}");
            None
        }
    }
}

/// First and last seen as the source reported them: a feed row's sync times, a list's `added_at`.
async fn fill_seen(org_id: &str, hit: &mut LookupHit) {
    match hit.source_kind {
        SourceKind::Feed => {
            let value = match hit.indicator_kind {
                IndicatorType::Ip => {
                    canonical_ip_text(&hit.indicator).unwrap_or_else(|| hit.indicator.clone())
                }
                _ => hit.indicator.clone(),
            };
            let rows =
                security_intel_indicators::lookup(org_id, hit.indicator_kind.as_str(), &value)
                    .await
                    .unwrap_or_default();
            if let Some(row) = rows.iter().find(|row| row.feed_id == hit.source_id) {
                hit.first_seen = Some(row.first_seen);
                hit.last_seen = Some(row.last_seen);
            }
        }
        SourceKind::List => {
            hit.first_seen = threat_intel::list_added_at(org_id, &hit.source_id, &hit.indicator);
        }
    }
}

#[cfg(test)]
mod tests {
    use axum::http::StatusCode;
    use o2_enterprise::enterprise::security::intel::{
        IntelSeverity,
        matcher::{Indicator, SnapshotBuilder, Source, Tlp},
    };

    use super::*;

    fn caller(user: &str) -> Headers<UserEmail> {
        Headers(UserEmail {
            user_id: user.to_string(),
        })
    }

    async fn body(response: Response) -> serde_json::Value {
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    fn seed(org: &str) {
        let mut builder = SnapshotBuilder::new(100, now_micros());
        let source = Source {
            kind: SourceKind::List,
            id: "ioc_c2".to_string(),
            name: "ioc_c2".to_string(),
        };
        for (kind, value) in [
            (IndicatorType::Cidr, "203.0.113.0/24"),
            (IndicatorType::Domain, "evil.example"),
        ] {
            builder.add(
                &source,
                &Indicator {
                    kind,
                    value: value.to_string(),
                    confidence: 80,
                    severity: IntelSeverity::High,
                    tlp: Tlp::Amber,
                    valid_until: None,
                    seen: 0,
                },
            );
        }
        let mut intel = threat_intel::build_empty();
        intel.snapshot = builder.build();
        threat_intel::install(org, intel);
    }

    #[tokio::test]
    async fn test_a_reader_looks_up_ranges_and_subdomains() {
        let org = "intel_match_lookup_org";
        seed(org);
        let reader = format!("{}@example.com", config::ider::ksuid());
        super::super::tests::grant(&reader, &["GET"]);
        let req = LookupRequest {
            values: vec!["203.0.113.7".to_string(), "cdn.evil.example".to_string()],
        };
        let res = lookup(Path(org.to_string()), caller(&reader), Json(req)).await;
        assert_eq!(res.status(), StatusCode::OK);
        let json = body(res).await;
        let indicators: Vec<&str> = json["matches"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["indicator"].as_str().unwrap())
            .collect();
        assert_eq!(indicators, ["203.0.113.0/24", "evil.example"]);
        assert_eq!(json["matches"][0]["tlp"], "amber");
        assert_eq!(json["snapshot"]["indicators"], 2);
        let empty = LookupRequest { values: vec![] };
        let res = lookup(Path(org.to_string()), caller(&reader), Json(empty)).await;
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn test_lookup_and_settings_need_their_security_grants() {
        let org = "intel_match_grant_org";
        seed(org);
        let stranger = format!("{}@example.com", config::ider::ksuid());
        super::super::tests::grant(&stranger, &[]);
        let req = LookupRequest {
            values: vec!["203.0.113.7".to_string()],
        };
        let res = lookup(Path(org.to_string()), caller(&stranger), Json(req)).await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        let reader = format!("{}@example.com", config::ider::ksuid());
        super::super::tests::grant(&reader, &["GET"]);
        let res = update_settings(
            Path(org.to_string()),
            caller(&reader),
            Json(MatchSettings::default()),
        )
        .await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        let author = format!("{}@example.com", config::ider::ksuid());
        super::super::tests::grant(&author, &["GET", "POST"]);
        let bad = MatchSettings {
            min_confidence: 120,
            ..Default::default()
        };
        let res = update_settings(Path(org.to_string()), caller(&author), Json(bad)).await;
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    }
}

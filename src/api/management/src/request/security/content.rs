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

//! A detection against the shipped content: the update preview, and updating it in place.

use axum::{extract::Path, response::Response};
use config::meta::{alerts::alert::Alert, stream::StreamType};
use o2_enterprise::enterprise::security::{
    audit,
    authoring::{self, DetectionEdit, DetectionTiming},
    sigma::{
        self,
        content::{self, ContentStatus, InstalledRule},
    },
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{auth::UserEmail, authz::unavailable::require_permission};
use serde::Serialize;
use svix_ksuid::Ksuid;

use super::{
    BUILTIN_REFUSED,
    detections::guard_alert_update,
    guard_alert_read, guard_stream_reads, is_builtin, marks_siem,
    sigma::{schema_fields, stream_source},
    try_security_allowed,
};
use crate::common::meta::http::HttpResponse as MetaHttpResponse;

/// What the update preview shows: both texts for the diff, and whether the click would go ahead.
#[derive(Debug, Serialize)]
pub struct DetectionContent {
    #[serde(flatten)]
    pub status: ContentStatus,
    pub installed_yaml: String,
    /// The newest version's text; absent when the rule is not shipped content.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_yaml: Option<String>,
    /// The replacing rule's title, when a deprecated rule names one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub superseded_by_title: Option<String>,
    /// Why an in-place update would be refused; absent when it would go ahead.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refusal: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct UpdatedContent {
    pub id: String,
    pub version: u32,
    pub sql: String,
}

pub async fn get_detection_content(
    Path((org_id, alert_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(res) = require_permission(
        try_security_allowed(&org_id, &user_id, "GET").await,
        "Detection content needs the Security permission",
    ) {
        return res;
    }
    let (folder_id, alert) = match load_detection(&org_id, &alert_id).await {
        Ok(found) => found,
        Err(resp) => return resp,
    };
    if let Err(resp) = guard_alert_read(&org_id, &user_id, &alert_id, &folder_id).await {
        return resp;
    }
    let attrs = alert.context_attributes.clone().unwrap_or_default();
    let installed = InstalledRule::from_attributes(&attrs);
    let latest = content::latest(installed.sigma_id);
    let title_of = |id: &str| {
        content::latest(id)
            .and_then(|v| v.rule.as_ref().ok())
            .map(|r| r.title.clone())
    };
    let status = content::content_status(&installed);
    MetaHttpResponse::json(DetectionContent {
        superseded_by_title: status.superseded_by.as_deref().and_then(title_of),
        refusal: match is_builtin(Some(&attrs)) {
            true => Some(BUILTIN_REFUSED.to_string()),
            false => content::plan_update(&installed).err().map(|r| r.message),
        },
        installed_yaml: installed.yaml.to_string(),
        latest_yaml: latest.map(|v| v.yaml.to_string()),
        status,
    })
}

pub async fn update_detection_content(
    Path((org_id, alert_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(res) = require_permission(
        try_security_allowed(&org_id, &user_id, "POST").await,
        "Updating detections needs the Security write permission",
    ) {
        return res;
    }
    let (folder_id, mut alert) = match load_detection(&org_id, &alert_id).await {
        Ok(found) => found,
        Err(resp) => return resp,
    };
    if let Err(resp) = guard_alert_update(&org_id, &user_id, &alert_id, &folder_id).await {
        return resp;
    }
    let stream = alert.stream_name.clone();
    if let Err(resp) = guard_stream_reads(&org_id, &user_id, [stream.as_str()]).await {
        return resp;
    }
    let attrs = alert.context_attributes.clone().unwrap_or_default();
    if is_builtin(Some(&attrs)) {
        return MetaHttpResponse::conflict(BUILTIN_REFUSED);
    }
    let version = match content::plan_update(&InstalledRule::from_attributes(&attrs)) {
        Ok(version) => version,
        Err(refusal) => return MetaHttpResponse::conflict(refusal.message),
    };
    let rule = match &version.rule {
        Ok(rule) => rule,
        Err(e) => return MetaHttpResponse::internal_error(format!("The newest version: {e}")),
    };
    let source_type = attrs.get("source_type").cloned().unwrap_or_default();
    let source = stream_source(&org_id, &stream, Some(&source_type)).await;
    let (fields, field_types) = match infra::schema::get(&org_id, &stream, StreamType::Logs).await {
        Ok(schema) => schema_fields(&schema),
        Err(e) => {
            return MetaHttpResponse::internal_error(format!(
                "Failed to read the stream schema: {e}"
            ));
        }
    };
    let result = sigma::compile_rule(
        rule,
        source.as_ref(),
        &stream,
        &fields,
        field_types.as_ref(),
    );
    let sql = match (&result.correlation, &result.sql) {
        (Some(c), _) if c.runnable => c.sql.clone(),
        (Some(c), _) => return MetaHttpResponse::bad_request(not_runnable(&c.reason)),
        (None, Some(sql)) => sql.clone(),
        (None, None) => {
            let reason = sigma::not_runnable_reason(&result.compiled)
                .unwrap_or_else(|| "it cannot run on this stream".to_string());
            return MetaHttpResponse::bad_request(not_runnable(&reason));
        }
    };
    let timing = match DetectionTiming::new(
        alert.trigger_condition.period,
        alert.trigger_condition.frequency / 60,
        alert.trigger_condition.silence,
        rule.correlation.as_ref().map(|c| c.timespan_minutes),
    ) {
        Ok(timing) => timing,
        Err(e) => return MetaHttpResponse::bad_request(e),
    };
    let catalog_rule = sigma::catalog_rule(rule);
    authoring::apply_edit(
        &mut alert,
        DetectionEdit {
            rule: &catalog_rule,
            yaml: version.yaml,
            stream: &stream,
            source_type: source
                .as_ref()
                .map(|s| s.id.as_str())
                .unwrap_or(&source_type),
            sql: sql.clone(),
            correlation: result.correlation.as_ref(),
            timing,
        },
    );
    let attrs = alert
        .context_attributes
        .get_or_insert_with(Default::default);
    for (key, value) in content::content_attributes(version) {
        attrs.insert(key.to_string(), value);
    }
    alert.last_edited_by = Some(user_id);
    if let Err(resp) = super::validate_detection(&org_id, None, &alert).await {
        return resp;
    }
    audit::mark();
    let conn = infra::db::get_orm_client_rw().await;
    match openobserve_core::alerts::alert::update(conn, &org_id, None, alert).await {
        Ok(_) => MetaHttpResponse::json(UpdatedContent {
            id: alert_id,
            version: version.manifest.version,
            sql,
        }),
        Err(e) => MetaHttpResponse::bad_request(e.to_string()),
    }
}

/// The detection with its folder; any other alert, or none, is not found.
async fn load_detection(org_id: &str, alert_id: &str) -> Result<(String, Alert), Response> {
    let not_found = || MetaHttpResponse::not_found(format!("No detection {alert_id}"));
    let Ok(id) = alert_id.parse::<Ksuid>() else {
        return Err(not_found());
    };
    let conn = infra::db::get_orm_client_ro().await;
    match openobserve_core::alerts::alert::get_by_id(conn, org_id, id).await {
        Ok((folder, alert)) if marks_siem(alert.context_attributes.as_ref()) => {
            Ok((folder.folder_id, alert))
        }
        _ => Err(not_found()),
    }
}

fn not_runnable(reason: &str) -> String {
    format!(
        "The newest version cannot run on this detection's stream, so it keeps the one it has: {reason}"
    )
}

#[cfg(test)]
mod tests {
    use axum::http::StatusCode;

    use super::*;

    fn caller(user: &str, grants: &[&'static str]) -> Headers<UserEmail> {
        super::super::tests::grant(user, grants);
        Headers(UserEmail {
            user_id: user.to_string(),
        })
    }

    #[tokio::test]
    async fn test_updating_content_needs_the_security_write_grant() {
        let response = update_detection_content(
            Path(("org".to_string(), "x".to_string())),
            caller("content-viewer@acme.io", &["GET"]),
        )
        .await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn test_content_of_an_unknown_detection_is_not_found() {
        let author = caller("content-author@acme.io", &["GET", "POST"]);
        let read = get_detection_content(
            Path(("org".to_string(), "not-a-ksuid".to_string())),
            Headers(UserEmail {
                user_id: author.0.user_id.clone(),
            }),
        )
        .await;
        assert_eq!(read.status(), StatusCode::NOT_FOUND);
        let write =
            update_detection_content(Path(("org".to_string(), "not-a-ksuid".to_string())), author)
                .await;
        assert_eq!(write.status(), StatusCode::NOT_FOUND);
    }
}

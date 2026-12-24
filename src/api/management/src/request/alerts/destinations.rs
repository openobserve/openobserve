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

use std::collections::HashMap;

use axum::{
    Json,
    extract::{Path, Query},
    http::StatusCode,
    response::Response,
};
use config::meta::{
    alerts::content_spec::ContentSpec,
    audit::{ChangeAction, ObjectType},
    destinations::Module,
    servicenow,
};
use db::alerts::destinations::DestinationError;
use openobserve_api_common::{extractors::Headers, request::bulk_change};
use openobserve_core::{
    alerts::{
        destinations,
        notifications::{
            TestSendError, jira, secret_headers, servicenow::SignInRefused,
            test_send as core_test_send,
        },
    },
    auth::UserEmail,
    authz::unavailable::{AuthzUnavailable, require_permission},
    http::{destination_error_response, secret_ref_response},
};
use serde::{Deserialize, Serialize};

use crate::{
    common::{meta::http::HttpResponse as MetaHttpResponse, utils::ssrf_guard::SsrfGuard},
    models::destinations::{Destination, DestinationType, DestinationUseResponse},
    request::{
        BulkDeleteRequest, BulkDeleteResponse, OutboundOutcome, OutboundTarget, with_outbound_audit,
    },
};

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TestDestinationRequest {
    #[serde(default)]
    pub url: String,
    pub method: Option<String>,
    pub headers: Option<HashMap<String, String>>,
    pub body: Option<String>,
    /// The form's metadata; when sent, `body` is a template the server renders on a sample alert.
    #[serde(default)]
    pub metadata: Option<HashMap<String, String>>,
    pub skip_tls_verify: Option<bool>,
    /// Destination type: "http" (default) or "email"
    #[serde(rename = "type", default)]
    pub destination_type: DestinationType,
    /// Email recipients for email destination testing
    pub recipients: Option<Vec<String>>,
    /// Template a `slack_app` test renders on a sample alert; the org default when absent.
    #[serde(default)]
    pub template: Option<String>,
    /// The `slack_app` target under test, with the destination body's snake_case fields.
    #[serde(default)]
    pub slack_app: Option<crate::models::destinations::SlackAppFields>,
    /// The saved destination the form edits; absent or empty for a form never saved.
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TestDestinationResponse {
    pub success: bool,
    pub status_code: Option<u16>,
    pub error: Option<String>,
}

/// TestDestination
#[utoipa::path(
    post,
    path = "/{org_id}/alerts/destinations/test",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "TestDestination",
    summary = "Test alert destination",
    description = "Tests an alert destination configuration. For HTTP destinations, sends a test HTTP request \
                   to the specified endpoint. For email destinations, validates SMTP configuration and recipient \
                   permissions, then sends a test email. This allows users to verify that their destination \
                   configuration is correct before saving it.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
      ),
    request_body(content = inline(TestDestinationRequest), description = "Test request data", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(TestDestinationResponse)),
        (status = 400, description = "Error",   content_type = "application/json", body = ()),
        (status = 403, description = "A `{{secrets.NAME}}` header ref the caller may not use (`secret_error`)", content_type = "application/json", body = ()),
        (status = 502, description = "A header ref's provider could not be read (`secret_error`)", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Destinations", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false, "description": "Test alert destination connectivity", "category": "alerts"}))
    )
)]
pub async fn test_destination(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(test_req): Json<TestDestinationRequest>,
) -> Response {
    match test_req.destination_type {
        DestinationType::Email => test_email_destination(&org_id, &test_req).await,
        DestinationType::Http => {
            test_http_destination(&org_id, &user_email.user_id, test_req).await
        }
        DestinationType::SlackApp => test_slack_app_destination(&org_id, &test_req).await,
        other => MetaHttpResponse::json(TestDestinationResponse {
            success: false,
            status_code: None,
            error: Some(format!("Unsupported destination type for testing: {other}")),
        }),
    }
}

/// TestNamedDestination
#[utoipa::path(
    post,
    path = "/{org_id}/alerts/destinations/{destination_name}/test",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "TestNamedDestination",
    summary = "Test changes to a saved alert destination",
    description = "Tests the destination configuration in the body, as TestDestination does, for a caller who may \
                   update the named destination or create destinations. The body is tested as sent, not the saved copy; its `name` is ignored.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("destination_name" = String, Path, description = "Destination name"),
      ),
    request_body(content = inline(TestDestinationRequest), description = "Test request data", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(TestDestinationResponse)),
        (status = 400, description = "Error",   content_type = "application/json", body = ()),
        (status = 403, description = "Neither update permission on the destination nor create permission, or a `{{secrets.NAME}}` header ref the caller may not use (`secret_error`)", content_type = "application/json", body = ()),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
        (status = 502, description = "A header ref's provider could not be read (`secret_error`)", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Destinations", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn test_named_destination(
    Path((org_id, name)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(mut test_req): Json<TestDestinationRequest>,
) -> Response {
    let allowed = can_test_destination(&org_id, &user_email.user_id, &name).await;
    if let Err(refused) = require_permission(allowed, "Unauthorized Access") {
        return refused;
    }
    if let Err(e) = destinations::get(&org_id, &name).await {
        return destination_error_response(e);
    }
    // Only the path's destination was checked, so a body naming another must not count.
    test_req.name = Some(name);
    test_destination(Path(org_id), Headers(user_email), Json(test_req)).await
}

async fn test_email_destination(org_id: &str, test_req: &TestDestinationRequest) -> Response {
    let recipients = match &test_req.recipients {
        Some(r) if !r.is_empty() => r.clone(),
        _ => {
            return MetaHttpResponse::json(TestDestinationResponse {
                success: false,
                status_code: None,
                error: Some("Email destination requires at least one recipient".to_string()),
            });
        }
    };

    let error = match destinations::test_email(org_id, &recipients, test_req.body.as_deref()).await
    {
        Ok(_) => None,
        Err(
            e @ (DestinationError::SMTPUnavailable
            | DestinationError::EmptyEmail
            | DestinationError::UserNotPermitted(_)),
        ) => Some(e.to_string()),
        Err(e @ DestinationError::InfraError(_)) => {
            log::warn!("[{org_id}] destination test recipient lookup failed: {e}");
            Some("Couldn't check the recipients. Try again.".to_string())
        }
        Err(e) => {
            log::warn!("[{org_id}] destination test email failed: {e}");
            Some("Couldn't send the test email. Check the SMTP settings.".to_string())
        }
    };
    MetaHttpResponse::json(TestDestinationResponse {
        success: error.is_none(),
        status_code: None,
        error,
    })
}

/// Posts now through the bot, so a pass means Slack took the message, never a queued "ok".
/// `send_form_test` errors are our own text, so they pass through.
async fn test_slack_app_destination(org_id: &str, test_req: &TestDestinationRequest) -> Response {
    let Some(fields) = test_req.slack_app.clone() else {
        return MetaHttpResponse::json(TestDestinationResponse {
            success: false,
            status_code: None,
            error: Some("A Slack app test needs the slackApp target".to_string()),
        });
    };
    let target = fields.into_target();
    let sent = openobserve_core::alerts::slack_publish::send_form_test(
        org_id,
        &target,
        test_req.template.as_deref(),
    )
    .await;
    let error = sent.err().map(|e| e.to_string());
    MetaHttpResponse::json(TestDestinationResponse {
        success: error.is_none(),
        status_code: None,
        error,
    })
}

/// Form text was never saved, so its header refs pass the save-time check before they resolve.
async fn test_http_destination(
    org_id: &str,
    user_id: &str,
    mut test_req: TestDestinationRequest,
) -> Response {
    if test_req.url.is_empty() {
        return MetaHttpResponse::json(TestDestinationResponse {
            success: false,
            status_code: None,
            error: Some("HTTP destination must have a url".to_string()),
        });
    }
    let metadata = test_req.metadata.take();
    let mut endpoint = config::meta::destinations::Endpoint {
        url: test_req.url.clone(),
        skip_tls_verify: test_req.skip_tls_verify.unwrap_or(false),
        headers: test_req.headers.take().map(|h| h.into_iter().collect()),
        metadata: metadata
            .iter()
            .flatten()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
        ..Default::default()
    };
    // The request names no type, so the sign-in keys are what make it ServiceNow, as saved.
    if servicenow::has_sign_in_key(&endpoint) {
        endpoint.destination_type = Some(servicenow::SERVICENOW_DESTINATION_TYPE.to_string());
        if let Err(refused) = servicenow::check(&endpoint) {
            return destination_error_response(DestinationError::ServiceNowSignIn(refused));
        }
    }
    let unsent = config::meta::destinations::DestinationType::Http(endpoint);
    let name = test_req.name.take().unwrap_or_default();
    if let Err(refused) = secret_headers::check_unsent(org_id, user_id, &name, &unsent).await {
        return secret_ref_response(refused.0, &refused.to_string());
    }
    let resolved = match secret_headers::resolve_send_type(org_id, &name, &unsent).await {
        Ok(resolved) => resolved,
        Err(refused) => return secret_ref_response(refused.0, &refused.to_string()),
    };
    let (form, sent) = match resolved {
        Some((t, s)) => (t, Some(std::sync::Arc::new(s))),
        None => (unsent.clone(), None),
    };
    if metadata.is_some() {
        let template = test_req.body.take().unwrap_or_default();
        test_req.body = Some(
            openobserve_core::alerts::notifications::test_send::render_form_body(
                org_id, &template, &unsent, &form,
            ),
        );
    }
    let mut sign_in = None;
    if let config::meta::destinations::DestinationType::Http(endpoint) = form {
        sign_in = match servicenow::signed(&endpoint) {
            Ok(sign_in) => sign_in,
            Err(unsigned) => {
                return MetaHttpResponse::json(TestDestinationResponse {
                    success: false,
                    status_code: None,
                    error: Some(unsigned),
                });
            }
        };
        test_req.headers = endpoint.headers.map(|h| h.into_iter().collect());
    }
    let (mut res, outcome) = match &sent {
        Some(sent) => {
            secret_headers::scoped(sent, send_test_request(org_id, &test_req, sign_in)).await
        }
        None => send_test_request(org_id, &test_req, sign_in).await,
    };
    if let (Some(sent), Some(error)) = (&sent, res.error.as_mut()) {
        *error = sent.redactor().redact(error);
    }
    let target = OutboundTarget::new(&test_req.url, outcome);
    log::info!("[{org_id}] destination test called {target}");
    with_outbound_audit(MetaHttpResponse::json(res), &[target])
}

async fn send_test_request(
    org_id: &str,
    test_req: &TestDestinationRequest,
    sign_in: Option<servicenow::SignIn>,
) -> (TestDestinationResponse, OutboundOutcome) {
    let method = test_req
        .method
        .clone()
        .unwrap_or_else(|| "POST".to_string())
        .to_uppercase();
    let body = test_req.body.clone().unwrap_or_default();
    let headers = test_req.headers.clone().unwrap_or_default();
    let skip_tls_verify = test_req.skip_tls_verify.unwrap_or(false);
    let failed = |error: String, outcome| {
        let res = TestDestinationResponse {
            success: false,
            status_code: None,
            error: Some(error),
        };
        (res, outcome)
    };

    // Inside a send whose URL holds a ref, the rendered URL; the template is never sent as text.
    let endpoint = config::meta::destinations::Endpoint {
        url: test_req.url.clone(),
        ..Default::default()
    };
    let target = match secret_headers::target(&endpoint) {
        Ok(target) => target,
        Err(e) => return failed(e.to_string(), OutboundOutcome::NotSent),
    };
    let url = target.url().as_str();

    // The policy real sends use.
    if let Err(error_msg) = SsrfGuard::validate_destination_url_with_config_async(url).await {
        return failed(error_msg, OutboundOutcome::Blocked);
    }

    // The client real sends use: connect-time DNS is re-checked and a 3xx is not followed.
    let mut client_builder = reqwest::Client::builder().timeout(std::time::Duration::from_secs(30));

    if skip_tls_verify {
        client_builder = client_builder.danger_accept_invalid_certs(true);
    }

    let client = match target.client(client_builder) {
        Ok(client) => client,
        Err(e) => {
            return failed(
                format!("Failed to build HTTP client: {}", e),
                OutboundOutcome::NotSent,
            );
        }
    };

    // Build request
    let mut request_builder = match method.as_str() {
        "GET" => client.get(url),
        "POST" => client.post(url),
        "PUT" => client.put(url),
        "PATCH" => client.patch(url),
        "DELETE" => client.delete(url),
        _ => {
            return failed(
                format!("Unsupported HTTP method: {}", method),
                OutboundOutcome::NotSent,
            );
        }
    };

    // Add headers
    for (key, value) in headers {
        request_builder = request_builder.header(key, value);
    }

    // Add body if not empty
    if !body.is_empty() {
        request_builder = request_builder.body(body);
    }

    // The body is never read: the form gets the status only.
    match request_builder.send().await {
        Ok(response) => {
            let status = response.status();
            let hide_rule = config::utils::ssrf_guard::admitted_only_by_allowlist(&response);
            let refused = SignInRefused::of(sign_in, &response, hide_rule);
            let answered = || format!("The destination answered with HTTP {}", status.as_u16());
            let res = TestDestinationResponse {
                success: status.is_success(),
                status_code: Some(status.as_u16()),
                error: (!status.is_success())
                    .then(|| refused.map_or_else(answered, |refused| refused.to_string())),
            };
            (res, OutboundOutcome::Status(status.as_u16()))
        }
        Err(e) => {
            // A connect-time or redirect refusal surfaces as a plain connect or redirect error.
            if let Some(refusal) = config::utils::ssrf_guard::find_ssrf_refusal(&e) {
                return failed(refusal.to_string(), OutboundOutcome::Blocked);
            }
            let (error, outcome) = if e.is_timeout() {
                (
                    "The destination did not respond in time",
                    OutboundOutcome::Timeout,
                )
            } else if e.is_connect() {
                (
                    "Couldn't connect to the destination",
                    OutboundOutcome::ConnectFailed,
                )
            } else {
                (
                    "Couldn't complete the request to the destination",
                    OutboundOutcome::Failed,
                )
            };
            log::warn!(
                "[{org_id}] destination test request failed: {}",
                e.without_url()
            );
            failed(error.to_string(), outcome)
        }
    }
}

/// JiraDestinationSetup
#[utoipa::path(
    post,
    path = "/{org_id}/alerts/destinations/jira/setup",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "JiraDestinationSetup",
    summary = "Look up Jira data for the destination form",
    description = "Checks Jira credentials and returns the projects, issue types or create-screen fields \
                   the Jira destination form needs, or creates one test issue. Nothing is stored.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
      ),
    request_body(content = inline(jira::SetupRequest), description = "Jira credentials and the lookup to run", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 400, description = "Error",   content_type = "application/json", body = ()),
        (status = 403, description = "Forbidden", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Destinations", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false}))
    )
)]
pub async fn jira_setup(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<jira::SetupRequest>,
) -> Response {
    let _user_id = &user_email.user_id;

    #[cfg(feature = "enterprise")]
    if let Some(refused) = saved_token_refusal(&req, async |name: &str| {
        openobserve_core::auth::try_check_permissions(
            name,
            &org_id,
            _user_id,
            "destinations",
            "PUT",
            None,
            false,
            false,
            false,
        )
        .await
    })
    .await
    {
        return refused;
    }

    jira_setup_response(&org_id, req).await
}

/// NamedJiraDestinationSetup
#[utoipa::path(
    post,
    path = "/{org_id}/alerts/destinations/{destination_name}/jira/setup",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "NamedJiraDestinationSetup",
    summary = "Look up Jira data for a saved Jira destination",
    description = "Answers the same lookups as JiraDestinationSetup for a caller who may update the named destination or \
                   create destinations. An empty token uses that destination's saved token, which needs update; `destination` in the body is ignored.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("destination_name" = String, Path, description = "Destination name"),
      ),
    request_body(content = inline(jira::SetupRequest), description = "Jira credentials and the lookup to run", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 400, description = "Error",   content_type = "application/json", body = ()),
        (status = 403, description = "Forbidden", content_type = "application/json", body = ()),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Destinations", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn named_jira_setup(
    Path((org_id, name)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(mut req): Json<jira::SetupRequest>,
) -> Response {
    let user_id = &user_email.user_id;
    let allowed = can_test_destination(&org_id, user_id, &name).await;
    if let Err(refused) = require_permission(allowed, "Unauthorized Access") {
        return refused;
    }
    if let Err(e) = destinations::get(&org_id, &name).await {
        return destination_error_response(e);
    }
    // Only the path's destination was checked, so no other saved token may be used.
    req.destination = Some(name);
    // Create alone may test with a typed token, but not post with the saved one.
    let may_edit = async |name: &str| can_write_destination(&org_id, user_id, name).await;
    if let Some(refused) = saved_token_refusal(&req, may_edit).await {
        return refused;
    }
    jira_setup_response(&org_id, req).await
}

async fn jira_setup_response(org_id: &str, req: jira::SetupRequest) -> Response {
    match jira::setup(org_id, req).await {
        Ok(body) => MetaHttpResponse::json(body),
        Err(e) => MetaHttpResponse::bad_request(e),
    }
}

/// 403 when a saved token's destination fails `may_edit`, since the route only checks the org.
async fn saved_token_refusal(
    req: &jira::SetupRequest,
    may_edit: impl AsyncFnOnce(&str) -> Result<bool, AuthzUnavailable>,
) -> Option<Response> {
    let name = jira::saved_destination_name(req)?;
    require_permission(may_edit(name).await, "Unauthorized Access").err()
}

/// CreateDestination
#[utoipa::path(
    post,
    path = "/{org_id}/alerts/destinations",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "CreateDestination",
    summary = "Create alert or pipeline destination",
    description = "Creates a new alert destination configuration for an organization. Destinations define where alert \
                   notifications are sent when alert conditions are met, including webhooks, email addresses, and SNS topics.\n\n\
                   IMPORTANT: The `template` field is REQUIRED to create an alert destination. Use 'Default' for the built-in \
                   template. For pipeline destinations, this includes external systems like OpenObserve, Splunk, Elasticsearch, etc. \
                   Use the 'module' query parameter to specify destination type: 'alert' (default) or 'pipeline'.\n\n\
                   Without a template, the destination becomes a pipeline destination and cannot be used with alerts.\n\n\
                   Example HTTP destination:\n\n\
                   ```json\n\
                   {\"name\": \"my_webhook\", \"url\": \"https://example.com/webhook\", \"method\": \"post\", \"type\": \"http\", \"template\": \"Default\"}\n\
                   ```\n\n\
                   Example Email destination:\n\
                   ```json\n\
                   {\"name\": \"my_email\", \"type\": \"email\", \"emails\": [\"alerts@example.com\"], \"template\": \"Default\"}\n\
                   ```",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("module" = Option<String>, Query, description = "Destination module type: 'alert' (default) or 'pipeline'"),
      ),
    request_body(content = inline(Destination), description = "Alert destination data. The 'template' field is required (use 'Default' for the built-in template).", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "Error; a refused `{{secrets.NAME}}` header ref names its code in `secret_error`", content_type = "application/json", body = ()),
        (status = 403, description = "A header ref the caller may not use, or the secret store is off (`secret_error`)", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Destinations", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Create alert/pipeline destination, alert destination must have a template", "category": "alerts"}))
    )
)]
pub async fn save_destination(
    Path(org_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    Headers(user_email): Headers<UserEmail>,
    Json(dest): Json<Destination>,
) -> Response {
    // Check the module query parameter to determine if this is an alert or pipeline destination
    let module = query.get("module").map(|s| s.as_str());
    let is_alert = module != Some("pipeline");
    if !is_alert && !cfg!(feature = "enterprise") {
        return MetaHttpResponse::forbidden("Not supported in the open source version");
    }

    let dest = match dest.into(org_id, is_alert) {
        Ok(dest) => dest,
        Err(e) => return destination_error_response(e),
    };
    match destinations::save_by("", dest, true, &user_email.user_id).await {
        Ok(v) => config::meta::audit::AuditChange::created(
            config::meta::audit::ObjectType::Destination,
            &v.name,
        )
        .attach(MetaHttpResponse::json(
            MetaHttpResponse::message(StatusCode::OK, "Destination saved")
                .with_id(v.id.map(|id| id.to_string()).unwrap_or_default())
                .with_name(v.name),
        )),
        Err(e) => destination_error_response(e),
    }
}

/// UpdateDestination
#[utoipa::path(
    put,
    path = "/{org_id}/alerts/destinations/{destination_name}",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "UpdateDestination",
    summary = "Update alert or pipeline destination",
    description = "Updates an existing destination configuration. For alert destinations, allows modification of settings \
                   such as webhook URLs, authentication credentials, notification channels, and other delivery parameters. \
                   For pipeline destinations, allows updating external system endpoints, output formats, and metadata. \
                   Use the 'module' query parameter to specify destination type: 'alert' (default) or 'pipeline'.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("destination_name" = String, Path, description = "Destination name"),
        ("module" = Option<String>, Query, description = "Destination module type: 'alert' (default) or 'pipeline'"),
        ("If-Match" = Option<String>, Header, description = "The ETag of the destination GET; when sent, a destination changed since then is refused with 412"),
      ),
    request_body(content = inline(Destination), description = "Destination data", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "Error; a refused `{{secrets.NAME}}` header ref names its code in `secret_error`", content_type = "application/json", body = ()),
        (status = 403, description = "A header ref the caller may not use, or the secret store is off (`secret_error`)", content_type = "application/json", body = ()),
        (status = 412, description = "The destination changed since the ETag in If-Match was read", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Destinations", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Update alert destination", "category": "alerts"}))
    )
)]
pub async fn update_destination(
    Path((org_id, name)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    Headers(user_email): Headers<UserEmail>,
    headers: axum::http::HeaderMap,
    Json(dest): Json<Destination>,
) -> Response {
    // Check the module query parameter to determine if this is an alert or pipeline destination
    let module = query.get("module").map(|s| s.as_str());
    let is_alert = module != Some("pipeline");
    if !is_alert && !cfg!(feature = "enterprise") {
        return MetaHttpResponse::forbidden("Not supported in the open source version");
    }

    let dest = match dest.into(org_id, is_alert) {
        Ok(dest) => dest,
        Err(e) => return destination_error_response(e),
    };
    // If-Match stays optional so API clients that never read an ETag keep working.
    let if_match = headers
        .get(axum::http::header::IF_MATCH)
        .and_then(|value| value.to_str().ok());
    match destinations::update_if_match(&name, dest, &user_email.user_id, if_match).await {
        Ok(_) => MetaHttpResponse::ok("Destination updated"),
        Err(e) => destination_error_response(e),
    }
}

/// GetDestination
#[utoipa::path(
    get,
    path = "/{org_id}/alerts/destinations/{destination_name}",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "GetDestination",
    summary = "Get alert destination",
    description = "Retrieves the configuration details for a specific alert destination: delivery method, notification \
                   settings and other configuration parameters. Callers without PUT on the destination get the URL \
                   cut to its origin and header values and credential metadata blanked.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("destination_name" = String, Path, description = "Destination name"),
      ),
    responses(
        (status = 200, description = "Success",  content_type = "application/json", body = inline(Destination)),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Destinations", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get destination details", "category": "alerts"}))
    )
)]
pub async fn get_destination(
    Path((org_id, name)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let data = match destinations::get(&org_id, &name).await {
        Ok(data) => data,
        Err(e) => return MetaHttpResponse::not_found(e),
    };
    match can_write_destination(&org_id, &user_email.user_id, &name).await {
        Ok(true) => {}
        Ok(false) => {
            let mut dest = Destination::from(data);
            dest.redact_secrets();
            return MetaHttpResponse::json(dest);
        }
        Err(err) => {
            return openobserve_core::authz::unavailable::unavailable_response(
                openobserve_core::authz::unavailable::SITE_PERMISSION_CHECK,
                err,
            );
        }
    }
    // Only a writer gets the tag, a hash of the unredacted row; a lagging cache would make every
    // PUT with it fail 412, so the tag and body come from the row the PUT compares.
    match db::alerts::destinations::get_stored(&org_id, &name).await {
        Ok(stored) => {
            let revision = stored.revision();
            with_etag(MetaHttpResponse::json(Destination::from(stored)), &revision)
        }
        Err(e) => MetaHttpResponse::not_found(e),
    }
}

/// ListDestinations
#[utoipa::path(
    get,
    path = "/{org_id}/alerts/destinations",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "ListDestinations",
    summary = "List alert destinations",
    description = "Retrieves a list of all alert destinations configured for an organization. Optionally filter by module \
                   type (alert or pipeline) to get specific destination categories. Returns destination names, types, and \
                   basic configuration details to help administrators manage notification routing and review available \
                   delivery options. Destinations the caller may not PUT come with the URL cut to its origin and header \
                   values and credential metadata blanked.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("module" = Option<String>, Query, description = "Destination module filter, none, alert, or pipeline"),
        ("include_usage" = Option<bool>, Query, description = "When true, each destination carries the consumers that reference it"),
      ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(Vec<Destination>)),
        (status = 400, description = "Error",   content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Destinations", "operation": "list"})),
        ("x-o2-mcp" = json!({
            "enabled": true,
            "readOnlyHint": true,
            "description": "List all alert destinations",
            "category": "alerts",
            "summary_fields": ["name", "type", "template"]
        }))
    )
)]
pub async fn list_destinations(
    Path(org_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let module = query.get("module").map(|s| s.as_str());
    // Opt-in, mirroring ListAlerts' `include_dependencies`: off the hot list path by default.
    let include_usage = query.get("include_usage").is_some_and(|v| v == "true");

    let mut _permitted = None;
    // Get List of allowed objects
    #[cfg(feature = "enterprise")]
    {
        let user_id = &user_email.user_id;
        match openobserve_api_common::auth::validator::list_objects_for_user(
            &org_id,
            user_id,
            "GET",
            "destination",
        )
        .await
        {
            Ok(list) => {
                _permitted = list;
            }
            Err(e) => {
                return openobserve_core::authz::unavailable::list_error_response(&e);
            }
        }
        // Get List of allowed objects ends
    }

    match destinations::list(&org_id, module, _permitted).await {
        Ok(data) => {
            let mut items: Vec<Destination> = data.into_iter().map(Destination::from).collect();
            if let Err(err) = redact_unwritable(&org_id, &user_email.user_id, &mut items).await {
                return openobserve_core::authz::unavailable::unavailable_response(
                    openobserve_core::authz::unavailable::SITE_PERMISSION_CHECK,
                    err,
                );
            }
            if include_usage {
                // Same all_usage() the delete guard uses, attached only to this response's rows.
                match destinations::all_usage(&org_id).await {
                    Ok(mut by_destination) => {
                        for item in &mut items {
                            item.uses = Some(
                                by_destination
                                    .remove(&item.name)
                                    .unwrap_or_default()
                                    .into_iter()
                                    .map(DestinationUseResponse::from)
                                    .collect(),
                            );
                        }
                    }
                    Err(e) => return MetaHttpResponse::bad_request(e),
                }
            }
            MetaHttpResponse::json(items)
        }
        Err(e) => MetaHttpResponse::bad_request(e),
    }
}

/// DeleteDestination
#[utoipa::path(
    delete,
    path = "/{org_id}/alerts/destinations/{destination_name}",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "DeleteAlertDestination",
    summary = "Delete alert destination",
    description = "Removes an alert destination configuration from the organization. The destination must not be in use by \
                   any alert, pipeline, synthetic check, escalation policy, team channel, composite alert, or \
                   anomaly detection config before deletion. Once deleted, any alerts previously configured to use \
                   this destination will need to be updated with alternative notification methods to continue functioning.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("destination_name" = String, Path, description = "Destination name"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 409, description = "Conflict", content_type = "application/json", body = ()),
        (status = 404, description = "NotFound",  content_type = "application/json", body = ()),
        (status = 500, description = "Failure",   content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Destinations", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Delete alert destination", "category": "alerts", "requires_confirmation": true}))
    )
)]
pub async fn delete_destination(Path((org_id, name)): Path<(String, String)>) -> Response {
    match destinations::delete(&org_id, &name).await {
        Ok(_) => MetaHttpResponse::ok("Alert destination deleted"),
        Err(e) => destination_error_response(e),
    }
}

/// DeleteDestinationBulk
#[utoipa::path(
    delete,
    path = "/{org_id}/alerts/destinations/bulk",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "DeleteAlertDestinationBulk",
    summary = "Delete multiple alert destination",
    description = "Removes multiple alert destination configuration from the organization. The destinations must not be in use by \
                   any alert, pipeline, synthetic check, escalation policy, team channel, composite alert, or \
                   anomaly detection config before deletion. Once deleted, any alerts previously configured to use \
                   these destination will need to be updated with alternative notification methods to continue functioning.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = BulkDeleteRequest, description = "Destination ids", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = BulkDeleteResponse),
        (status = 500, description = "Failure",   content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Destinations", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_destination_bulk(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<BulkDeleteRequest>,
) -> Response {
    let _user_id = user_email.user_id;

    #[cfg(feature = "enterprise")]
    for name in &req.ids {
        let answer = openobserve_core::auth::try_check_permissions(
            name,
            &org_id,
            &_user_id,
            "destinations",
            "DELETE",
            None,
            false,
            false,
            true,
        )
        .await;
        if let Err(res) = require_permission(answer, "Unauthorized Access") {
            return res;
        }
    }

    let mut successful = Vec::with_capacity(req.ids.len());
    let mut unsuccessful = Vec::with_capacity(req.ids.len());
    let mut err = None;

    for name in req.ids {
        match destinations::delete(&org_id, &name).await {
            Ok(_) => {
                successful.push(name);
            }
            Err(e) => {
                log::error!("error deleting destination {org_id}/{name} : {e}");
                unsuccessful.push(name);
                err = Some(e.to_string());
            }
        }
    }
    let deleted = successful.iter().map(|id| (ObjectType::Destination, id));
    bulk_change(&org_id, ChangeAction::Delete, deleted).attach(MetaHttpResponse::json(
        BulkDeleteResponse {
            successful,
            unsuccessful,
            err,
        },
    ))
}

/// ListPrebuiltDestinations
#[utoipa::path(
    get,
    path = "/{org_id}/alerts/destinations/prebuilt",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "ListPrebuiltDestinations",
    summary = "List prebuilt alert destination templates",
    description = "Retrieves a list of prebuilt alert destination templates that can be used as starting points \
                   for creating alert destinations. These templates include popular services like Slack, Microsoft \
                   Teams, PagerDuty, Discord, and generic webhooks with preconfigured settings. Users can customize \
                   these templates with their own URLs and credentials to quickly set up alert notifications.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
      ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(Vec<Destination>)),
        (status = 400, description = "Error",   content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Destinations", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false, "description": "List prebuilt alert destination templates", "category": "alerts"}))
    )
)]
pub async fn list_prebuilt_destinations(Path(org_id): Path<String>) -> Response {
    // Get prebuilt destinations from config and set the org_id
    let prebuilt_destinations = config::meta::destinations::Destination::prebuilt_destinations()
        .into_iter()
        .map(|mut dest| {
            dest.org_id = org_id.clone();
            Destination::from(dest)
        })
        .collect::<Vec<_>>();

    MetaHttpResponse::json(prebuilt_destinations)
}

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
pub struct TestSendRequest {
    /// A draft content-template spec to test-send. Exactly one of
    /// `definition` / `template_name` must be set.
    pub definition: Option<ContentSpec>,
    /// The name of an already-saved template to test-send. Exactly one of
    /// `definition` / `template_name` must be set.
    pub template_name: Option<String>,
    /// Which producer's sample to render with; absent means alert.
    #[serde(default)]
    pub kind: config::meta::alerts::notification_kind::NotificationKind,
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
pub struct TestSendResponse {
    pub success: bool,
    pub message: String,
}

/// TestSendNotification
///
/// **Safety note:** this posts a REAL message to the destination's real
/// channel — a Slack channel, a PagerDuty service, an inbox — marked
/// `[TEST] `. It is gated on destination WRITE (not template read), so
/// reading a template can never by itself grant the ability to post into a
/// channel, and it is rate-capped per user.
#[utoipa::path(
    post,
    path = "/{org_id}/alerts/destinations/{destination_name}/test_send",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "TestSendNotification",
    summary = "Test-send a content template to a real destination",
    description = "Renders a content-template definition (draft, via `definition`, or saved, via `template_name`) \
                   against a deterministic synthetic sample and DISPATCHES it to the named destination's real \
                   channel, with every title/subject prefixed `[TEST] `. Requires destination write permission. \
                   Rate-capped per user (`ZO_ALERT_TEST_SEND_PER_MINUTE`, default 6/min); only a request that reaches dispatch counts, \
                   and an exceeded cap returns 429 with a `Retry-After` header.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("destination_name" = String, Path, description = "Destination name"),
    ),
    request_body(content = inline(TestSendRequest), description = "Test-send request data", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(TestSendResponse)),
        (status = 400, description = "Error",   content_type = "application/json", body = ()),
        (status = 403, description = "Forbidden", content_type = "application/json", body = ()),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
        (status = 429, description = "Rate limited", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Destinations", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn test_send(
    Path((org_id, destination_name)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<TestSendRequest>,
) -> Response {
    let user_id = &user_email.user_id;

    // Permission: destination WRITE, not template read — reading a template
    // must never by itself grant the ability to post into a channel.
    // `use_self_parent` lets an org-wide `_all_` grant count, as in `can_write_destination`.
    #[cfg(feature = "enterprise")]
    {
        let answer = openobserve_core::auth::try_check_permissions(
            &destination_name,
            &org_id,
            user_id,
            "destinations",
            "PUT",
            None,
            false,
            false,
            true,
        )
        .await;
        if let Err(res) = require_permission(answer, "Unauthorized Access") {
            return res;
        }
    }

    // Exactly one of definition / template_name.
    let spec = match (&req.definition, &req.template_name) {
        (Some(_), Some(_)) => {
            return MetaHttpResponse::bad_request(
                "Exactly one of `definition` or `template_name` must be set, not both",
            );
        }
        (None, None) => {
            return MetaHttpResponse::bad_request(
                "Exactly one of `definition` or `template_name` must be set",
            );
        }
        (Some(definition), None) => definition.clone(),
        (None, Some(template_name)) => {
            let template = match db::alerts::templates::get(&org_id, template_name).await {
                Ok(t) => t,
                Err(_) => {
                    return MetaHttpResponse::not_found(format!(
                        "Template {template_name} not found"
                    ));
                }
            };
            // A Custom body would parse as an all-default spec and send a blank card.
            if template.kind != config::meta::destinations::TemplateKind::Content {
                return MetaHttpResponse::bad_request(format!(
                    "Template {template_name} is not a valid content template"
                ));
            }
            match db::alerts::templates::get_parsed_content(&template) {
                Ok(spec) => (*spec).clone(),
                Err(e) => {
                    return MetaHttpResponse::bad_request(format!(
                        "Template {template_name} is not a valid content template: {e}"
                    ));
                }
            }
        }
    };

    let dest = match destinations::get(&org_id, &destination_name).await {
        Ok(d) => d,
        Err(e) => return destination_error_response(e),
    };
    let Module::Alert {
        destination_type, ..
    } = &dest.module
    else {
        return MetaHttpResponse::bad_request("Test-send is only supported for alert destinations");
    };

    // Rate cap: per-user, config `ZO_ALERT_TEST_SEND_PER_MINUTE` (default 6), charged in core
    // just before dispatch.
    let sent = core_test_send(
        &org_id,
        user_id,
        &destination_name,
        destination_type,
        &spec,
        req.kind,
    );
    match sent.await {
        Ok(message) => MetaHttpResponse::json(TestSendResponse {
            success: true,
            message,
        }),
        Err(e) => test_send_error_response(e),
    }
}

/// A rate-limited test-send is a 429 that says when to retry; every other failure is a 400.
fn test_send_error_response(e: TestSendError) -> Response {
    match e {
        TestSendError::RateLimited { retry_after_secs } => {
            MetaHttpResponse::too_many_requests_retry_after(e.to_string(), retry_after_secs)
        }
        TestSendError::SecretRef(refused) => secret_ref_response(refused.0, &e.to_string()),
        e => MetaHttpResponse::bad_request(e.to_string()),
    }
}

fn with_etag(mut response: Response, revision: &str) -> Response {
    if let Ok(tag) = axum::http::HeaderValue::from_str(&format!("\"{revision}\"")) {
        response.headers_mut().insert(axum::http::header::ETAG, tag);
    }
    response
}

/// The URL and headers can post as the org, so only a destination writer reads them whole.
async fn can_write_destination(
    org_id: &str,
    user_id: &str,
    name: &str,
) -> Result<bool, AuthzUnavailable> {
    #[cfg(feature = "enterprise")]
    {
        openobserve_core::auth::try_check_permissions(
            name,
            org_id,
            user_id,
            "destinations",
            "PUT",
            None,
            false,
            false,
            true,
        )
        .await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, user_id, name);
        Ok(true)
    }
}

/// Asked by the handlers, as the route table can hold only one permission per route.
async fn can_test_destination(
    org_id: &str,
    user_id: &str,
    name: &str,
) -> Result<bool, AuthzUnavailable> {
    either_allows(
        can_write_destination(org_id, user_id, name),
        allowed_on_every_destination(org_id, user_id, "POST"),
    )
    .await
}

async fn either_allows(
    first: impl Future<Output = Result<bool, AuthzUnavailable>>,
    second: impl Future<Output = Result<bool, AuthzUnavailable>>,
) -> Result<bool, AuthzUnavailable> {
    Ok(first.await? || second.await?)
}

/// Blanks the secrets of each destination the caller may not PUT, with one org-wide check first.
async fn redact_unwritable(
    org_id: &str,
    user_id: &str,
    items: &mut [Destination],
) -> Result<(), AuthzUnavailable> {
    let names: Vec<String> = items
        .iter()
        .filter(|d| d.has_secrets())
        .map(|d| d.name.clone())
        .collect();
    let writable = openobserve_core::authz::unavailable::writable_ids(
        names,
        allowed_on_every_destination(org_id, user_id, "PUT"),
        |name| async move { can_write_destination(org_id, user_id, &name).await },
    )
    .await?;
    let Some(writable) = writable else {
        return Ok(());
    };
    for item in items
        .iter_mut()
        .filter(|d| d.has_secrets() && !writable.contains(&d.name))
    {
        item.redact_secrets();
    }
    Ok(())
}

/// One check for standard roles and `_all_` grants.
async fn allowed_on_every_destination(
    org_id: &str,
    user_id: &str,
    method: &str,
) -> Result<bool, AuthzUnavailable> {
    #[cfg(feature = "enterprise")]
    {
        openobserve_core::auth::try_check_permissions(
            org_id,
            org_id,
            user_id,
            "destinations",
            method,
            None,
            true,
            false,
            false,
        )
        .await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, user_id, method);
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use std::future::Future;

    use axum::{Json, extract::Path, http::StatusCode};
    use db::alerts::destinations::DestinationError;
    use openobserve_core::{
        authz::unavailable::{AuthzUnavailable, UnavailableReason},
        http::destination_error_response,
    };

    use super::{
        Headers, TestDestinationRequest, UserEmail, either_allows, jira, named_jira_setup,
        saved_token_refusal, secret_headers, send_test_request, test_destination,
        test_named_destination,
    };
    use crate::{
        models::destinations::DestinationType,
        request::{OutboundAudit, OutboundOutcome},
    };

    fn status(err: DestinationError) -> StatusCode {
        destination_error_response(err).status()
    }

    /// Runs the test at `path` once per env set, each in a child process, as the URL policy is
    /// read once per process.
    fn isolated<F: Future<Output = ()>>(
        path: &str,
        env_sets: &[&[(&str, &str)]],
        task: impl FnOnce() -> F,
    ) {
        let test = path.split_once("::").map_or(path, |(_, test)| test);
        if std::env::var("O2_SSRF_ISOLATED_TEST").as_deref() == Ok(test) {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(task());
            return;
        }
        for envs in env_sets {
            let mut command = std::process::Command::new(std::env::current_exe().unwrap());
            for (name, _) in std::env::vars().filter(|(name, _)| name.contains("SSRF")) {
                command.env_remove(name);
            }
            let output = command
                .args(["--exact", test, "--nocapture"])
                .env("O2_SSRF_ISOLATED_TEST", test)
                .envs(envs.iter().copied())
                .output()
                .unwrap();
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(
                output.status.success() && stdout.contains("1 passed"),
                "{test} failed in its child process with {envs:?}:\n{stdout}\n{}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
    }

    fn get_request(url: String) -> TestDestinationRequest {
        TestDestinationRequest {
            url,
            method: Some("GET".to_string()),
            headers: None,
            body: None,
            skip_tls_verify: None,
            destination_type: DestinationType::Http,
            recipients: None,
            template: None,
            slack_app: None,
            metadata: None,
            name: None,
        }
    }

    /// The JSON and audit target a destination test of `url` returns.
    async fn tested(url: String) -> (serde_json::Value, Option<OutboundAudit>) {
        let req = get_request(url);
        let user = Headers(UserEmail {
            user_id: "tester@example.com".to_string(),
        });
        let mut resp = test_destination(Path("default".to_string()), user, Json(req)).await;
        let target = resp.extensions_mut().remove::<OutboundAudit>();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        (serde_json::from_slice(&bytes).unwrap(), target)
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn a_writer_s_etag_follows_the_stored_row_past_a_stale_cache() {
        use config::meta::destinations::{
            Destination as Stored, DestinationType as Kind, Endpoint, Module,
        };

        use super::get_destination;
        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return;
        }
        infra::db_init().await.expect("meta store");
        infra::table::migrate().await.expect("migrations");
        let org = format!("etag_{}", config::ider::ksuid().to_lowercase());
        let hook = |url: &str| Stored {
            org_id: org.clone(),
            name: "hook".to_string(),
            module: Module::Alert {
                template: None,
                destination_type: Kind::Http(Endpoint {
                    url: url.to_string(),
                    ..Default::default()
                }),
            },
            ..Default::default()
        };
        infra::table::destinations::put(hook("https://hooks.example.com/new"))
            .await
            .unwrap();
        let stored = infra::table::destinations::get(&org, "hook")
            .await
            .unwrap()
            .unwrap();
        let stale = hook("https://hooks.example.com/old");
        assert_ne!(stale.revision(), stored.revision());
        common::infra::config::DESTINATIONS.insert(format!("{org}/hook"), stale);

        let user = Headers(UserEmail {
            user_id: "writer@example.com".to_string(),
        });
        let resp = get_destination(Path((org.clone(), "hook".to_string())), user).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let tag = resp.headers()[axum::http::header::ETAG].to_str().unwrap();
        assert_eq!(tag, format!("\"{}\"", stored.revision()));
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["url"], "https://hooks.example.com/new", "{body}");
        common::infra::config::DESTINATIONS.remove(&format!("{org}/hook"));
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_form_test_checks_its_header_refs_for_the_caller_before_any_fetch() {
        use o2_enterprise::enterprise::secret_store::test_utils::{
            as_member, fetch_audits, licensed, local_secret, meta_store,
        };
        if !meta_store().await {
            return;
        }
        let org = format!("dt_{}", config::ider::ksuid().to_lowercase());
        local_secret(&org, "HOOK_KEY", "key-1234").await;
        let req = TestDestinationRequest {
            url: "https://hooks.example.com/x".to_string(),
            method: Some("POST".to_string()),
            headers: Some([("X-Key".to_string(), "{{secrets.HOOK_KEY}}".to_string())].into()),
            body: None,
            skip_tls_verify: None,
            destination_type: DestinationType::Http,
            recipients: None,
            template: None,
            slack_app: None,
            metadata: None,
            name: None,
        };
        let user = Headers(UserEmail {
            user_id: "member@example.com".to_string(),
        });
        let tested = test_destination(Path(org), user, Json(req));
        let (resp, audits) = licensed(fetch_audits(as_member(tested))).await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["secret_error"], "use_denied");
        assert!(audits.is_empty(), "{audits:?}");
    }

    /// A form Test of `url` with `headers` and `metadata`, named `name`, and its JSON body.
    #[cfg(feature = "enterprise")]
    async fn form_test(
        org: &str,
        url: &str,
        headers: Option<std::collections::HashMap<String, String>>,
        metadata: Option<std::collections::HashMap<String, String>>,
        name: Option<&str>,
    ) -> (StatusCode, serde_json::Value) {
        let req = TestDestinationRequest {
            url: url.to_string(),
            method: Some("POST".to_string()),
            headers,
            body: Some(r#"{"routing_key":"{routing_key}"}"#.to_string()),
            skip_tls_verify: None,
            destination_type: DestinationType::Http,
            recipients: None,
            template: None,
            slack_app: None,
            metadata,
            name: name.map(str::to_string),
        };
        let user = Headers(UserEmail {
            user_id: "member@example.com".to_string(),
        });
        let resp = test_destination(Path(org.to_string()), user, Json(req)).await;
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, serde_json::from_slice(&bytes).unwrap())
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_named_form_test_keeps_the_refs_its_saved_destination_was_checked_with() {
        use config::meta::destinations::{
            Destination as Stored, DestinationType as Kind, Endpoint, Module,
        };
        use o2_enterprise::enterprise::secret_store::test_utils::{
            as_member, licensed, local_secret, meta_store, save_destination_refs,
        };
        if !meta_store().await {
            return;
        }
        let org = format!("dt_{}", config::ider::ksuid().to_lowercase());
        local_secret(&org, "HOOK_KEY", "key-1234").await;
        // The send to loopback port 9 fails at once, after every ref check has run.
        let url = "https://127.0.0.1:9/x";
        let headers: std::collections::HashMap<String, String> =
            [("X-Key".to_string(), "{{secrets.HOOK_KEY}}".to_string())].into();
        let saved = Stored {
            org_id: org.clone(),
            name: "hook".to_string(),
            module: Module::Alert {
                template: None,
                destination_type: Kind::Http(Endpoint {
                    url: url.to_string(),
                    headers: Some(headers.clone().into_iter().collect()),
                    ..Default::default()
                }),
            },
            ..Default::default()
        };
        save_destination_refs(&org, &saved).await;
        infra::table::destinations::put(saved).await.unwrap();

        let elsewhere = "https://127.0.0.2:9/x";
        for (url, name, refused) in [
            (url, None, true),
            (url, Some(""), true),
            (elsewhere, Some("hook"), true),
            (url, Some("hook"), false),
        ] {
            let tested = form_test(&org, url, Some(headers.clone()), None, name);
            let (status, body) = licensed(as_member(tested)).await;
            if refused {
                assert_eq!(status, StatusCode::FORBIDDEN, "{name:?}: {body}");
                assert_eq!(body["secret_error"], "use_denied", "{name:?}: {body}");
            } else {
                assert_eq!(status, StatusCode::OK, "{name:?}: {body}");
                assert!(body.get("secret_error").is_none(), "{body}");
                assert!(!body.to_string().contains("key-1234"), "{body}");
            }
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_named_test_checks_refs_as_the_destination_in_the_path_not_the_body() {
        use config::meta::destinations::{
            Destination as Stored, DestinationType as Kind, Endpoint, Module,
        };
        use o2_enterprise::enterprise::secret_store::test_utils::{
            as_member, licensed, local_secret, meta_store, save_destination_refs,
        };
        if !meta_store().await {
            return;
        }
        let org = format!("dt_{}", config::ider::ksuid().to_lowercase());
        local_secret(&org, "HOOK_KEY", "key-1234").await;
        let url = "https://127.0.0.1:9/x";
        let with_ref = [("X-Key".to_string(), "{{secrets.HOOK_KEY}}".to_string())];
        for (name, headers) in [("hook", Some(with_ref.into())), ("plain", None)] {
            let saved = Stored {
                org_id: org.clone(),
                name: name.to_string(),
                module: Module::Alert {
                    template: None,
                    destination_type: Kind::Http(Endpoint {
                        url: url.to_string(),
                        headers,
                        ..Default::default()
                    }),
                },
                ..Default::default()
            };
            save_destination_refs(&org, &saved).await;
            infra::table::destinations::put(saved).await.unwrap();
        }

        for (path, body_name, expected) in [
            ("plain", "hook", StatusCode::FORBIDDEN),
            ("hook", "plain", StatusCode::OK),
            ("hook", "", StatusCode::OK),
        ] {
            let req = serde_json::from_value(serde_json::json!({
                "url": url,
                "headers": {"X-Key": "{{secrets.HOOK_KEY}}"},
                "name": body_name,
            }))
            .unwrap();
            let tested = test_named_destination(named(&org, path), tester(), Json(req));
            let status = licensed(as_member(tested)).await.status();
            assert_eq!(status, expected, "path {path}, body {body_name:?}");
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_form_test_resolves_a_ref_held_only_in_its_metadata() {
        use o2_enterprise::enterprise::secret_store::test_utils::{
            as_admin, as_member, fetch_audits, licensed, local_secret, meta_store,
        };
        if !meta_store().await {
            return;
        }
        let org = format!("dt_{}", config::ider::ksuid().to_lowercase());
        local_secret(&org, "PD_KEY", "pd-key-1234").await;
        let url = "https://127.0.0.1:9/v2/enqueue";
        let metadata =
            || Some([("routing_key".to_string(), "{{secrets.PD_KEY}}".to_string())].into());

        let denied = form_test(&org, url, None, metadata(), None);
        let ((status, body), audits) = licensed(fetch_audits(as_member(denied))).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        assert_eq!(body["secret_error"], "use_denied", "{body}");
        assert!(audits.is_empty(), "{audits:?}");

        let tested = form_test(&org, url, None, metadata(), None);
        let ((status, body), audits) = licensed(fetch_audits(as_admin(tested))).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body.get("secret_error").is_none(), "{body}");
        assert!(!body.to_string().contains("pd-key-1234"), "{body}");
        assert_eq!(audits.len(), 1, "{audits:?}");
        assert_eq!(audits[0]["slot"], "metadata.routing_key", "{audits:?}");
    }

    /// The port of a local server that answers every request with `reply`.
    async fn local_server(reply: String) -> u16 {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await;
                let _ = sock.write_all(reply.as_bytes()).await;
            }
        });
        port
    }

    /// What a destination test returns for a GET to a local server that answers `status_line`
    /// with the body `secret`, and the server's origin.
    async fn tested_secret_server(
        status_line: &str,
    ) -> (serde_json::Value, Option<OutboundAudit>, String) {
        let port = local_server(format!(
            "HTTP/1.1 {status_line}\r\nContent-Length: 6\r\n\r\nsecret"
        ))
        .await;
        let (res, target) = tested(format!("http://user:pw@127.0.0.1:{port}/x?token=abc")).await;
        (res, target, format!("http://127.0.0.1:{port}"))
    }

    #[test]
    fn test_destination_test_returns_status_only() {
        isolated(
            concat!(
                module_path!(),
                "::test_destination_test_returns_status_only"
            ),
            &[
                &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
                &[("ZO_SKIP_SSRF_CHECKS", "true")],
            ],
            || async {
                for (status_line, code) in [("200 OK", 200), ("503 Service Unavailable", 503)] {
                    let (res, target, origin) = tested_secret_server(status_line).await;
                    assert_eq!(
                        target,
                        Some(OutboundAudit(format!("{origin} HTTP {code}"))),
                        "{res}"
                    );
                    assert!(!res.to_string().contains("secret"), "{res}");
                    assert_eq!(res["statusCode"], code, "{res}");
                    assert_eq!(res["success"], code == 200, "{res}");
                    let error = res["error"].as_str();
                    assert_eq!(error.is_none(), code == 200, "{res}");
                    assert!(error.is_none_or(|e| e.contains("503")), "{res}");
                }
            },
        );
    }

    #[test]
    fn a_form_test_explains_a_refused_servicenow_sign_in_and_no_other_refusal() {
        use config::meta::servicenow::SignIn;
        isolated(
            concat!(
                module_path!(),
                "::a_form_test_explains_a_refused_servicenow_sign_in_and_no_other_refusal"
            ),
            &[&[
                ("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32"),
                ("ZO_SSRF_ALLOW_LOOPBACK", "true"),
            ]],
            || async {
                let refused = "HTTP/1.1 401 Unauthorized\r\nContent-Length: 6\r\n\r\nsecret";
                let port = local_server(refused.to_string()).await;
                let req = get_request(format!("http://127.0.0.1:{port}/x"));
                for (sign_in, expected) in [
                    (Some(SignIn::Basic), "snc_basic_auth_api_access"),
                    (Some(SignIn::ApiKey), "REST API access policy"),
                    (None, "The destination answered with HTTP 401"),
                ] {
                    let (res, _) = send_test_request("default", &req, sign_in).await;
                    let error = res.error.unwrap();
                    assert!(error.contains(expected), "{sign_in:?}: {error}");
                    assert!(!error.contains("secret"), "{error}");
                    assert_eq!(res.status_code, Some(401));
                }
            },
        );
    }

    #[test]
    fn a_blocked_destination_test_still_records_where_it_tried_to_go() {
        isolated(
            concat!(
                module_path!(),
                "::a_blocked_destination_test_still_records_where_it_tried_to_go"
            ),
            &[&[]],
            || async {
                let (res, target) =
                    tested("http://user:pw@169.254.169.254:9/x?token=abc".into()).await;
                assert_eq!(res["success"], false, "{res}");
                assert_eq!(
                    target,
                    Some(OutboundAudit(
                        "http://169.254.169.254:9 blocked".to_string()
                    ))
                );
                let (_, target) = tested(String::new()).await;
                assert_eq!(target, None, "an empty URL calls nothing");
            },
        );
    }

    #[test]
    fn a_form_test_posts_to_the_rendered_url_of_its_send_and_never_shows_it() {
        isolated(
            concat!(
                module_path!(),
                "::a_form_test_posts_to_the_rendered_url_of_its_send_and_never_shows_it"
            ),
            &[&[
                ("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32"),
                ("ZO_SSRF_ALLOW_LOOPBACK", "true"),
            ]],
            || async {
                use std::sync::{Arc, Mutex};

                use openobserve_core::alerts::notifications::secret_headers::Sent;
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                const VALUE: &str = "hook-path-1234";
                let seen = Arc::new(Mutex::new(Vec::<String>::new()));
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let port = listener.local_addr().unwrap().port();
                let kept = seen.clone();
                tokio::spawn(async move {
                    while let Ok((mut sock, _)) = listener.accept().await {
                        let mut buf = vec![0u8; 65536];
                        let n = sock.read(&mut buf).await.unwrap_or(0);
                        let request = String::from_utf8_lossy(&buf[..n]).into_owned();
                        let line = request.lines().next().unwrap_or_default().to_string();
                        kept.lock().unwrap().push(request);
                        let status = if line.contains(VALUE) { 200 } else { 404 };
                        let reply = format!(
                            "HTTP/1.1 {status} X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        );
                        let _ = sock.write_all(reply.as_bytes()).await;
                    }
                });
                let template = format!("http://127.0.0.1:{port}/hook/{{{{secrets.P}}}}");
                let req = TestDestinationRequest {
                    url: template.clone(),
                    method: Some("POST".to_string()),
                    headers: None,
                    body: None,
                    skip_tls_verify: None,
                    destination_type: DestinationType::Http,
                    recipients: None,
                    template: None,
                    slack_app: None,
                    metadata: None,
                    name: None,
                };
                let (unresolved, outcome) = send_test_request("default", &req, None).await;
                assert_eq!(outcome, OutboundOutcome::NotSent, "{unresolved:?}");
                assert!(seen.lock().unwrap().is_empty(), "a template is never sent");

                let rendered =
                    config::meta::secret_refs::render_url_template(&template, |_| Some(VALUE))
                        .unwrap();
                let sent = Arc::new(Sent::with_url(
                    infra::redact::Redactor::for_attempt([VALUE]),
                    template,
                    rendered,
                ));
                let (res, outcome) =
                    secret_headers::scoped(&sent, send_test_request("default", &req, None)).await;
                assert_eq!(outcome, OutboundOutcome::Status(200), "{res:?}");
                assert!(res.success);
                let requests = seen.lock().unwrap().clone();
                assert!(
                    requests[0].starts_with(&format!("POST /hook/{VALUE} ")),
                    "{requests:?}"
                );
                assert!(!requests[0].to_lowercase().contains("referer"));
            },
        );
    }

    /// What a form test of `url` with `metadata` and `headers` returns.
    async fn tested_servicenow(
        url: &str,
        metadata: &[(&str, &str)],
        headers: &[(&str, &str)],
    ) -> (StatusCode, serde_json::Value) {
        let owned = |pairs: &[(&str, &str)]| {
            let pairs = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string()));
            Some(pairs.collect())
        };
        let req = TestDestinationRequest {
            url: url.to_string(),
            method: Some("POST".to_string()),
            headers: owned(headers),
            body: Some("{}".to_string()),
            skip_tls_verify: None,
            destination_type: DestinationType::Http,
            recipients: None,
            template: None,
            slack_app: None,
            metadata: owned(metadata),
            name: None,
        };
        let user = Headers(UserEmail {
            user_id: "u@example.com".to_string(),
        });
        let resp = test_destination(Path("default".to_string()), user, Json(req)).await;
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, serde_json::from_slice(&bytes).unwrap())
    }

    #[tokio::test]
    async fn a_servicenow_form_test_refuses_the_sign_in_a_save_refuses() {
        let secret = "{{secrets.SN}}";
        for (metadata, headers, field) in [
            (
                &[("servicenow_auth", "oauth")][..],
                &[][..],
                "servicenow_auth",
            ),
            (
                &[
                    ("servicenow_auth", "basic"),
                    ("servicenow_username", "a:b"),
                    ("servicenow_password", secret),
                ][..],
                &[][..],
                "servicenow_username",
            ),
            (
                &[("servicenow_password", secret)][..],
                &[][..],
                "servicenow_password",
            ),
            (
                &[("servicenow_auth", "api_key")][..],
                &[("x-sn-apikey", "typed")][..],
                "x-sn-apikey",
            ),
            (
                &[("servicenow_auth", "api_key")][..],
                &[("X-SN-ApiKey ", secret)][..],
                "spaces",
            ),
        ] {
            let url = "https://acme.service-now.invalid/incident";
            let (status, body) = tested_servicenow(url, metadata, headers).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{field}: {body}");
            assert!(
                body["message"].as_str().unwrap().contains(field),
                "{field}: {body}"
            );
        }
    }

    #[cfg(not(feature = "enterprise"))]
    #[test]
    fn a_servicenow_form_test_without_a_store_sends_nothing() {
        isolated(
            concat!(
                module_path!(),
                "::a_servicenow_form_test_without_a_store_sends_nothing"
            ),
            &[&[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")]],
            || async {
                let ok = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n".to_string();
                let url = format!("http://127.0.0.1:{}/", local_server(ok).await);
                let secret = "{{secrets.SN}}";
                let basic = [
                    ("servicenow_auth", "basic"),
                    ("servicenow_username", "abcd"),
                    ("servicenow_password", secret),
                ];
                for (metadata, headers) in [
                    (&basic[..], &[][..]),
                    (
                        &[("servicenow_auth", "api_key")][..],
                        &[("x-sn-apikey", secret)][..],
                    ),
                ] {
                    let (status, body) = tested_servicenow(&url, metadata, headers).await;
                    assert_eq!(status, StatusCode::OK, "{body}");
                    assert_eq!(
                        body["success"], false,
                        "the server would answer 200: {body}"
                    );
                    let error = body["error"].as_str().unwrap();
                    assert!(error.contains("not resolved"), "{body}");
                }
                let (_, body) = tested_servicenow(&url, &[], &[]).await;
                assert_eq!(body["success"], true, "no sign-in tests as before: {body}");
            },
        );
    }

    #[test]
    fn test_destination_test_reports_a_redirect_without_following_it() {
        isolated(
            concat!(
                module_path!(),
                "::test_destination_test_reports_a_redirect_without_following_it"
            ),
            &[
                &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
                &[("ZO_SKIP_SSRF_CHECKS", "true")],
                &[("ZO_SSRF_ALLOW_LOOPBACK", "true")],
            ],
            || async {
                let ok = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n".to_string();
                let reachable = format!("http://127.0.0.1:{}/", local_server(ok).await);
                let metadata = "http://169.254.169.254/latest".to_string();
                for (code, location) in [
                    (301, &reachable),
                    (302, &metadata),
                    (307, &reachable),
                    (308, &reachable),
                ] {
                    let status_line = format!("{code} Redirect\r\nLocation: {location}");
                    let (res, target, origin) = tested_secret_server(&status_line).await;
                    assert_eq!(
                        target,
                        Some(OutboundAudit(format!("{origin} HTTP {code}"))),
                        "{res}"
                    );
                    assert_eq!(res["statusCode"], code, "{res}");
                    assert_eq!(res["success"], false, "{res}");
                    let expected = format!("The destination answered with HTTP {code}");
                    assert_eq!(res["error"], expected.as_str(), "{res}");
                }
            },
        );
    }

    // 404 Not Found
    #[test]
    fn test_not_found_is_not_found() {
        assert_eq!(status(DestinationError::NotFound), StatusCode::NOT_FOUND);
    }

    // 409 Conflict
    #[test]
    fn test_in_use_is_conflict() {
        assert_eq!(
            status(DestinationError::InUse(
                "'x' is used by 1 alert".to_string()
            )),
            StatusCode::CONFLICT
        );
    }

    // 400 Bad Request
    #[test]
    fn test_unsupported_type_is_bad_request() {
        assert_eq!(
            status(DestinationError::UnsupportedType),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_empty_name_is_bad_request() {
        assert_eq!(status(DestinationError::EmptyName), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn test_invalid_name_is_bad_request() {
        assert_eq!(
            status(DestinationError::InvalidName),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_empty_url_is_bad_request() {
        assert_eq!(status(DestinationError::EmptyUrl), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn test_invalid_sns_is_bad_request() {
        assert_eq!(
            status(DestinationError::InvalidSns),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_empty_email_is_bad_request() {
        assert_eq!(
            status(DestinationError::EmptyEmail),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_user_not_permitted_is_bad_request() {
        assert_eq!(
            status(DestinationError::UserNotPermitted("a@x.com".to_string())),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_smtp_unavailable_is_bad_request() {
        assert_eq!(
            status(DestinationError::SMTPUnavailable),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_template_not_found_is_bad_request() {
        assert_eq!(
            status(DestinationError::TemplateNotFound),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_empty_pipeline_id_is_bad_request() {
        assert_eq!(
            status(DestinationError::EmptyPipelineId),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_already_exists_is_bad_request() {
        assert_eq!(
            status(DestinationError::AlreadyExists),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_not_supported_alert_destination_type_is_bad_request() {
        assert_eq!(
            status(DestinationError::NotSupportedAlertDestinationType),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_prebuilt_template_not_found_is_bad_request() {
        assert_eq!(
            status(DestinationError::PrebuiltTemplateNotFound(
                "email".to_string()
            )),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_jira_token_refusals_are_bad_request() {
        assert_eq!(
            status(DestinationError::JiraTokenMissing),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            status(DestinationError::JiraTokenChanged),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            status(DestinationError::JiraAlertsUnsupported(
                "'x' cannot become a Jira destination".to_string()
            )),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_servicenow_sign_in_refusal_is_bad_request() {
        assert_eq!(
            status(DestinationError::ServiceNowSignIn(
                "servicenow_auth must be basic or api_key.".to_string()
            )),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_email_send_failed_is_bad_request() {
        assert_eq!(
            status(DestinationError::EmailSendFailed("timeout".to_string())),
            StatusCode::BAD_REQUEST
        );
    }

    fn tester() -> Headers<UserEmail> {
        let user_id = "tester@example.com".to_string();
        common::infra::config::ORG_USERS.insert(
            format!("{}/{user_id}", config::DEFAULT_ORG),
            infra::table::org_users::OrgUserRecord {
                role: config::meta::user::UserRole::Root,
                token: String::new(),
                rum_token: None,
                org_id: config::DEFAULT_ORG.to_string(),
                email: user_id.clone(),
                created_at: 0,
                allow_static_token: false,
            },
        );
        Headers(UserEmail { user_id })
    }

    fn named(org: &str, name: &str) -> Path<(String, String)> {
        Path((org.to_string(), name.to_string()))
    }

    fn jira_req(url: &str, token: &str, destination: Option<&str>) -> Json<jira::SetupRequest> {
        Json(
            serde_json::from_value(serde_json::json!({
                "url": url, "deployment": "data_center", "token": token,
                "destination": destination, "action": "connect",
            }))
            .unwrap(),
        )
    }

    /// Caches a saved Jira destination, so the handlers find it without a database.
    fn cache_jira(org: &str, name: &str, url: &str, token: &str) {
        use config::meta::destinations::{
            Destination, DestinationType as Kind, Endpoint, HTTPType, Module,
        };
        let endpoint = Endpoint {
            url: url.to_string(),
            method: HTTPType::POST,
            headers: Some([("Authorization".to_string(), format!("Bearer {token}"))].into()),
            destination_type: Some("jira".to_string()),
            metadata: [("jira_deployment".to_string(), "data_center".to_string())].into(),
            ..Default::default()
        };
        let saved = Destination {
            org_id: org.to_string(),
            name: name.to_string(),
            module: Module::Alert {
                template: None,
                destination_type: Kind::Http(endpoint),
            },
            ..Default::default()
        };
        common::infra::config::DESTINATIONS.insert(format!("{org}/{name}"), saved);
    }

    #[tokio::test]
    async fn the_named_test_routes_answer_404_for_a_destination_the_org_does_not_have() {
        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return;
        }
        infra::db_init().await.expect("meta store");
        infra::table::migrate().await.expect("migrations");
        cache_jira("other_org", "ops", "https://jira.example.com", "t");

        let req: TestDestinationRequest =
            serde_json::from_value(serde_json::json!({"url": "http://169.254.169.254/x"})).unwrap();
        let tested = test_named_destination(named("this_org", "ops"), tester(), Json(req)).await;
        assert_eq!(tested.status(), StatusCode::NOT_FOUND);
        assert!(tested.extensions().get::<OutboundAudit>().is_none());

        let typed = jira_req("http://169.254.169.254", "typed", None);
        let looked_up = named_jira_setup(named("this_org", "ops"), tester(), typed).await;
        assert_eq!(looked_up.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn testing_a_saved_destination_needs_update_or_create_and_an_outage_is_not_a_no() {
        let down = || Err(AuthzUnavailable::from(UnavailableReason::Timeout));
        for (update, create, expected) in [
            (Ok(true), Ok(false), Some(true)),
            (Ok(false), Ok(true), Some(true)),
            (Ok(true), down(), Some(true)),
            (Ok(false), Ok(false), Some(false)),
            (Ok(false), down(), None),
            (down(), Ok(true), None),
        ] {
            let answer = either_allows(async { update }, async { create }).await;
            assert_eq!(answer.ok(), expected, "{update:?} {create:?}");
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn the_named_test_routes_refuse_a_user_without_either_permission_before_any_lookup() {
        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return;
        }
        infra::db_init().await.expect("meta store");
        infra::table::migrate().await.expect("migrations");
        cache_jira("closed_org", "ops", "https://jira.example.com", "t");
        for name in ["ops", "missing"] {
            let stranger = || {
                Headers(UserEmail {
                    user_id: "stranger@example.com".to_string(),
                })
            };
            let req = serde_json::json!({"url": "http://169.254.169.254/x"});
            let req = Json(serde_json::from_value(req).unwrap());
            let tested = test_named_destination(named("closed_org", name), stranger(), req).await;
            assert_eq!(tested.status(), StatusCode::FORBIDDEN, "{name}");
            assert!(tested.extensions().get::<OutboundAudit>().is_none());

            let typed = jira_req("http://169.254.169.254", "typed", None);
            let looked_up = named_jira_setup(named("closed_org", name), stranger(), typed).await;
            assert_eq!(looked_up.status(), StatusCode::FORBIDDEN, "{name}");
        }
    }

    #[test]
    fn a_named_test_sends_the_form_values_through_the_shared_guard_and_audit() {
        isolated(
            concat!(
                module_path!(),
                "::a_named_test_sends_the_form_values_through_the_shared_guard_and_audit"
            ),
            &[&[]],
            || async {
                cache_jira("default", "ops", "https://jira.example.com", "t");
                let req: TestDestinationRequest = serde_json::from_value(
                    serde_json::json!({"url": "http://user:pw@169.254.169.254:9/x"}),
                )
                .unwrap();
                let mut resp =
                    test_named_destination(named("default", "ops"), tester(), Json(req)).await;
                assert_eq!(resp.status(), StatusCode::OK);
                assert_eq!(
                    resp.extensions_mut().remove::<OutboundAudit>(),
                    Some(OutboundAudit(
                        "http://169.254.169.254:9 blocked".to_string()
                    ))
                );
            },
        );
    }

    #[test]
    fn named_jira_setup_uses_only_the_saved_token_of_the_destination_in_the_path() {
        isolated(
            concat!(
                module_path!(),
                "::named_jira_setup_uses_only_the_saved_token_of_the_destination_in_the_path"
            ),
            &[&[("ZO_SKIP_SSRF_CHECKS", "true")]],
            || async {
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let url = format!("http://{}", listener.local_addr().unwrap());
                let (sent, mut requests) = tokio::sync::mpsc::unbounded_channel();
                tokio::spawn(async move {
                    while let Ok((mut sock, _)) = listener.accept().await {
                        let mut buf = vec![0u8; 8192];
                        let n = sock.read(&mut buf).await.unwrap_or(0);
                        let _ = sent.send(String::from_utf8_lossy(&buf[..n]).into_owned());
                        let reply =
                            "HTTP/1.1 500 X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                        let _ = sock.write_all(reply.as_bytes()).await;
                    }
                });
                cache_jira("default", "a", &url, "token-a");
                cache_jira("default", "b", &url, "token-b");
                for (token, body_destination, expected) in [
                    ("", None, "Bearer token-a"),
                    (" ", Some("b"), "Bearer token-a"),
                    ("typed", Some("b"), "Bearer typed"),
                ] {
                    let req = jira_req(&url, token, body_destination);
                    let resp = named_jira_setup(named("default", "a"), tester(), req).await;
                    let body = axum::body::to_bytes(resp.into_body(), usize::MAX).await;
                    let request = requests.try_recv().unwrap_or_else(|_| panic!("{body:?}"));
                    let authorization = request.lines().find_map(|line| {
                        let (name, value) = line.split_once(": ")?;
                        name.eq_ignore_ascii_case("authorization").then_some(value)
                    });
                    assert_eq!(authorization, Some(expected), "{body_destination:?}");
                }
            },
        );
    }

    #[tokio::test]
    async fn jira_setup_refuses_a_saved_token_the_caller_may_not_edit() {
        let req = |token: &str| -> jira::SetupRequest {
            serde_json::from_value(serde_json::json!({
                "url": "https://acme.atlassian.net", "deployment": "cloud",
                "email": "ops@acme.com", "token": token, "destination": "Jira OPS",
                "action": "test_issue",
            }))
            .unwrap()
        };
        let denied = saved_token_refusal(&req(" "), async |name: &str| {
            assert_eq!(name, "Jira OPS");
            Ok(false)
        })
        .await;
        assert_eq!(denied.map(|r| r.status()), Some(StatusCode::FORBIDDEN));
        let outage = AuthzUnavailable {
            reason: openobserve_core::authz::unavailable::UnavailableReason::Timeout,
        };
        let down = saved_token_refusal(&req(" "), async |_: &str| Err(outage)).await;
        assert_eq!(
            down.map(|r| r.status()),
            Some(StatusCode::SERVICE_UNAVAILABLE)
        );
        assert!(
            saved_token_refusal(&req(""), async |_: &str| Ok(true))
                .await
                .is_none()
        );
        // A typed token uses no saved one, so the org-level route check covers it.
        assert!(
            saved_token_refusal(&req("typed"), async |_: &str| Ok(false))
                .await
                .is_none()
        );
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn pipeline_destinations_are_refused_without_enterprise() {
        use std::collections::HashMap;

        use axum::extract::Query;
        use openobserve_api_common::extractors::Headers;
        use openobserve_core::auth::UserEmail;

        use super::{save_destination, update_destination};

        let args = |module: &str| {
            let query = HashMap::from([("module".to_string(), module.to_string())]);
            let user = UserEmail {
                user_id: "root@example.com".to_string(),
            };
            let dest =
                serde_json::from_value(serde_json::json!({"name": "d", "type": "sns"})).unwrap();
            (Query(query), Headers(user), Json(dest))
        };
        let path = || Path("default".to_string());
        let named = || Path(("default".to_string(), "d".to_string()));
        let refusal = async |resp: axum::response::Response| {
            let status = resp.status();
            let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            let says_oss = String::from_utf8_lossy(&body).contains("open source version");
            (status, says_oss)
        };
        for (module, expected) in [
            ("pipeline", (StatusCode::FORBIDDEN, true)),
            ("alert", (StatusCode::BAD_REQUEST, false)),
        ] {
            let (query, user, dest) = args(module);
            let saved = refusal(save_destination(path(), query, user, dest).await).await;
            assert_eq!(saved, expected, "save module={module}");
            let (query, user, dest) = args(module);
            let updated =
                refusal(update_destination(named(), query, user, Default::default(), dest).await)
                    .await;
            assert_eq!(updated, expected, "update module={module}");
        }
    }

    #[test]
    fn a_rate_limited_test_send_is_a_429_with_retry_after_and_others_a_400() {
        use openobserve_core::alerts::notifications::TestSendError;

        let limited = super::test_send_error_response(TestSendError::RateLimited {
            retry_after_secs: 42,
        });
        assert_eq!(limited.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(limited.headers()[axum::http::header::RETRY_AFTER], "42");

        let skipped = super::test_send_error_response(TestSendError::PlatformSkipped(
            config::meta::alerts::notification_kind::NotificationKind::Downtime,
        ));
        assert_eq!(skipped.status(), StatusCode::BAD_REQUEST);
    }
}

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

//! The device routes: own phones, the app registering itself (8), and an admin's view (MD-6).

use axum::{Extension, body::Bytes, extract::Path, response::Response};
#[cfg(any(feature = "enterprise", test))]
use axum::{Json, http::StatusCode, response::IntoResponse};
use common::meta::http::HttpResponse as MetaHttpResponse;
use config::meta::oncall::{DeviceView, RegisterRequest};
#[cfg(any(feature = "enterprise", test))]
use config::meta::oncall::{
    PushDevice, RegisterNotice, RegisterRefusal, open_payload_key, pairing::PairingError,
    parse_register_request, register_plan, seal_payload_key, signs_out_at,
};
use openobserve_api_common::auth::mobile::MobileCaller;
#[cfg(feature = "enterprise")]
use openobserve_api_common::extractors::Headers;
use serde::Serialize;

#[cfg(feature = "enterprise")]
use crate::service::auth::UserEmail;

/// A person's devices in one org.
#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct DeviceList {
    pub devices: Vec<DeviceView>,
}

/// Whether the call removed a registration; 200 either way, as contacts do.
#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct DeviceDeleted {
    pub deleted: bool,
}

/// Endpoint 10's answer: the id a `confirmed` receipt names, and the relay's status for the push.
#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct DeviceTestSent {
    pub test_id: String,
    pub relay_status: String,
}

/// The push relay's notices for org admins; each `null` while the relay reports none (MR-9, MR-10).
#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct RelayStatus {
    /// When push stops unless the licence is renewed, in microseconds.
    pub push_stops_at: Option<i64>,
    /// The relay's last refusal of this server's clock.
    pub clock_skew: Option<infra::table::push_relay_registration::ClockSkew>,
    /// The relay refuses this server's protocol revision until OpenObserve is updated.
    pub update_needed: bool,
}

/// Which pair of device routes a request came through.
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DeviceRoute {
    /// `/my/devices`: the caller's own, whoever they are.
    Own,
    /// `/members/{email}/devices`: any member's, for org admins only.
    Member,
}

/// What a caller must be in the org to use a device route.
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Requirement {
    OrgMember,
    OrgAdmin,
}

/// One thing a removal does after the delete, in order.
#[cfg(any(feature = "enterprise", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
enum RemovalAction {
    /// Tell the other regions this org's row is gone, whether or not one went here.
    Publish(String),
    /// End the install's session in the other regions too (A2b-R11).
    RevokeElsewhere,
    Email(RemovalNotice),
}

/// The email a removal sends to the device's owner for one org (MD-22).
#[cfg(any(feature = "enterprise", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct RemovalNotice {
    org_id: String,
    owner: String,
    device_name: String,
}

/// What a removal did and what is left to tell.
#[cfg(any(feature = "enterprise", test))]
#[derive(Debug, PartialEq, Eq)]
struct Removal {
    deleted: bool,
    /// The named org's row, when it went.
    registration_id: Option<String>,
    actions: Vec<RemovalAction>,
}

/// One thing endpoint 8 does after its write, in order.
#[cfg(any(feature = "enterprise", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RegisterAction {
    /// Send the stored row to the other regions.
    Publish,
    Email(RegisterNotice),
}

/// Why endpoint 8 writes nothing.
#[cfg(any(feature = "enterprise", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RegisterError {
    /// No `MobileCaller`: only the app registers its own install (MD-19).
    WebSession,
    InstallMismatch,
    NotMember,
    InvalidRequest,
    /// The session the validator admitted was revoked or purged before the write.
    SessionEnded,
    Plan(RegisterRefusal),
}

#[cfg(any(feature = "enterprise", test))]
impl RegisterError {
    /// The contract's answer for each refusal. [pure]
    fn response(self) -> Response {
        let coded = |status: StatusCode, error: &'static str| {
            (status, Json(PairingError::new(error))).into_response()
        };
        match self {
            Self::WebSession => MetaHttpResponse::forbidden("Only the mobile app registers itself"),
            Self::InstallMismatch => install_mismatch(),
            Self::NotMember => MetaHttpResponse::forbidden("Forbidden"),
            Self::InvalidRequest => coded(StatusCode::BAD_REQUEST, "invalid_request"),
            Self::Plan(RegisterRefusal::PayloadKeyRequired) => {
                coded(StatusCode::BAD_REQUEST, "payload_key_required")
            }
            Self::SessionEnded => coded(StatusCode::UNAUTHORIZED, "invalid_token"),
            Self::Plan(RegisterRefusal::PayloadKeyImmutable) => {
                coded(StatusCode::CONFLICT, "payload_key_immutable")
            }
        }
    }
}

/// Why endpoint 10 sends nothing.
#[cfg(any(feature = "enterprise", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TestRefusal {
    InstallMismatch,
    NotFound,
    Disabled,
    PushOff,
}

#[cfg(any(feature = "enterprise", test))]
impl TestRefusal {
    /// The contract's answer for each refusal. [pure]
    fn response(self) -> Response {
        let coded = |status: StatusCode, error: &'static str| {
            (status, Json(PairingError::new(error))).into_response()
        };
        match self {
            Self::InstallMismatch => install_mismatch(),
            Self::NotFound => MetaHttpResponse::not_found("No such device"),
            Self::Disabled => coded(StatusCode::CONFLICT, "device_disabled"),
            Self::PushOff => coded(StatusCode::FORBIDDEN, "push_off"),
        }
    }
}

/// Endpoint 8's inputs from the route, the validator and the body.
#[cfg(any(feature = "enterprise", test))]
struct RegisterCall<'a> {
    org_id: &'a str,
    install_id: &'a str,
    caller: Option<&'a MobileCaller>,
    body: &'a [u8],
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/my/devices",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "ListMyOnCallDevices",
    summary = "The caller's own mobile devices in this org",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = DeviceList),
        (status = 403, description = "Not a member of the org", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_my_devices(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let caller = &user_email.user_id;
        list(&org_id, caller, caller, DeviceRoute::Own).await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = org_id;
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    delete,
    path = "/{org_id}/oncall/my/devices/{install_id}",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "DeleteMyOnCallDevice",
    summary = "Remove one of the caller's own mobile devices",
    description = "From the web, signs the install out and removes it from every org. From the app itself, removes it from this org only and keeps the session.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("install_id" = String, Path, description = "The app install to remove"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = DeviceDeleted),
        (status = 403, description = "Not a member of the org, or the app naming another install (`install_mismatch`)", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_my_device(
    Path((org_id, install_id)): Path<(String, String)>,
    app: Option<Extension<MobileCaller>>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let app = app.as_ref().map(|Extension(caller)| caller);
        if !app_may_remove(app, &install_id) {
            return install_mismatch();
        }
        let caller = &user_email.user_id;
        remove(&org_id, caller, &install_id, app).await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, install_id, app);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    put,
    path = "/{org_id}/oncall/my/devices/{install_id}",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "PutMyOnCallDevice",
    summary = "Register or update this app install for on-call pages in this org",
    description = "Only the app's own session (`Bearer o2m.` with a device-key proof), for its own install. The device key always comes from the session.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("install_id" = String, Path, description = "The calling app install"),
    ),
    request_body(content = RegisterRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = DeviceView),
        (status = 400, description = "`invalid_request`, or `payload_key_required` on a first registration without a payload key", content_type = "application/json", body = Object),
        (status = 403, description = "Not a member, another install (`install_mismatch`), or a web session", content_type = "application/json", body = Object),
        (status = 409, description = "`payload_key_immutable`", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn put_my_device(
    Path((org_id, install_id)): Path<(String, String)>,
    app: Option<Extension<MobileCaller>>,
    body: Bytes,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let app = app.map(|Extension(caller)| caller);
        let call = RegisterCall {
            org_id: &org_id,
            install_id: &install_id,
            caller: app.as_ref(),
            body: &body,
        };
        save_own_device(call).await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, install_id, app, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/my/devices/{install_id}/test",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "TestMyOnCallDevice",
    summary = "Send a test push to one of the caller's own mobile devices",
    description = "The device may be unverified. A `confirmed` receipt naming the answer's `test_id` within 10 minutes verifies it.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("install_id" = String, Path, description = "The app install to test"),
    ),
    responses(
        (status = 200, description = "Sent; `relay_status` is the relay's answer for this device", content_type = "application/json", body = DeviceTestSent),
        (status = 403, description = "Not a member, the app naming another install (`install_mismatch`), or `push_off`", content_type = "application/json", body = Object),
        (status = 404, description = "No such device", content_type = "application/json", body = Object),
        (status = 409, description = "`device_disabled`", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn test_my_device(
    Path((org_id, install_id)): Path<(String, String)>,
    app: Option<Extension<MobileCaller>>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let app = app.as_ref().map(|Extension(caller)| caller);
        send_device_test(&org_id, &user_email.user_id, &install_id, app).await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, install_id, app);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/members/{user_email}/devices",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "ListOnCallMemberDevices",
    summary = "A member's mobile devices in this org, for org admins",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("user_email" = String, Path, description = "The member's email"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = DeviceList),
        (status = 403, description = "Not an org admin", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_member_devices(
    Path((org_id, owner)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        list(&org_id, &user_email.user_id, &owner, DeviceRoute::Member).await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, owner);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/push/relay",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "GetOnCallPushRelayStatus",
    summary = "The push relay's licence and clock notices, for org admins",
    description = "Deployment-wide: every org's admins see the same notices.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = RelayStatus),
        (status = 403, description = "Not an org admin", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_relay_status(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        relay_status_for(&org_id, &user_email.user_id).await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = org_id;
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// Answers a device list after the route's access check.
#[cfg(feature = "enterprise")]
async fn list(org_id: &str, caller: &str, owner: &str, route: DeviceRoute) -> Response {
    if !caller_may_use(org_id, caller, route).await {
        return MetaHttpResponse::forbidden("Forbidden");
    }
    let now = config::utils::time::now_micros();
    match device_views(org_id, owner, now).await {
        Ok(devices) => MetaHttpResponse::json(DeviceList { devices }),
        Err(e) => super::internal_error("list_devices", &e),
    }
}

/// Deletes, then runs the removal's actions. [weak: a lost publish or email is only logged]
#[cfg(feature = "enterprise")]
async fn remove(
    org_id: &str,
    caller: &str,
    install_id: &str,
    app: Option<&MobileCaller>,
) -> Response {
    use o2_enterprise::enterprise::oncall::replicate;

    if !caller_may_use(org_id, caller, DeviceRoute::Own).await {
        return MetaHttpResponse::forbidden("Forbidden");
    }
    let owner = caller.to_lowercase();
    match remove_device(org_id, &owner, install_id, app).await {
        Ok(removal) => {
            for action in &removal.actions {
                match action {
                    RemovalAction::Publish(org) => {
                        replicate::push_device_deleted(org, &owner, install_id).await;
                    }
                    RemovalAction::RevokeElsewhere => {
                        replicate::mobile_session_revoked(&owner, Some(install_id)).await;
                    }
                    RemovalAction::Email(notice) => send_removal_email(notice).await,
                }
            }
            removal_response(removal.deleted, removal.registration_id.as_deref())
        }
        Err(e) => super::internal_error("delete_device", &e),
    }
}

/// Writes endpoint 8's row, then publishes and emails. [weak: the next save republishes]
#[cfg(feature = "enterprise")]
async fn save_own_device(call: RegisterCall<'_>) -> Response {
    use o2_enterprise::enterprise::{
        common::config::get_config as get_o2_config,
        oncall::{replicate, service::is_org_member},
    };

    let now = config::utils::time::now_micros();
    let master = get_o2_config().encryption.master_key.clone();
    let member = async |org: &str, email: &str| is_org_member(org, email).await;
    match register(call, &master, now, member).await {
        Ok(Ok((device, actions))) => {
            for action in actions {
                match action {
                    RegisterAction::Publish => replicate::push_device(&device).await,
                    RegisterAction::Email(notice) => send_register_email(&device, notice).await,
                }
            }
            // A retry of endpoint 8 is an update, so a failed read here loses nothing.
            match device_view(&device, now).await {
                Ok(view) => register_response(view, &device.id),
                Err(e) => super::internal_error("put_device", &e),
            }
        }
        Ok(Err(refusal)) => refusal.response(),
        Err(e) => super::internal_error("put_device", &e),
    }
}

/// Endpoint 9's answer, naming the registration it deleted (A5-R3). [pure][no-fail]
#[cfg(feature = "enterprise")]
fn removal_response(deleted: bool, registration_id: Option<&str>) -> Response {
    let res = MetaHttpResponse::json(DeviceDeleted { deleted });
    match registration_id {
        Some(id) => super::audit_target(res, id),
        None => res,
    }
}

/// Endpoint 8's answer, naming the registration it wrote (A5-R3). [pure][no-fail]
#[cfg(feature = "enterprise")]
fn register_response(view: DeviceView, registration_id: &str) -> Response {
    super::audit_target(MetaHttpResponse::json(view), registration_id)
}

/// Endpoint 10: the caller's own install, enabled, then one test push. [weak: see `send_test`]
#[cfg(feature = "enterprise")]
async fn send_device_test(
    org_id: &str,
    caller: &str,
    install_id: &str,
    app: Option<&MobileCaller>,
) -> Response {
    if !caller_may_use(org_id, caller, DeviceRoute::Own).await {
        return MetaHttpResponse::forbidden("Forbidden");
    }
    let device = match infra::table::oncall_push_devices::list_for(org_id, caller).await {
        Ok(devices) => devices.into_iter().find(|d| d.install_id == install_id),
        Err(e) => return super::internal_error("test_device", &e),
    };
    let notifier = o2_enterprise::enterprise::oncall::push::notifier();
    let device = match test_refusal(app, install_id, device, notifier.is_some()) {
        Ok(device) => device,
        Err(refusal) => return refusal.response(),
    };
    let Some(notifier) = notifier else {
        return TestRefusal::PushOff.response();
    };
    match notifier.send_test(&device).await {
        Ok((test_id, relay_status)) => MetaHttpResponse::json(DeviceTestSent {
            test_id,
            relay_status,
        }),
        Err(e) => super::internal_error("test_device", &e),
    }
}

/// Whether `caller` may use `route` in `org_id`; OpenFGA is bypassed, so RBAC never changes it.
#[cfg(feature = "enterprise")]
async fn caller_may_use(org_id: &str, caller: &str, route: DeviceRoute) -> bool {
    match requirement(route) {
        Requirement::OrgMember => {
            o2_enterprise::enterprise::oncall::service::is_org_member(org_id, caller).await
        }
        Requirement::OrgAdmin => openobserve_core::users::is_org_admin(org_id, caller).await,
    }
}

/// Logged, never returned: the delete already happened and answers 200 (A1-P8).
#[cfg(feature = "enterprise")]
async fn send_removal_email(notice: &RemovalNotice) {
    use o2_enterprise::enterprise::oncall::notify;

    let web_url = notify::web_root();
    let rendered = notify::render_device_removed(&notice.org_id, &notice.device_name, &web_url);
    let about = "a device on your account no longer gets on-call pages";
    send_device_email(&notice.org_id, &notice.owner, &rendered, web_url, about).await;
}

/// Spawns each replaced device's "Pages moved" push and the owner's emails (MD-10). [weak: logged]
#[cfg(feature = "enterprise")]
pub(crate) fn spawn_tell_replaced(device: PushDevice, replaced: Vec<PushDevice>) {
    tokio::spawn(async move { tell_replaced(&device, replaced).await });
}

/// Spawns the replaced devices' "Pages moved" pushes, then emails the owner once per device.
#[cfg(feature = "enterprise")]
async fn tell_replaced(device: &PushDevice, replaced: Vec<PushDevice>) {
    use o2_enterprise::enterprise::oncall::{notify, push};

    push::spawn_moved(replaced.clone(), device.device_name.clone());
    let web_url = notify::web_root();
    for old in &replaced {
        let rendered = notify::render_device_replaced(
            &device.org_id,
            &old.device_name,
            &device.device_name,
            &web_url,
        );
        let about = "a newer device now gets your on-call pages";
        send_device_email(
            &device.org_id,
            &device.user_email,
            &rendered,
            web_url.clone(),
            about,
        )
        .await;
    }
}

/// Logged, never returned: the row is already written (A2b-R9).
#[cfg(feature = "enterprise")]
async fn send_register_email(device: &PushDevice, notice: RegisterNotice) {
    use o2_enterprise::enterprise::oncall::notify::{self, DeviceNotice};

    let notice = match notice {
        RegisterNotice::Added => DeviceNotice::Added,
        RegisterNotice::RingThroughNever => DeviceNotice::RingThroughNever,
        RegisterNotice::CriticalAlertsOff => DeviceNotice::CriticalAlertsOff,
        RegisterNotice::NotificationsOff => DeviceNotice::NotificationsOff,
    };
    let web_url = notify::web_root();
    let rendered =
        notify::render_device_notice(&device.org_id, &device.device_name, notice, &web_url);
    let about = "a device on your account changed how it gets on-call pages";
    send_device_email(
        &device.org_id,
        &device.user_email,
        &rendered,
        web_url,
        about,
    )
    .await;
}

/// Emails `owner` a device notice; a failure is logged, never returned.
#[cfg(feature = "enterprise")]
async fn send_device_email(
    org_id: &str,
    owner: &str,
    rendered: &o2_enterprise::enterprise::oncall::notify::Rendered,
    web_url: String,
    about: &str,
) {
    use o2_enterprise::enterprise::oncall::{
        notify::{self, Notifier},
        sender::OnCallStage,
    };

    let addressed = notify::Addressed {
        page: notify::Page {
            org_id: org_id.to_string(),
            response_id: String::new(),
            team_name: String::new(),
            title: "device notice".to_string(),
            priority: config::meta::alerts::priority::AlertPriority::P3,
            reason: about.to_string(),
            detail_url: web_url,
            runbook_url: None,
            investigation: vec![],
            requested_by: None,
            run: None,
            state: config::meta::oncall::ResponseState::Triggered,
            stage: OnCallStage::DeviceNotice,
        },
        recipient: owner.to_string(),
        channel: config::meta::oncall::Channel::Email,
        // A notice, not a page, so there is nothing to acknowledge.
        ack_url: None,
        phone: None,
        voice_ack_url: None,
    };
    if let Err(e) = notify::EmailNotifier.send(&addressed, rendered).await {
        tracing::warn!("[oncall] could not email {owner} a device notice in {org_id}: {e}");
    }
}

/// `owner`'s devices in `org_id` as the routes show them. [strong: reads only]
#[cfg(any(feature = "enterprise", test))]
async fn device_views(
    org_id: &str,
    owner: &str,
    now: i64,
) -> Result<Vec<DeviceView>, infra::errors::Error> {
    let mut views = Vec::new();
    for device in infra::table::oncall_push_devices::list_for(org_id, owner).await? {
        views.push(device_view(&device, now).await?);
    }
    Ok(views)
}

/// `device`'s view, its sign-out read from its linked session (A6-R4). [strong: reads only]
#[cfg(any(feature = "enterprise", test))]
async fn device_view(device: &PushDevice, now: i64) -> Result<DeviceView, infra::errors::Error> {
    let session = match &device.session_id {
        Some(id) => infra::table::mobile_sessions::get(id).await?,
        None => None,
    };
    Ok(DeviceView::from(
        device,
        signs_out_at(session.as_ref(), now),
        now,
    ))
}

/// The relay notices for an org admin, 403 for anyone else; RBAC never changes it. [strong: reads]
#[cfg(any(feature = "enterprise", test))]
async fn relay_status_for(org_id: &str, caller: &str) -> Response {
    if !openobserve_core::users::is_org_admin(org_id, caller).await {
        return MetaHttpResponse::forbidden("Forbidden");
    }
    match infra::table::push_relay_registration::get().await {
        Ok(row) => MetaHttpResponse::json(relay_status(row)),
        Err(e) => super::internal_error("relay_status", &e),
    }
}

/// The app drops one org's row; the web signs out. [weak: rows may outlive the session; retry]
#[cfg(any(feature = "enterprise", test))]
async fn remove_device(
    org_id: &str,
    owner: &str,
    install_id: &str,
    app: Option<&MobileCaller>,
) -> Result<Removal, infra::errors::Error> {
    use infra::table::{mobile_sessions, oncall_push_devices};

    let signs_out = app.is_none();
    let removed = if signs_out {
        let now = config::utils::time::now_micros();
        // Revoked first, so a failure leaves the rows for the retry to delete, publish and email.
        mobile_sessions::revoke_install(owner, install_id, now).await?;
        oncall_push_devices::delete_install(owner, install_id).await?
    } else {
        delete_registration(org_id, owner, install_id).await?
    };
    Ok(Removal {
        deleted: !removed.is_empty(),
        registration_id: removed
            .iter()
            .find(|d| d.org_id == org_id)
            .map(|d| d.id.clone()),
        actions: removal_actions(org_id, &removed, signs_out),
    })
}

/// Deletes the install's row in one org and returns it, if there was one. [strong]
#[cfg(any(feature = "enterprise", test))]
async fn delete_registration(
    org_id: &str,
    owner: &str,
    install_id: &str,
) -> Result<Vec<PushDevice>, infra::errors::Error> {
    use infra::table::oncall_push_devices;

    let mut rows = oncall_push_devices::list_for(org_id, owner).await?;
    rows.retain(|d| d.install_id == install_id);
    if !oncall_push_devices::delete(org_id, owner, install_id).await? {
        rows.clear();
    }
    Ok(rows)
}

/// Checks endpoint 8's caller and body, then writes the row. [strong: one txn]
#[cfg(any(feature = "enterprise", test))]
async fn register(
    call: RegisterCall<'_>,
    master_key: &str,
    now: i64,
    member: impl AsyncFn(&str, &str) -> bool,
) -> Result<Result<(PushDevice, Vec<RegisterAction>), RegisterError>, infra::errors::Error> {
    use infra::table::{mobile_sessions, oncall_push_devices};

    let Some(caller) = call.caller else {
        return Ok(Err(RegisterError::WebSession));
    };
    if caller.install_id != call.install_id {
        return Ok(Err(RegisterError::InstallMismatch));
    }
    // A revoke between the validator and this read must not write under an ended session.
    let Some(session) = mobile_sessions::get(&caller.session_id)
        .await?
        .filter(|s| s.revoked_at.is_none())
    else {
        return Ok(Err(RegisterError::SessionEnded));
    };
    if !member(call.org_id, &session.user_email).await {
        return Ok(Err(RegisterError::NotMember));
    }
    let Some(req) = parse_register_request(call.body) else {
        return Ok(Err(RegisterError::InvalidRequest));
    };
    let existing = oncall_push_devices::list_for(call.org_id, &session.user_email)
        .await?
        .into_iter()
        .find(|d| d.install_id == session.install_id);
    let opened = existing
        .as_ref()
        .map(|d| open_payload_key(master_key, &d.payload_key))
        .transpose()
        .map_err(key_error)?;
    let stored = existing.as_ref().zip(opened.as_deref());
    let new_id = config::ider::ksuid();
    let mut plan = match register_plan(stored, &req, &session, call.org_id, &new_id, now) {
        Ok(plan) => plan,
        Err(refusal) => return Ok(Err(RegisterError::Plan(refusal))),
    };
    if let Some(key) = &plan.key_to_seal {
        plan.device.payload_key = seal_payload_key(master_key, key).map_err(key_error)?;
    }
    let Some(device) = oncall_push_devices::upsert_in_session(&plan.device).await? else {
        return Ok(Err(RegisterError::SessionEnded));
    };
    let mut actions = vec![RegisterAction::Publish];
    actions.extend(plan.notices.into_iter().map(RegisterAction::Email));
    Ok(Ok((device, actions)))
}

#[cfg(any(feature = "enterprise", test))]
fn key_error(e: config::utils::encryption::EncryptError) -> infra::errors::Error {
    infra::errors::Error::Message(format!("payload key: {e}"))
}

/// `/my` needs membership and `/members` an org admin; neither falls back to the other. [pure]
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
fn requirement(route: DeviceRoute) -> Requirement {
    match route {
        DeviceRoute::Own => Requirement::OrgMember,
        DeviceRoute::Member => Requirement::OrgAdmin,
    }
}

/// The app may remove only its own install; the web may remove any of the owner's. [pure]
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
fn app_may_remove(app: Option<&MobileCaller>, install_id: &str) -> bool {
    app.is_none_or(|caller| caller.install_id == install_id)
}

/// Endpoint 10's checks after membership: own install, a row, enabled, push on. [pure]
#[cfg(any(feature = "enterprise", test))]
fn test_refusal(
    app: Option<&MobileCaller>,
    install_id: &str,
    device: Option<PushDevice>,
    push_on: bool,
) -> Result<PushDevice, TestRefusal> {
    if !app_may_remove(app, install_id) {
        return Err(TestRefusal::InstallMismatch);
    }
    let device = device.ok_or(TestRefusal::NotFound)?;
    if !device.enabled || device.disabled_reason.is_some() {
        return Err(TestRefusal::Disabled);
    }
    if !push_on {
        return Err(TestRefusal::PushOff);
    }
    Ok(device)
}

/// The 403 an app gets for another install's route, on endpoints 8, 9 and 10.
#[cfg(any(feature = "enterprise", test))]
fn install_mismatch() -> Response {
    (
        StatusCode::FORBIDDEN,
        Json(PairingError::new("install_mismatch")),
    )
        .into_response()
}

/// A publish per org, a revoke elsewhere when signed out, then an email per row gone. [pure]
#[cfg(any(feature = "enterprise", test))]
fn removal_actions(org_id: &str, removed: &[PushDevice], signs_out: bool) -> Vec<RemovalAction> {
    let mut actions = vec![RemovalAction::Publish(org_id.to_string())];
    let elsewhere = removed.iter().filter(|d| d.org_id != org_id);
    actions.extend(elsewhere.map(|d| RemovalAction::Publish(d.org_id.clone())));
    if signs_out {
        actions.push(RemovalAction::RevokeElsewhere);
    }
    actions.extend(removed.iter().map(|d| {
        RemovalAction::Email(RemovalNotice {
            org_id: d.org_id.clone(),
            owner: d.user_email.clone(),
            device_name: d.device_name.clone(),
        })
    }));
    actions
}

/// The notices a stored registration carries; none without one. [pure][no-fail]
#[cfg(any(feature = "enterprise", test))]
fn relay_status(row: Option<infra::table::push_relay_registration::Registration>) -> RelayStatus {
    RelayStatus {
        push_stops_at: row.as_ref().and_then(|r| r.push_stops_at),
        clock_skew: row.as_ref().and_then(|r| r.clock_skew),
        update_needed: row.is_some_and(|r| r.relay_min_protocol.is_some()),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use config::meta::oncall::{RegisterNotice, RegisterRefusal};

    use super::*;

    fn device(id: &str, org: &str, email: &str, install: &str) -> PushDevice {
        PushDevice {
            id: id.into(),
            org_id: org.into(),
            user_email: email.into(),
            install_id: install.into(),
            session_id: Some("sess-secret".into()),
            platform: 2,
            device_type: "phone".into(),
            push_token: "tok-secret".into(),
            payload_key: "plain:key-secret".into(),
            device_public_key: "pub-secret".into(),
            device_name: "Pixel 8".into(),
            os_version: None,
            app_version: None,
            sound: "default".into(),
            ring_through: 1,
            critical_alerts: true,
            health: None,
            enabled: true,
            verified_at: None,
            disabled_reason: None,
            last_seen_at: None,
            created_at: 1,
            updated_at: 1,
        }
    }

    /// A4-R8: own install only, an existing row, enabled (verified or not), and push on.
    #[test]
    fn test_test_refusal_table() {
        let live = device("d_1", "acme", "ana@o2.ai", "i_1");
        let disabled = PushDevice {
            disabled_reason: Some("app_removed".into()),
            ..live.clone()
        };
        let off = PushDevice {
            enabled: false,
            ..live.clone()
        };
        let own = MobileCaller {
            session_id: "s_1".into(),
            install_id: "i_1".into(),
        };
        let other = MobileCaller {
            install_id: "i_2".into(),
            ..own.clone()
        };
        let cases = [
            ("web, unverified", None, Some(live.clone()), true, Ok(())),
            ("own app", Some(&own), Some(live.clone()), true, Ok(())),
            (
                "another install",
                Some(&other),
                Some(live.clone()),
                true,
                Err(TestRefusal::InstallMismatch),
            ),
            ("no row", None, None, true, Err(TestRefusal::NotFound)),
            (
                "disabled",
                None,
                Some(disabled),
                true,
                Err(TestRefusal::Disabled),
            ),
            (
                "not enabled",
                None,
                Some(off),
                true,
                Err(TestRefusal::Disabled),
            ),
            (
                "push off",
                None,
                Some(live.clone()),
                false,
                Err(TestRefusal::PushOff),
            ),
        ];
        for (why, app, d, push_on, want) in cases {
            let got = test_refusal(app, "i_1", d, push_on).map(|_| ());
            assert_eq!(got, want, "{why}");
        }
        for (refusal, status) in [
            (TestRefusal::InstallMismatch, StatusCode::FORBIDDEN),
            (TestRefusal::NotFound, StatusCode::NOT_FOUND),
            (TestRefusal::Disabled, StatusCode::CONFLICT),
            (TestRefusal::PushOff, StatusCode::FORBIDDEN),
        ] {
            assert_eq!(refusal.response().status(), status, "{refusal:?}");
        }
    }

    /// MD-6: `/my` checks membership and `/members` checks the admin role; RBAC plays no part.
    #[test]
    fn test_each_device_route_checks_its_own_requirement() {
        assert_eq!(requirement(DeviceRoute::Own), Requirement::OrgMember);
        assert_eq!(requirement(DeviceRoute::Member), Requirement::OrgAdmin);
    }

    /// S1, S2: the named org is always published; other orgs and the emails follow the rows gone.
    #[test]
    fn test_a_removal_publishes_and_emails_once_per_org_whose_row_went() {
        let here = device("d_1", "acme", "ana@o2.ai", "i_1");
        let there = PushDevice {
            device_name: "Work Pixel".into(),
            ..device("d_2", "beta", "ana@o2.ai", "i_1")
        };
        let publish = |org: &str| RemovalAction::Publish(org.into());
        let email = |org: &str, name: &str| {
            RemovalAction::Email(RemovalNotice {
                org_id: org.into(),
                owner: "ana@o2.ai".into(),
                device_name: name.into(),
            })
        };
        let revoke = RemovalAction::RevokeElsewhere;
        for (why, removed, signs_out, want) in [
            (
                "the app",
                vec![here.clone()],
                false,
                vec![publish("acme"), email("acme", "Pixel 8")],
            ),
            ("the app, no row", vec![], false, vec![publish("acme")]),
            (
                "the web, two orgs",
                vec![there.clone(), here],
                true,
                vec![
                    publish("acme"),
                    publish("beta"),
                    revoke.clone(),
                    email("beta", "Work Pixel"),
                    email("acme", "Pixel 8"),
                ],
            ),
            (
                "the web, only another org's row",
                vec![there],
                true,
                vec![
                    publish("acme"),
                    publish("beta"),
                    revoke.clone(),
                    email("beta", "Work Pixel"),
                ],
            ),
            (
                "the web, no row",
                vec![],
                true,
                vec![publish("acme"), revoke],
            ),
        ] {
            assert_eq!(removal_actions("acme", &removed, signs_out), want, "{why}");
        }
    }

    pub(crate) async fn meta_store() -> bool {
        static ONCE: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return false;
        }
        ONCE.get_or_init(|| async {
            std::fs::create_dir_all(&config::get_config().common.data_db_dir).expect("db dir");
            infra::db_init().await.expect("meta store");
            infra::table::migrate().await.expect("migrations");
        })
        .await;
        true
    }

    /// MD-6: a list names only the owner's devices in this org and never a secret.
    #[tokio::test]
    async fn test_a_list_is_the_owners_devices_in_this_org_without_secrets() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_devices_list_{}", config::utils::time::now_micros());
        for d in [
            device(&format!("{org}_1"), &org, "ana@o2.ai", "i_1"),
            device(&format!("{org}_2"), &org, "admin@o2.ai", "i_2"),
            device(&format!("{org}_3"), &format!("{org}_b"), "ana@o2.ai", "i_3"),
        ] {
            infra::table::oncall_push_devices::put_replica(&d)
                .await
                .unwrap();
        }

        let views = device_views(&org, "Ana@o2.ai", 10).await.unwrap();

        assert_eq!(
            views
                .iter()
                .map(|v| v.install_id.as_str())
                .collect::<Vec<_>>(),
            vec!["i_1"]
        );
        assert_eq!(views[0].registration_id, format!("{org}_1"));
        let json = serde_json::to_string(&DeviceList { devices: views }).unwrap();
        for secret in ["sess-secret", "tok-secret", "key-secret", "pub-secret"] {
            assert!(!json.contains(secret), "{secret} in {json}");
        }
    }

    /// A6-R4: each device carries its loudness and its session's sign-out, and still no secret.
    #[tokio::test]
    async fn test_a_list_shows_loudness_and_sign_out_without_secrets() {
        use crate::request::mobile::tests::{paired, session_for};

        if !meta_store().await {
            return;
        }
        let org = format!("t_devices_signout_{}", config::utils::time::now_micros());
        let owner = format!("ana_{org}@o2.ai");
        let session = session_for(&paired(&org, &owner, "i_1", "k1").await).await;
        let signed_in = PushDevice {
            session_id: Some(session.id.clone()),
            verified_at: Some(5),
            ring_through: 3,
            ..device(&format!("{org}_1"), &org, &owner, "i_1")
        };
        let signed_out = PushDevice {
            session_id: Some("gone".into()),
            ..device(&format!("{org}_2"), &org, &owner, "i_2")
        };
        for d in [&signed_in, &signed_out] {
            infra::table::oncall_push_devices::put_replica(d)
                .await
                .unwrap();
        }

        let views = device_views(&org, &owner, 10).await.unwrap();

        let by_install = |id: &str| views.iter().find(|v| v.install_id == id).unwrap();
        assert_eq!(
            (by_install("i_1").not_loud, by_install("i_1").signs_out_at),
            (true, Some(session.refresh_expires_at))
        );
        assert_eq!(
            (by_install("i_2").not_loud, by_install("i_2").signs_out_at),
            (false, None)
        );
        let json = serde_json::to_string(&DeviceList { devices: views }).unwrap();
        for secret in ["push_token", "payload_key", "session_id", &session.id] {
            assert!(!json.contains(secret), "{secret} in {json}");
        }
    }

    /// S2: the app's delete → removed and emailed; again → nothing; another's install → kept.
    #[tokio::test]
    async fn test_a_removal_deletes_only_the_owners_row_once() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_devices_remove_{}", config::utils::time::now_micros());
        for d in [
            device(&format!("{org}_1"), &org, "ana@o2.ai", "i_1"),
            device(&format!("{org}_2"), &org, "bo@o2.ai", "i_2"),
        ] {
            infra::table::oncall_push_devices::put_replica(&d)
                .await
                .unwrap();
        }

        let from_app = async |install: &str| {
            let app = MobileCaller {
                session_id: "s_1".into(),
                install_id: install.into(),
            };
            remove_device(&org, "ana@o2.ai", install, Some(&app))
                .await
                .unwrap()
        };
        let first = from_app("i_1").await;
        assert!(first.deleted);
        assert_eq!(first.actions.len(), 2, "a publish and an email: {first:?}");

        let nothing = Removal {
            deleted: false,
            registration_id: None,
            actions: vec![RemovalAction::Publish(org.clone())],
        };
        assert_eq!(from_app("i_1").await, nothing);
        assert_eq!(from_app("i_2").await, nothing);
        assert_eq!(device_views(&org, "bo@o2.ai", 10).await.unwrap().len(), 1);
    }

    /// S1: a web removal deletes that install in every org and ends its session, and no other's.
    #[tokio::test]
    async fn test_a_web_removal_signs_only_that_install_out_of_every_org() {
        use crate::request::mobile::tests::{live, paired};

        if !meta_store().await {
            return;
        }
        let org = format!("t_devices_session_{}", config::utils::time::now_micros());
        let other_org = format!("{org}_b");
        let owner = format!("ana_{org}@o2.ai");
        let one = paired(&org, &owner, "i_1", "k1").await;
        let two = paired(&org, &owner, "i_2", "k2").await;
        for (o, install) in [(&org, "i_1"), (&other_org, "i_1"), (&other_org, "i_2")] {
            let row = device(&format!("{o}_{install}"), o, &owner, install);
            infra::table::oncall_push_devices::put_replica(&row)
                .await
                .unwrap();
        }

        let removal = remove_device(&org, &owner, "i_1", None).await.unwrap();

        assert!(removal.deleted);
        assert_eq!(removal.registration_id, Some(format!("{org}_i_1")));
        let count = |wanted: fn(&RemovalAction) -> bool| {
            removal.actions.iter().filter(|a| wanted(a)).count()
        };
        assert_eq!(count(|a| matches!(a, RemovalAction::Publish(_))), 2);
        assert_eq!(count(|a| matches!(a, RemovalAction::Email(_))), 2);
        assert!(device_views(&org, &owner, 1).await.unwrap().is_empty());
        let left = device_views(&other_org, &owner, 1).await.unwrap();
        let left: Vec<_> = left.iter().map(|d| d.install_id.as_str()).collect();
        assert_eq!(left, ["i_2"]);
        assert!(!live(&one).await, "the removed install's session ended");
        assert!(live(&two).await, "the other install's session stays");
    }

    /// S2: a removal from the app deletes this org's row only and keeps the session.
    #[tokio::test]
    async fn test_an_app_removal_keeps_the_session_and_the_other_orgs() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_devices_app_remove_{}", config::utils::time::now_micros());
        let other_org = format!("{org}_b");
        let owner = format!("ana_{org}@o2.ai");
        let app = app_caller(&org, &owner, "i_1", "k1").await;
        for o in [&org, &other_org] {
            infra::table::oncall_push_devices::put_replica(&device(
                &format!("{o}_1"),
                o,
                &owner,
                "i_1",
            ))
            .await
            .unwrap();
        }

        let removal = remove_device(&org, &owner, "i_1", Some(&app))
            .await
            .unwrap();

        assert!(removal.deleted);
        assert!(!removal.actions.contains(&RemovalAction::RevokeElsewhere));
        assert!(device_views(&org, &owner, 1).await.unwrap().is_empty());
        assert_eq!(device_views(&other_org, &owner, 1).await.unwrap().len(), 1);
        let session = infra::table::mobile_sessions::get(&app.session_id).await;
        assert!(
            session.unwrap().unwrap().revoked_at.is_none(),
            "the app stays signed in"
        );
    }

    fn register_body(extra: &str) -> String {
        format!(
            r#"{{"platform":2,"device_type":"phone","push_token":"tok-1","device_name":"Pixel 8",
            "os_version":"Android 15","app_version":"1.0.0","sound":"default","ring_through":1,
            "critical_alerts":true{extra}}}"#
        )
    }

    fn with_key(byte: u8) -> String {
        use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
        format!(
            r#","payload_key":"{}""#,
            BASE64_URL_SAFE_NO_PAD.encode([byte; 32])
        )
    }

    /// The caller a paired install's `o2m.` token makes.
    async fn app_caller(org: &str, owner: &str, install: &str, key: &str) -> MobileCaller {
        let issued = crate::request::mobile::tests::paired(org, owner, install, key).await;
        let session = crate::request::mobile::tests::session_for(&issued).await;
        MobileCaller {
            session_id: session.id,
            install_id: session.install_id,
        }
    }

    async fn register_as(
        org: &str,
        install: &str,
        caller: Option<&MobileCaller>,
        body: &[u8],
        member: bool,
    ) -> Result<(PushDevice, Vec<RegisterAction>), RegisterError> {
        let call = RegisterCall {
            org_id: org,
            install_id: install,
            caller,
            body,
        };
        register(call, "", config::utils::time::now_micros(), async |_, _| {
            member
        })
        .await
        .unwrap()
    }

    /// A2b-R8: a web session, another install, a non-member and bad bodies write nothing.
    #[tokio::test]
    async fn test_register_refusals_write_nothing() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_register_refused_{}", config::utils::time::now_micros());
        let owner = format!("ana_{org}@o2.ai");
        let caller = app_caller(&org, &owner, "i_1", "k1").await;
        let good = register_body(&with_key(1));
        for (install, caller, body, member, want) in [
            ("i_1", None, good.clone(), true, RegisterError::WebSession),
            (
                "i_2",
                Some(&caller),
                good.clone(),
                true,
                RegisterError::InstallMismatch,
            ),
            (
                "i_1",
                Some(&caller),
                good.clone(),
                false,
                RegisterError::NotMember,
            ),
            (
                "i_1",
                Some(&caller),
                register_body(r#","device_public_key":"k9""#),
                true,
                RegisterError::InvalidRequest,
            ),
            (
                "i_1",
                Some(&caller),
                register_body(""),
                true,
                RegisterError::Plan(RegisterRefusal::PayloadKeyRequired),
            ),
        ] {
            let got = register_as(&org, install, caller, body.as_bytes(), member).await;
            assert_eq!(got.unwrap_err(), want);
        }
        assert!(device_views(&org, &owner, 1).await.unwrap().is_empty());
    }

    /// A sign-out while a registration runs wins: the row it would have left could page forever.
    #[tokio::test]
    async fn test_register_during_a_sign_out_writes_nothing() {
        if !meta_store().await {
            return;
        }
        let now = config::utils::time::now_micros();
        let org = format!("t_register_signout_{now}");
        let owner = format!("ana_{org}@o2.ai");
        let caller = app_caller(&org, &owner, "i_1", "k1").await;
        let body = register_body(&with_key(1));
        let call = RegisterCall {
            org_id: &org,
            install_id: "i_1",
            caller: Some(&caller),
            body: body.as_bytes(),
        };
        // `member` runs after the session was read and before the row is written.
        let signs_out = async |_: &str, _: &str| {
            infra::table::mobile_sessions::revoke_install(&owner, "i_1", now)
                .await
                .unwrap()
        };

        let got = register(call, "", now, signs_out).await.unwrap();

        assert_eq!(got.unwrap_err(), RegisterError::SessionEnded);
        assert!(device_views(&org, &owner, 1).await.unwrap().is_empty());
    }

    /// A session revoked after admission is 401 at the write, which stores nothing.
    #[tokio::test]
    async fn test_register_on_a_revoked_session_is_refused_and_writes_nothing() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_register_revoked_{}", config::utils::time::now_micros());
        let owner = format!("ana_{org}@o2.ai");
        let caller = app_caller(&org, &owner, "i_1", "k1").await;
        let now = config::utils::time::now_micros();
        infra::table::mobile_sessions::revoke_install(&owner, "i_1", now)
            .await
            .unwrap();

        let body = register_body(&with_key(1));
        let got = register_as(&org, "i_1", Some(&caller), body.as_bytes(), true).await;

        assert_eq!(got.unwrap_err(), RegisterError::SessionEnded);
        let status = RegisterError::SessionEnded.response().status();
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert!(device_views(&org, &owner, 1).await.unwrap().is_empty());
    }

    /// [strong] tag: a failed write stores nothing.
    #[tokio::test]
    async fn test_a_failed_register_write_stores_nothing() {
        use infra::db::fail_writes_for_test as fail;

        if !meta_store().await {
            return;
        }
        let org = format!("t_register_fail_{}", config::utils::time::now_micros());
        let owner = format!("ana_{org}@o2.ai");
        let caller = app_caller(&org, &owner, "i_1", "k1").await;
        let body = register_body(&with_key(1));
        let call = RegisterCall {
            org_id: &org,
            install_id: "i_1",
            caller: Some(&caller),
            body: body.as_bytes(),
        };
        let now = config::utils::time::now_micros();
        fail("INSERT", "oncall_push_devices", "user_email", &owner, true).await;
        let got = register(call, "", now, async |_, _| true).await;
        fail("INSERT", "oncall_push_devices", "user_email", &owner, false).await;

        assert!(got.is_err());
        assert!(device_views(&org, &owner, 1).await.unwrap().is_empty());
    }

    /// [weak] tag: a web removal whose revoke or delete failed is finished, and told, by a retry.
    #[tokio::test]
    async fn test_a_failed_web_removal_is_finished_by_a_retry() {
        use infra::db::fail_writes_for_test as fail;

        if !meta_store().await {
            return;
        }
        for (op, table) in [
            ("UPDATE", "mobile_sessions"),
            ("DELETE", "oncall_push_devices"),
        ] {
            let org = format!("t_remove_retry_{}", config::utils::time::now_micros());
            let owner = format!("ana_{org}@o2.ai");
            let caller = app_caller(&org, &owner, "i_1", "k1").await;
            let body = register_body(&with_key(1));
            register_as(&org, "i_1", Some(&caller), body.as_bytes(), true)
                .await
                .unwrap();

            fail(op, table, "user_email", &owner, true).await;
            let failed = remove_device(&org, &owner, "i_1", None).await;
            fail(op, table, "user_email", &owner, false).await;
            assert!(failed.is_err(), "{table}");
            let left = device_views(&org, &owner, 1).await.unwrap();
            assert_eq!(left.len(), 1, "{table}: the row waits for the retry");

            let retried = remove_device(&org, &owner, "i_1", None).await.unwrap();
            assert!(retried.deleted, "{table}");
            assert_eq!(retried.actions.len(), 3, "{table}: {retried:?}");
            let session = infra::table::mobile_sessions::get(&caller.session_id).await;
            assert!(
                session.unwrap().unwrap().revoked_at.is_some(),
                "{table}: the retry ends the session"
            );
        }
    }

    /// From the app, only its own install may be removed; another is 403 `install_mismatch`.
    #[tokio::test]
    async fn test_the_app_removes_only_its_own_install() {
        let app = MobileCaller {
            session_id: "s_1".into(),
            install_id: "i_1".into(),
        };
        for (caller, install, allowed) in [
            (None, "i_2", true),
            (Some(&app), "i_1", true),
            (Some(&app), "i_2", false),
        ] {
            assert_eq!(app_may_remove(caller, install), allowed, "{install}");
        }
        let resp = install_mismatch();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(&body[..], br#"{"error":"install_mismatch"}"#);
    }

    /// CC3: a first registration without a payload key is a 400 `payload_key_required`.
    #[tokio::test]
    async fn test_a_missing_payload_key_answers_its_own_code() {
        let resp = RegisterError::Plan(RegisterRefusal::PayloadKeyRequired).response();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["error"], "payload_key_required");
    }

    /// A2b-R8, A2b-R9: a create emails; an update keeps key and `verified_at` and emails on a loss.
    #[tokio::test]
    async fn test_register_creates_then_updates_with_its_emails() {
        use infra::table::oncall_push_devices;

        if !meta_store().await {
            return;
        }
        let org = format!("t_register_update_{}", config::utils::time::now_micros());
        let owner = format!("ana_{org}@o2.ai");
        let caller = app_caller(&org, &owner, "i_1", "k1").await;
        let email = |n| RegisterAction::Email(n);

        let (created, actions) = register_as(
            &org,
            "i_1",
            Some(&caller),
            register_body(&with_key(1)).as_bytes(),
            true,
        )
        .await
        .unwrap();
        assert_eq!(
            actions,
            vec![RegisterAction::Publish, email(RegisterNotice::Added)]
        );
        let stored = oncall_push_devices::list_for(&org, &owner).await.unwrap();
        assert_eq!(stored, vec![created.clone()]);
        assert!(
            created.payload_key.starts_with("plain:"),
            "sealed for storage"
        );
        assert_eq!(created.device_public_key, "k1");
        assert_eq!(
            created.session_id.as_deref(),
            Some(caller.session_id.as_str())
        );

        let verified = PushDevice {
            verified_at: Some(5),
            ..created.clone()
        };
        oncall_push_devices::put_replica(&verified).await.unwrap();
        let new_token = register_body("").replace("tok-1", "tok-2");
        let (updated, actions) =
            register_as(&org, "i_1", Some(&caller), new_token.as_bytes(), true)
                .await
                .unwrap();
        assert_eq!(
            actions,
            vec![RegisterAction::Publish],
            "a plain update sends nothing"
        );
        assert_eq!(
            (updated.id.as_str(), updated.push_token.as_str()),
            (created.id.as_str(), "tok-2")
        );
        assert_eq!(
            updated.verified_at,
            Some(5),
            "a token change keeps verified_at"
        );
        assert_eq!(updated.payload_key, created.payload_key);

        let same_key = register_as(
            &org,
            "i_1",
            Some(&caller),
            register_body(&with_key(1)).as_bytes(),
            true,
        )
        .await;
        assert_eq!(
            same_key.unwrap().1,
            vec![RegisterAction::Publish],
            "a retry after a lost reply"
        );
        let never = register_body("").replace("\"ring_through\":1", "\"ring_through\":3");
        let (_, actions) = register_as(&org, "i_1", Some(&caller), never.as_bytes(), true)
            .await
            .unwrap();
        assert_eq!(
            actions,
            vec![
                RegisterAction::Publish,
                email(RegisterNotice::RingThroughNever)
            ]
        );
        let off =
            register_body("").replace("\"critical_alerts\":true", "\"critical_alerts\":false");
        let (_, actions) = register_as(&org, "i_1", Some(&caller), off.as_bytes(), true)
            .await
            .unwrap();
        assert_eq!(
            actions,
            vec![
                RegisterAction::Publish,
                email(RegisterNotice::CriticalAlertsOff)
            ]
        );
        let other_key = register_as(
            &org,
            "i_1",
            Some(&caller),
            register_body(&with_key(2)).as_bytes(),
            true,
        )
        .await;
        assert_eq!(
            other_key.unwrap_err(),
            RegisterError::Plan(RegisterRefusal::PayloadKeyImmutable)
        );
    }

    /// A2b-R8, A2a Q9: after a re-pair the next registration takes the new session's key.
    #[tokio::test]
    async fn test_after_a_re_pair_register_rewrites_the_device_key() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_register_repair_{}", config::utils::time::now_micros());
        let owner = format!("ana_{org}@o2.ai");
        let first = app_caller(&org, &owner, "i_1", "k1").await;
        register_as(
            &org,
            "i_1",
            Some(&first),
            register_body(&with_key(1)).as_bytes(),
            true,
        )
        .await
        .unwrap();
        let second = app_caller(&org, &owner, "i_1", "k2").await;

        let (device, _) = register_as(
            &org,
            "i_1",
            Some(&second),
            register_body("").as_bytes(),
            true,
        )
        .await
        .unwrap();

        assert_eq!(device.device_public_key, "k2");
        assert_eq!(
            device.session_id.as_deref(),
            Some(second.session_id.as_str())
        );
    }

    /// A7-R9, R10: a replaced phone is told on its next register, and takes pages back afresh.
    #[tokio::test]
    async fn test_a_replaced_phone_is_told_and_can_take_pages_back() {
        use infra::table::oncall_push_devices::{list_for, verify_and_replace};

        if !meta_store().await {
            return;
        }
        let now = config::utils::time::now_micros();
        let org = format!("t_devices_replaced_{now}");
        let owner = format!("ana_{org}@o2.ai");
        let old_app = app_caller(&org, &owner, "i_old", "k1").await;
        let new_app = app_caller(&org, &owner, "i_new", "k2").await;
        let put = async |app: &MobileCaller, extra: &str| {
            register_as(
                &org,
                &app.install_id,
                Some(app),
                register_body(extra).as_bytes(),
                true,
            )
            .await
            .unwrap()
            .0
        };
        let old = put(&old_app, &with_key(1)).await;
        verify_and_replace(&old.id, now).await.unwrap().unwrap();
        let new = put(&new_app, &with_key(2)).await;
        let done = verify_and_replace(&new.id, now + 1).await.unwrap().unwrap();
        assert_eq!(done.replaced.len(), 1);
        assert_eq!(done.replaced[0].id, old.id);

        let told = put(&old_app, "").await;
        assert_eq!(told.id, old.id);
        assert!(!told.enabled);
        assert_eq!(told.disabled_reason.as_deref(), Some("replaced"));
        let views = device_views(&org, &owner, now).await.unwrap();
        let reasons: Vec<_> = views.iter().map(|v| v.disabled_reason.as_deref()).collect();
        assert_eq!(reasons, [Some("replaced"), None]);

        assert!(
            remove_device(&org, &owner, "i_old", Some(&old_app))
                .await
                .unwrap()
                .deleted
        );
        let fresh = put(&old_app, &with_key(3)).await;
        assert_ne!(fresh.id, old.id);
        assert!(fresh.enabled && fresh.verified_at.is_none() && fresh.disabled_reason.is_none());
        let back = verify_and_replace(&fresh.id, now + 2)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(back.replaced.len(), 1);
        assert_eq!(back.replaced[0].id, new.id);
        let live: Vec<_> = list_for(&org, &owner)
            .await
            .unwrap()
            .into_iter()
            .filter(config::meta::oncall::device_reachable)
            .map(|d| d.id)
            .collect();
        assert_eq!(live, [fresh.id]);
    }

    /// Contract change: a re-register keeps the row's `registration_id`; a removal ends it.
    #[tokio::test]
    async fn test_registration_id_lasts_until_the_row_is_removed() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_register_id_{}", config::utils::time::now_micros());
        let owner = format!("ana_{org}@o2.ai");
        let caller = app_caller(&org, &owner, "i_1", "k1").await;
        let registration_id = async |body: String| {
            let (device, _) = register_as(&org, "i_1", Some(&caller), body.as_bytes(), true)
                .await
                .unwrap();
            DeviceView::from(&device, None, 0).registration_id
        };

        let first = registration_id(register_body(&with_key(1))).await;
        let again = registration_id(register_body("").replace("tok-1", "tok-2")).await;
        assert_eq!(first, again, "a re-register keeps it");
        remove_device(&org, &owner, "i_1", Some(&caller))
            .await
            .unwrap();
        let after = registration_id(register_body(&with_key(1))).await;
        assert_ne!(first, after, "a new row gets a new one");
    }

    /// A5-R3: endpoints 8 and 9 name the registration as the audit target when a row exists.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_register_and_removal_name_the_registration_as_the_audit_target() {
        use o2_enterprise::enterprise::common::auditor::AuditTarget;

        if !meta_store().await {
            return;
        }
        let target = |res: &Response| {
            res.extensions()
                .get::<AuditTarget>()
                .map(|named| named.target.clone())
        };
        let org = format!("t_register_target_{}", config::utils::time::now_micros());
        let owner = format!("ana_{org}@o2.ai");
        let caller = app_caller(&org, &owner, "i_1", "k1").await;
        let body = register_body(&with_key(1));
        let (device, _) = register_as(&org, "i_1", Some(&caller), body.as_bytes(), true)
            .await
            .unwrap();
        assert_eq!(
            target(&register_response(
                DeviceView::from(&device, None, 1),
                &device.id
            )),
            Some(device.id.clone())
        );

        for want in [Some(device.id), None] {
            let removal = remove_device(&org, &owner, "i_1", None).await.unwrap();
            let res = removal_response(removal.deleted, removal.registration_id.as_deref());
            assert_eq!(target(&res), want);
        }
    }

    /// A8-R10, A11-R5: no row reads as no notices; a row's notices pass through as stored.
    #[test]
    fn test_relay_status_is_the_rows_notices() {
        use infra::table::push_relay_registration::{ClockSkew, Registration};

        assert_eq!(
            serde_json::to_value(relay_status(None)).unwrap(),
            serde_json::json!({"push_stops_at": null, "clock_skew": null, "update_needed": false})
        );
        let row = Registration {
            relay_url: "https://relay.test".into(),
            installation_id: "inst".into(),
            registered_at: 1,
            instance_key_id: "key".into(),
            license_id: "lic".into(),
            push_stops_at: Some(90),
            clock_skew: Some(ClockSkew { at: 7, secs: -45 }),
            relay_min_protocol: Some(2),
        };
        assert_eq!(
            serde_json::to_value(relay_status(Some(row.clone()))).unwrap(),
            serde_json::json!({
                "push_stops_at": 90,
                "clock_skew": {"at": 7, "secs": -45},
                "update_needed": true
            })
        );
        let current = Registration {
            relay_min_protocol: None,
            ..row
        };
        assert!(!relay_status(Some(current)).update_needed);
    }

    /// Puts `email` in `org_id` with `role`, in the cache the role check reads first.
    fn join(org_id: &str, email: &str, role: config::meta::user::UserRole) {
        common::infra::config::USERS.insert(
            email.to_string(),
            infra::table::users::UserRecord {
                email: email.to_string(),
                first_name: "F".to_string(),
                last_name: "L".to_string(),
                password: "hash".to_string(),
                salt: "salt".to_string(),
                is_root: false,
                password_ext: None,
                user_type: config::meta::user::UserType::Internal,
                created_at: 0,
                updated_at: 0,
                must_reset_password: false,
                password_reset_reason: None,
                flagged_at: None,
                password_updated_at: None,
            },
        );
        common::infra::config::ORG_USERS.insert(
            format!("{org_id}/{email}"),
            infra::table::org_users::OrgUserRecord {
                role,
                token: "token".to_string(),
                rum_token: None,
                org_id: org_id.to_string(),
                email: email.to_string(),
                created_at: 0,
                allow_static_token: true,
            },
        );
    }

    /// A8-R10, Q6: an org admin reads the stored notices; a member is refused.
    #[tokio::test]
    async fn test_only_an_org_admin_reads_the_relay_notices() {
        use config::meta::user::UserRole;
        use infra::table::push_relay_registration::{self, ClockSkew, Registration};

        if !meta_store().await {
            return;
        }
        let org = format!("t_relay_{}", config::utils::time::now_micros());
        let (admin, member) = (format!("admin_{org}@o2.ai"), format!("ana_{org}@o2.ai"));
        join(&org, &admin, UserRole::Admin);
        join(&org, &member, UserRole::User);
        push_relay_registration::replace(&Registration {
            relay_url: "https://relay.test".into(),
            installation_id: "inst".into(),
            registered_at: 1,
            instance_key_id: "key".into(),
            license_id: "lic".into(),
            push_stops_at: Some(90),
            clock_skew: Some(ClockSkew { at: 7, secs: 45 }),
            relay_min_protocol: None,
        })
        .await
        .unwrap();

        let resp = relay_status_for(&org, &admin).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
            serde_json::json!({
                "push_stops_at": 90,
                "clock_skew": {"at": 7, "secs": 45},
                "update_needed": false
            })
        );
        let resp = relay_status_for(&org, &member).await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
    }

    #[cfg(not(feature = "enterprise"))]
    async fn assert_not_supported(resp: Response) {
        assert_eq!(resp.status(), axum::http::StatusCode::FORBIDDEN);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(String::from_utf8_lossy(&body).contains("Not Supported"));
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_list_my_devices_is_not_supported_without_enterprise() {
        assert_not_supported(list_my_devices(Path("default".to_string())).await).await;
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_delete_my_device_is_not_supported_without_enterprise() {
        let path = Path(("default".to_string(), "i_1".to_string()));
        assert_not_supported(delete_my_device(path, None).await).await;
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_put_my_device_is_not_supported_without_enterprise() {
        let path = Path(("default".to_string(), "i_1".to_string()));
        assert_not_supported(put_my_device(path, None, Bytes::new()).await).await;
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_list_member_devices_is_not_supported_without_enterprise() {
        let path = Path(("default".to_string(), "ana@o2.ai".to_string()));
        assert_not_supported(list_member_devices(path).await).await;
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_get_relay_status_is_not_supported_without_enterprise() {
        assert_not_supported(get_relay_status(Path("default".to_string())).await).await;
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_test_my_device_is_not_supported_without_enterprise() {
        let path = Path(("default".to_string(), "i_1".to_string()));
        assert_not_supported(test_my_device(path, None).await).await;
    }
}

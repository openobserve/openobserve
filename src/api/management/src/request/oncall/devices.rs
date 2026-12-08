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

//! The device routes: a person's own phones, and an org admin's view of a member's (MD-6).

use axum::{extract::Path, response::Response};
use common::meta::http::HttpResponse as MetaHttpResponse;
use config::meta::oncall::DeviceView;
#[cfg(any(feature = "enterprise", test))]
use config::meta::oncall::PushDevice;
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
    /// Tell the other regions, whether or not a row went here.
    Publish,
    Email(RemovalNotice),
}

/// The email a removal sends to the device's owner (MD-22).
#[cfg(any(feature = "enterprise", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct RemovalNotice {
    owner: String,
    device_name: String,
    /// `None` when the owner removed it themselves.
    removed_by: Option<String>,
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
    summary = "Remove one of the caller's own mobile devices from this org",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("install_id" = String, Path, description = "The app install to remove"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = DeviceDeleted),
        (status = 403, description = "Not a member of the org", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_my_device(
    Path((org_id, install_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let caller = &user_email.user_id;
        remove(&org_id, caller, caller, &install_id, DeviceRoute::Own).await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, install_id);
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
    delete,
    path = "/{org_id}/oncall/members/{user_email}/devices/{install_id}",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "DeleteOnCallMemberDevice",
    summary = "Remove a member's mobile device from this org, for org admins",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("user_email" = String, Path, description = "The member's email"),
        ("install_id" = String, Path, description = "The app install to remove"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = DeviceDeleted),
        (status = 403, description = "Not an org admin", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_member_device(
    Path((org_id, owner, install_id)): Path<(String, String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        remove(
            &org_id,
            &user_email.user_id,
            &owner,
            &install_id,
            DeviceRoute::Member,
        )
        .await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, owner, install_id);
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
    owner: &str,
    install_id: &str,
    route: DeviceRoute,
) -> Response {
    if !caller_may_use(org_id, caller, route).await {
        return MetaHttpResponse::forbidden("Forbidden");
    }
    match remove_device(org_id, owner, install_id, remover(route, caller)).await {
        Ok((deleted, actions)) => {
            for action in actions {
                match action {
                    RemovalAction::Publish => {
                        o2_enterprise::enterprise::oncall::replicate::push_device_deleted(
                            org_id,
                            &owner.to_lowercase(),
                            install_id,
                        )
                        .await;
                    }
                    RemovalAction::Email(notice) => send_removal_email(org_id, &notice).await,
                }
            }
            MetaHttpResponse::json(DeviceDeleted { deleted })
        }
        Err(e) => super::internal_error("delete_device", &e),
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
async fn send_removal_email(org_id: &str, notice: &RemovalNotice) {
    use o2_enterprise::enterprise::oncall::{
        notify::{self, Notifier},
        sender::OnCallStage,
    };

    let web_url = notify::web_root();
    let rendered = notify::render_device_removed(
        org_id,
        &notice.device_name,
        notice.removed_by.as_deref(),
        &web_url,
    );
    let addressed = notify::Addressed {
        page: notify::Page {
            org_id: org_id.to_string(),
            response_id: String::new(),
            team_name: String::new(),
            title: "device removed".to_string(),
            priority: config::meta::alerts::priority::AlertPriority::P3,
            reason: "a device on your account no longer gets on-call pages".to_string(),
            detail_url: web_url,
            runbook_url: None,
            investigation: vec![],
            requested_by: None,
            stage: OnCallStage::DeviceNotice,
        },
        recipient: notice.owner.clone(),
        channel: config::meta::oncall::Channel::Email,
        // A notice, not a page, so there is nothing to acknowledge.
        ack_url: None,
        phone: None,
        voice_ack_url: None,
    };
    if let Err(e) = notify::EmailNotifier.send(&addressed, &rendered).await {
        tracing::warn!(
            "[oncall] could not email {} that a device was removed in {org_id}: {e}",
            notice.owner
        );
    }
}

/// `owner`'s devices in `org_id` as the routes show them.
#[cfg(any(feature = "enterprise", test))]
async fn device_views(
    org_id: &str,
    owner: &str,
    now: i64,
) -> Result<Vec<DeviceView>, infra::errors::Error> {
    Ok(infra::table::oncall_push_devices::list_for(org_id, owner)
        .await?
        .iter()
        .map(|d| DeviceView::from(d, now))
        .collect())
}

/// Deletes the row, ends the install's session. [weak: a retry ends the session]
#[cfg(any(feature = "enterprise", test))]
async fn remove_device(
    org_id: &str,
    owner: &str,
    install_id: &str,
    removed_by: Option<&str>,
) -> Result<(bool, Vec<RemovalAction>), infra::errors::Error> {
    use infra::table::{mobile_sessions, oncall_push_devices};

    let device = oncall_push_devices::list_for(org_id, owner)
        .await?
        .into_iter()
        .find(|d| d.install_id == install_id);
    let deleted = oncall_push_devices::delete(org_id, owner, install_id).await?;
    // Sessions are region-local, so only this region's is revoked here (Q6).
    let now = config::utils::time::now_micros();
    mobile_sessions::revoke_install(owner, install_id, now).await?;
    Ok((
        deleted,
        removal_actions(deleted, device.as_ref(), removed_by),
    ))
}

/// `/my` needs membership and `/members` an org admin; neither falls back to the other. [pure]
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
fn requirement(route: DeviceRoute) -> Requirement {
    match route {
        DeviceRoute::Own => Requirement::OrgMember,
        DeviceRoute::Member => Requirement::OrgAdmin,
    }
}

/// Who the email says removed the device: nobody named on `/my`, the admin on `/members`. [pure]
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
fn remover(route: DeviceRoute, caller: &str) -> Option<&str> {
    match route {
        DeviceRoute::Own => None,
        DeviceRoute::Member => Some(caller),
    }
}

/// Always a publish, then an email to the owner only when a row went (A1-P5, A1-P8). [pure]
#[cfg(any(feature = "enterprise", test))]
fn removal_actions(
    deleted: bool,
    device: Option<&PushDevice>,
    removed_by: Option<&str>,
) -> Vec<RemovalAction> {
    let mut actions = vec![RemovalAction::Publish];
    if let Some(device) = device.filter(|_| deleted) {
        actions.push(RemovalAction::Email(RemovalNotice {
            owner: device.user_email.clone(),
            device_name: device.device_name.clone(),
            removed_by: removed_by.map(str::to_string),
        }));
    }
    actions
}

#[cfg(test)]
pub(crate) mod tests {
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

    /// MD-6: `/my` checks membership and `/members` checks the admin role; RBAC plays no part.
    #[test]
    fn test_each_device_route_checks_its_own_requirement() {
        assert_eq!(requirement(DeviceRoute::Own), Requirement::OrgMember);
        assert_eq!(requirement(DeviceRoute::Member), Requirement::OrgAdmin);
    }

    /// A1-P6: only the admin route names a remover, and it names the caller.
    #[test]
    fn test_only_the_admin_route_names_who_removed_the_device() {
        assert_eq!(remover(DeviceRoute::Own, "ana@o2.ai"), None);
        assert_eq!(
            remover(DeviceRoute::Member, "admin@o2.ai"),
            Some("admin@o2.ai")
        );
    }

    /// A1-P5/P8: every removal publishes; only one that removed a row then emails the owner.
    #[test]
    fn test_a_removal_always_publishes_and_emails_only_when_a_row_went() {
        let d = device("d_1", "acme", "ana@o2.ai", "i_1");
        let email = |removed_by: Option<&str>| {
            RemovalAction::Email(RemovalNotice {
                owner: "ana@o2.ai".into(),
                device_name: "Pixel 8".into(),
                removed_by: removed_by.map(str::to_string),
            })
        };
        for (deleted, found, removed_by, want) in [
            (
                true,
                Some(&d),
                None,
                vec![RemovalAction::Publish, email(None)],
            ),
            (
                true,
                Some(&d),
                Some("admin@o2.ai"),
                vec![RemovalAction::Publish, email(Some("admin@o2.ai"))],
            ),
            (false, Some(&d), None, vec![RemovalAction::Publish]),
            (false, None, None, vec![RemovalAction::Publish]),
        ] {
            assert_eq!(
                removal_actions(deleted, found, removed_by),
                want,
                "deleted={deleted} removed_by={removed_by:?}"
            );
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
        let json = serde_json::to_string(&DeviceList { devices: views }).unwrap();
        let id = format!("{org}_1");
        for secret in ["sess-secret", "tok-secret", "key-secret", "pub-secret", &id] {
            assert!(!json.contains(secret), "{secret} in {json}");
        }
    }

    /// A1-P5: delete own → removed and emailed; again → nothing; another's install → kept.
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

        let (deleted, actions) = remove_device(&org, "ana@o2.ai", "i_1", None).await.unwrap();
        assert!(deleted);
        assert_eq!(actions.len(), 2, "a publish and an email: {actions:?}");

        let again = remove_device(&org, "ana@o2.ai", "i_1", None).await.unwrap();
        assert_eq!(again, (false, vec![RemovalAction::Publish]));

        let others = remove_device(&org, "ana@o2.ai", "i_2", None).await.unwrap();
        assert_eq!(others, (false, vec![RemovalAction::Publish]));
        assert_eq!(device_views(&org, "bo@o2.ai", 10).await.unwrap().len(), 1);
    }

    /// A2a-R11: removing a device on the web ends that install's session and no other.
    #[tokio::test]
    async fn test_a_removal_ends_only_that_installs_session() {
        use crate::request::mobile::tests::{live, paired};

        if !meta_store().await {
            return;
        }
        let org = format!("t_devices_session_{}", config::utils::time::now_micros());
        let owner = format!("ana_{org}@o2.ai");
        let one = paired(&org, &owner, "i_1", "k1").await;
        let two = paired(&org, &owner, "i_2", "k2").await;

        remove_device(&org, &owner, "i_1", None).await.unwrap();

        assert!(!live(&one).await, "the removed install's session ended");
        assert!(live(&two).await, "the other install's session stays");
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
        assert_not_supported(delete_my_device(path).await).await;
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_list_member_devices_is_not_supported_without_enterprise() {
        let path = Path(("default".to_string(), "ana@o2.ai".to_string()));
        assert_not_supported(list_member_devices(path).await).await;
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_delete_member_device_is_not_supported_without_enterprise() {
        let path = Path((
            "default".to_string(),
            "ana@o2.ai".to_string(),
            "i_1".to_string(),
        ));
        assert_not_supported(delete_member_device(path).await).await;
    }
}

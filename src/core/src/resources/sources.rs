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

use common::infra::config::{ALERTS, ORG_USERS, USERS};
use config::{
    RwHashMap,
    meta::{
        alerts::alert::{Alert, is_siem_detection},
        folder::{Folder, FolderType},
        pipeline::PipelineKind,
        resources::{ResourceAlertType, ResourceKind, ResourceRoute, ResourceSummary},
        self_reporting::ai_chat::is_protected_ai_chat_stream,
        user::UserRole,
    },
};
use hashbrown::HashMap;
use infra::{
    pipeline::PipelineRef,
    table::{
        alert_composites::CompositeSummary, anomaly_detection::config::ConfigSummary,
        dashboards::DashboardRef, folders::FolderRef, org_users::OrgUserRecord,
        synthetics_checks::CheckSummary, users::UserRecord,
    },
};

/// One org's folders of one type, by public id and by primary key.
struct Folders<'a> {
    by_id: HashMap<&'a str, &'a FolderRef>,
    by_pk: HashMap<&'a str, &'a FolderRef>,
}

impl<'a> Folders<'a> {
    /// A folder without a public id cannot be routed to, so it resolves nothing.
    fn new(folders: &'a [FolderRef]) -> Self {
        let routable = || folders.iter().filter(|folder| !folder.folder_id.is_empty());
        Self {
            by_id: routable()
                .map(|folder| (folder.folder_id.as_str(), folder))
                .collect(),
            by_pk: routable()
                .map(|folder| (folder.id.as_str(), folder))
                .collect(),
        }
    }
}

/// One org's rows of `kind`, read from the caches of the module that owns them.
/// Blocks on the alert cache lock, so it runs on a blocking thread.
pub(super) fn load(org: &str, kind: ResourceKind) -> Vec<ResourceSummary> {
    let folders = |folder_type| infra::table::folders::cache::list(org, folder_type);
    match kind {
        ResourceKind::Dashboard => dashboards(
            db::dashboards::list_by_org(org),
            &Folders::new(&folders(FolderType::Dashboards)),
        ),
        ResourceKind::Alert => {
            let folders = folders(FolderType::Alerts);
            let folders = Folders::new(&folders);
            let mut rows = cached_alerts(org, ALERTS.blocking_read().iter(), &folders);
            rows.extend(composites(
                infra::table::alert_composites::cache::list(org),
                &folders,
            ));
            rows.extend(anomaly_configs(
                infra::table::anomaly_detection::config::cache::list(org),
                &folders,
            ));
            rows
        }
        ResourceKind::Stream => streams(org, infra::schema::list_stream_settings_keys(org).iter()),
        ResourceKind::Function => {
            let prefix = format!("{org}/");
            transform::QUERY_FUNCTIONS
                .iter()
                .filter_map(|entry| entry.key().strip_prefix(&prefix).map(function))
                .collect()
        }
        ResourceKind::Pipeline => pipelines(crate::pipeline::db::list_refs_by_org(org)),
        ResourceKind::Synthetic => synthetics(
            infra::table::synthetics_checks::cache::list(org),
            &Folders::new(&folders(FolderType::Synthetics)),
        ),
        ResourceKind::User | ResourceKind::ServiceAccount => {
            accounts(org, kind, &ORG_USERS, &USERS)
        }
    }
}

fn dashboards(refs: Vec<DashboardRef>, folders: &Folders) -> Vec<ResourceSummary> {
    refs.into_iter()
        .filter_map(|dashboard| {
            let folder = folders.by_id.get(dashboard.folder_id.as_str())?;
            let route_ref = ResourceRoute::Dashboard {
                dashboard_id: dashboard.dashboard_id.clone(),
                folder_id: folder.folder_id.clone(),
            };
            let row = summary(
                ResourceKind::Dashboard,
                dashboard.dashboard_id,
                dashboard.title,
                route_ref,
            );
            Some(filed(row, folder))
        })
        .collect()
}

/// `ALERTS` holds every org's alerts under `org/alert_id`, each with its public folder id.
fn cached_alerts<'a>(
    org: &str,
    cached: impl Iterator<Item = (&'a String, &'a (Folder, std::sync::Arc<Alert>))>,
    folders: &Folders,
) -> Vec<ResourceSummary> {
    let prefix = format!("{org}/");
    cached
        .filter(|(key, _)| key.starts_with(&prefix))
        .filter_map(|(_, (folder, alert))| {
            let folder = folders.by_id.get(folder.folder_id.as_str())?;
            let alert_type = if alert.is_real_time {
                ResourceAlertType::Realtime
            } else {
                ResourceAlertType::Scheduled
            };
            Some(ResourceSummary {
                enabled: Some(alert.enabled),
                is_siem: is_siem_detection(alert.context_attributes.as_ref()),
                ..alert_row(
                    alert.id?.to_string(),
                    alert.name.clone(),
                    alert_type,
                    folder,
                )
            })
        })
        .collect()
}

fn composites(composites: Vec<CompositeSummary>, folders: &Folders) -> Vec<ResourceSummary> {
    composites
        .into_iter()
        .filter_map(|composite| {
            let folder = folders.by_id.get(composite.folder_id.as_str())?;
            Some(ResourceSummary {
                enabled: Some(composite.enabled),
                is_siem: composite.is_siem,
                ..alert_row(
                    composite.id,
                    composite.name,
                    ResourceAlertType::Composite,
                    folder,
                )
            })
        })
        .collect()
}

/// Anomaly detection configs reference their folder by primary key and are never SIEM.
fn anomaly_configs(configs: Vec<ConfigSummary>, folders: &Folders) -> Vec<ResourceSummary> {
    configs
        .into_iter()
        .filter_map(|config| {
            let folder = folders.by_pk.get(config.folder_id.as_str())?;
            Some(ResourceSummary {
                enabled: Some(config.enabled),
                ..alert_row(
                    config.anomaly_id,
                    config.name,
                    ResourceAlertType::AnomalyDetection,
                    folder,
                )
            })
        })
        .collect()
}

/// Logs, metrics and traces streams from `org/type/name` settings keys, as the UI routes them.
fn streams<'a>(org: &str, keys: impl Iterator<Item = &'a String>) -> Vec<ResourceSummary> {
    let prefix = format!("{org}/");
    keys.filter_map(|key| key.strip_prefix(&prefix))
        .filter_map(|id| stream(org, id))
        .collect()
}

fn stream(org: &str, id: &str) -> Option<ResourceSummary> {
    let mut parts = id.split('/');
    let signal = parts.next()?;
    if !matches!(signal, "logs" | "metrics" | "traces") {
        return None;
    }
    let name = parts.next().filter(|name| !name.is_empty());
    let version_ok = match parts.next() {
        None => true,
        Some(version) => version.parse::<i64>().is_ok() && parts.next().is_none(),
    };
    let Some(name) = name.filter(|_| version_ok) else {
        log::warn!("[RESOURCE SEARCH] skipping stream {id} in {org}: invalid stream cache key");
        return None;
    };
    if is_protected_ai_chat_stream(name) {
        return None;
    }
    let route_ref = ResourceRoute::Stream {
        stream_type: signal.to_owned(),
        stream_name: name.to_owned(),
    };
    Some(summary(
        ResourceKind::Stream,
        format!("{signal}/{name}"),
        name.to_owned(),
        route_ref,
    ))
}

fn function(name: &str) -> ResourceSummary {
    let route_ref = ResourceRoute::Function {
        function_name: name.to_owned(),
    };
    summary(
        ResourceKind::Function,
        name.to_owned(),
        name.to_owned(),
        route_ref,
    )
}

/// Evaluation pipelines are internal to LLM evaluations, so only user pipelines are listed.
fn pipelines(refs: Vec<PipelineRef>) -> Vec<ResourceSummary> {
    refs.into_iter()
        .filter(|pipeline| pipeline.kind == PipelineKind::User)
        .map(|pipeline| {
            let route_ref = ResourceRoute::Pipeline {
                pipeline_id: pipeline.id.clone(),
            };
            ResourceSummary {
                enabled: Some(pipeline.enabled),
                ..summary(
                    ResourceKind::Pipeline,
                    pipeline.id,
                    pipeline.name,
                    route_ref,
                )
            }
        })
        .collect()
}

/// Synthetic checks reference their folder by primary key.
fn synthetics(checks: Vec<CheckSummary>, folders: &Folders) -> Vec<ResourceSummary> {
    checks
        .into_iter()
        .filter_map(|check| {
            let folder = folders.by_pk.get(check.folder_id.as_str())?;
            let route_ref = ResourceRoute::Synthetic {
                check_id: check.id.clone(),
                folder_id: folder.folder_id.clone(),
            };
            let row = ResourceSummary {
                enabled: Some(check.enabled),
                ..summary(ResourceKind::Synthetic, check.id, check.name, route_ref)
            };
            Some(filed(row, folder))
        })
        .collect()
}

/// Members are collected before `users` is read, so no guard of one map is held into the other.
fn accounts(
    org: &str,
    kind: ResourceKind,
    members: &RwHashMap<String, OrgUserRecord>,
    users: &RwHashMap<String, UserRecord>,
) -> Vec<ResourceSummary> {
    let emails = members
        .iter()
        .filter(|member| member.org_id == org && account_kind(&member.role) == kind)
        .map(|member| member.email.to_lowercase())
        .collect::<Vec<_>>();
    emails
        .iter()
        .filter_map(|email| users.get(email).map(|user| account(kind, user.value())))
        .collect()
}

fn account_kind(role: &UserRole) -> ResourceKind {
    if role.is_service_account() {
        ResourceKind::ServiceAccount
    } else {
        ResourceKind::User
    }
}

/// Only the joining space of an empty first or last name is trimmed; other whitespace is kept.
fn account(kind: ResourceKind, user: &UserRecord) -> ResourceSummary {
    let name = format!("{} {}", user.first_name, user.last_name);
    let route_ref = ResourceRoute::User {
        email: user.email.clone(),
    };
    ResourceSummary {
        email: Some(user.email.clone()),
        ..summary(
            kind,
            user.email.clone(),
            name.trim_matches(' ').to_owned(),
            route_ref,
        )
    }
}

fn alert_row(
    id: String,
    name: String,
    alert_type: ResourceAlertType,
    folder: &FolderRef,
) -> ResourceSummary {
    let route_ref = ResourceRoute::Alert {
        alert_id: id.clone(),
        folder_id: folder.folder_id.clone(),
        alert_type,
    };
    filed(summary(ResourceKind::Alert, id, name, route_ref), folder)
}

fn filed(row: ResourceSummary, folder: &FolderRef) -> ResourceSummary {
    ResourceSummary {
        folder_id: Some(folder.folder_id.clone()),
        folder_name: Some(folder.name.clone()),
        ..row
    }
}

/// A blank name falls back to the id, so every row has something to match and show.
fn summary(
    kind: ResourceKind,
    id: String,
    name: String,
    route_ref: ResourceRoute,
) -> ResourceSummary {
    ResourceSummary {
        kind,
        name: if name.trim().is_empty() {
            id.clone()
        } else {
            name
        },
        id,
        folder_id: None,
        folder_name: None,
        route_ref,
        enabled: None,
        email: None,
        is_siem: false,
    }
}

#[cfg(test)]
mod tests {
    use config::meta::user::UserType;
    use svix_ksuid::KsuidLike;

    use super::*;

    fn folder(pk: &str, folder_type: FolderType, folder_id: &str, name: &str) -> FolderRef {
        FolderRef {
            id: pk.into(),
            org: "org".into(),
            folder_type,
            folder_id: folder_id.into(),
            name: name.into(),
        }
    }

    fn ids(rows: &[ResourceSummary]) -> Vec<&str> {
        let mut ids = rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>();
        ids.sort_unstable();
        ids
    }

    fn user(email: &str, first_name: &str, last_name: &str) -> UserRecord {
        UserRecord {
            email: email.into(),
            first_name: first_name.into(),
            last_name: last_name.into(),
            password: String::new(),
            salt: String::new(),
            is_root: false,
            password_ext: None,
            user_type: UserType::Internal,
            created_at: 0,
            updated_at: 0,
            must_reset_password: false,
            password_reset_reason: None,
            flagged_at: None,
            password_updated_at: None,
        }
    }

    #[test]
    fn dashboards_need_a_routable_folder_and_fall_back_to_the_id_for_a_blank_title() {
        let folders = [
            folder("pk1", FolderType::Dashboards, "public1", "Production"),
            folder("pk2", FolderType::Dashboards, "", "No public id"),
        ];
        let dashboard = |id: &str, title: &str, folder_id: &str| DashboardRef {
            org_id: "org".into(),
            dashboard_id: id.into(),
            title: title.into(),
            folder_id: folder_id.into(),
        };
        let rows = dashboards(
            vec![
                dashboard("a", "Alpha", "public1"),
                dashboard("b", "  ", "public1"),
                dashboard("c", "Missing folder", "gone"),
                dashboard("d", "Empty folder id", ""),
            ],
            &Folders::new(&folders),
        );
        assert_eq!(ids(&rows), ["a", "b"]);
        assert_eq!(rows[1].name, "b");
        assert_eq!(rows[0].folder_name.as_deref(), Some("Production"));
        assert_eq!(
            rows[0].route_ref,
            ResourceRoute::Dashboard {
                dashboard_id: "a".into(),
                folder_id: "public1".into(),
            }
        );
        assert_eq!(rows[0].enabled, None);
    }

    #[test]
    fn alerts_union_three_modules_with_their_folder_keys_and_siem_markers() {
        let folders = [folder("pk", FolderType::Alerts, "public", "Alert folder")];
        let folders = Folders::new(&folders);
        let alert = |org: &str, name: &str, folder_id: &str, real_time: bool, siem: bool| {
            let id = svix_ksuid::Ksuid::new(None, None);
            let mut alert = Alert::default();
            alert.id = Some(id);
            alert.name = name.into();
            alert.org_id = org.into();
            alert.is_real_time = real_time;
            alert.enabled = true;
            alert.context_attributes =
                siem.then(|| [("siem".to_string(), "true".to_string())].into());
            let folder = Folder {
                folder_id: folder_id.into(),
                name: "stale cached name".into(),
                description: String::new(),
                icon: None,
            };
            (format!("{org}/{id}"), (folder, std::sync::Arc::new(alert)))
        };
        let cached = [
            alert("org", "Realtime", "public", true, true),
            alert("org", "Scheduled", "public", false, false),
            alert("org", "Folder gone", "gone", false, false),
            alert("other", "Not owned", "public", false, false),
        ];
        let rows = cached_alerts("org", cached.iter().map(|(k, v)| (k, v)), &folders);
        let names = |rows: &[ResourceSummary]| {
            let mut names = rows.iter().map(|r| r.name.as_str()).collect::<Vec<_>>();
            names.sort_unstable();
            names.join(",")
        };
        assert_eq!(names(&rows), "Realtime,Scheduled");
        let realtime = rows.iter().find(|row| row.name == "Realtime").unwrap();
        assert!(realtime.is_siem);
        assert_eq!(realtime.folder_name.as_deref(), Some("Alert folder"));
        assert!(matches!(
            realtime.route_ref,
            ResourceRoute::Alert {
                alert_type: ResourceAlertType::Realtime,
                ..
            }
        ));

        let composite = |id: &str, folder_id: &str, is_siem: bool| CompositeSummary {
            id: id.into(),
            org: "org".into(),
            folder_id: folder_id.into(),
            name: id.into(),
            enabled: false,
            is_siem,
        };
        let rows = composites(
            vec![
                composite("c1", "public", true),
                composite("c2", "pk", false),
            ],
            &folders,
        );
        assert_eq!(ids(&rows), ["c1"]);
        assert!(rows[0].is_siem);
        assert_eq!(rows[0].enabled, Some(false));

        let config = |id: &str, folder_id: &str| ConfigSummary {
            anomaly_id: id.into(),
            org_id: "org".into(),
            name: id.into(),
            folder_id: folder_id.into(),
            enabled: true,
        };
        let rows = anomaly_configs(vec![config("a1", "pk"), config("a2", "public")], &folders);
        assert_eq!(ids(&rows), ["a1"]);
        assert!(!rows[0].is_siem);
        assert_eq!(
            rows[0].route_ref,
            ResourceRoute::Alert {
                alert_id: "a1".into(),
                folder_id: "public".into(),
                alert_type: ResourceAlertType::AnomalyDetection,
            }
        );
    }

    #[test]
    fn streams_hold_one_orgs_logs_metrics_and_traces_without_protected_ones() {
        let keys = [
            "org/traces/payment",
            "org/logs/payment",
            "org/logs/_o2_ai_chat_events",
            "org/enrichment_tables/lookup",
            "org/metrics/cpu",
            "org/logs/",
            "org/logs/cpu/x",
            "org2/logs/leaked",
            "orgx/logs/leaked",
        ]
        .map(String::from);
        let rows = streams("org", keys.iter());
        assert_eq!(
            ids(&rows),
            ["logs/payment", "metrics/cpu", "traces/payment"]
        );
        let traces = rows.iter().find(|row| row.id == "traces/payment").unwrap();
        assert_eq!(traces.name, "payment");
        assert_eq!(
            traces.route_ref,
            ResourceRoute::Stream {
                stream_type: "traces".into(),
                stream_name: "payment".into(),
            }
        );
    }

    #[test]
    fn pipelines_keep_disabled_user_pipelines_only() {
        let pipeline = |id: &str, enabled: bool, kind: PipelineKind| PipelineRef {
            id: id.into(),
            org: "org".into(),
            name: id.into(),
            enabled,
            kind,
        };
        let rows = pipelines(vec![
            pipeline("user", false, PipelineKind::User),
            pipeline("internal", true, PipelineKind::Evaluation),
        ]);
        assert_eq!(ids(&rows), ["user"]);
        assert_eq!(rows[0].enabled, Some(false));
    }

    #[test]
    fn synthetics_resolve_their_folder_by_primary_key() {
        let folders = [folder(
            "pk",
            FolderType::Synthetics,
            "public",
            "Probe folder",
        )];
        let check = |id: &str, folder_id: &str| CheckSummary {
            id: id.into(),
            org_id: "org".into(),
            name: id.into(),
            folder_id: folder_id.into(),
            enabled: false,
        };
        let rows = synthetics(
            vec![check("s1", "pk"), check("s2", "public")],
            &Folders::new(&folders),
        );
        assert_eq!(ids(&rows), ["s1"]);
        assert_eq!(rows[0].folder_id.as_deref(), Some("public"));
        assert_eq!(
            rows[0].route_ref,
            ResourceRoute::Synthetic {
                check_id: "s1".into(),
                folder_id: "public".into(),
            }
        );
    }

    #[test]
    fn accounts_split_by_role_and_trim_only_spaces_from_the_name() {
        for (role, kind) in [
            (UserRole::Root, ResourceKind::User),
            (UserRole::Admin, ResourceKind::User),
            (UserRole::Editor, ResourceKind::User),
            (UserRole::Viewer, ResourceKind::User),
            (UserRole::User, ResourceKind::User),
            (UserRole::ServiceAccount, ResourceKind::ServiceAccount),
            (UserRole::SreAgent, ResourceKind::ServiceAccount),
        ] {
            assert_eq!(account_kind(&role), kind, "{role}");
        }
        let row = account(ResourceKind::User, &user("a@x", "Ann", ""));
        assert_eq!(row.name, "Ann");
        assert_eq!(row.email.as_deref(), Some("a@x"));
        assert_eq!(
            account(ResourceKind::User, &user("b@x", "", "")).name,
            "b@x"
        );
        assert_eq!(
            account(ResourceKind::User, &user("c@x", "\tC", "D")).name,
            "\tC D"
        );
    }

    #[test]
    fn accounts_join_one_orgs_members_to_their_user_records() {
        let members = RwHashMap::default();
        for (org, email, role) in [
            ("org", "member@x", UserRole::Editor),
            ("org", "robot@x", UserRole::ServiceAccount),
            ("org", "no-record@x", UserRole::Admin),
            ("other", "member@x", UserRole::Admin),
        ] {
            members.insert(
                format!("{org}/{email}"),
                OrgUserRecord::new(org, email, role, "token", None),
            );
        }
        let users = RwHashMap::default();
        for email in ["member@x", "robot@x"] {
            users.insert(email.into(), user(email, "Name", ""));
        }
        let rows = |kind| accounts("org", kind, &members, &users);
        assert_eq!(ids(&rows(ResourceKind::User)), ["member@x"]);
        assert_eq!(ids(&rows(ResourceKind::ServiceAccount)), ["robot@x"]);
    }
}

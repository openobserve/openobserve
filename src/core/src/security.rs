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

//! Security (SIEM) permission checks shared by the API crates.

use std::{collections::HashSet, future::Future};

use config::meta::{
    stream::{SecuritySourceSetting, StreamType},
    user::UserRole,
};
use o2_enterprise::enterprise::security::{
    audit, intel::is_intel_list, streams::admits_security_read,
};

use crate::authz::{
    Denial, StreamAccessChecker, StreamAccessDenied,
    list::{
        AuthzUnavailable, OrgWideCheck, SITE_SECURITY_SOURCES, Scope, StreamSet, answer_in_mode,
        security_sources_query, stream_outcomes_for_query, unavailable,
    },
};

/// Why writing or deleting a threat-intel list was refused.
pub const INTEL_LIST_REFUSED: &str = "Threat-intel lists need the Security write permission";

/// True when the user holds `method` on the org's `security` module; always true without RBAC.
/// An OpenFGA outage is `Err`.
pub async fn try_security_allowed(
    org_id: &str,
    user_id: &str,
    method: &str,
) -> Result<bool, AuthzUnavailable> {
    crate::auth::try_check_permissions(
        org_id, org_id, user_id, "security", method, None, true, false, false,
    )
    .await
}

/// True when the license grants Security, so its scoped reads stop with the feature.
pub fn security_licensed() -> bool {
    o2_enterprise::enterprise::license::check_features(&[config::meta::feature::Feature::Security])
}

/// Security read covers a logs stream someone chose as a Security source, without a stream grant.
/// An OpenFGA outage is `Err`.
pub async fn try_security_source_readable(
    org_id: &str,
    user_id: &str,
    stream_name: &str,
) -> Result<bool, AuthzUnavailable> {
    let licensed = security_licensed();
    if !licensed {
        return Ok(false);
    }
    let settings =
        infra::schema::get_settings(org_id, stream_name, config::meta::stream::StreamType::Logs)
            .await;
    if !source_admitted(
        licensed,
        settings.as_ref().and_then(|s| s.security.as_ref()),
    ) {
        return Ok(false);
    }
    try_security_allowed(org_id, user_id, "GET").await
}

/// The first of `streams` the Security data gate holds back from a reader without Security read.
pub fn gated_source<'a>(
    gate_on: bool,
    licensed: bool,
    streams: impl IntoIterator<Item = (&'a str, Option<&'a SecuritySourceSetting>)>,
) -> Option<&'a str> {
    if !gate_on {
        return None;
    }
    streams
        .into_iter()
        .find(|(_, setting)| source_admitted(licensed, *setting))
        .map(|(name, _)| name)
}

/// The refusal for a user without Security read who reads the Security source `stream`.
pub fn security_source_refusal(stream: &str) -> String {
    format!(
        "Stream '{stream}' is a Security source: reading it needs the Security read permission (security GET)"
    )
}

/// The stream the gate refuses among `streams`, or `None`; one Security check at most, and only
/// when a Security source is read. An OpenFGA outage is `Err`.
pub async fn try_security_gate(
    org_id: &str,
    user_id: &str,
    streams: &[(&str, StreamType)],
) -> Result<Option<String>, AuthzUnavailable> {
    let gate_on = o2_enterprise::enterprise::common::config::get_config()
        .siem_detection
        .stream_gate;
    if !gate_on || !streams.iter().any(|(_, t)| *t == StreamType::Logs) {
        return Ok(None);
    }
    let licensed = security_licensed();
    if !licensed || db::user::is_root_user(user_id) {
        return Ok(None);
    }
    let mut settings = Vec::with_capacity(streams.len());
    for (name, _) in streams.iter().filter(|(_, t)| *t == StreamType::Logs) {
        settings.push((
            *name,
            infra::schema::get_settings(org_id, name, StreamType::Logs).await,
        ));
    }
    let gated = gated_source(
        gate_on,
        licensed,
        settings
            .iter()
            .map(|(name, s)| (*name, s.as_ref().and_then(|s| s.security.as_ref()))),
    );
    security_gate_with(
        gated,
        is_org_admin(org_id, user_id),
        try_security_allowed(org_id, user_id, "GET"),
    )
    .await
}

/// [`try_security_gate`] once the gated stream is known; neither future runs without one.
pub async fn security_gate_with(
    gated: Option<&str>,
    exempt: impl Future<Output = bool>,
    security_read: impl Future<Output = Result<bool, AuthzUnavailable>>,
) -> Result<Option<String>, AuthzUnavailable> {
    let Some(stream) = gated else {
        return Ok(None);
    };
    if exempt.await || security_read.await? {
        return Ok(None);
    }
    Ok(Some(stream.to_string()))
}

/// Drops from `streams` the Security sources a reader without Security read may not list.
/// An OpenFGA outage hides them, as a refused grant would.
pub async fn hide_gated_sources<T>(
    org_id: &str,
    user_id: &str,
    streams: &mut Vec<T>,
    source: impl Fn(&T) -> Option<(&str, Option<&SecuritySourceSetting>)>,
) {
    let gate_on = o2_enterprise::enterprise::common::config::get_config()
        .siem_detection
        .stream_gate;
    let licensed = security_licensed();
    let gated = gated_source(gate_on, licensed, streams.iter().filter_map(&source)).is_some();
    if !gated || db::user::is_root_user(user_id) {
        return;
    }
    let exempt = is_org_admin(org_id, user_id).await
        || try_security_allowed(org_id, user_id, "GET")
            .await
            .unwrap_or_else(|err| {
                log::warn!(
                    "[SECURITY] stream list: Security read check for {user_id} failed: {err}"
                );
                false
            });
    if !exempt {
        retain_ungated(streams, licensed, source);
    }
}

/// Drops the stream denials Security read covers, so only streams outside the sources remain.
/// An outage on a Security check keeps the stream denied as unanswered, never admitted.
pub async fn admit_security_sources(
    user_id: &str,
    denied: StreamAccessDenied,
) -> Result<(), StreamAccessDenied> {
    let mut left = StreamAccessDenied::refused(Vec::with_capacity(denied.denials.len()));
    for denial in denied.denials {
        match security_covers(user_id, &denial).await {
            Ok(true) => {}
            Ok(false) => left.denials.push(denial),
            Err(err) => left.unanswered.push((denial, err)),
        }
    }
    for (denial, outage) in denied.unanswered {
        match security_covers(user_id, &denial).await {
            Ok(true) => {}
            Ok(false) => left.unanswered.push((denial, outage)),
            Err(err) => left.unanswered.push((denial, err)),
        }
    }
    if left.is_empty() { Ok(()) } else { Err(left) }
}

pub async fn admit_security_sources_once(
    checker: &dyn StreamAccessChecker,
    org_id: &str,
    user_id: &str,
    denied: Vec<String>,
) -> Result<HashSet<String>, AuthzUnavailable> {
    admit_security_sources_once_with(
        checker,
        org_id,
        user_id,
        denied,
        security_licensed(),
        |name| async move {
            infra::schema::get_settings(org_id, &name, StreamType::Logs)
                .await
                .and_then(|settings| settings.security.clone())
        },
    )
    .await
}

/// The Security Sources answer for the streams `scope` shows: stream grants first, then Security
/// admission for the streams they deny. An error fails it only on a stream it still hides.
pub async fn readable_sources_in_mode<
    LF: Future<Output = Result<Option<StreamSet>, AuthzUnavailable>>,
    SF: Future<Output = Result<HashSet<String>, AuthzUnavailable>>,
>(
    checker: &dyn StreamAccessChecker,
    org_id: &str,
    user_id: &str,
    requested: &StreamSet,
    scope: &Scope,
    legacy: impl FnOnce(StreamSet) -> LF,
    admit: impl FnOnce(Vec<String>) -> SF,
) -> Result<Option<StreamSet>, AuthzUnavailable> {
    // Every mode that runs the legacy answer also serves it, so its outage fails the request.
    let legacy_outage = std::sync::Mutex::new(None);
    let (readable, _) = answer_in_mode(
        checker,
        SITE_SECURITY_SOURCES,
        user_id,
        requested,
        scope,
        |requested| {
            let answer = legacy(requested);
            let legacy_outage = &legacy_outage;
            async move {
                answer.await.unwrap_or_else(|err| {
                    *legacy_outage
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(err);
                    Some(StreamSet::new())
                })
            }
        },
        |requested| async move {
            let query = security_sources_query(org_id, user_id);
            let (mut readable, denials, answers) =
                stream_outcomes_for_query(checker, &query, &requested).await?;
            if let Some(readable) = &mut readable {
                let denied = requested
                    .difference(readable)
                    .map(|(_, name)| name.clone())
                    .collect();
                readable.extend(
                    admit(denied)
                        .await?
                        .into_iter()
                        .map(|name| (StreamType::Logs, name)),
                );
            }
            if let Some(reason) = denials.hidden_error(
                &readable,
                requested.iter().map(|(kind, name)| (*kind, name.as_str())),
            ) {
                return Err(reason.into());
            }
            Ok((readable, answers))
        },
    )
    .await?;
    let legacy_outage = legacy_outage
        .into_inner()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    match legacy_outage {
        Some(err) => Err(unavailable(SITE_SECURITY_SOURCES, err)),
        None => Ok(readable),
    }
}

/// A threat-intel list write (`POST`) or delete (`DELETE`) also needs that Security grant.
/// An OpenFGA outage is `Err`.
pub async fn try_intel_list_write_allowed(
    org_id: &str,
    user_id: &str,
    table: &str,
    method: &str,
) -> Result<bool, AuthzUnavailable> {
    if !is_intel_list(table) {
        return Ok(true);
    }
    if !try_security_allowed(org_id, user_id, method).await? {
        return Ok(false);
    }
    audit::mark();
    Ok(true)
}

/// [`admit_security_sources_once`] with the license and each stream's setting supplied.
pub async fn admit_security_sources_once_with<F: Future<Output = Option<SecuritySourceSetting>>>(
    checker: &dyn StreamAccessChecker,
    org_id: &str,
    user_id: &str,
    denied: Vec<String>,
    licensed: bool,
    mut settings: impl FnMut(String) -> F,
) -> Result<HashSet<String>, AuthzUnavailable> {
    let mut admitted = HashSet::new();
    if !licensed {
        return Ok(admitted);
    }
    for name in denied {
        let setting = settings(name.clone()).await;
        if source_admitted(licensed, setting.as_ref()) {
            admitted.insert(name);
        }
    }
    if admitted.is_empty() {
        return Ok(admitted);
    }
    let check = OrgWideCheck {
        resource: "security",
        permission: "GET",
        use_all_org: true,
        use_self_context: false,
        use_self_parent: false,
    };
    if !checker.org_wide_check(user_id, org_id, &check).await? {
        admitted.clear();
    }
    Ok(admitted)
}

/// Keeps the streams `source` does not mark as an admitted Security source.
fn retain_ungated<T>(
    streams: &mut Vec<T>,
    licensed: bool,
    source: impl Fn(&T) -> Option<(&str, Option<&SecuritySourceSetting>)>,
) {
    streams.retain(|s| source(s).is_none_or(|(_, setting)| !source_admitted(licensed, setting)));
}

async fn is_org_admin(org_id: &str, user_id: &str) -> bool {
    crate::users::get_user(Some(org_id), user_id)
        .await
        .is_some_and(|user| matches!(user.role, UserRole::Root | UserRole::Admin))
}

async fn security_covers(user_id: &str, denial: &Denial) -> Result<bool, AuthzUnavailable> {
    match denial {
        Denial::Stream(s) if s.stream_type == config::meta::stream::StreamType::Logs => {
            try_security_source_readable(&s.org_id, user_id, &s.name).await
        }
        _ => Ok(false),
    }
}

fn source_admitted(
    licensed: bool,
    setting: Option<&config::meta::stream::SecuritySourceSetting>,
) -> bool {
    licensed && admits_security_read(setting)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::authz::{
        FakeStreamChecker, TypedStream,
        list::{
            ListMode, ListPolicy, SITE_SECURITY_SOURCES, StreamSet, UnavailableReason,
            stream_answers,
        },
        within_budget,
    };

    #[tokio::test]
    async fn test_two_thousand_security_sources_need_one_security_get() {
        let checker = FakeStreamChecker::default();
        checker.grant_org_wide_check("analyst", "org", "security");
        let names: Vec<_> = (0..2_000).map(|i| format!("source_{i}")).collect();
        let admitted = within_budget(
            1,
            admit_security_sources_once_with(
                &checker,
                "org",
                "analyst",
                names.clone(),
                true,
                |_| async {
                    Some(SecuritySourceSetting {
                        included: Some(true),
                        ..Default::default()
                    })
                },
            ),
        )
        .await
        .unwrap();
        assert_eq!(admitted, names.into_iter().collect());
        assert_eq!(checker.calls("analyst").org_wide_checks, 1);
        assert_eq!(checker.calls("analyst").object_checks, 0);
    }

    #[tokio::test]
    async fn test_unlicensed_sources_skip_settings_and_security_get() {
        let checker = FakeStreamChecker::default();
        checker.grant_org_wide_check("analyst", "org", "security");
        let admitted = admit_security_sources_once_with(
            &checker,
            "org",
            "analyst",
            vec!["source".to_string()],
            false,
            |_| async { panic!("an unlicensed request must not read settings") },
        )
        .await
        .unwrap();
        assert!(admitted.is_empty());
        assert_eq!(checker.calls("analyst").org_wide_checks, 0);
    }

    #[tokio::test]
    async fn test_unconfigured_sources_skip_security_get() {
        let checker = FakeStreamChecker::default();
        checker.grant_org_wide_check("analyst", "org", "security");
        let admitted = admit_security_sources_once_with(
            &checker,
            "org",
            "analyst",
            vec!["missing".to_string(), "classifier_only".to_string()],
            true,
            |name| async move { (name == "classifier_only").then(SecuritySourceSetting::default) },
        )
        .await
        .unwrap();
        assert!(admitted.is_empty());
        assert_eq!(checker.calls("analyst").org_wide_checks, 0);
    }

    #[tokio::test]
    async fn test_security_get_error_propagates() {
        let checker = FakeStreamChecker::default();
        checker.fail_org_wide_check_once("analyst", UnavailableReason::Transport);
        let admitted = admit_security_sources_once_with(
            &checker,
            "org",
            "analyst",
            vec!["source".to_string()],
            true,
            |_| async {
                Some(SecuritySourceSetting {
                    included: Some(true),
                    ..Default::default()
                })
            },
        )
        .await;
        assert_eq!(admitted, Err(UnavailableReason::Transport.into()));
        assert_eq!(checker.calls("analyst").org_wide_checks, 1);
    }

    #[tokio::test]
    async fn test_security_get_denial_admits_no_sources() {
        let checker = FakeStreamChecker::default();
        let admitted = admit_security_sources_once_with(
            &checker,
            "org",
            "analyst",
            vec!["source".to_string()],
            true,
            |_| async {
                Some(SecuritySourceSetting {
                    included: Some(true),
                    ..Default::default()
                })
            },
        )
        .await
        .unwrap();
        assert!(admitted.is_empty());
        assert_eq!(checker.calls("analyst").org_wide_checks, 1);
    }

    #[tokio::test]
    async fn test_security_sources_new_path_within_five_calls() {
        let checker = FakeStreamChecker::default();
        checker.set_list_mode("analyst", ListMode::On);
        checker.grant_org_wide_check("analyst", "org", "security");
        let requested: StreamSet = (0..2_000)
            .map(|i| (StreamType::Logs, format!("source_{i}")))
            .collect();
        let readable = within_budget(5, async {
            let (readable, _) = stream_answers(
                &checker,
                SITE_SECURITY_SOURCES,
                "analyst",
                "org",
                &requested,
                &[StreamType::Logs],
            )
            .await
            .unwrap();
            let mut readable = readable.unwrap();
            let denied = requested
                .difference(&readable)
                .map(|(_, name)| name.clone())
                .collect();
            let admitted = admit_security_sources_once_with(
                &checker,
                "org",
                "analyst",
                denied,
                true,
                |_| async {
                    Some(SecuritySourceSetting {
                        included: Some(true),
                        ..Default::default()
                    })
                },
            )
            .await
            .unwrap();
            readable.extend(admitted.into_iter().map(|name| (StreamType::Logs, name)));
            readable
        })
        .await;
        assert_eq!(readable, requested);
        assert_eq!(checker.calls("analyst").total(), 5);
        assert_eq!(checker.calls("analyst").org_wide_checks, 1);
        assert_eq!(checker.calls("analyst").object_checks, 0);
    }

    #[tokio::test]
    async fn security_sources_skip_a_timeout_outside_the_requested_scope() {
        let checker = FakeStreamChecker::default();
        let user = "analyst";
        let org = "org";
        checker.set_list_mode(user, ListMode::On);
        checker.set_list_policy(user, ListPolicy::Disabled);
        checker.grant_read(
            user,
            &TypedStream {
                org_id: org.to_string(),
                stream_type: StreamType::Logs,
                name: "allowed".to_string(),
            },
        );
        checker.fail_object_check_of(user, "failed", UnavailableReason::Timeout);
        let allowed = (StreamType::Logs, "allowed".to_string());
        let requested = StreamSet::from([allowed.clone(), (StreamType::Logs, "failed".into())]);
        let scope = Scope::requested([allowed.clone()]);

        let result = readable_sources_in_mode(
            &checker,
            org,
            user,
            &requested,
            &scope,
            |_| async { panic!("on mode must use the list path") },
            |denied| async move {
                assert!(denied.is_empty());
                Ok(HashSet::new())
            },
        )
        .await;

        assert_eq!(result, Ok(Some(StreamSet::from([allowed]))));
        assert_eq!(checker.calls(user).object_checks, 1);
    }

    #[tokio::test]
    async fn security_sources_report_a_timeout_for_a_requested_source_that_stays_denied() {
        let checker = FakeStreamChecker::default();
        let user = "analyst";
        let org = "org";
        checker.set_list_mode(user, ListMode::On);
        checker.set_list_policy(user, ListPolicy::Disabled);
        checker.fail_object_check_of(user, "failed", UnavailableReason::Timeout);
        let failed = (StreamType::Logs, "failed".to_string());
        let scope = Scope::requested([failed.clone()]);
        let requested = StreamSet::from([failed]);

        let result = readable_sources_in_mode(
            &checker,
            org,
            user,
            &requested,
            &scope,
            |_| async { panic!("on mode must use the list path") },
            |denied| {
                assert_eq!(denied, ["failed".to_string()]);
                admit_security_sources_once_with(&checker, org, user, denied, true, |_| async {
                    Some(SecuritySourceSetting {
                        included: Some(true),
                        ..Default::default()
                    })
                })
            },
        )
        .await;

        assert_eq!(result, Err(UnavailableReason::Timeout.into()));
        let calls = checker.calls(user);
        assert_eq!((calls.object_checks, calls.org_wide_checks), (1, 1));
    }

    #[test]
    fn test_an_unlicensed_or_classifier_only_source_admits_no_reader() {
        use config::meta::stream::{SecuritySourceSetting, SecurityVerdict};

        let auto = SecuritySourceSetting {
            verdict: Some(SecurityVerdict::Auto),
            ..Default::default()
        };
        let included = SecuritySourceSetting {
            included: Some(true),
            ..Default::default()
        };
        assert!(!source_admitted(true, Some(&auto)));
        assert!(source_admitted(true, Some(&included)));
        assert!(!source_admitted(false, Some(&included)));
        assert!(!source_admitted(true, None));
    }

    #[tokio::test]
    async fn test_only_intel_lists_need_the_security_grant() {
        let stranger = format!("{}@example.com", config::ider::ksuid());
        assert_eq!(
            try_intel_list_write_allowed("org", &stranger, "geo_lookup", "POST").await,
            Ok(true)
        );
        assert_eq!(
            try_intel_list_write_allowed("org", &stranger, "ioc_bad_ips", "POST").await,
            Ok(false)
        );
    }

    fn included() -> SecuritySourceSetting {
        SecuritySourceSetting {
            included: Some(true),
            ..Default::default()
        }
    }

    #[test]
    fn the_gate_holds_back_only_admitted_security_sources() {
        let source = included();
        let classifier_only = SecuritySourceSetting {
            verdict: Some(config::meta::stream::SecurityVerdict::Auto),
            ..Default::default()
        };
        assert_eq!(
            gated_source(true, true, [("okta_auth", Some(&source))]),
            Some("okta_auth")
        );
        assert_eq!(gated_source(true, true, [("app_logs", None)]), None);
        assert_eq!(
            gated_source(true, true, [("noisy", Some(&classifier_only))]),
            None
        );
    }

    #[test]
    fn the_gate_is_off_with_the_flag_or_without_the_license() {
        let source = included();
        assert_eq!(
            gated_source(false, true, [("okta_auth", Some(&source))]),
            None
        );
        assert_eq!(
            gated_source(true, false, [("okta_auth", Some(&source))]),
            None
        );
    }

    #[test]
    fn a_multi_stream_query_is_gated_when_any_stream_is_a_source() {
        let source = included();
        let streams = [
            ("app_logs", None),
            ("aws_cloudtrail", Some(&source)),
            ("nginx", None),
        ];
        assert_eq!(gated_source(true, true, streams), Some("aws_cloudtrail"));
        assert_eq!(
            gated_source(true, true, [("app_logs", None), ("nginx", None)]),
            None
        );
    }

    #[tokio::test]
    async fn an_ungated_query_sends_no_security_check() {
        let answer = security_gate_with(
            None,
            async { panic!("an ungated query must not look up the role") },
            async { panic!("an ungated query must not ask OpenFGA") },
        )
        .await;
        assert_eq!(answer, Ok(None));
    }

    #[tokio::test]
    async fn root_and_admins_pass_the_gate_without_a_security_check() {
        let answer = security_gate_with(Some("okta_auth"), async { true }, async {
            panic!("an exempt user must not ask OpenFGA")
        })
        .await;
        assert_eq!(answer, Ok(None));
    }

    #[tokio::test]
    async fn the_gate_follows_the_security_grant() {
        let granted = security_gate_with(Some("okta_auth"), async { false }, async { Ok(true) });
        assert_eq!(granted.await, Ok(None));
        let refused = security_gate_with(Some("okta_auth"), async { false }, async { Ok(false) });
        assert_eq!(refused.await, Ok(Some("okta_auth".to_string())));
        let outage = security_gate_with(Some("okta_auth"), async { false }, async {
            Err(UnavailableReason::Timeout.into())
        });
        assert_eq!(outage.await, Err(UnavailableReason::Timeout.into()));
    }

    #[test]
    fn the_refusal_names_the_stream_and_the_security_permission() {
        let message = security_source_refusal("okta_auth");
        assert!(message.contains("okta_auth"));
        assert!(message.contains("Security read permission"));
    }

    #[test]
    fn the_stream_list_drops_only_security_sources() {
        let source = included();
        let mut streams = vec![
            ("okta_auth", StreamType::Logs, Some(source.clone())),
            ("app_logs", StreamType::Logs, None),
            ("okta_auth", StreamType::Metrics, Some(source)),
        ];
        retain_ungated(&mut streams, true, |(name, stream_type, setting)| {
            (*stream_type == StreamType::Logs).then_some((*name, setting.as_ref()))
        });
        let kept: Vec<_> = streams.iter().map(|(n, t, _)| (*n, *t)).collect();
        assert_eq!(
            kept,
            [
                ("app_logs", StreamType::Logs),
                ("okta_auth", StreamType::Metrics)
            ]
        );
    }

    #[test]
    fn scheduled_searches_never_reach_the_gate() {
        let paths = [
            (
                "grpc_search.rs",
                include_str!("../../search_service/src/grpc_search.rs"),
            ),
            (
                "search_service/lib.rs",
                include_str!("../../search_service/src/lib.rs"),
            ),
            ("alerts/mod.rs", include_str!("alerts/mod.rs")),
        ];
        for (file, text) in paths {
            for gate in [
                "check_stream_permissions",
                "try_security_gate",
                "check_security_gate",
            ] {
                assert!(!text.contains(gate), "{file} must not call {gate}");
            }
        }
    }
}

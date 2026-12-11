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

use config::meta::{self_reporting::ai_chat::AI_CHAT_EVENTS_STREAM, stream::StreamType};
#[cfg(feature = "enterprise")]
use config::{
    META_ORG_ID,
    meta::self_reporting::usage::{AUDIT_STREAM, USAGE_STREAM},
};
use infra::errors::Error;

/// Streams no customer can write that every org still reads while search is blocked.
pub const OPERATIONAL_STREAMS: [&str; 1] = [AI_CHAT_EVENTS_STREAM];

#[inline]
pub fn check_search_allowed(
    _org_id: &str,
    _stream: Option<(&str, StreamType)>,
) -> Result<(), Error> {
    #[cfg(feature = "enterprise")]
    {
        if is_license_exempt_stream(_org_id, _stream) {
            return Ok(());
        }
        check_usage_block(_org_id)?;
        // this is installation level limit for all orgs combined
        if !o2_enterprise::enterprise::license::search_allowed() {
            Err(Error::Message(search_blocked_message(
                o2_enterprise::enterprise::license::current_license_id().as_deref(),
            )))
        } else {
            Ok(())
        }
    }

    #[cfg(not(feature = "enterprise"))]
    Ok(())
}

/// The gate for a handler whose request may read streams it does not name.
#[inline]
pub fn check_org_search_allowed(org_id: &str) -> Result<(), Error> {
    // the meta org passes as it does on the gated routes, where operators diagnose the gate
    #[cfg(feature = "enterprise")]
    if org_id == META_ORG_ID {
        return Ok(());
    }
    check_search_allowed(org_id, None)
}

/// The `40003` refusal for an org over a contract usage limit, or `None`; outside cloud builds
/// `usage_block` is always `None`.
pub fn usage_limit_refusal(_org_id: &str) -> Option<Error> {
    #[cfg(feature = "enterprise")]
    {
        o2_enterprise::enterprise::license::usage_block(_org_id)
            .map(|block| Error::ErrorCode(usage_limit_code(&block)))
    }
    #[cfg(not(feature = "enterprise"))]
    None
}

/// `Err` with the `40003` refusal while the org is blocked.
pub fn check_usage_block(org_id: &str) -> Result<(), Error> {
    usage_limit_refusal(org_id).map_or(Ok(()), Err)
}

/// The error code a usage block answers with.
#[cfg(feature = "enterprise")]
pub fn usage_limit_code(
    block: &o2_enterprise::enterprise::license::UsageBlock,
) -> infra::errors::ErrorCodes {
    infra::errors::ErrorCodes::ContractUsageLimitExceeded {
        meters: block.meters.join(", "),
        until: block.until,
    }
}

pub fn is_operational_stream(stream: &str) -> bool {
    OPERATIONAL_STREAMS.contains(&stream)
}

/// The meta org's usage and audit logs, and every org's own operational logs, stay searchable.
#[cfg(feature = "enterprise")]
#[inline]
fn is_license_exempt_stream(org_id: &str, stream: Option<(&str, StreamType)>) -> bool {
    // a customer can ingest traces or metrics under any name, so only the logs stream is exempt
    let Some((name, StreamType::Logs)) = stream else {
        return false;
    };
    (org_id == META_ORG_ID && (name == USAGE_STREAM || name == AUDIT_STREAM))
        || is_operational_stream(name)
}

#[cfg(feature = "enterprise")]
pub(crate) fn search_blocked_message(license_id: Option<&str>) -> String {
    match license_id.filter(|id| !id.is_empty()) {
        Some(id) => format!(
            "Search is temporarily disabled due to exceeding allotted ingestion limit. License ID: {id}. Please contact your administrator."
        ),
        None => "Search is temporarily disabled due to exceeding allotted ingestion limit. Please contact your administrator.".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(not(feature = "enterprise"))]
    #[test]
    fn test_check_search_allowed_non_enterprise_always_ok() {
        assert!(check_search_allowed("myorg", None).is_ok());
        assert!(check_search_allowed("myorg", Some(("logs", StreamType::Logs))).is_ok());
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_search_blocked_message_names_the_license() {
        assert_eq!(
            search_blocked_message(Some("2HbQ7f3aZk")),
            "Search is temporarily disabled due to exceeding allotted ingestion limit. License ID: 2HbQ7f3aZk. Please contact your administrator."
        );
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_search_blocked_message_without_a_license_keeps_the_old_text() {
        let old = "Search is temporarily disabled due to exceeding allotted ingestion limit. Please contact your administrator.";
        assert_eq!(search_blocked_message(None), old);
        assert_eq!(search_blocked_message(Some("")), old);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn usage_and_audit_stay_meta_only() {
        assert!(is_license_exempt_stream(
            META_ORG_ID,
            Some((USAGE_STREAM, StreamType::Logs))
        ));
        assert!(is_license_exempt_stream(
            META_ORG_ID,
            Some((AUDIT_STREAM, StreamType::Logs))
        ));
        assert!(!is_license_exempt_stream(
            "customer_org",
            Some((AUDIT_STREAM, StreamType::Logs))
        ));
        assert!(!is_license_exempt_stream(
            "customer_org",
            Some((USAGE_STREAM, StreamType::Logs))
        ));
        assert!(!is_license_exempt_stream(
            META_ORG_ID,
            Some(("logs", StreamType::Logs))
        ));
        assert!(!is_license_exempt_stream(META_ORG_ID, None));
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn operational_streams_are_exempt_in_every_org() {
        for org in ["acme", META_ORG_ID] {
            for stream in OPERATIONAL_STREAMS {
                assert!(is_operational_stream(stream), "{stream}");
                assert!(
                    is_license_exempt_stream(org, Some((stream, StreamType::Logs))),
                    "{org} {stream}"
                );
            }
        }
        assert!(!is_license_exempt_stream("acme", None));
        for stream in [
            "logs",
            "synthetics_step_results",
            "errors",
            "_anomalies",
            "_llm_scores",
            "_agent_signals",
        ] {
            assert!(!is_operational_stream(stream), "{stream}");
            assert!(
                !is_license_exempt_stream("acme", Some((stream, StreamType::Logs))),
                "{stream}"
            );
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn only_logs_streams_are_exempt() {
        for stream_type in [
            StreamType::Traces,
            StreamType::Metrics,
            StreamType::Metadata,
        ] {
            for stream in OPERATIONAL_STREAMS {
                assert!(
                    !is_license_exempt_stream("acme", Some((stream, stream_type))),
                    "{stream} {stream_type}"
                );
            }
            for stream in [USAGE_STREAM, AUDIT_STREAM] {
                assert!(
                    !is_license_exempt_stream(META_ORG_ID, Some((stream, stream_type))),
                    "{stream} {stream_type}"
                );
            }
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn user_writable_history_streams_are_not_exempt() {
        use config::meta::self_reporting::usage::TRIGGERS_STREAM;

        for stream in [TRIGGERS_STREAM, "synthetics_results"] {
            assert!(!is_operational_stream(stream), "{stream}");
            for org in ["acme", META_ORG_ID] {
                assert!(
                    !is_license_exempt_stream(org, Some((stream, StreamType::Logs))),
                    "{org} {stream}"
                );
            }
        }
    }

    #[test]
    fn every_exempt_operational_stream_is_refused_by_otlp_ingest() {
        for stream in OPERATIONAL_STREAMS {
            assert!(
                config::meta::self_reporting::ai_chat::is_protected_ai_chat_stream(stream),
                "{stream}"
            );
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn otlp_writable_calibration_digests_stay_gated() {
        let digests = "_o2_alert_calibration_digests";
        assert!(!config::meta::self_reporting::ai_chat::is_protected_ai_chat_stream(digests));
        assert!(!is_operational_stream(digests));
        for org in ["acme", META_ORG_ID] {
            assert!(
                !is_license_exempt_stream(org, Some((digests, StreamType::Logs))),
                "{org}"
            );
        }
    }

    #[test]
    fn operational_allowlist_is_exactly_the_design_list() {
        assert_eq!(OPERATIONAL_STREAMS, ["_o2_ai_chat_events"]);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn check_search_allowed_passes_operational_streams_with_the_gate_closed() {
        use config::meta::self_reporting::usage::TRIGGERS_STREAM;
        use o2_enterprise::enterprise::license::close_search_gate_for_tests;

        let _gate = close_search_gate_for_tests().await;
        for stream in OPERATIONAL_STREAMS {
            assert!(
                check_search_allowed("acme", Some((stream, StreamType::Logs))).is_ok(),
                "{stream}"
            );
        }
        let refused = check_search_allowed("acme", Some(("logs", StreamType::Logs)))
            .unwrap_err()
            .to_string();
        assert!(
            refused.starts_with("Error# Search is temporarily disabled"),
            "{refused}"
        );
        assert!(check_search_allowed("acme", None).is_err());
        assert!(check_search_allowed("acme", Some((TRIGGERS_STREAM, StreamType::Logs))).is_err());
        assert!(
            check_search_allowed("acme", Some((AI_CHAT_EVENTS_STREAM, StreamType::Traces)))
                .is_err()
        );
        assert!(
            check_search_allowed("acme", Some(("synthetics_results", StreamType::Logs))).is_err()
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn the_org_wide_gate_passes_only_the_meta_org_while_search_is_blocked() {
        use o2_enterprise::enterprise::license::close_search_gate_for_tests;

        let _gate = close_search_gate_for_tests().await;
        assert!(check_org_search_allowed(META_ORG_ID).is_ok());
        let refused = check_org_search_allowed("acme").unwrap_err().to_string();
        assert!(
            refused.starts_with("Error# Search is temporarily disabled"),
            "{refused}"
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn the_org_wide_gate_passes_every_org_while_search_is_open() {
        let _held = o2_enterprise::enterprise::license::TEST_STATICS_LOCK
            .lock()
            .await;
        assert!(check_org_search_allowed("acme").is_ok());
        assert!(check_org_search_allowed(META_ORG_ID).is_ok());
    }
}

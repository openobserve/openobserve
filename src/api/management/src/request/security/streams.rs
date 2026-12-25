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

use axum::response::Response;
use config::meta::stream::{
    DataRetentionDefaults, StreamSettings, StreamType, UpdateStreamSettings,
};
use o2_enterprise::enterprise::security::streams::{
    is_security_source, weakens_retention, weakens_security_source,
};
use openobserve_core::security::is_security_stream;

use super::try_security_allowed;

pub const REFUSED: &str = "Security source streams need the Security delete permission";

/// Refuses deleting a Security source stream or its data without the Security delete grant.
pub async fn guard_stream_delete(
    org_id: &str,
    user_id: &str,
    stream_name: &str,
    stream_type: StreamType,
) -> Result<(), Response> {
    let settings = infra::schema::get_settings(org_id, stream_name, stream_type).await;
    let source = security_owned(stream_name, stream_type)
        || settings.is_some_and(|s| is_security_source(s.security.as_ref()));
    if stream_type == StreamType::EnrichmentTables {
        super::intel::guard_intel_list(
            org_id,
            user_id,
            stream_name,
            o2_enterprise::enterprise::security::intel::ListChange::Delete,
        )
        .await?;
    }
    if source {
        o2_enterprise::enterprise::security::audit::mark();
    }
    refuse_unless_admin(org_id, user_id, source).await
}

/// Refuses weakening a Security source without Security DELETE; `Ok(true)` if it touches one.
pub async fn guard_settings_update(
    org_id: &str,
    user_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    update: &UpdateStreamSettings,
) -> Result<bool, Response> {
    let runs = security_owned(stream_name, stream_type);
    let current = infra::schema::get_settings(org_id, stream_name, stream_type)
        .await
        .map(|s| (*s).clone())
        .or_else(|| runs.then(StreamSettings::default));
    let source = current
        .as_ref()
        .is_some_and(|s| is_security_source(s.security.as_ref()));
    // what `data_retention: 0` resolves to for this stream (org per-type, org default, global)
    let inherited =
        db::organization::stream_retention_days(org_id, stream_type, stream_name, 0).await;
    let weakens = current
        .as_ref()
        .is_some_and(|current| weakens_under(current, update, inherited, runs));
    refuse_unless_admin(org_id, user_id, weakens).await?;
    Ok(source || runs || update.security.is_some())
}

/// The SIEM run history, which holds Security data whatever its setting says.
fn security_owned(stream_name: &str, stream_type: StreamType) -> bool {
    stream_type == StreamType::Logs && is_security_stream(stream_name)
}

/// Judges `data_retention: 0` by what the stream then inherits, where 0 keeps data forever.
/// After a failed read the update is refused if the shortest or the longest value weakens it.
fn weakens_under(
    current: &StreamSettings,
    update: &UpdateStreamSettings,
    inherited: Result<i64, infra::errors::Error>,
    runs: bool,
) -> bool {
    let candidates = match inherited {
        Ok(0) => vec![i64::MAX],
        Ok(days) => vec![days],
        Err(e) => {
            log::error!("[SECURITY] inherited retention read failed: {e}");
            vec![1, i64::MAX]
        }
    };
    candidates.into_iter().any(|days| {
        if runs {
            weakens_retention(current, update, days)
        } else {
            weakens_security_source(current, update, days)
        }
    })
}

/// Refuses org defaults that shorten a Security source without the Security delete grant.
/// `Some` holds the stored defaults the answer rests on; the write must still find them.
pub async fn guard_org_retention_update(
    org_id: &str,
    user_id: &str,
    update: &DataRetentionDefaults,
) -> Result<Option<DataRetentionDefaults>, Response> {
    let current = db::organization::org_retention_defaults(org_id)
        .await
        .inspect_err(|e| log::error!("[SECURITY] org retention read failed: {e}"))
        .ok();
    // unknown stored defaults are refused: a source may get shorter under them
    let destructive = match &current {
        Some(current) => shortens_a_security_source(org_id, current, update).await,
        None => true,
    };
    refuse_unless_admin(org_id, user_id, destructive).await?;
    Ok(current.filter(|_| !destructive))
}

/// Whether any Security source keeps its data for fewer days under `update` than `current`.
async fn shortens_a_security_source(
    org_id: &str,
    current: &DataRetentionDefaults,
    update: &DataRetentionDefaults,
) -> bool {
    if current == update {
        return false;
    }
    let streams = match stream::try_get_streams(org_id, None, false, None).await {
        Ok(streams) => streams,
        Err(e) => {
            log::error!("[SECURITY] stream listing failed for {org_id}: {e}");
            return true;
        }
    };
    for stream in streams {
        if !security_owned(&stream.name, stream.stream_type)
            && !is_security_source(stream.settings.security.as_ref())
        {
            continue;
        }
        let days = |org| {
            db::organization::stream_retention_days_under(
                org,
                org_id,
                stream.stream_type,
                &stream.name,
                stream.settings.data_retention,
            )
        };
        if retention_shortened(days(current).await, days(update).await) {
            return true;
        }
    }
    false
}

/// 0 keeps the data forever; a failed read is treated as shortened.
fn retention_shortened(
    before: Result<i64, infra::errors::Error>,
    after: Result<i64, infra::errors::Error>,
) -> bool {
    let days = |days: i64| if days > 0 { days } else { i64::MAX };
    match (before, after) {
        (Ok(before), Ok(after)) => days(after) < days(before),
        (Err(e), _) | (_, Err(e)) => {
            log::error!("[SECURITY] effective retention read failed: {e}");
            true
        }
    }
}

/// A `security` change is audited by its summary row, so its request row is not stamped too.
pub fn audits_settings_request(touches_security: bool, summary_written: bool) -> bool {
    touches_security && !summary_written
}

async fn refuse_unless_admin(
    org_id: &str,
    user_id: &str,
    destructive: bool,
) -> Result<(), Response> {
    if !destructive {
        return Ok(());
    }
    openobserve_core::authz::unavailable::require_permission(
        try_security_allowed(org_id, user_id, "DELETE").await,
        REFUSED,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const SIEM_RUNS: &str = config::meta::self_reporting::usage::SIEM_TRIGGERS_STREAM;

    #[tokio::test]
    async fn test_a_destructive_change_needs_the_security_delete_grant() {
        let stranger = format!("{}@example.com", config::ider::ksuid());
        let refused = refuse_unless_admin("org", &stranger, true)
            .await
            .unwrap_err();
        assert_eq!(refused.status(), axum::http::StatusCode::FORBIDDEN);
        assert!(refuse_unless_admin("org", &stranger, false).await.is_ok());
    }

    #[test]
    fn test_retention_zero_is_judged_by_what_the_stream_inherits() {
        let source = config::meta::stream::StreamSettings {
            data_retention: 30,
            security: Some(config::meta::stream::SecuritySourceSetting {
                included: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        };
        let retention = |days| UpdateStreamSettings {
            data_retention: Some(days),
            ..Default::default()
        };
        let down = || Err(infra::errors::Error::Message("down".to_string()));
        assert!(
            weakens_under(&source, &retention(0), Ok(3), false),
            "the org default is shorter than 30 days"
        );
        assert!(!weakens_under(&source, &retention(0), Ok(90), false));
        assert!(
            !weakens_under(&source, &retention(0), Ok(0), false),
            "0 keeps the data forever"
        );
        assert!(
            weakens_under(&source, &retention(0), down(), false),
            "an unknown default is refused"
        );
        // a source that inherits its retention: an unknown default never hides a shorter value
        let inheriting = config::meta::stream::StreamSettings {
            data_retention: 0,
            ..source.clone()
        };
        assert!(weakens_under(&inheriting, &retention(7), Ok(90), false));
        assert!(weakens_under(&inheriting, &retention(7), down(), false));
        assert!(!weakens_under(&source, &retention(60), down(), false));
    }

    #[test]
    fn test_a_source_is_shortened_only_by_fewer_effective_days() {
        let down = || Err(infra::errors::Error::Message("down".to_string()));
        assert!(retention_shortened(Ok(30), Ok(3)));
        assert!(!retention_shortened(Ok(30), Ok(30)));
        assert!(!retention_shortened(Ok(30), Ok(60)));
        assert!(retention_shortened(Ok(0), Ok(3)), "0 kept the data forever");
        assert!(!retention_shortened(Ok(3), Ok(0)));
        assert!(retention_shortened(down(), Ok(30)));
        assert!(retention_shortened(Ok(30), down()));
    }

    #[test]
    fn test_a_security_change_is_audited_once() {
        assert!(
            !audits_settings_request(true, true),
            "the summary row covers it"
        );
        assert!(audits_settings_request(true, false));
        assert!(!audits_settings_request(false, false));
    }

    #[tokio::test]
    async fn test_the_settings_guard_never_stamps_the_request_row_itself() {
        let stranger = format!("{}@example.com", config::ider::ksuid());
        let update = UpdateStreamSettings {
            security: Some(Some(Default::default())),
            ..Default::default()
        };
        let (touches, marked) = o2_enterprise::enterprise::security::audit::tracked(
            guard_settings_update("org", &stranger, "web", StreamType::Logs, &update),
        )
        .await;
        assert!(touches.unwrap());
        assert!(!marked);
    }

    #[test]
    fn test_the_siem_run_stream_is_security_owned_whatever_its_setting() {
        assert!(security_owned(SIEM_RUNS, StreamType::Logs));
        assert!(!security_owned(SIEM_RUNS, StreamType::Metrics));
        assert!(!security_owned("triggers", StreamType::Logs));
        let plain = StreamSettings {
            data_retention: 30,
            ..Default::default()
        };
        let retention = |days| UpdateStreamSettings {
            data_retention: Some(days),
            ..Default::default()
        };
        assert!(weakens_under(&plain, &retention(7), Ok(90), true));
        assert!(!weakens_under(&plain, &retention(60), Ok(90), true));
        assert!(
            !weakens_under(&plain, &retention(7), Ok(90), false),
            "an unmarked stream is not a source"
        );
    }

    #[tokio::test]
    async fn test_deleting_or_shortening_the_siem_run_stream_needs_security_delete() {
        let stranger = format!("{}@example.com", config::ider::ksuid());
        let deleted = guard_stream_delete("org", &stranger, SIEM_RUNS, StreamType::Logs)
            .await
            .unwrap_err();
        assert_eq!(deleted.status(), axum::http::StatusCode::FORBIDDEN);
        let shorter = UpdateStreamSettings {
            data_retention: Some(1),
            ..Default::default()
        };
        let (refused, _) = o2_enterprise::enterprise::security::audit::tracked(
            guard_settings_update("org", &stranger, SIEM_RUNS, StreamType::Logs, &shorter),
        )
        .await;
        assert_eq!(
            refused.unwrap_err().status(),
            axum::http::StatusCode::FORBIDDEN
        );
        let harmless = UpdateStreamSettings::default();
        assert!(
            guard_settings_update("org", &stranger, SIEM_RUNS, StreamType::Logs, &harmless)
                .await
                .unwrap(),
            "a change to the SIEM run stream is audited"
        );
        assert!(
            guard_stream_delete("org", &stranger, "app_logs", StreamType::Logs)
                .await
                .is_ok()
        );
    }
}

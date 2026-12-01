// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

use std::collections::{HashMap, HashSet, hash_map::Entry};

use chrono::{DateTime, Datelike, Timelike, Utc};
use config::{
    get_config,
    meta::{
        alerts::incidents::{ActivityKind, ActivitySnapshot, INCIDENT_EVENTS_STREAM},
        autoresolve::{PlatformVerdict, Verdict},
        oncall::team::Team,
    },
    utils::time::now_micros,
};
use infra::{
    db::get_orm_client_rw,
    table::{entity::incident_activity::Model, incident_field_defs, oncall_teams},
};
use serde::Serialize;
use serde_json::Value;

use crate::ingestion::feature_writer::{
    self, FeatureWriter, GrpcTransport, WriterToken, WriterTokenError,
};

const SECOND_US: i64 = 1_000_000;
const INGEST_MARGIN_US: i64 = 30 * 60 * SECOND_US;

#[derive(Serialize)]
struct Record<'a> {
    #[serde(rename = "_timestamp")]
    timestamp: i64,
    occurred_at_us: i64,
    late: bool,
    event_key: &'a str,
    event: &'a str,
    incident_id: &'a str,
    #[serde(flatten)]
    incident: Option<IncidentFields<'a>>,
}

#[derive(Serialize)]
struct IncidentFields<'a> {
    severity: &'a str,
    phase: &'a str,
    incident_type: Option<&'a str>,
    owner_team_id: Option<&'a str>,
    services: String,
    actor_kind: &'a str,
    actor_id: Option<&'a str>,
    impact_start_us: Option<i64>,
    impact_end_us: Option<i64>,
    since_impact_start_s: Option<i64>,
    local_hour: i64,
    local_weekday: i64,
    customer_impact: Option<&'a str>,
    cause_class: Option<&'a str>,
    detail: Option<&'a str>,
    run_id: Option<&'a str>,
    run_revision: Option<i32>,
    platform_verdict: Option<PlatformVerdict>,
    agent_verdict: Option<Verdict>,
    #[serde(flatten)]
    custom_fields: HashMap<String, &'a str>,
}

pub(super) async fn provision(org: &str) -> Result<WriterToken, WriterTokenError> {
    feature_writer::token(FeatureWriter::IncidentEvents, org).await
}

pub(super) async fn send(org: &str, activities: &[Model]) -> anyhow::Result<()> {
    let mut records = Vec::with_capacity(activities.len());
    let mut seen = HashSet::with_capacity(activities.len());
    let mut teams = HashMap::new();
    let window = get_config().limit.ingest_allowed_upto_micro;
    let exported: HashSet<_> = incident_field_defs::list(get_orm_client_rw().await, org)
        .await?
        .into_iter()
        .filter(|def| def.export_to_stream && def.archived_at.is_none())
        .map(|def| def.key)
        .collect();
    for activity in activities {
        if activity.kind == ActivityKind::RecoveryChanged.as_str() || !seen.insert(&activity.id) {
            continue;
        }
        let snapshot: ActivitySnapshot = serde_json::from_str(&activity.snapshot)?;
        let team = match snapshot.owner_team_id.as_deref() {
            Some(id)
                if !snapshot.security_case
                    && activity.kind != ActivityKind::ReclassifiedCase.as_str() =>
            {
                match teams.entry(id.to_owned()) {
                    Entry::Occupied(entry) => entry.into_mut().as_ref(),
                    Entry::Vacant(entry) => {
                        entry.insert(oncall_teams::get(org, id).await?).as_ref()
                    }
                }
            }
            _ => None,
        };
        if let Some(record) = project(activity, &snapshot, team, now_micros(), window, &exported)? {
            records.push(record);
        }
    }
    if !records.is_empty() {
        let token = provision(org).await?;
        feature_writer::write(
            &GrpcTransport,
            &token,
            INCIDENT_EVENTS_STREAM,
            serde_json::to_vec(&records)?,
        )
        .await?;
    }
    Ok(())
}

fn project(
    activity: &Model,
    snapshot: &ActivitySnapshot,
    team: Option<&Team>,
    now: i64,
    window: i64,
    exported: &HashSet<String>,
) -> serde_json::Result<Option<Value>> {
    let reclassified = activity.kind == ActivityKind::ReclassifiedCase.as_str();
    if snapshot.security_case && !reclassified {
        return Ok(None);
    }
    let occurred_at = activity.occurred_at;
    let late = occurred_at < now.saturating_sub(window.saturating_sub(INGEST_MARGIN_US));
    let record = Record {
        timestamp: if late { now } else { occurred_at },
        occurred_at_us: occurred_at,
        late,
        event_key: &activity.id,
        event: &activity.kind,
        incident_id: &activity.incident_id,
        incident: (!reclassified).then(|| fields(activity, snapshot, team, exported)),
    };
    serde_json::to_value(record).map(Some)
}

fn fields<'a>(
    activity: &'a Model,
    snapshot: &'a ActivitySnapshot,
    team: Option<&Team>,
    exported: &HashSet<String>,
) -> IncidentFields<'a> {
    let at = DateTime::<Utc>::from_timestamp_micros(activity.occurred_at)
        .unwrap_or(DateTime::<Utc>::UNIX_EPOCH);
    let local = team.map_or_else(
        || at.fixed_offset(),
        |team| at.with_timezone(&team.tz()).fixed_offset(),
    );
    let autoresolve = ActivityKind::is_autoresolve(&activity.kind);
    let run = snapshot.autoresolve.filter(|_| autoresolve);
    IncidentFields {
        severity: &snapshot.severity,
        phase: &snapshot.phase,
        incident_type: snapshot.type_id.as_deref(),
        owner_team_id: snapshot.owner_team_id.as_deref(),
        services: snapshot.services.join(","),
        actor_kind: &activity.actor_kind,
        actor_id: activity.actor_id.as_deref(),
        impact_start_us: snapshot.impact_start_us,
        impact_end_us: snapshot.impact_end_us,
        since_impact_start_s: snapshot
            .impact_start_us
            .map(|start| activity.occurred_at.saturating_sub(start) / SECOND_US),
        local_hour: i64::from(local.hour()),
        local_weekday: i64::from(local.weekday().number_from_monday()),
        customer_impact: snapshot.customer_impact.as_deref(),
        cause_class: snapshot.cause_class.as_deref(),
        detail: activity.detail.as_deref(),
        run_id: activity.detail.as_deref().filter(|_| autoresolve),
        run_revision: run.and_then(|run| run.run_revision),
        platform_verdict: run.and_then(|run| run.platform_verdict),
        agent_verdict: run.and_then(|run| run.agent_verdict),
        custom_fields: snapshot
            .fields
            .iter()
            .filter(|(key, _)| exported.contains(*key))
            .map(|(key, value)| (format!("field_{key}"), value.as_str()))
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use config::meta::alerts::incidents::AutoResolveActivity;
    use serde_json::json;

    use super::*;

    const WINDOW: i64 = 5 * 60 * 60 * SECOND_US;
    const NOW: i64 = 1_800_000_000 * SECOND_US;

    fn snapshot(security_case: bool) -> ActivitySnapshot {
        ActivitySnapshot {
            severity: "P1".into(),
            phase: "acknowledged".into(),
            owner_team_id: Some("team-1".into()),
            type_id: None,
            services: vec!["api".into(), "store".into()],
            fields: Default::default(),
            security_case,
            impact_start_us: None,
            impact_end_us: None,
            measured_recovery_end_us: None,
            customer_impact: Some("confirmed".into()),
            cause_class: None,
            autoresolve: None,
        }
    }

    fn activity(kind: ActivityKind, occurred_at: i64) -> Model {
        Model {
            id: "activity-1".into(),
            org_id: "org".into(),
            incident_id: "incident-1".into(),
            n: 1,
            kind: kind.as_str().into(),
            occurred_at,
            actor_kind: "person".into(),
            actor_id: Some("user-1".into()),
            snapshot: String::new(),
            detail: Some("P3>P1".into()),
            root_id: "activity-1".into(),
            depth: 0,
            created_at: occurred_at,
        }
    }

    #[test]
    fn an_older_activity_uses_ingest_time_and_retries_keep_the_key() {
        let oldest = NOW - (WINDOW - INGEST_MARGIN_US);
        let mut activity = activity(ActivityKind::SeverityChanged, oldest);
        let snapshot = snapshot(false);
        let timely = project(&activity, &snapshot, None, NOW, WINDOW, &HashSet::new())
            .unwrap()
            .unwrap();
        assert_eq!(timely["_timestamp"], oldest);
        assert_eq!(timely["late"], false);

        activity.occurred_at -= 1;
        let late = project(&activity, &snapshot, None, NOW, WINDOW, &HashSet::new())
            .unwrap()
            .unwrap();
        let retry = project(
            &activity,
            &snapshot,
            None,
            NOW + SECOND_US,
            WINDOW,
            &HashSet::new(),
        )
        .unwrap()
        .unwrap();
        assert_eq!(late["_timestamp"], NOW);
        assert_eq!(late["occurred_at_us"], oldest - 1);
        assert_eq!(late["late"], true);
        assert_eq!(late["event_key"], retry["event_key"]);
        assert_eq!(late["since_impact_start_s"], Value::Null);
        assert_eq!(late["services"], "api,store");
    }

    #[test]
    fn a_security_case_exports_only_a_minimal_reclassification() {
        let snapshot = snapshot(true);
        let activity = activity(ActivityKind::Opened, NOW);
        assert!(
            project(&activity, &snapshot, None, NOW, WINDOW, &HashSet::new())
                .unwrap()
                .is_none()
        );

        let marker = Model {
            kind: ActivityKind::ReclassifiedCase.as_str().into(),
            ..activity
        };
        let row = project(&marker, &snapshot, None, NOW, WINDOW, &HashSet::new())
            .unwrap()
            .unwrap();
        assert_eq!(
            row,
            serde_json::json!({
                "_timestamp": NOW,
                "occurred_at_us": NOW,
                "late": false,
                "event_key": "activity-1",
                "event": "reclassified_case",
                "incident_id": "incident-1",
            })
        );
    }

    #[test]
    fn autoresolve_rows_export_only_structured_run_metadata() {
        let mut raw = serde_json::to_value(snapshot(false)).unwrap();
        raw["autoresolve"] = json!({
            "run_revision": 4,
            "platform_verdict": "not_recovering",
            "agent_verdict": "worked",
            "goal": "private goal",
            "plan": "private plan",
            "tool": "private tool",
            "arguments": "private arguments",
        });
        let mut snapshot: ActivitySnapshot = serde_json::from_value(raw).unwrap();
        assert_eq!(
            snapshot.autoresolve,
            Some(AutoResolveActivity {
                run_revision: Some(4),
                platform_verdict: Some(PlatformVerdict::NotRecovering),
                agent_verdict: Some(Verdict::Worked),
            })
        );
        let fields = HashSet::new();
        for kind in [
            ActivityKind::AutoResolveStarted,
            ActivityKind::AutoResolveApproved,
            ActivityKind::AutoResolveEnded,
            ActivityKind::AutoResolveVerdict,
        ] {
            let mut activity = activity(kind, NOW);
            activity.detail = Some("run-1".into());
            let row = project(&activity, &snapshot, None, NOW, WINDOW, &fields)
                .unwrap()
                .unwrap();
            assert_eq!(row["run_id"], "run-1");
            assert_eq!(row["run_revision"], 4);
            assert_eq!(row["platform_verdict"], "not_recovering");
            assert_eq!(row["agent_verdict"], "worked");
            assert!(!row.to_string().contains("private"));
        }

        let mut row = activity(ActivityKind::RecoveryWorse, NOW);
        row.detail = Some("run-1".into());
        let unrelated = project(&row, &snapshot, None, NOW, WINDOW, &fields)
            .unwrap()
            .unwrap();
        for key in [
            "run_id",
            "run_revision",
            "platform_verdict",
            "agent_verdict",
        ] {
            assert_eq!(unrelated.get(key), Some(&Value::Null));
        }
        row.kind = ActivityKind::AutoResolveVerdict.as_str().into();
        snapshot.autoresolve = None;
        let legacy = project(&row, &snapshot, None, NOW, WINDOW, &fields)
            .unwrap()
            .unwrap();
        assert_eq!(legacy["run_id"], "run-1");
        assert_eq!(legacy["platform_verdict"], Value::Null);

        snapshot.security_case = true;
        assert!(
            project(&row, &snapshot, None, NOW, WINDOW, &fields)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn only_selected_custom_fields_are_projected_from_the_snapshot() {
        let activity = activity(ActivityKind::FieldChanged, NOW);
        let mut snapshot = snapshot(false);
        snapshot.fields.insert("region".into(), "West".into());
        snapshot.fields.insert("internal".into(), "Private".into());
        let exported = HashSet::from(["region".into()]);
        let record = project(&activity, &snapshot, None, NOW, WINDOW, &exported)
            .unwrap()
            .unwrap();
        assert_eq!(record["field_region"], "West");
        assert!(record.get("field_internal").is_none());
    }

    #[test]
    fn local_time_uses_the_team_zone_at_the_activity_time() {
        let sunday_23_utc = 1_783_292_400 * SECOND_US;
        let activity = activity(ActivityKind::Acknowledged, sunday_23_utc);
        let snapshot = snapshot(false);
        let mut team: Team = serde_json::from_value(serde_json::json!({
            "id": "team-1", "org_id": "org", "name": "Team", "timezone": "Europe/Paris",
            "created_at": 0, "updated_at": 0,
        }))
        .unwrap();
        let local = fields(&activity, &snapshot, Some(&team), &HashSet::new());
        assert_eq!((local.local_weekday, local.local_hour), (1, 1));
        team.timezone = "Invalid/Zone".into();
        let utc = fields(&activity, &snapshot, Some(&team), &HashSet::new());
        assert_eq!((utc.local_weekday, utc.local_hour), (7, 23));
    }
}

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

//! An alert edit that the AutoResolves starting from the alert cannot live with is refused, with
//! the rule and the reason a refused link gives.

use std::collections::HashMap;

use config::meta::{alerts::alert::Alert, autoresolve::TriggerKind};
use infra::table::{autoresolve as table, entity::autoresolve_triggers::Model as LinkRow};
use sea_orm::ConnectionTrait;

use super::autoresolve_on;
use crate::alerts::alert::AlertError;

/// What an edit switches on that a link cannot live with.
#[derive(Debug, Clone, Copy)]
struct Turns {
    real_time: bool,
    opens_incidents: bool,
}

/// Refuses the edit of `was` into `now` when it makes a linked alert real-time, or makes an
/// alert open incidents while more than one AutoResolve starts when it fires.
pub(crate) async fn check<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    was: Option<&Alert>,
    now: &Alert,
) -> Result<(), AlertError> {
    // With AutoResolve off its pages are off too, so nobody could remove the links named here.
    if !autoresolve_on() {
        return Ok(());
    }
    check_with(conn, org, was, now).await
}

/// Reads the links only for an edit that switches one of the two on, so any other save of the
/// alert costs nothing and an alert already in that state still saves.
pub(crate) async fn check_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    was: Option<&Alert>,
    now: &Alert,
) -> Result<(), AlertError> {
    let (Some(was), Some(id)) = (was, now.id) else {
        return Ok(());
    };
    let turns = Turns {
        real_time: !was.is_real_time && now.is_real_time,
        opens_incidents: !was.creates_incident && now.creates_incident,
    };
    if !turns.real_time && !turns.opens_incidents {
        return Ok(());
    }
    let (links, names) = table::links_of_alert_with(conn, org, &id.to_string()).await?;
    match refusal(turns, &links, &names) {
        Some(refused) => Err(refused),
        None => Ok(()),
    }
}

fn refusal(turns: Turns, links: &[LinkRow], names: &HashMap<String, String>) -> Option<AlertError> {
    if turns.real_time && !links.is_empty() {
        let names = named(links.iter(), names);
        return Some(AlertError::RealtimeAlertStartsAutoResolves { names });
    }
    if !turns.opens_incidents {
        return None;
    }
    // An incident takes one run in each region, so the links are counted per region, as on attach.
    let starts = |link: &&LinkRow| link.enabled && link.kind == TriggerKind::Alert.as_str();
    let starting: Vec<&LinkRow> = links.iter().filter(starts).collect();
    let same_region = |region: &str| starting.iter().filter(|l| l.region == region).count();
    let crowded = starting.iter().find(|l| same_region(&l.region) > 1)?;
    let there = starting
        .iter()
        .copied()
        .filter(|l| l.region == crowded.region);
    let names = named(there, names);
    Some(AlertError::IncidentAlertStartsAutoResolves { names })
}

/// The AutoResolves of `links` by name, each once, in link order.
fn named<'a>(links: impl Iterator<Item = &'a LinkRow>, names: &HashMap<String, String>) -> String {
    let mut listed: Vec<&str> = Vec::new();
    for link in links {
        let id = link.autoresolve_id.as_str();
        let name = names.get(id).map_or(id, String::as_str);
        if !listed.contains(&name) {
            listed.push(name);
        }
    }
    listed.join(", ")
}

#[cfg(test)]
mod tests {
    use infra::table::{
        autoresolve::NewAutoResolve,
        autoresolve_triggers::{self as links, NewTrigger},
    };
    use sea_orm::DatabaseConnection;
    use svix_ksuid::{Ksuid, KsuidLike};

    use super::{super::test_support::memory_db, *};

    const ORG: &str = "acme";

    fn alert(id: Ksuid, is_real_time: bool, creates_incident: bool) -> Alert {
        let mut alert = Alert::default();
        (alert.id, alert.is_real_time, alert.creates_incident) =
            (Some(id), is_real_time, creates_incident);
        alert
    }

    /// A saved AutoResolve named `name` with one link of `kind` to `alert_id` in `region`.
    async fn linked(
        db: &DatabaseConnection,
        name: &str,
        alert_id: &str,
        (region, kind, enabled): (&str, TriggerKind, bool),
    ) {
        let id = format!("f-{name}");
        let flow = NewAutoResolve {
            id: id.clone(),
            org: ORG.to_string(),
            region: region.to_string(),
            name: name.to_string(),
            goal: "restart the stuck deploy".to_string(),
            connection_ids: r#"["c1"]"#.to_string(),
            connection_names: r#"{"c1":"k8s"}"#.to_string(),
            created_by: "ada@example.com".to_string(),
            from_run_id: None,
            now_us: 1,
        };
        table::insert_with(db, flow).await.unwrap();
        let link = NewTrigger {
            id: format!("l-{name}"),
            org: ORG.to_string(),
            region: region.to_string(),
            autoresolve_id: id,
            kind,
            alert_id: alert_id.to_string(),
            enabled,
            approved_by: Some("ada@example.com".to_string()),
            approved_at_us: Some(1),
            created_by: "ada@example.com".to_string(),
            now_us: 1,
        };
        links::add_with(db, link).await.unwrap();
    }

    #[tokio::test]
    async fn turning_a_linked_alert_real_time_is_refused_naming_every_autoresolve() {
        let db = memory_db().await;
        let id = Ksuid::new(None, None);
        let (scheduled, real_time) = (alert(id, false, false), alert(id, true, false));
        let edit = || check_with(&db, ORG, Some(&scheduled), &real_time);
        assert!(edit().await.is_ok(), "an alert with no links");

        let alert_id = id.to_string();
        linked(
            &db,
            "Restart pods",
            &alert_id,
            ("r1", TriggerKind::Alert, true),
        )
        .await;
        linked(
            &db,
            "Roll back",
            &alert_id,
            ("r1", TriggerKind::Incident, false),
        )
        .await;
        linked(
            &db,
            "Other alert's",
            "another",
            ("r1", TriggerKind::Alert, true),
        )
        .await;

        let refused = edit().await.unwrap_err();
        assert_eq!(refused.reason(), Some("realtime_alert"));
        assert_eq!(
            refused.to_string(),
            "A real-time alert cannot start an AutoResolve. Remove its AutoResolves first: Restart pods, Roll back."
        );
        let unrelated = check_with(&db, ORG, Some(&real_time), &real_time).await;
        assert!(unrelated.is_ok(), "an alert that already was real-time");
        assert!(
            check_with(&db, ORG, None, &real_time).await.is_ok(),
            "a new alert"
        );
    }

    #[tokio::test]
    async fn opening_incidents_is_refused_only_while_two_autoresolves_start_in_one_region() {
        let db = memory_db().await;
        let id = Ksuid::new(None, None);
        let alert_id = id.to_string();
        let (plain, opens) = (alert(id, false, false), alert(id, false, true));
        let edit = || check_with(&db, ORG, Some(&plain), &opens);

        linked(
            &db,
            "Restart pods",
            &alert_id,
            ("r1", TriggerKind::Alert, true),
        )
        .await;
        linked(&db, "Paused", &alert_id, ("r1", TriggerKind::Alert, false)).await;
        linked(
            &db,
            "Proposed",
            &alert_id,
            ("r1", TriggerKind::Incident, true),
        )
        .await;
        linked(
            &db,
            "Other region",
            &alert_id,
            ("r2", TriggerKind::Alert, true),
        )
        .await;
        assert!(
            edit().await.is_ok(),
            "one switched-on alert link per region"
        );

        linked(
            &db,
            "Roll back",
            &alert_id,
            ("r1", TriggerKind::Alert, true),
        )
        .await;
        let refused = edit().await.unwrap_err();
        assert_eq!(refused.reason(), Some("second_automatic"));
        assert_eq!(
            refused.to_string(),
            "Restart pods, Roll back already start when this alert fires. An alert that opens incidents can start only one AutoResolve."
        );
        let unrelated = check_with(&db, ORG, Some(&opens), &opens).await;
        assert!(unrelated.is_ok(), "an alert that already opened incidents");
    }
}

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

//! Reads and checks what the incident routes are asked for.

use std::{collections::BTreeMap, str::FromStr};

use config::meta::{
    alerts::incidents::{IncidentStats, IncidentStatus, Resolution, checked_resolve_note},
    correlation::FieldAlias,
    oncall::ResolutionCause,
};
use infra::table::alert_incidents::{
    CaseFilter,
    insights::IncidentCounts,
    list::{IncidentFilter, IncidentPageQuery, OwnerFilter},
    repeat::{self, REPEAT_WINDOW_DAYS, RecurringQuery},
};

use super::incidents::{ListIncidentsQuery, ResolutionRequest, StatusUpdateRequest, bounded_page};

const DAY_MICROS: i64 = 24 * 60 * 60 * 1_000_000;
const RECURRING_MAX_DAYS: i64 = 90;
const INSIGHTS_DEFAULT_DAYS: u32 = 30;
const INSIGHTS_DAYS: [u32; 3] = [7, INSIGHTS_DEFAULT_DAYS, 90];
const STATUS_UPDATE_MAX_CHARS: usize = 10_000;
const NEXT_UPDATE_MAX_DAYS: i64 = 30;
/// The semantic group whose fields name a cluster.
const CLUSTER_GROUP: &str = "k8s-cluster";

/// The page `query` asks for among `cases`; `caller` is the owner `me`.
pub(super) fn page_query(
    query: &ListIncidentsQuery,
    caller: &str,
    cases: CaseFilter,
) -> Result<IncidentPageQuery, String> {
    let (limit, offset) = bounded_page(query.limit, query.offset);
    Ok(IncidentPageQuery {
        filter: filter(query, caller, cases)?,
        sort: one("sort", query.sort.as_deref())?.unwrap_or_default(),
        order: one("order", query.order.as_deref())?.unwrap_or_default(),
        limit,
        offset,
    })
}

/// Incidents that came back in the last `days`; security cases never count.
pub(super) fn recurring_query(
    query: &ListIncidentsQuery,
    days: Option<i64>,
    caller: &str,
    now: i64,
) -> Result<RecurringQuery, String> {
    let days = days.unwrap_or(REPEAT_WINDOW_DAYS);
    if !(1..=RECURRING_MAX_DAYS).contains(&days) {
        return Err(format!("days must be 1 to {RECURRING_MAX_DAYS}"));
    }
    let page = page_query(query, caller, CaseFilter::NoCases)?;
    Ok(RecurringQuery {
        since: repeat::window_start(now, days),
        filter: page.filter,
        sort: one("sort", query.sort.as_deref())?,
        order: page.order,
        limit: page.limit,
        offset: page.offset,
    })
}

/// The incidents whose labels a list can be filtered by.
pub(super) fn labels_filter(status: Option<&str>) -> Result<IncidentFilter, String> {
    Ok(IncidentFilter {
        cases: CaseFilter::NoCases,
        statuses: several("status", status)?,
        ..Default::default()
    })
}

pub(super) fn insights_days(days: Option<u32>) -> Result<u32, String> {
    let days = days.unwrap_or(INSIGHTS_DEFAULT_DAYS);
    if INSIGHTS_DAYS.contains(&days) {
        Ok(days)
    } else {
        Err("days must be 7, 30 or 90".to_string())
    }
}

/// The label keys that may name an incident's cluster, the semantic group's own id first.
pub(super) fn cluster_label_keys(groups: &[FieldAlias]) -> Vec<String> {
    let fields = groups
        .iter()
        .filter(|group| group.id == CLUSTER_GROUP)
        .flat_map(|group| group.fields.iter().cloned());
    std::iter::once(CLUSTER_GROUP.to_string())
        .chain(fields)
        .collect()
}

/// What `user_id` recorded with a close; none when nothing was sent.
pub(super) fn checked_resolution(
    request: Option<ResolutionRequest>,
    resolves: bool,
    is_case: bool,
    user_id: &str,
) -> Result<Option<Resolution>, String> {
    let Some(ResolutionRequest { cause, note }) = request else {
        return Ok(None);
    };
    if !resolves {
        return Err("A resolution can only be sent with the resolved status".to_string());
    }
    if is_case {
        return Err("A security case is closed with a verdict and a reason".to_string());
    }
    let cause = cause
        .map(|cause| {
            ResolutionCause::from_str_opt(&cause).ok_or_else(|| format!("Unknown cause: {cause}"))
        })
        .transpose()?;
    Ok(Some(Resolution {
        by: user_id.to_string(),
        cause,
        note: checked_resolve_note(note.as_deref())?,
    }))
}

pub(super) fn checked_status_update(update: &StatusUpdateRequest, now: i64) -> Result<(), String> {
    if update.message.trim().is_empty() {
        return Err("A status update cannot be blank".to_string());
    }
    if update.message.chars().count() > STATUS_UPDATE_MAX_CHARS {
        return Err("A status update must be 10,000 characters or fewer".to_string());
    }
    let latest = now + NEXT_UPDATE_MAX_DAYS * DAY_MICROS;
    if let Some(next) = update.next_update_at
        && !(now + 1..=latest).contains(&next)
    {
        return Err(format!(
            "next_update_at must be in the next {NEXT_UPDATE_MAX_DAYS} days"
        ));
    }
    Ok(())
}

/// The stats answer; the counts it has no source for stay empty.
pub(super) fn stats_of(counts: IncidentCounts) -> IncidentStats {
    IncidentStats {
        total_incidents: counts.total,
        open_incidents: counts.unresolved,
        acknowledged_incidents: counts.acknowledged,
        resolved_incidents: counts.resolved,
        unowned_open: counts.unowned_open,
        by_severity: counts.by_severity.into_iter().collect(),
        by_service: Default::default(),
        mttr_minutes: None,
        alerts_per_incident_avg: 0.0,
    }
}

fn filter(
    query: &ListIncidentsQuery,
    caller: &str,
    cases: CaseFilter,
) -> Result<IncidentFilter, String> {
    let ai = several("ai", query.ai.as_deref())?;
    if cases == CaseFilter::OnlyCases && !ai.is_empty() {
        return Err("ai does not apply to security cases".to_string());
    }
    Ok(IncidentFilter {
        cases,
        statuses: several::<IncidentStatus>("status", query.status.as_deref())?,
        severities: several("severity", query.severity.as_deref())?,
        owner: owner(query.owner.as_deref(), caller),
        ai,
        labels: labels(query.labels.as_deref())?,
        text: query.q.clone(),
        resolved_since: query.resolved_since,
        opening_alert: given(query.opening_alert.as_deref()).map(str::to_string),
    })
}

/// A parameter that is absent or blank asks for nothing.
fn given(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

fn one<T: FromStr>(name: &str, value: Option<&str>) -> Result<Option<T>, String> {
    given(value)
        .map(|value| {
            value
                .parse()
                .map_err(|_| format!("Unknown {name}: {value}"))
        })
        .transpose()
}

/// The comma separated values of a parameter.
fn several<T: FromStr>(name: &str, value: Option<&str>) -> Result<Vec<T>, String> {
    given(value)
        .into_iter()
        .flat_map(|values| values.split(','))
        .map(str::trim)
        .map(|value| {
            value
                .parse()
                .map_err(|_| format!("Unknown {name}: {value}"))
        })
        .collect()
}

fn owner(value: Option<&str>, caller: &str) -> OwnerFilter {
    match given(value) {
        None => OwnerFilter::Any,
        Some("me") => OwnerFilter::Is(caller.to_string()),
        Some("none") => OwnerFilter::Nobody,
        Some(email) => OwnerFilter::Is(email.to_string()),
    }
}

fn labels(value: Option<&str>) -> Result<BTreeMap<String, Vec<String>>, String> {
    given(value).map_or_else(
        || Ok(BTreeMap::new()),
        |value| {
            serde_json::from_str(value)
                .map_err(|_| r#"labels must be JSON such as {"service":["api"]}"#.to_string())
        },
    )
}

#[cfg(test)]
mod tests {
    use config::meta::alerts::incidents::{IncidentSeverity, RESOLVE_NOTE_MAX_CHARS};
    use infra::table::alert_incidents::list::{AiFilter, IncidentSort, SortOrder};

    use super::*;

    const ME: &str = "ana@example.com";

    fn asked(set: impl FnOnce(&mut ListIncidentsQuery)) -> ListIncidentsQuery {
        let mut query = ListIncidentsQuery::default();
        set(&mut query);
        query
    }

    fn some(value: &str) -> Option<String> {
        Some(value.to_string())
    }

    #[test]
    fn no_parameters_ask_for_the_newest_fifty_incidents() {
        let page = page_query(&ListIncidentsQuery::default(), ME, CaseFilter::NoCases).unwrap();
        let expected = IncidentPageQuery {
            filter: IncidentFilter {
                cases: CaseFilter::NoCases,
                ..Default::default()
            },
            sort: IncidentSort::LastAlert,
            order: SortOrder::Desc,
            limit: 50,
            offset: 0,
        };
        assert_eq!(page, expected);
    }

    #[test]
    fn every_parameter_reaches_the_page_query() {
        let query = asked(|q| {
            q.status = some("open, acknowledged");
            q.severity = some("P1,P2");
            q.ai = some("root_cause,not_run");
            q.owner = some("me");
            q.labels = some(r#"{"service":["api","web"]}"#);
            q.q = some("disk");
            q.resolved_since = Some(7);
            q.opening_alert = some("a1");
            q.sort = some("severity");
            q.order = some("asc");
            q.limit = 1000;
            q.offset = 20;
        });
        let expected = IncidentPageQuery {
            filter: IncidentFilter {
                cases: CaseFilter::NoCases,
                statuses: vec![IncidentStatus::Open, IncidentStatus::Acknowledged],
                severities: vec![IncidentSeverity::P1, IncidentSeverity::P2],
                owner: OwnerFilter::Is(ME.to_string()),
                ai: vec![AiFilter::RootCause, AiFilter::NotRun],
                labels: [(
                    "service".to_string(),
                    vec!["api".to_string(), "web".to_string()],
                )]
                .into(),
                text: some("disk"),
                resolved_since: Some(7),
                opening_alert: some("a1"),
            },
            sort: IncidentSort::Severity,
            order: SortOrder::Asc,
            limit: 1000,
            offset: 20,
        };
        let page = page_query(&query, ME, CaseFilter::NoCases);
        assert_eq!(page.unwrap(), expected);
    }

    #[test]
    fn a_bad_value_is_refused_and_named() {
        type Set = fn(&mut ListIncidentsQuery);
        let table: [(Set, &str); 9] = [
            (|q| q.status = some("closed"), "Unknown status: closed"),
            (|q| q.status = some("open,"), "Unknown status: "),
            (|q| q.severity = some("P1,P9"), "Unknown severity: P9"),
            (|q| q.ai = some("done"), "Unknown ai: done"),
            (|q| q.sort = some("title"), "Unknown sort: title"),
            (|q| q.order = some("up"), "Unknown order: up"),
            (|q| q.labels = some("service"), "labels must be JSON"),
            (|q| q.labels = some(r#"["a"]"#), "labels must be JSON"),
            (
                |q| q.labels = some(r#"{"service":"api"}"#),
                "labels must be JSON",
            ),
        ];
        for (set, message) in table {
            let query = asked(set);
            let refusal = page_query(&query, ME, CaseFilter::NoCases).unwrap_err();
            assert!(refusal.starts_with(message), "{refusal}");
            assert!(recurring_query(&query, None, ME, 0).is_err(), "{message}");
        }
    }

    #[test]
    fn a_blank_parameter_filters_nothing() {
        let query = asked(|q| {
            q.status = some("");
            q.severity = some(" ");
            q.owner = some("");
            q.labels = some("");
            q.sort = some("");
        });
        let page = page_query(&query, ME, CaseFilter::All).unwrap();
        assert_eq!(page.filter, IncidentFilter::default());
        assert_eq!(page.sort, IncidentSort::LastAlert);
    }

    #[test]
    fn an_owner_is_the_caller_nobody_or_an_email() {
        for (value, expected) in [
            ("me", OwnerFilter::Is(ME.to_string())),
            ("none", OwnerFilter::Nobody),
            (
                "bo@example.com",
                OwnerFilter::Is("bo@example.com".to_string()),
            ),
        ] {
            assert_eq!(owner(Some(value), ME), expected, "{value}");
        }
    }

    #[test]
    fn cases_take_every_filter_but_the_analysis_one() {
        let query = asked(|q| q.severity = some("P1"));
        assert!(page_query(&query, ME, CaseFilter::OnlyCases).is_ok());
        let query = asked(|q| q.ai = some("running"));
        assert!(page_query(&query, ME, CaseFilter::OnlyCases).is_err());
    }

    #[test]
    fn recurring_incidents_leave_cases_out_and_sort_by_count_unless_asked() {
        let now = 100 * DAY_MICROS;
        let query = recurring_query(&ListIncidentsQuery::default(), None, ME, now).unwrap();
        assert_eq!(query.since, 70 * DAY_MICROS);
        assert_eq!(query.filter.cases, CaseFilter::NoCases);
        assert_eq!((query.sort, query.order), (None, SortOrder::Desc));
        let sorted = asked(|q| q.sort = some("last_alert"));
        let query = recurring_query(&sorted, Some(90), ME, now).unwrap();
        assert_eq!(query.since, 10 * DAY_MICROS);
        assert_eq!(query.sort, Some(IncidentSort::LastAlert));
        for days in [0, 91, -1] {
            let refused = recurring_query(&sorted, Some(days), ME, now);
            assert!(refused.is_err(), "{days}");
        }
    }

    #[test]
    fn labels_come_from_incidents_and_never_from_cases() {
        let filter = labels_filter(Some("open,acknowledged")).unwrap();
        assert_eq!(filter.cases, CaseFilter::NoCases);
        assert_eq!(filter.statuses.len(), 2);
        assert!(labels_filter(Some("closed")).is_err());
    }

    #[test]
    fn insights_cover_seven_thirty_or_ninety_days() {
        assert_eq!(insights_days(None), Ok(30));
        for days in [7, 30, 90] {
            assert_eq!(insights_days(Some(days)), Ok(days));
        }
        for days in [0, 1, 14, 365] {
            assert!(insights_days(Some(days)).is_err(), "{days}");
        }
    }

    #[test]
    fn a_cluster_is_named_by_its_group_or_one_of_its_fields() {
        let group = |id: &str, fields: &[&str]| FieldAlias {
            id: id.to_string(),
            fields: fields.iter().map(|f| f.to_string()).collect(),
            ..serde_json::from_str(r#"{"id":"","display":"","fields":[]}"#).unwrap()
        };
        assert_eq!(cluster_label_keys(&[]), ["k8s-cluster"]);
        let groups = [
            group("service", &["service"]),
            group("k8s-cluster", &["k8s_cluster", "cluster"]),
        ];
        assert_eq!(
            cluster_label_keys(&groups),
            ["k8s-cluster", "k8s_cluster", "cluster"]
        );
    }

    #[test]
    fn a_resolution_is_kept_only_with_a_close_of_an_ordinary_incident() {
        let request = |cause: Option<&str>, note: Option<String>| {
            Some(ResolutionRequest {
                cause: cause.map(str::to_string),
                note,
            })
        };
        let noisy = || request(Some("noisy_threshold"), some(" Raised it "));
        assert_eq!(checked_resolution(None, false, true, ME), Ok(None));
        let kept = Resolution {
            by: ME.to_string(),
            cause: Some(ResolutionCause::NoisyThreshold),
            note: some("Raised it"),
        };
        assert_eq!(checked_resolution(noisy(), true, false, ME), Ok(Some(kept)));
        let longest = request(None, Some("é".repeat(RESOLVE_NOTE_MAX_CHARS)));
        assert!(checked_resolution(longest, true, false, ME).is_ok());
        for (refused, resolves, is_case) in [
            (noisy(), false, false),
            (noisy(), true, true),
            (request(Some("because"), None), true, false),
            (
                request(None, Some("é".repeat(RESOLVE_NOTE_MAX_CHARS + 1))),
                true,
                false,
            ),
        ] {
            assert!(checked_resolution(refused, resolves, is_case, ME).is_err());
        }
    }

    #[test]
    fn a_status_update_needs_words_and_a_next_update_soon() {
        let update = |message: String, next_update_at| StatusUpdateRequest {
            message,
            next_update_at,
        };
        let now = 5 * DAY_MICROS;
        let month = now + 30 * DAY_MICROS;
        for (message, next, accepted) in [
            ("Rolling back".to_string(), None, true),
            ("Rolling back".to_string(), Some(now + 1), true),
            ("Rolling back".to_string(), Some(month), true),
            ("é".repeat(10_000), None, true),
            ("é".repeat(10_001), None, false),
            (" \n".to_string(), None, false),
            ("Rolling back".to_string(), Some(now), false),
            ("Rolling back".to_string(), Some(month + 1), false),
        ] {
            let checked = checked_status_update(&update(message, next), now);
            assert_eq!(checked.is_ok(), accepted, "{next:?} {checked:?}");
        }
    }

    #[test]
    fn the_stats_answer_carries_every_count() {
        let counts = IncidentCounts {
            total: 9,
            unresolved: 5,
            acknowledged: 2,
            resolved: 4,
            unowned_open: 3,
            by_severity: [("P1".to_string(), 9)].into(),
        };
        let stats = stats_of(counts);
        assert_eq!(
            (stats.total_incidents, stats.open_incidents),
            (9, 5),
            "unresolved ones are open"
        );
        assert_eq!(
            (stats.acknowledged_incidents, stats.resolved_incidents),
            (2, 4)
        );
        assert_eq!((stats.unowned_open, stats.by_severity["P1"]), (3, 9));
    }
}

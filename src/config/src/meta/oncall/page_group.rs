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

//! The groups one team page of a per-group alert follows: types, the pure diff, the close rule and
//! every line of copy.

use std::collections::{BTreeMap, HashMap};

use serde::{Deserialize, Serialize};

use super::policy::NAMED_GROUPS;
use crate::meta::alerts::grouping::split_rendered_labels;

/// Rows the page read returns; `ZO_ALERT_MAX_GROUPS` (500) bounds the total and the UI expands only
/// to what is loaded.
pub const PAGE_GROUPS_RETURNED: u64 = 200;
pub const EVERY_GROUP_RECOVERED: &str = "every group recovered";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PageGroupState {
    Open,
    Muted,
    Recovered,
    MutedAtClose,
}

impl PageGroupState {
    pub fn to_i16(self) -> i16 {
        match self {
            Self::Open => 0,
            Self::Muted => 1,
            Self::Recovered => 2,
            Self::MutedAtClose => 3,
        }
    }

    pub fn from_i16(v: i16) -> Option<Self> {
        match v {
            0 => Some(Self::Open),
            1 => Some(Self::Muted),
            2 => Some(Self::Recovered),
            3 => Some(Self::MutedAtClose),
            _ => None,
        }
    }

    /// Open and muted rows still follow their group; the others are history.
    pub fn tracks(self) -> bool {
        matches!(self, Self::Open | Self::Muted)
    }

    pub fn api(self) -> PageGroupApiState {
        match self {
            Self::Open => PageGroupApiState::Open,
            Self::Muted | Self::MutedAtClose => PageGroupApiState::Muted,
            Self::Recovered => PageGroupApiState::Recovered,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PageGroupApiState {
    Open,
    Muted,
    Recovered,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PageGroupLabel {
    pub name: String,
    pub value: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PageGroupInput {
    pub group_key: String,
    pub labels: Vec<PageGroupLabel>,
    pub dimensions: HashMap<String, String>,
    pub incident_id: Option<String>,
    pub fired_at: i64,
    pub muted: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PageGroup {
    pub org_id: String,
    pub response_id: String,
    pub alert_id: String,
    pub group_key: String,
    pub labels: Vec<PageGroupLabel>,
    pub incident_id: Option<String>,
    pub state: PageGroupState,
    pub fired_at: i64,
    pub recovered_at: Option<i64>,
    pub updated_at: i64,
}

impl PageGroup {
    /// The open row a join writes onto a page.
    pub fn joined(
        org_id: &str,
        response_id: &str,
        alert_id: &str,
        input: &PageGroupInput,
        at: i64,
    ) -> Self {
        Self {
            org_id: org_id.to_string(),
            response_id: response_id.to_string(),
            alert_id: alert_id.to_string(),
            group_key: input.group_key.clone(),
            labels: input.labels.clone(),
            incident_id: input.incident_id.clone(),
            state: if input.muted {
                PageGroupState::Muted
            } else {
                PageGroupState::Open
            },
            fired_at: input.fired_at,
            recovered_at: None,
            updated_at: at,
        }
    }

    pub fn view(&self) -> PageGroupView {
        PageGroupView {
            group_key: self.group_key.clone(),
            labels: self.labels.clone(),
            state: self.state.api(),
            incident_id: self.incident_id.clone(),
            fired_at: self.fired_at,
            recovered_at: self.recovered_at,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PageGroupView {
    pub group_key: String,
    pub labels: Vec<PageGroupLabel>,
    pub state: PageGroupApiState,
    pub incident_id: Option<String>,
    pub fired_at: i64,
    pub recovered_at: Option<i64>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct PageGroupList {
    pub groups: Vec<PageGroupView>,
    pub groups_open: u64,
    pub groups_muted: u64,
    pub groups_total: u64,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct GroupDiff {
    pub joins: Vec<PageGroupInput>,
    pub changed: Vec<PageGroup>,
    pub note: GroupNote,
}

/// Rendered labels per kind of change, for the one timeline line a page gets.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct GroupNote {
    pub joined: Vec<String>,
    pub recovered: Vec<String>,
    pub muted: Vec<String>,
    pub unmuted: Vec<String>,
}

impl GroupNote {
    pub fn is_empty(&self) -> bool {
        self.joined.is_empty()
            && self.recovered.is_empty()
            && self.muted.is_empty()
            && self.unmuted.is_empty()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PageClose {
    KeepOpen,
    EveryGroupRecovered,
    Muted(u64),
}

/// The label set's pairs, else the rendered string split as the alert groups read does, else the
/// key itself.
pub fn labels_of(
    set: Option<&BTreeMap<String, String>>,
    rendered: Option<&str>,
    group_key: &str,
) -> Vec<PageGroupLabel> {
    if let Some(set) = set.filter(|s| !s.is_empty()) {
        return set
            .iter()
            .map(|(name, value)| PageGroupLabel {
                name: name.clone(),
                value: value.clone(),
            })
            .collect();
    }
    let split: Vec<PageGroupLabel> = split_rendered_labels(rendered.unwrap_or(""))
        .into_iter()
        .map(|(name, value)| PageGroupLabel { name, value })
        .collect();
    if !split.is_empty() {
        return split;
    }
    vec![PageGroupLabel {
        name: "group".to_string(),
        value: group_key.to_string(),
    }]
}

/// The `render_labels` form, so a page names a group the way the alert does.
pub fn render_pairs(labels: &[PageGroupLabel]) -> String {
    labels
        .iter()
        .map(|l| format!("{}={}", l.name, l.value))
        .collect::<Vec<_>>()
        .join(",")
}

/// Compares the tracking rows of one alert with this evaluation's open firing cycles.
pub fn diff_page_groups(
    tracking: &[PageGroup],
    input: &[PageGroupInput],
    cap_exceeded: bool,
    at: i64,
) -> GroupDiff {
    let mut diff = GroupDiff::default();
    let rows: HashMap<&str, &PageGroup> = tracking
        .iter()
        .filter(|r| r.state.tracks())
        .map(|r| (r.group_key.as_str(), r))
        .collect();
    let mut seen = std::collections::HashSet::new();
    for group in input {
        seen.insert(group.group_key.as_str());
        match rows.get(group.group_key.as_str()) {
            Some(row) if row.fired_at == group.fired_at => {
                diff_same_cycle(&mut diff, row, group, at);
            }
            Some(row) => {
                diff.note.recovered.push(render_pairs(&row.labels));
                diff.changed.push(ended(row, at));
                join_unless_muted(&mut diff, group);
            }
            None => join_unless_muted(&mut diff, group),
        }
    }
    if !cap_exceeded {
        for row in tracking.iter().filter(|r| r.state.tracks()) {
            if !seen.contains(row.group_key.as_str()) {
                diff.note.recovered.push(render_pairs(&row.labels));
                diff.changed.push(ended(row, at));
            }
        }
    }
    diff
}

/// How one page closes, from every row it holds after the diff applied.
pub fn page_close(rows_on_page: &[PageGroup]) -> PageClose {
    if rows_on_page.iter().any(|r| r.state == PageGroupState::Open) {
        return PageClose::KeepOpen;
    }
    let muted = rows_on_page
        .iter()
        .filter(|r| r.state == PageGroupState::Muted)
        .count() as u64;
    if muted > 0 {
        PageClose::Muted(muted)
    } else {
        PageClose::EveryGroupRecovered
    }
}

pub fn close_reason(close: &PageClose) -> Option<String> {
    match close {
        PageClose::KeepOpen => None,
        PageClose::EveryGroupRecovered => Some(EVERY_GROUP_RECOVERED.to_string()),
        PageClose::Muted(1) => Some("1 group still firing is muted by a downtime".to_string()),
        PageClose::Muted(n) => Some(format!("{n} groups still firing are muted by a downtime")),
    }
}

/// The one line a delivered page carries, from up to `NAMED_GROUPS` open labels and the open count.
pub fn group_summary(open_labels: &[String], open: u64) -> String {
    let noun = if open == 1 { "group" } else { "groups" };
    let named = name_list(open_labels, open);
    if named.is_empty() {
        format!("{open} {noun} open")
    } else {
        format!("{open} {noun} open: {named}")
    }
}

/// The one Sys timeline line a sync writes per changed page.
pub fn groups_change_note(note: &GroupNote, open: u64, muted: u64, total: u64) -> String {
    let mut clauses = Vec::new();
    for (names, one, many) in [
        (&note.joined, "started firing", "started firing"),
        (&note.recovered, "recovered", "recovered"),
        (&note.muted, "muted by a downtime", "muted by a downtime"),
        (&note.unmuted, "no longer muted", "no longer muted"),
    ] {
        match names.len() {
            0 => {}
            1 => clauses.push(format!("{} {one}", names[0])),
            n => clauses.push(format!("{n} groups {many}: {}", name_list(names, n as u64))),
        }
    }
    clauses.push(if muted == 0 {
        format!("{open} open of {total}")
    } else {
        format!("{open} open, {muted} muted, of {total}")
    });
    clauses.join("; ")
}

fn diff_same_cycle(diff: &mut GroupDiff, row: &PageGroup, group: &PageGroupInput, at: i64) {
    let mut next = row.clone();
    match (row.state, group.muted) {
        (PageGroupState::Open, true) => {
            next.state = PageGroupState::Muted;
            diff.note.muted.push(render_pairs(&row.labels));
        }
        (PageGroupState::Muted, false) => {
            next.state = PageGroupState::Open;
            diff.note.unmuted.push(render_pairs(&row.labels));
        }
        _ => {}
    }
    if group.incident_id.is_some() && group.incident_id != row.incident_id {
        next.incident_id = group.incident_id.clone();
    }
    if next != *row {
        next.updated_at = at;
        diff.changed.push(next);
    }
}

fn join_unless_muted(diff: &mut GroupDiff, group: &PageGroupInput) {
    if !group.muted {
        diff.note.joined.push(render_pairs(&group.labels));
        diff.joins.push(group.clone());
    }
}

fn ended(row: &PageGroup, at: i64) -> PageGroup {
    PageGroup {
        state: PageGroupState::Recovered,
        recovered_at: Some(at),
        updated_at: at,
        ..row.clone()
    }
}

/// Up to `NAMED_GROUPS` names, then "and N more" against the full count.
fn name_list(names: &[String], count: u64) -> String {
    let named: Vec<&str> = names
        .iter()
        .take(NAMED_GROUPS)
        .map(String::as_str)
        .collect();
    let rest = count.saturating_sub(named.len() as u64);
    let list = named.join(", ");
    if rest > 0 && !list.is_empty() {
        format!("{list} and {rest} more")
    } else {
        list
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn label(v: &str) -> Vec<PageGroupLabel> {
        vec![PageGroupLabel {
            name: "host_name".to_string(),
            value: v.to_string(),
        }]
    }

    fn input(key: &str, fired_at: i64, muted: bool) -> PageGroupInput {
        PageGroupInput {
            group_key: key.to_string(),
            labels: label(key),
            dimensions: HashMap::new(),
            incident_id: None,
            fired_at,
            muted,
        }
    }

    fn row(key: &str, fired_at: i64, state: PageGroupState) -> PageGroup {
        PageGroup {
            org_id: "default".to_string(),
            response_id: "r1".to_string(),
            alert_id: "a1".to_string(),
            group_key: key.to_string(),
            labels: label(key),
            incident_id: None,
            state,
            fired_at,
            recovered_at: None,
            updated_at: fired_at,
        }
    }

    fn hosts(n: usize) -> Vec<String> {
        (1..=n).map(|i| format!("host_name=web-{i}")).collect()
    }

    #[test]
    fn test_labels_prefer_the_set_then_the_split_then_the_key() {
        let set = BTreeMap::from([
            ("service".to_string(), "api".to_string()),
            ("host_name".to_string(), "web-1".to_string()),
        ]);
        let pairs = labels_of(Some(&set), Some("ignored=1"), "k");
        assert_eq!(render_pairs(&pairs), "host_name=web-1,service=api");
        let split = labels_of(None, Some("host_name=web-1,path=/a=b"), "k");
        assert_eq!(split[1].name, "path");
        assert_eq!(split[1].value, "/a=b");
        let key = labels_of(None, None, "abc123");
        assert_eq!(render_pairs(&key), "group=abc123");
    }

    #[test]
    fn test_body_keys_and_state_words() {
        let list = PageGroupList {
            groups: vec![row("web-1", 1, PageGroupState::MutedAtClose).view()],
            groups_open: 0,
            groups_muted: 1,
            groups_total: 1,
        };
        let v = serde_json::to_value(&list).unwrap();
        let keys: Vec<&String> = v.as_object().unwrap().keys().collect();
        assert_eq!(
            keys,
            ["groups", "groups_open", "groups_muted", "groups_total"]
        );
        let g = v["groups"][0].as_object().unwrap();
        let mut gk: Vec<&String> = g.keys().collect();
        gk.sort();
        assert_eq!(
            gk,
            [
                "fired_at",
                "group_key",
                "incident_id",
                "labels",
                "recovered_at",
                "state"
            ]
        );
        assert_eq!(g["state"], "muted");
        assert!(g["incident_id"].is_null());
        assert_eq!(g["labels"][0]["name"], "host_name");
    }

    #[test]
    fn test_a_new_group_joins_and_a_muted_one_never_does() {
        let d = diff_page_groups(
            &[],
            &[input("web-1", 10, false), input("web-2", 10, true)],
            false,
            20,
        );
        assert_eq!(d.joins.len(), 1);
        assert_eq!(d.joins[0].group_key, "web-1");
        assert!(d.changed.is_empty());
        assert_eq!(d.note.joined, ["host_name=web-1"]);
    }

    #[test]
    fn test_an_unchanged_cycle_writes_nothing() {
        let rows = [row("web-1", 10, PageGroupState::Open)];
        let d = diff_page_groups(&rows, &[input("web-1", 10, false)], false, 20);
        assert_eq!(d, GroupDiff::default());
    }

    #[test]
    fn test_a_new_cycle_is_never_swallowed_by_an_old_row() {
        let rows = [row("web-1", 10, PageGroupState::Open)];
        let d = diff_page_groups(&rows, &[input("web-1", 15, false)], false, 20);
        assert_eq!(d.changed.len(), 1);
        assert_eq!(d.changed[0].state, PageGroupState::Recovered);
        assert_eq!(d.changed[0].recovered_at, Some(20));
        assert_eq!(d.joins.len(), 1);
        assert_eq!(d.joins[0].fired_at, 15);
    }

    #[test]
    fn test_one_of_three_recovers_and_a_cap_hides_recoveries() {
        let rows = [
            row("web-1", 10, PageGroupState::Open),
            row("web-2", 10, PageGroupState::Open),
            row("web-3", 10, PageGroupState::Open),
        ];
        let inputs = [input("web-1", 10, false), input("web-3", 10, false)];
        let d = diff_page_groups(&rows, &inputs, false, 20);
        assert!(d.joins.is_empty());
        assert_eq!(d.changed.len(), 1);
        assert_eq!(d.changed[0].group_key, "web-2");
        assert_eq!(d.note.recovered, ["host_name=web-2"]);
        let capped = diff_page_groups(&rows, &inputs, true, 20);
        assert!(capped.changed.is_empty());
    }

    #[test]
    fn test_mute_flips_are_changes_not_joins() {
        let rows = [
            row("web-1", 10, PageGroupState::Open),
            row("web-2", 10, PageGroupState::Muted),
        ];
        let d = diff_page_groups(
            &rows,
            &[input("web-1", 10, true), input("web-2", 10, false)],
            false,
            20,
        );
        assert!(d.joins.is_empty());
        assert_eq!(d.changed[0].state, PageGroupState::Muted);
        assert_eq!(d.changed[1].state, PageGroupState::Open);
        assert_eq!(d.note.muted, ["host_name=web-1"]);
        assert_eq!(d.note.unmuted, ["host_name=web-2"]);
    }

    #[test]
    fn test_ended_rows_never_block_a_join() {
        let rows = [row("web-1", 10, PageGroupState::MutedAtClose)];
        let d = diff_page_groups(&rows, &[input("web-1", 10, false)], false, 20);
        assert_eq!(d.joins.len(), 1);
    }

    #[test]
    fn test_close_rule_and_reasons() {
        let open = row("a", 1, PageGroupState::Open);
        let muted = row("b", 1, PageGroupState::Muted);
        let done = row("c", 1, PageGroupState::Recovered);
        assert_eq!(page_close(&[open, muted.clone()]), PageClose::KeepOpen);
        assert_eq!(
            page_close(&[muted.clone(), done.clone()]),
            PageClose::Muted(1)
        );
        assert_eq!(page_close(&[done]), PageClose::EveryGroupRecovered);
        assert_eq!(page_close(&[]), PageClose::EveryGroupRecovered);
        assert_eq!(close_reason(&PageClose::KeepOpen), None);
        assert_eq!(
            close_reason(&PageClose::EveryGroupRecovered).unwrap(),
            "every group recovered"
        );
        assert_eq!(
            close_reason(&PageClose::Muted(1)).unwrap(),
            "1 group still firing is muted by a downtime"
        );
        assert_eq!(
            close_reason(&PageClose::Muted(3)).unwrap(),
            "3 groups still firing are muted by a downtime"
        );
    }

    #[test]
    fn test_summary_for_one_three_five_and_eight_groups() {
        assert_eq!(group_summary(&hosts(1), 1), "1 group open: host_name=web-1");
        assert_eq!(
            group_summary(&hosts(3), 3),
            "3 groups open: host_name=web-1, host_name=web-2, host_name=web-3"
        );
        assert_eq!(
            group_summary(&hosts(5), 5),
            "5 groups open: host_name=web-1, host_name=web-2, host_name=web-3, host_name=web-4, \
             host_name=web-5"
        );
        assert_eq!(
            group_summary(&hosts(5), 8),
            "8 groups open: host_name=web-1, host_name=web-2, host_name=web-3, host_name=web-4, \
             host_name=web-5 and 3 more"
        );
        assert_eq!(group_summary(&[], 0), "0 groups open");
    }

    #[test]
    fn test_change_note_examples() {
        let joined = GroupNote {
            joined: vec!["host_name=web-4".to_string()],
            ..Default::default()
        };
        assert_eq!(
            groups_change_note(&joined, 4, 0, 5),
            "host_name=web-4 started firing; 4 open of 5"
        );
        let recovered = GroupNote {
            recovered: vec!["a".to_string(), "b".to_string()],
            ..Default::default()
        };
        assert_eq!(
            groups_change_note(&recovered, 1, 0, 3),
            "2 groups recovered: a, b; 1 open of 3"
        );
        let muted = GroupNote {
            muted: vec!["host_name=web-2".to_string()],
            ..Default::default()
        };
        assert_eq!(
            groups_change_note(&muted, 2, 1, 3),
            "host_name=web-2 muted by a downtime; 2 open, 1 muted, of 3"
        );
        let many = GroupNote {
            joined: hosts(8),
            ..Default::default()
        };
        assert!(
            groups_change_note(&many, 8, 0, 8)
                .starts_with("8 groups started firing: host_name=web-1")
        );
        assert!(groups_change_note(&many, 8, 0, 8).contains("web-5 and 3 more; 8 open of 8"));
        assert!(!many.is_empty());
        assert!(GroupNote::default().is_empty());
    }
}

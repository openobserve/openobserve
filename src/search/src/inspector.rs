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

use std::time::Instant;

use config::{cluster::LOCAL_NODE, get_config, meta::cluster::NodeInfo};
use serde::{Deserialize, Serialize};

/// Logs the formatted text, followed by its [`inspector_fields`] for the inspector.
/// A macro so that the log line keeps the caller's module as its target.
#[macro_export]
macro_rules! inspect {
    ($step:expr, $($text:tt)+) => {
        log::info!("{}{}", format_args!($($text)+), $step.log_suffix())
    };
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SearchRole {
    /// Leads a search over several clusters.
    Super,
    /// Leads a search in one cluster.
    Leader,
    Follower,
}

impl SearchRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Super => "super",
            Self::Leader => "leader",
            Self::Follower => "follower",
        }
    }
}

#[cfg(feature = "enterprise")]
#[derive(Debug, Serialize, Deserialize)]
pub struct SearchInspectorEvent {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inspector: Option<SearchInspectorFields>,
    pub _timestamp: i64,
    pub code_namespace: Option<String>,
    pub target: Option<String>,
    pub code_filepath: Option<String>,
    pub code_lineno: Option<String>,
    pub level: Option<String>,
}

#[cfg(feature = "enterprise")]
#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
pub struct SearchInspector {
    pub sql: String,
    pub start_time: String,
    pub end_time: String,
    pub total_duration: usize,
    pub scan_size: usize,
    pub scan_records: usize,
    pub data_records: usize,
    pub events: Vec<SearchInspectorFields>,
}

#[derive(Debug, Default, Serialize, Deserialize, utoipa::ToSchema)]
pub struct SearchInspectorFields {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub org_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub search_role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub component: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub desc: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sql: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Option<Vec<String>>)]
    pub time_range: Option<(String, String)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scan_size: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scan_records: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_records: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cluster: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    // A self-referencing schema would abort MCP tool loading.
    #[schema(value_type = Option<Vec<Object>>)]
    pub events: Option<Vec<SearchInspectorFields>>,
}

impl SearchInspectorFields {
    #[cfg(feature = "enterprise")]
    pub fn new() -> Self {
        Self::default()
    }

    /// For a node that leads the search; [`inspector_fields`] names a follower.
    pub fn with_role(mut self, role: SearchRole) -> Self {
        self.search_role = Some(role.as_str().to_string());
        self
    }

    pub fn with_desc(mut self, desc: String) -> Self {
        self.desc = Some(desc);
        self
    }

    /// The fields as the inspector reads them from a log line; empty while the inspector is off.
    pub fn log_suffix(&self) -> String {
        if get_config().common.search_inspector_enabled {
            self.json_suffix()
        } else {
            String::new()
        }
    }

    fn json_suffix(&self) -> String {
        serde_json::to_string(self)
            .map(|fields| format!(" #{fields}#"))
            .unwrap_or_default()
    }
}

/// The fields of a step this node began at `start` and just finished; pass them to [`inspect!`].
/// They name no org: the page shows a whole trace to every org that an event of it names.
pub fn inspector_fields(trace_id: &str, component: &str, start: Instant) -> SearchInspectorFields {
    SearchInspectorFields {
        trace_id: Some(trace_id.to_string()),
        node_name: Some(LOCAL_NODE.name.clone()),
        region: Some(LOCAL_NODE.get_region()),
        cluster: Some(LOCAL_NODE.get_cluster()),
        search_role: Some(SearchRole::Follower.as_str().to_string()),
        component: Some(component.to_string()),
        duration: Some(start.elapsed().as_millis() as usize),
        ..Default::default()
    }
}

#[cfg(feature = "enterprise")]
pub fn extract_search_inspector_fields(msg: &str) -> Option<SearchInspectorFields> {
    if let Some(start) = msg.find(" #{\"")
        && let Some(end) = msg[start..].find("}#")
    {
        let json_str = &msg[start + 2..start + end + 1];
        if let Ok(fields) = serde_json::from_str::<SearchInspectorFields>(json_str) {
            return Some(fields);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn step() -> SearchInspectorFields {
        SearchInspectorFields {
            duration: Some(12),
            ..inspector_fields("abc123-7", "storage load files", Instant::now())
        }
    }

    #[test]
    fn a_step_names_its_search_and_this_node() {
        let step = step();
        assert_eq!(step.trace_id.as_deref(), Some("abc123-7"));
        assert_eq!(step.org_id, None);
        assert_eq!(step.search_role.as_deref(), Some("follower"));
        let step = step.with_role(SearchRole::Super);
        assert_eq!(step.search_role.as_deref(), Some("super"));
        assert_eq!(step.node_name, Some(LOCAL_NODE.name.clone()));
        assert_eq!(step.region, Some(LOCAL_NODE.get_region()));
        assert_eq!(step.cluster, Some(LOCAL_NODE.get_cluster()));
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn the_inspector_reads_back_the_fields_a_step_logs() {
        let suffix = step().with_desc("load files 3".to_string()).json_suffix();
        let line = format!("[trace_id abc123-7] load files 3, took: 12 ms{suffix}");
        let fields = extract_search_inspector_fields(&line).unwrap();
        assert_eq!(fields.trace_id.as_deref(), Some("abc123-7"));
        assert_eq!(fields.component.as_deref(), Some("storage load files"));
        assert_eq!(fields.desc.as_deref(), Some("load files 3"));
        assert_eq!(fields.duration, Some(12));
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_extract_search_inspector_fields() {
        let msg = "[trace_id abc123] in leader task finish #{\"duration\":180}#";
        let fields = extract_search_inspector_fields(msg).unwrap();

        assert_eq!(fields.duration, Some(180));
        assert_eq!(fields.component, None);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_extract_search_inspector_fields_empty() {
        let msg = "no fields here";
        assert!(extract_search_inspector_fields(msg).is_none());
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_extract_search_inspector_fields_invalid_json() {
        let msg = "invalid #{\"duration\":invalid}#";
        assert!(extract_search_inspector_fields(msg).is_none());
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_extract_search_inspector_fields_complex() {
        let msg = "[trace_id abc123] complex task #{\"duration\":200,\"component\":\"search\"}#";
        let fields = extract_search_inspector_fields(msg).unwrap();

        assert_eq!(fields.duration, Some(200));
        assert_eq!(fields.component, Some("search".to_string()));
    }

    #[test]
    fn test_search_inspector_fields_all_none_absent() {
        let fields = SearchInspectorFields {
            trace_id: None,
            org_id: None,
            timestamp: None,
            node_name: None,
            search_role: None,
            duration: None,
            component: None,
            desc: None,
            sql: None,
            time_range: None,
            scan_size: None,
            scan_records: None,
            data_records: None,
            region: None,
            cluster: None,
            events: None,
        };
        let json = serde_json::to_value(&fields).unwrap();
        let obj = json.as_object().unwrap();
        assert!(!obj.contains_key("trace_id"));
        assert!(!obj.contains_key("org_id"));
        assert!(!obj.contains_key("timestamp"));
        assert!(!obj.contains_key("node_name"));
        assert!(!obj.contains_key("search_role"));
        assert!(!obj.contains_key("duration"));
        assert!(!obj.contains_key("component"));
        assert!(!obj.contains_key("desc"));
        assert!(!obj.contains_key("sql"));
        assert!(!obj.contains_key("time_range"));
        assert!(!obj.contains_key("scan_size"));
        assert!(!obj.contains_key("scan_records"));
        assert!(!obj.contains_key("data_records"));
        assert!(!obj.contains_key("region"));
        assert!(!obj.contains_key("cluster"));
        assert!(!obj.contains_key("events"));
    }

    #[test]
    fn test_search_inspector_fields_some_present() {
        let fields = SearchInspectorFields {
            trace_id: Some("t1".to_string()),
            org_id: Some("org1".to_string()),
            timestamp: Some("2024-01-01".to_string()),
            node_name: Some("node1".to_string()),
            search_role: Some("leader".to_string()),
            duration: Some(42),
            component: Some("grpc".to_string()),
            desc: Some("desc".to_string()),
            sql: Some("SELECT 1".to_string()),
            time_range: Some(("start".to_string(), "end".to_string())),
            scan_size: Some(1024),
            scan_records: Some(100),
            data_records: Some(50),
            region: Some("us-east".to_string()),
            cluster: Some("cluster1".to_string()),
            events: Some(vec![]),
        };
        let json = serde_json::to_value(&fields).unwrap();
        let obj = json.as_object().unwrap();
        assert!(obj.contains_key("trace_id"));
        assert!(obj.contains_key("org_id"));
        assert!(obj.contains_key("timestamp"));
        assert!(obj.contains_key("node_name"));
        assert!(obj.contains_key("search_role"));
        assert!(obj.contains_key("duration"));
        assert!(obj.contains_key("component"));
        assert!(obj.contains_key("desc"));
        assert!(obj.contains_key("sql"));
        assert!(obj.contains_key("time_range"));
        assert!(obj.contains_key("scan_size"));
        assert!(obj.contains_key("scan_records"));
        assert!(obj.contains_key("data_records"));
        assert!(obj.contains_key("region"));
        assert!(obj.contains_key("cluster"));
        assert!(obj.contains_key("events"));
    }
}

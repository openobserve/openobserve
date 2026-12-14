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

use chrono::{DateTime, FixedOffset, Utc};
use config::meta::{
    dashboards::{Dashboard as MetaDashboard, v1, v2, v3, v4, v5, v6, v7, v8},
    folder::Folder as MetaFolder,
};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use utoipa::ToSchema;

/// HTTP request body for the `CreateDashboard`/`UpdateDashboard` endpoints.
#[derive(Debug, ToSchema, Serialize)]
#[serde(untagged)]
pub enum DashboardRequestBody {
    V1(v1::Dashboard),
    V2(v2::Dashboard),
    V3(v3::Dashboard),
    V4(v4::Dashboard),
    V5(v5::Dashboard),
    V6(v6::Dashboard),
    V7(v7::Dashboard),
    V8(v8::Dashboard),
}

/// Newest dashboard version; the default when `version` is missing and panels are not v1/v2.
const LATEST_DASHBOARD_VERSION: i64 = std::mem::variant_count::<DashboardRequestBody>() as i64;

impl<'de> Deserialize<'de> for DashboardRequestBody {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let mut value = Map::<String, Value>::deserialize(deserializer)?;

        let given_version = value.get("version").and_then(Value::as_i64);
        let inferred = given_version.is_none();
        let version = match given_version {
            Some(version) => version,
            None => {
                let version = infer_missing_version(&value).map_err(serde::de::Error::custom)?;
                // Unlike v1, the v2 struct requires the `version` key itself.
                if version == 2 {
                    value.insert("version".to_string(), Value::from(version));
                }
                version
            }
        };

        let legacy_err = |err: serde_json::Error| {
            if inferred {
                serde::de::Error::custom(format!(
                    "{err}; no `version` given: send `version: {LATEST_DASHBOARD_VERSION}` with `tabs`"
                ))
            } else {
                serde::de::Error::custom(err)
            }
        };
        let dash = match version {
            1 => Self::V1(v1::Dashboard::deserialize(value).map_err(legacy_err)?),
            2 => Self::V2(v2::Dashboard::deserialize(value).map_err(legacy_err)?),
            3 => Self::V3(v3::Dashboard::deserialize(value).map_err(serde::de::Error::custom)?),
            4 => Self::V4(v4::Dashboard::deserialize(value).map_err(serde::de::Error::custom)?),
            5 => Self::V5(v5::Dashboard::deserialize(value).map_err(serde::de::Error::custom)?),
            6 => Self::V6(v6::Dashboard::deserialize(value).map_err(serde::de::Error::custom)?),
            7 => Self::V7(v7::Dashboard::deserialize(value).map_err(serde::de::Error::custom)?),
            8 => Self::V8(v8::Dashboard::deserialize(value).map_err(serde::de::Error::custom)?),
            _ => {
                return Err(serde::de::Error::custom(format!(
                    "unsupported version: {version}"
                )));
            }
        };

        Ok(dash)
    }
}

/// HTTP response body for `CreateDashboard`/`UpdateDashboard` endpoints.
#[derive(Debug, Serialize, ToSchema)]
pub struct DashboardResponseBody(MetaDashboard);

/// HTTP URL query component that contains parameters for listing dashboards.
#[derive(Debug, Deserialize, utoipa::IntoParams)]
#[into_params(style = Form, parameter_in = Query)]
#[serde(rename_all = "camelCase")]
pub struct ListDashboardsQuery {
    /// Optional folder ID filter parameter
    ///
    /// If neither `folder` nor any other filter parameter are set then this
    /// will search for all dashboards in the "default" folder.
    ///
    /// If `folder` is not set and another filter parameter, such as `title`, is
    /// set then this will search for dashboards in all folders.
    folder: Option<String>,

    /// The optional case-insensitive title substring with which to filter
    /// dashboards.
    title: Option<String>,

    /// The optional number of dashboards to retrieve. If not set then all
    /// dashboards that match the query parameters will be returned.
    ///
    /// Currently this parameter is only utilized by the API when the `title`
    /// parameter is also set.
    page_size: Option<u64>,
}

/// HTTP response body for `ListDashboards` endpoint.
#[derive(Debug, Serialize, ToSchema)]
pub struct ListDashboardsResponseBody {
    pub dashboards: Vec<ListDashboardsResponseBodyItem>,
}

/// An item in the list returned by the `ListDashboards` endpoint.
#[derive(Debug, Serialize, ToSchema)]
pub struct ListDashboardsResponseBodyItem {
    #[deprecated(note = "use GetDashboard endpoint to get dashboard details")]
    pub v1: Option<v1::Dashboard>,
    #[deprecated(note = "use GetDashboard endpoint to get dashboard details")]
    pub v2: Option<v2::Dashboard>,
    #[deprecated(note = "use GetDashboard endpoint to get dashboard details")]
    pub v3: Option<v3::Dashboard>,
    #[deprecated(note = "use GetDashboard endpoint to get dashboard details")]
    pub v4: Option<v4::Dashboard>,
    #[deprecated(note = "use GetDashboard endpoint to get dashboard details")]
    pub v5: Option<v5::Dashboard>,
    #[deprecated(note = "use GetDashboard endpoint to get dashboard details")]
    pub v6: Option<v6::Dashboard>,
    #[deprecated(note = "use GetDashboard endpoint to get dashboard details")]
    pub v7: Option<v7::Dashboard>,
    #[deprecated(note = "use GetDashboard endpoint to get dashboard details")]
    pub v8: Option<v8::Dashboard>,

    pub version: i32,
    pub hash: String,

    pub folder_id: String,
    pub folder_name: String,
    pub dashboard_id: String,
    pub title: String,
    pub description: String,
    pub role: String,
    pub owner: String,
    #[schema(value_type = String, format = DateTime)]
    pub created: DateTime<FixedOffset>,
    // TODO: All client APIs should return camelCase
    #[serde(rename = "updatedAt")]
    pub updated_at: i64,
}

/// HTTP request body for `MoveDashboard` endpoint.
#[derive(Debug, Clone, PartialEq, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MoveDashboardRequestBody {
    pub from: String,
    pub to: String,
}

/// HTTP request body for `MoveDashboards` endpoint.
#[derive(Clone, Debug, Deserialize, ToSchema)]
pub struct MoveDashboardsRequestBody {
    /// IDs of the dashboards to move.
    pub dashboard_ids: Vec<String>,

    /// Indicates the folder to which dashboard should be moved.
    pub dst_folder_id: String,
}

/// Request body for AddPanel and UpdatePanel endpoints.
#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PanelRequestBody {
    pub panel: v8::Panel,
    pub tab_id: Option<String>,
}

/// Response body for AddPanel and UpdatePanel endpoints.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PanelResponseBody {
    pub panel: v8::Panel,
    pub hash: String,
    pub tab_id: String,
}

/// Response body for DeletePanel endpoint.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeletePanelResponseBody {
    pub hash: String,
    pub panel_id: String,
}

impl From<DashboardRequestBody> for MetaDashboard {
    fn from(value: DashboardRequestBody) -> Self {
        match value {
            DashboardRequestBody::V1(d) => d.into(),
            DashboardRequestBody::V2(d) => d.into(),
            DashboardRequestBody::V3(d) => d.into(),
            DashboardRequestBody::V4(d) => d.into(),
            DashboardRequestBody::V5(d) => d.into(),
            DashboardRequestBody::V6(d) => d.into(),
            DashboardRequestBody::V7(d) => d.into(),
            DashboardRequestBody::V8(d) => d.into(),
        }
    }
}

impl From<MetaDashboard> for DashboardResponseBody {
    fn from(value: MetaDashboard) -> Self {
        Self(value)
    }
}

impl ListDashboardsQuery {
    pub fn into(self, org_id: &str) -> config::meta::dashboards::ListDashboardsParams {
        let mut query = match &self {
            Self {
                folder: Some(f),
                title: Some(t),
                ..
            } => config::meta::dashboards::ListDashboardsParams::new(org_id)
                .with_folder_id(f)
                .where_title_contains(t),
            Self {
                folder: None,
                title: Some(t),
                ..
            } => {
                config::meta::dashboards::ListDashboardsParams::new(org_id).where_title_contains(t)
            }
            Self {
                folder: Some(f),
                title: None,
                ..
            } => config::meta::dashboards::ListDashboardsParams::new(org_id).with_folder_id(f),
            Self {
                folder: None,
                title: None,
                ..
            } => {
                // To preserve backwards-compatability when no filter parameters
                // are given we will list the contents of the default folder.
                config::meta::dashboards::ListDashboardsParams::new(org_id)
                    .with_folder_id(config::meta::folder::DEFAULT_FOLDER)
            }
        };

        // The API currently only supports using page_size to limit the output
        // to the top results. And the page_size parameter is only used when the
        // title parameter is provided to search dashboards by title pattern.
        // When the title parameter is not set we simply want to return all
        // dashboards that match the selected folder so we ignore the page_size
        // parameter.
        if self.title.is_some_and(|t| !t.is_empty())
            && let Some(page_size) = self.page_size
        {
            query = query.paginate(page_size, 0)
        }

        query
    }
}

impl From<Vec<(MetaFolder, MetaDashboard)>> for ListDashboardsResponseBody {
    fn from(value: Vec<(MetaFolder, MetaDashboard)>) -> Self {
        let dashboards = value.into_iter().map(|fd| fd.into()).collect();
        Self { dashboards }
    }
}

impl From<(MetaFolder, MetaDashboard)> for ListDashboardsResponseBodyItem {
    #[allow(deprecated)]
    fn from(value: (MetaFolder, MetaDashboard)) -> Self {
        let folder = value.0;
        let dashboard = value.1;
        Self {
            folder_id: folder.folder_id,
            folder_name: folder.name,
            dashboard_id: dashboard.dashboard_id().unwrap_or_default().to_owned(),
            title: dashboard.title().unwrap_or_default().to_owned(),
            description: dashboard.description().unwrap_or_default().to_owned(),
            role: dashboard.role().unwrap_or_default().to_owned(),
            owner: dashboard.owner().unwrap_or_default().to_owned(),
            // TODO: Return timestamp in microseconds just like all other apis
            created: dashboard.created_at_deprecated().unwrap_or_else(|| {
                Utc::now().with_timezone(
                    &FixedOffset::east_opt(0).expect("Out of bounds timezone difference"),
                )
            }),
            hash: dashboard.hash,
            version: dashboard.version,
            updated_at: dashboard.updated_at,
            // Populate deprecated fields until they are removed from the API.
            v1: dashboard.v1,
            v2: dashboard.v2,
            v3: dashboard.v3,
            v4: dashboard.v4,
            v5: dashboard.v5,
            v6: dashboard.v6,
            v7: dashboard.v7,
            v8: dashboard.v8,
        }
    }
}

/// Picks the schema for a body without `version`: tab-less bodies with panels are v1 or v2.
fn infer_missing_version(value: &Map<String, Value>) -> Result<i64, String> {
    let has_tabs = value
        .get("tabs")
        .and_then(Value::as_array)
        .is_some_and(|tabs| !tabs.is_empty());
    let panels = match value.get("panels").and_then(Value::as_array) {
        Some(panels) if !panels.is_empty() && !has_tabs => panels,
        _ => return Ok(LATEST_DASHBOARD_VERSION),
    };
    let every_panel_has = |is_shape: fn(&Value) -> bool, key: &str| {
        panels
            .iter()
            .all(|panel| panel.get(key).is_some_and(is_shape))
    };
    if every_panel_has(Value::is_array, "queries") {
        Ok(2)
    } else if every_panel_has(Value::is_string, "query") {
        Ok(1)
    } else {
        Err("missing `version` and `panels` match neither the v1 nor the v2 shape".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The model drops a null `unit_custom` and always writes `base_map`/`map_view` as null.
    fn without_nulls(value: &Value) -> Value {
        match value {
            Value::Object(map) => Value::Object(
                map.iter()
                    .filter(|(_, v)| !v.is_null())
                    .map(|(k, v)| (k.clone(), without_nulls(v)))
                    .collect(),
            ),
            Value::Array(items) => Value::Array(items.iter().map(without_nulls).collect()),
            other => other.clone(),
        }
    }

    #[test]
    fn test_latest_dashboard_version_is_eight() {
        assert_eq!(LATEST_DASHBOARD_VERSION, 8);
    }

    #[test]
    fn test_deserialize_v2_request_body() {
        let json = serde_json::json!({
            "version": 2,
            "title": "My Dashboard",
            "description": "test"
        });
        let body: DashboardRequestBody = serde_json::from_value(json).unwrap();
        assert!(matches!(body, DashboardRequestBody::V2(_)));
    }

    #[test]
    fn test_deserialize_v8_request_body() {
        let json = serde_json::json!({
            "version": 8,
            "title": "V8 Dashboard",
            "description": "test"
        });
        let body: DashboardRequestBody = serde_json::from_value(json).unwrap();
        assert!(matches!(body, DashboardRequestBody::V8(_)));
    }

    #[test]
    fn test_v8_default_refresh_interval_survives_save_and_reload() {
        let json = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../web/src/assets/dashboards/host_metrics.dashboard.json"
        ));
        let mut value: Value = serde_json::from_str(json).unwrap();
        value["defaultRefreshInterval"] = serde_json::json!(60);

        let saved: MetaDashboard = serde_json::from_value::<DashboardRequestBody>(value)
            .unwrap()
            .into();
        let stored = serde_json::to_value(saved.v8.unwrap()).unwrap();
        assert_eq!(stored["defaultRefreshInterval"], 60);
        let reloaded: v8::Dashboard = serde_json::from_value(stored).unwrap();
        assert_eq!(reloaded.default_refresh_interval, Some(60));
    }

    #[test]
    fn test_v8_default_refresh_interval_omitted_when_unset() {
        let json = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../web/src/assets/dashboards/host_metrics.dashboard.json"
        ));
        let body: DashboardRequestBody = serde_json::from_str(json).unwrap();
        let saved: MetaDashboard = body.into();
        let stored = serde_json::to_value(saved.v8.unwrap()).unwrap();
        assert!(
            !stored
                .as_object()
                .unwrap()
                .contains_key("defaultRefreshInterval")
        );
    }

    #[test]
    fn test_deserialize_unsupported_version_returns_err() {
        let json = serde_json::json!({
            "version": 99,
            "title": "Bad Version",
            "description": "test"
        });
        let result: Result<DashboardRequestBody, _> = serde_json::from_value(json);
        assert!(result.is_err());
    }

    #[test]
    fn test_v1_body_without_version_keeps_its_panels() {
        let json = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../tests/test-data/dashboardAzure.json"
        ));
        let value: Value = serde_json::from_str(json).unwrap();
        assert!(value.get("version").is_none());

        let saved: MetaDashboard = serde_json::from_value::<DashboardRequestBody>(value)
            .unwrap()
            .into();
        assert_eq!(saved.version, 1);
        assert_eq!(saved.v1.unwrap().panels.len(), 4);
    }

    #[test]
    fn test_v2_body_without_version_keeps_its_panels() {
        let json = serde_json::json!({
            "title": "V2 Dashboard",
            "description": "test",
            "panels": [{
                "id": "Panel_ID1",
                "type": "bar",
                "title": "Panel",
                "description": "",
                "config": { "show_legends": true },
                "queries": [{
                    "query": "SELECT 1",
                    "customQuery": true,
                    "fields": {
                        "stream": "default",
                        "stream_type": "logs",
                        "x": [],
                        "y": [],
                        "filter": []
                    },
                    "config": { "promql_legend": "" }
                }],
                "layout": { "x": 0, "y": 0, "w": 12, "h": 13, "i": 1 }
            }]
        });

        let saved: MetaDashboard = serde_json::from_value::<DashboardRequestBody>(json)
            .unwrap()
            .into();
        assert_eq!(saved.version, 2);
        assert_eq!(saved.v2.unwrap().panels.len(), 1);
    }

    #[test]
    fn test_body_without_version_with_unknown_panel_shape_returns_err() {
        let json = serde_json::json!({
            "title": "Ambiguous",
            "description": "test",
            "panels": [{ "id": "Panel_ID1" }]
        });
        let result: Result<DashboardRequestBody, _> = serde_json::from_value(json);
        assert!(result.is_err());
    }

    #[test]
    fn test_v1_body_without_version_ignores_null_queries_key() {
        let json = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../tests/test-data/dashboardAzure.json"
        ));
        let mut value: Value = serde_json::from_str(json).unwrap();
        for panel in value["panels"].as_array_mut().unwrap() {
            panel["queries"] = Value::Null;
        }

        let saved: MetaDashboard = serde_json::from_value::<DashboardRequestBody>(value)
            .unwrap()
            .into();
        assert_eq!(saved.version, 1);
        assert_eq!(saved.v1.unwrap().panels.len(), 4);
    }

    #[test]
    fn test_body_without_version_with_null_panel_queries_returns_shape_err() {
        for key in ["queries", "query"] {
            let mut panel = Map::new();
            panel.insert("id".to_string(), Value::from("Panel_ID1"));
            panel.insert(key.to_string(), Value::Null);
            let json = serde_json::json!({
                "title": "Null queries",
                "description": "test",
                "panels": [panel]
            });
            let err = serde_json::from_value::<DashboardRequestBody>(json).unwrap_err();
            assert!(
                err.to_string().contains("neither the v1 nor the v2"),
                "{key}: {err}"
            );
        }
    }

    #[test]
    fn test_v1_body_without_version_with_empty_or_null_tabs_keeps_its_panels() {
        let json = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../tests/test-data/dashboardAzure.json"
        ));
        for tabs in [serde_json::json!([]), Value::Null] {
            let mut value: Value = serde_json::from_str(json).unwrap();
            value["tabs"] = tabs.clone();

            let saved: MetaDashboard = serde_json::from_value::<DashboardRequestBody>(value)
                .unwrap()
                .into();
            assert_eq!(saved.version, 1, "tabs: {tabs}");
            assert_eq!(saved.v1.unwrap().panels.len(), 4, "tabs: {tabs}");
        }
    }

    #[test]
    fn test_inferred_v1_parse_failure_hints_at_version() {
        let json = serde_json::json!({
            "title": "Broken v1",
            "description": "test",
            "panels": [{ "id": "Panel_ID1", "query": "SELECT 1" }]
        });
        let err = serde_json::from_value::<DashboardRequestBody>(json).unwrap_err();
        assert!(
            err.to_string().contains("send `version: 8` with `tabs`"),
            "{err}"
        );
    }

    #[test]
    fn test_tabbed_body_without_version_dispatches_to_v8() {
        let json = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../web/src/assets/dashboards/host_metrics.dashboard.json"
        ));
        let mut value: Value = serde_json::from_str(json).unwrap();
        value.as_object_mut().unwrap().remove("version");
        let expected_tabs = value["tabs"].as_array().unwrap().len();

        let body: DashboardRequestBody = serde_json::from_value(value).unwrap();
        let DashboardRequestBody::V8(dash) = body else {
            panic!("expected v8");
        };
        assert_eq!(dash.tabs.len(), expected_tabs);
    }

    #[test]
    fn test_bundled_host_metrics_dashboard_dispatches_to_v8() {
        // Pins the create endpoint's version dispatch on the real bundled asset.
        let json = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../web/src/assets/dashboards/host_metrics.dashboard.json"
        ));
        let body: DashboardRequestBody = serde_json::from_str(json).unwrap();
        assert!(matches!(body, DashboardRequestBody::V8(_)));
    }

    #[test]
    fn test_v8_query_config_formula_fields_survive_save_and_reload() {
        let json = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../web/src/assets/dashboards/host_metrics.dashboard.json"
        ));
        let mut value: Value = serde_json::from_str(json).unwrap();
        let fields = serde_json::json!({
            "formula": "A / B * 100",
            "ref": "C",
            "hide": true,
            "query_type": "instant",
            "promql_legend_fallback": "errors"
        });
        let config = value["tabs"][0]["panels"][0]["queries"][0]["config"]
            .as_object_mut()
            .unwrap();
        config.extend(fields.as_object().unwrap().clone());

        let saved: MetaDashboard = serde_json::from_value::<DashboardRequestBody>(value)
            .unwrap()
            .into();
        let stored = serde_json::to_value(saved.v8.unwrap()).unwrap();
        let reloaded: v8::Dashboard = serde_json::from_value(stored).unwrap();
        let reloaded = serde_json::to_value(reloaded).unwrap();

        let config = &reloaded["tabs"][0]["panels"][0]["queries"][0]["config"];
        for (key, expected) in fields.as_object().unwrap() {
            assert_eq!(&config[key], expected, "{key} was dropped");
        }
    }

    #[test]
    fn test_v8_query_config_omits_unset_formula_fields() {
        let json = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../web/src/assets/dashboards/host_metrics.dashboard.json"
        ));
        let body: DashboardRequestBody = serde_json::from_str(json).unwrap();
        let saved: MetaDashboard = body.into();
        let stored = serde_json::to_value(saved.v8.unwrap()).unwrap();
        let config = stored["tabs"][0]["panels"][0]["queries"][0]["config"]
            .as_object()
            .unwrap();
        for key in [
            "formula",
            "ref",
            "hide",
            "query_type",
            "promql_legend_fallback",
        ] {
            assert!(!config.contains_key(key), "{key} serialised while unset");
        }
    }

    #[test]
    fn test_v8_panel_config_heatmap_fields_survive_save_and_reload() {
        let json = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../web/src/assets/dashboards/host_metrics.dashboard.json"
        ));
        let mut value: Value = serde_json::from_str(json).unwrap();
        let fields = serde_json::json!({
            "heatmap_mode": "prometheus_histogram",
            "bucket_unit": "seconds",
            "bucket_unit_custom": "req",
            "heatmap_color_min": 1.5,
            "heatmap_color_max": 40.0,
            "heatmap_palette": "magma",
            "heatmap_palette_reverse": true,
            "heatmap_color_scale": "linear",
            "heatmap_y_sort": "asc",
            "heatmap_y_bucket": { "mode": "log", "base": 2.0 },
            "heatmap_y_min": 1.0,
            "heatmap_y_max": 4096.0
        });
        let config = value["tabs"][0]["panels"][0]["config"]
            .as_object_mut()
            .unwrap();
        config.extend(fields.as_object().unwrap().clone());

        let saved: MetaDashboard = serde_json::from_value::<DashboardRequestBody>(value)
            .unwrap()
            .into();
        let stored = serde_json::to_value(saved.v8.unwrap()).unwrap();
        let reloaded: v8::Dashboard = serde_json::from_value(stored).unwrap();
        let reloaded = serde_json::to_value(reloaded).unwrap();

        let config = &reloaded["tabs"][0]["panels"][0]["config"];
        for (key, expected) in fields.as_object().unwrap() {
            assert_eq!(&config[key], expected, "{key} was dropped");
        }
    }

    fn chart_parity_panel_config_fields() -> Value {
        let mut fields = serde_json::json!({
            "tooltip_sort": "asc",
            "tooltip_time_format": "date_time",
            "y_axis_scale": "log",
            "y_axis_log_base": 10.0,
            "y_axis_label": "Requests",
            "y_axis_hard_min": 0.0,
            "y_axis_hard_max": 50.0,
            "line_style": "dotted",
            "stack_mode": "percent",
            "connect_nulls_threshold": 120.0,
            "bar_radius": 3.0,
            "sort_order": "desc",
            "mark_area": [
                {"name": "Incident", "axis": "x", "from": "1700000000000", "to": "1700000900000", "color": "#EF4444"}
            ],
            "scatter_size_field": "count",
            "scatter_color_field": "code",
            "scatter_size_min": 2.0,
            "scatter_size_max": 30.0
        });
        let rest = serde_json::json!({
            "stat_text_mode": "name",
            "value_font_size": 36.0,
            "gauge_style": "circle",
            "gauge_segments": 0.0,
            "gauge_round_cap": false,
            "gauge_neutral": 50.0,
            "pie_label_content": ["name", "value", "percent"],
            "pie_other_threshold": 5.0,
            "donut_inner_radius": 45.0,
            "table_footer_calcs": ["min", "max", "count"],
            "table_density": "comfortable"
        });
        let rest2 = serde_json::json!({
            "heatmap_cell_gap": 2.0,
            "heatmap_hide_below": 1.0,
            "state_value_align": "right",
            "map_cluster": true,
            "map_cluster_radius": 60.0,
            "bar_gauge_mode": "gradient",
            "bar_gauge_orientation": "horizontal",
            "bar_gauge_show_unfilled": true
        });
        let rest3 = serde_json::json!({
            "state_timeline_display": "cells",
            "treemap_show_breadcrumb": true,
            "sunburst_show_labels": false,
            "funnel_sort": "none",
            "funnel_orient": "vertical",
            "funnel_show_percent": false,
            "node_graph_layout": "force",
            "node_graph_show_edge_labels": false,
            "alert_list_state": ["firing", "ok"],
            "alert_list_max": 10.0,
            "alert_list_sort": "time",
            "alert_list_folder": "",
            "flame_graph_stack_field": "folded",
            "flame_graph_value_field": "value",
            "boxplot_whisker": "minmax",
            "logs_message_field": "log",
            "logs_level_field": "severity",
            "logs_time_field": "_timestamp",
            "logs_wrap": false,
            "logs_prettify_json": true,
            "logs_show_time": false,
            "logs_order": "newest",
            "override_config": [{
                "field": {"matchBy": "series", "value": "errors"},
                "config": [
                    {"type": "y_axis", "value": "hidden"},
                    {"type": "transform", "value": "negative_y"},
                    {"type": "draw_style", "value": "points"},
                    {"type": "line_style", "value": "solid"}
                ]
            }],
            "distribution_bucket_count": 20.0,
            "distribution_bucket_size": 5.0,
            "distribution_bucket_offset": 0.0
        });
        for part in [rest, rest2, rest3] {
            fields
                .as_object_mut()
                .unwrap()
                .extend(part.as_object().unwrap().clone());
        }
        fields
    }

    #[test]
    fn test_v8_panel_config_chart_parity_fields_survive_save_and_reload() {
        let json = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../web/src/assets/dashboards/host_metrics.dashboard.json"
        ));
        let mut value: Value = serde_json::from_str(json).unwrap();
        let fields = chart_parity_panel_config_fields();
        let config = value["tabs"][0]["panels"][0]["config"]
            .as_object_mut()
            .unwrap();
        config.extend(fields.as_object().unwrap().clone());

        let saved: MetaDashboard = serde_json::from_value::<DashboardRequestBody>(value)
            .unwrap()
            .into();
        let stored = serde_json::to_value(saved.v8.unwrap()).unwrap();
        let reloaded: v8::Dashboard = serde_json::from_value(stored.clone()).unwrap();
        let reloaded = serde_json::to_value(reloaded).unwrap();

        for (stage, dashboard) in [("stored", &stored), ("reloaded", &reloaded)] {
            let config = &dashboard["tabs"][0]["panels"][0]["config"];
            for (key, expected) in fields.as_object().unwrap() {
                assert_eq!(&config[key], expected, "{key} changed in the {stage} JSON");
            }
        }
    }

    #[test]
    fn test_v8_panel_config_omits_unset_chart_parity_fields() {
        let json = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../web/src/assets/dashboards/host_metrics.dashboard.json"
        ));
        let body: DashboardRequestBody = serde_json::from_str(json).unwrap();
        let saved: MetaDashboard = body.into();
        let stored = serde_json::to_string(&saved.v8.unwrap()).unwrap();
        for key in chart_parity_panel_config_fields()
            .as_object()
            .unwrap()
            .keys()
        {
            let written_key = format!("\"{key}\":");
            assert!(
                !stored.contains(&written_key),
                "{key} serialised while unset"
            );
        }
    }

    #[test]
    fn test_v8_panel_config_thresholds_and_series_override_entries_survive_save_and_reload() {
        let json = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../web/src/assets/dashboards/host_metrics.dashboard.json"
        ));
        let mut value: Value = serde_json::from_str(json).unwrap();
        let fields = serde_json::json!({
            "thresholds": {
                "mode": "absolute",
                "showAs": "color_line",
                "baseColor": "#22C55E",
                "steps": [
                    {"value": 500.0, "color": "#F59E0B"},
                    {"value": 1000.0, "color": "#EF4444"}
                ]
            },
            "override_config": [
                {
                    "field": {"matchBy": "series_regex", "value": "/^checkout/i"},
                    "config": [
                        {"type": "unit", "value": {"unit": "milliseconds", "customUnit": ""}},
                        {"type": "decimals", "value": 2.0},
                        {"type": "display_name", "value": "Checkout API"},
                        {"type": "series_color", "value": "#EF4444"},
                        {"type": "thresholds", "value": {"mode": "percentage", "showAs": "line", "steps": []}}
                    ]
                },
                {
                    "field": {"matchBy": "series", "value": "cart"},
                    "config": [{"type": "series_color", "value": "#22C55E"}]
                },
                {
                    "field": {"matchBy": "name", "value": "status"},
                    "config": [{"type": "alignment", "value": "right"}]
                }
            ]
        });
        let config = value["tabs"][0]["panels"][0]["config"]
            .as_object_mut()
            .unwrap();
        config.extend(fields.as_object().unwrap().clone());

        let saved: MetaDashboard = serde_json::from_value::<DashboardRequestBody>(value)
            .unwrap()
            .into();
        let stored = serde_json::to_value(saved.v8.unwrap()).unwrap();
        let reloaded: v8::Dashboard = serde_json::from_value(stored.clone()).unwrap();
        let reloaded = serde_json::to_value(reloaded).unwrap();

        for (stage, dashboard) in [("stored", &stored), ("reloaded", &reloaded)] {
            let config = &dashboard["tabs"][0]["panels"][0]["config"];
            for (key, expected) in fields.as_object().unwrap() {
                assert_eq!(&config[key], expected, "{key} changed in the {stage} JSON");
            }
        }
    }

    #[test]
    fn test_v8_panel_config_omits_unset_thresholds_and_override_config() {
        let json = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../web/src/assets/dashboards/host_metrics.dashboard.json"
        ));
        let body: DashboardRequestBody = serde_json::from_str(json).unwrap();
        let saved: MetaDashboard = body.into();
        let stored = serde_json::to_string(&saved.v8.unwrap()).unwrap();
        for key in ["thresholds", "override_config"] {
            let written_key = format!("\"{key}\":");
            assert!(
                !stored.contains(&written_key),
                "{key} serialised while unset"
            );
        }
    }

    #[test]
    fn test_v8_bundled_dashboard_panel_configs_are_stored_unchanged() {
        let json = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../web/src/assets/dashboards/host_metrics.dashboard.json"
        ));
        let input: Value = serde_json::from_str(json).unwrap();
        let body: DashboardRequestBody = serde_json::from_str(json).unwrap();
        let saved: MetaDashboard = body.into();
        let stored = serde_json::to_value(saved.v8.unwrap()).unwrap();

        let input_tabs = input["tabs"].as_array().unwrap();
        let stored_tabs = stored["tabs"].as_array().unwrap();
        assert_eq!(stored_tabs.len(), input_tabs.len());
        for (input_tab, stored_tab) in input_tabs.iter().zip(stored_tabs) {
            let input_panels = input_tab["panels"].as_array().unwrap();
            let stored_panels = stored_tab["panels"].as_array().unwrap();
            assert_eq!(stored_panels.len(), input_panels.len());
            for (input_panel, stored_panel) in input_panels.iter().zip(stored_panels) {
                assert_eq!(
                    without_nulls(&stored_panel["config"]),
                    without_nulls(&input_panel["config"]),
                    "stored config of panel {} differs from the file",
                    input_panel["id"]
                );
            }
        }
    }

    #[test]
    fn test_from_request_body_v2_sets_version() {
        let json = serde_json::json!({
            "version": 2,
            "title": "Converted",
            "description": "test"
        });
        let body: DashboardRequestBody = serde_json::from_value(json).unwrap();
        let meta: MetaDashboard = body.into();
        assert_eq!(meta.version, 2);
    }

    #[test]
    fn test_list_dashboards_query_folder_and_title() {
        let q: ListDashboardsQuery = serde_json::from_value(serde_json::json!({
            "folder": "my_folder",
            "title": "my_title"
        }))
        .unwrap();
        let params = q.into("my_org");
        assert_eq!(params.org_id, "my_org");
        assert_eq!(params.folder_id.as_deref(), Some("my_folder"));
        assert_eq!(params.title_pat.as_deref(), Some("my_title"));
    }

    #[test]
    fn test_list_dashboards_query_title_only() {
        let q: ListDashboardsQuery = serde_json::from_value(serde_json::json!({
            "title": "search_term"
        }))
        .unwrap();
        let params = q.into("org1");
        assert_eq!(params.org_id, "org1");
        assert!(params.folder_id.is_none());
        assert_eq!(params.title_pat.as_deref(), Some("search_term"));
    }

    #[test]
    fn test_list_dashboards_query_folder_only() {
        let q: ListDashboardsQuery = serde_json::from_value(serde_json::json!({
            "folder": "specific_folder"
        }))
        .unwrap();
        let params = q.into("org2");
        assert_eq!(params.org_id, "org2");
        assert_eq!(params.folder_id.as_deref(), Some("specific_folder"));
        assert!(params.title_pat.is_none());
    }

    #[test]
    fn test_list_dashboards_query_no_params_defaults_to_default_folder() {
        let q: ListDashboardsQuery = serde_json::from_value(serde_json::json!({})).unwrap();
        let params = q.into("org3");
        assert_eq!(params.org_id, "org3");
        assert_eq!(
            params.folder_id.as_deref(),
            Some(config::meta::folder::DEFAULT_FOLDER)
        );
        assert!(params.title_pat.is_none());
    }

    #[test]
    fn test_list_dashboards_query_pagination_applied_when_title_and_page_size_set() {
        let q: ListDashboardsQuery = serde_json::from_value(serde_json::json!({
            "title": "some_title",
            "pageSize": 10
        }))
        .unwrap();
        let params = q.into("org4");
        assert!(params.page_size_and_idx.is_some());
        assert_eq!(params.page_size_and_idx, Some((10, 0)));
    }

    #[test]
    fn test_list_dashboards_query_pagination_ignored_when_title_empty() {
        let q: ListDashboardsQuery = serde_json::from_value(serde_json::json!({
            "title": "",
            "pageSize": 10
        }))
        .unwrap();
        let params = q.into("org5");
        assert!(params.page_size_and_idx.is_none());
    }

    #[test]
    fn test_list_dashboards_query_pagination_ignored_without_page_size() {
        let q: ListDashboardsQuery = serde_json::from_value(serde_json::json!({
            "title": "some_title"
        }))
        .unwrap();
        let params = q.into("org6");
        assert!(params.page_size_and_idx.is_none());
    }

    #[test]
    fn test_move_dashboard_request_body_deserialize() {
        let json = serde_json::json!({"from": "folder_a", "to": "folder_b"});
        let body: MoveDashboardRequestBody = serde_json::from_value(json).unwrap();
        assert_eq!(body.from, "folder_a");
        assert_eq!(body.to, "folder_b");
    }
}

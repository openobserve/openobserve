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

use serde::Serialize;
use utoipa::ToSchema;

use crate::traces::service_graph::v4::history::Dependency;

#[derive(Clone, Copy, Serialize, ToSchema)]
pub struct Onset {
    pub at: i64,
    pub precision_secs: i64,
}

#[derive(PartialEq, Eq, PartialOrd, Ord, Serialize, ToSchema)]
pub struct HiddenSection {
    pub section: &'static str,
    pub stream_type: String,
    pub stream: String,
}

#[derive(Clone, Default, Serialize, ToSchema)]
pub struct ImpactScope {
    pub services: Vec<String>,
    pub envs: Vec<String>,
    pub regions: Vec<String>,
}

#[derive(Clone, Serialize, ToSchema)]
#[schema(as = IncidentBriefImpact)]
pub struct Impact {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub baseline: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trend: Option<Trend>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub series: Option<Vec<(i64, f64)>>,
    pub source: Option<ImpactSource>,
    pub availability: Availability,
    pub scope: ImpactScope,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub traffic: Option<Traffic>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dependency: Option<Dependency>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit: Option<ImpactUnit>,
}

#[derive(Clone, Serialize, ToSchema)]
pub struct Traffic {
    pub source: ImpactSource,
    pub series: Vec<(i64, f64)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub baseline: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ratio: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failed_per_min: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failed_total: Option<f64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ImpactUnit {
    Percent,
    Count,
}

#[derive(Clone, Serialize, ToSchema)]
pub struct EvidenceAgainstImpact {
    pub source: ImpactSource,
    pub value: f64,
    pub baseline: f64,
}

#[derive(Clone, Serialize, ToSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ImpactSource {
    Slo { id: String, name: String },
    Alert,
    TracesRed { service: String, stream: String },
}

#[derive(Clone, Copy, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Availability {
    Measured,
    NoData,
    Error,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Trend {
    Rising,
    Steady,
    Falling,
}

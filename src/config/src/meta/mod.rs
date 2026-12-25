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

pub mod agent_format;
pub mod agent_signals;
pub mod ai;
pub mod ai_factory;
pub mod alerts;
pub mod anomaly_detection;
pub mod audit;
pub mod autoobserve;
pub mod autoresolve;
pub mod cluster;
pub mod correlation;
pub mod dashboards;
pub mod db_monitoring;
pub mod db_normalizer;
pub mod destinations;
pub mod downtimes;
pub mod enrichment_table;
pub mod eval_job_health;
pub mod feature;
pub mod fleet;
pub mod folder;
pub mod function;
pub mod gen_ai;
pub mod histogram_origin;
pub mod inverted_index;
pub mod logger;
pub mod meta_store;
pub mod model_pricing;
pub mod oncall;
pub mod organization;
pub mod otlp;
pub mod peer_address;
pub mod pipeline;
pub mod plan;
pub mod promql;
pub mod public_dashboards;
pub mod queue_store;
pub mod ratelimit;
pub mod resources;
pub mod search;
pub mod secret_refs;
pub mod self_reporting;
pub mod service_graph;
pub mod service_identity;
pub mod service_streams;
pub mod servicenow;
pub mod session;
pub mod short_url;
pub mod slack;
pub mod slo;
pub mod sql;
pub mod sso;
pub mod status_pages;
pub mod stream;
pub mod synthetics;
pub mod synthetics_composition;
pub mod synthetics_variables;
pub mod system_settings;
pub mod telemetry_advisor;
pub mod telemetry_advisor_rules;
pub mod timed_annotations;
pub mod traces;
pub mod triggers;
pub mod user;

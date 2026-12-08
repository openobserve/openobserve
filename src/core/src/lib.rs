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

//! Core application services extracted from the production frontend crate.

#![recursion_limit = "256"]

#[cfg(feature = "enterprise")]
pub mod ai_chat;
#[cfg(feature = "enterprise")]
pub mod ai_factory;
pub mod alerts;
#[cfg(feature = "enterprise")]
pub mod anomaly_detection;
pub mod auth;
pub mod authz;
#[cfg(feature = "enterprise")]
pub mod autoobserve;
#[cfg(feature = "enterprise")]
pub mod autoresolve;
#[cfg(any(feature = "enterprise", test))]
pub mod background_access;
pub mod bootstrap;
pub mod cache;
pub mod contract_usage;
pub mod dashboards;
pub mod datadog;
pub mod db_monitoring;
#[cfg(feature = "enterprise")]
pub mod downtimes;
use ::common;
use ::db;
pub mod error_suggest;
use ::db::folders;
#[cfg(feature = "enterprise")]
pub mod fleet;
pub mod functions;
pub mod functions_cache;
pub mod http;
#[cfg(feature = "enterprise")]
pub mod incidents;
pub mod ingestion;
pub mod ingestion_tokens;
pub mod kv;
#[cfg(feature = "enterprise")]
pub mod llm_evaluations;
pub mod logs;
pub mod mcp_oauth;
pub mod metrics;
#[cfg(feature = "enterprise")]
pub mod ofga;
pub mod onboarding;
pub mod org_cleanup;
#[cfg(feature = "cloud")]
pub mod org_usage;
pub mod organization;
pub mod overview;
pub mod pipeline;
pub mod profiles;
pub mod prompts;
#[cfg(feature = "enterprise")]
pub mod providers;
pub mod public_dashboards;
#[cfg(feature = "enterprise")]
pub mod ratelimit;
pub mod resources;
pub mod rum_pa;
pub mod sample_data;
#[cfg(feature = "enterprise")]
pub mod security;
use search_service as search;
#[cfg(feature = "cpu-profiling")]
pub mod self_profiles;
pub mod self_reporting;
pub mod service;
pub mod service_identity;
pub mod session;
pub mod short_url;
pub mod sign_in_methods;
pub mod slo;
pub mod sso_mail;
#[cfg(test)]
mod ssrf_test_support;
pub mod status_pages;
pub mod stream;
pub mod stream_utils;
pub mod synthetics;
pub mod system_settings;
pub mod telemetry_advisor;
pub mod traces;
#[cfg(feature = "cloud")]
pub mod trial_quota;
pub mod users;
#[cfg(feature = "enterprise")]
pub mod workflows;

#[cfg(feature = "cloud")]
pub mod org_domain_ownership;
#[cfg(feature = "cloud")]
pub mod org_domain_requests;
/// One authorized AI operation, or `()` in builds without the quota module, so
/// the RCA signature keeps one shape instead of being cfg-gated at every caller.
#[cfg(feature = "cloud")]
pub type AiUsagePermit = trial_quota::AiUsagePermit;
#[cfg(not(feature = "cloud"))]
pub type AiUsagePermit = ();

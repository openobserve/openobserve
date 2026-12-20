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

use std::sync::LazyLock as Lazy;

use prometheus::{IntCounter, IntCounterVec, Opts};

use super::{NAMESPACE, create_const_labels};

pub static MCP_OAUTH_REDEEM_REFUSED_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "mcp_oauth_redeem_refused_total",
            "MCP OAuth authorization codes refused at redeem.",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["reason"],
    )
    .expect("Metric created")
});

pub static MCP_OAUTH_REFRESH_REUSE_TOTAL: Lazy<IntCounter> = Lazy::new(|| {
    IntCounter::with_opts(
        Opts::new(
            "mcp_oauth_refresh_reuse_total",
            "MCP OAuth refresh tokens presented again after rotation, outside the retry window.",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});

pub static MCP_OAUTH_STORE_UNAVAILABLE_TOTAL: Lazy<IntCounter> = Lazy::new(|| {
    IntCounter::with_opts(
        Opts::new(
            "mcp_oauth_store_unavailable_total",
            "MCP OAuth requests answered 503 because the meta store failed.",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});

pub static MCP_OAUTH_CLEANUP_DELETED_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "mcp_oauth_cleanup_deleted_total",
            "MCP OAuth keys deleted by the cleanup job.",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["kind"],
    )
    .expect("Metric created")
});

pub static MCP_OAUTH_TOKEN_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "mcp_oauth_token_total",
            "MCP OAuth token pairs issued, by grant type.",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["grant"],
    )
    .expect("Metric created")
});

pub static MCP_OAUTH_THROTTLED_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "mcp_oauth_throttled_total",
            "MCP OAuth requests refused by a per-node throttle, by endpoint.",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["endpoint"],
    )
    .expect("Metric created")
});

pub(super) fn register(registry: &prometheus::Registry) {
    registry
        .register(Box::new(MCP_OAUTH_REDEEM_REFUSED_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(MCP_OAUTH_REFRESH_REUSE_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(MCP_OAUTH_STORE_UNAVAILABLE_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(MCP_OAUTH_CLEANUP_DELETED_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(MCP_OAUTH_TOKEN_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(MCP_OAUTH_THROTTLED_TOTAL.clone()))
        .expect("Metric registered");
}

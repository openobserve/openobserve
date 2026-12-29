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

//! Service Versions signals processor metrics, labeled by a fixed processor step.

use std::sync::LazyLock as Lazy;

use prometheus::{HistogramOpts, HistogramVec, IntCounterVec, Opts};

use super::{NAMESPACE, create_const_labels};

/// The `step` label values, in the order of the processor's `SignalStep` enum.
pub const SERVICE_SIGNALS_STEPS: [&str; 8] = [
    "rollup_traces",
    "rollup_rum",
    "detect_read",
    "detect_meta",
    "detect_map",
    "verdict_read",
    "verdict_eval",
    "write",
];

pub static SERVICE_SIGNALS_STEP_SECONDS: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "service_signals_step_seconds",
            "Time of one service signals step in one window or evaluation, without its nested steps.",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels())
        .buckets(vec![
            0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0, 60.0, 120.0,
        ]),
        &["step"],
    )
    .expect("Metric created")
});

pub static SERVICE_SIGNALS_SEARCHES: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "service_signals_searches_total",
            "SQL and PromQL searches that a service signals step sent; a settled cache hit is not a search.",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["step"],
    )
    .expect("Metric created")
});

pub static SERVICE_SIGNALS_SCAN_RECORDS: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "service_signals_scan_records_total",
            "Records the SQL searches of a service signals step scanned.",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["step"],
    )
    .expect("Metric created")
});

/// The `reason` label values of the window failure counter.
pub const SERVICE_SIGNALS_FAILURE_REASONS: [&str; 2] = ["source_read", "other"];

pub static SERVICE_SIGNALS_WINDOW_FAILURES: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "service_signals_window_failures_total",
            "Failed service signals window attempts; reason source_read is a rollup read that failed before the window wrote anything.",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["reason"],
    )
    .expect("Metric created")
});

pub(super) fn register(registry: &prometheus::Registry) {
    registry
        .register(Box::new(SERVICE_SIGNALS_STEP_SECONDS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SERVICE_SIGNALS_SEARCHES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SERVICE_SIGNALS_SCAN_RECORDS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SERVICE_SIGNALS_WINDOW_FAILURES.clone()))
        .expect("Metric registered");
    for reason in SERVICE_SIGNALS_FAILURE_REASONS {
        SERVICE_SIGNALS_WINDOW_FAILURES.with_label_values(&[reason]);
    }
    // Every step exports 0 from start, so a node that never ran a window shows 0, not no data.
    for step in SERVICE_SIGNALS_STEPS {
        SERVICE_SIGNALS_SEARCHES.with_label_values(&[step]);
        SERVICE_SIGNALS_SCAN_RECORDS.with_label_values(&[step]);
    }
}

#[cfg(test)]
mod tests {
    use prometheus::{Encoder, Registry, TextEncoder};

    use super::*;

    #[test]
    fn every_service_signals_metric_exports_each_step_under_the_zo_namespace() {
        let registry = Registry::new();
        register(&registry);
        SERVICE_SIGNALS_STEP_SECONDS
            .with_label_values(&["write"])
            .observe(0.1);
        let mut buffer = vec![];
        TextEncoder::new()
            .encode(&registry.gather(), &mut buffer)
            .unwrap();
        let text = String::from_utf8(buffer).unwrap();
        for step in SERVICE_SIGNALS_STEPS {
            for name in [
                "zo_service_signals_searches_total",
                "zo_service_signals_scan_records_total",
            ] {
                assert!(
                    text.lines()
                        .any(|line| line.starts_with(name)
                            && line.contains(&format!("step=\"{step}\""))),
                    "{name} {step}"
                );
            }
        }
        for reason in SERVICE_SIGNALS_FAILURE_REASONS {
            assert!(
                text.lines().any(|line| line
                    .starts_with("zo_service_signals_window_failures_total")
                    && line.contains(&format!("reason=\"{reason}\""))),
                "{reason}"
            );
        }
        assert!(text.contains("zo_service_signals_step_seconds_count{"));
        assert!(text.contains("cluster=\""));
    }
}

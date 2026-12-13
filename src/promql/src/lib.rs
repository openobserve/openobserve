// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

//! PromQL parsing and evaluation.
//!
//! Storage access and query cancellation enter through [`TableProvider`].
//! Cluster routing, caching, WAL access, and request orchestration live in the
//! separate `promql-service` crate.

mod aggregations;
pub mod ast;
mod binary;
pub mod common;
pub mod engine;
pub mod exec;
mod functions;
mod parser;
mod scalar_param;
mod series_loader;
mod series_stream;
mod streaming_eval;
pub mod utils;

use std::{
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use async_trait::async_trait;
use config::meta::{promql::MetricsBlockScan, search::ScanStats};
use datafusion::{arrow::datatypes::Schema, error::Result, prelude::SessionContext};
use hashbrown::HashSet;
pub use parser::parse;
use promql_parser::label::Matchers;
pub use series_loader::label_cache_used_bytes;
pub use series_stream::blocks::load_metrics_block_index;
use tokio::sync::oneshot;

pub const DEFAULT_LOOKBACK: Duration = Duration::from_secs(300); // 5m
pub const MINIMAL_INTERVAL: Duration = Duration::from_secs(1); // 1s
pub const MAX_DATA_POINTS: i64 = 256; // Width of panel: window.innerWidth / 4
pub const DEFAULT_MAX_POINTS_PER_SERIES: usize = 30000; // Maximum number of points per series
const DEFAULT_STEP: Duration = Duration::from_secs(15); // default step in seconds
const DEFAULT_SUBQUERY_STEP: Duration = Duration::from_secs(60); // Prometheus' default evaluation interval
const MIN_TIMESERIES_POINTS_FOR_TIME_ROUNDING: i64 = 10; // Adjust this value as needed

#[async_trait]
pub trait TableProvider: Sync + Send + 'static {
    /// Creates the contexts that scan `stream_name` over `time_range` for one selector.
    ///
    /// Each returned [`ScanContext`] names the [`ScanSource`] it must be read from, decided
    /// here from the stream's schema and files; the evaluator reads exactly that source and
    /// never retries a context another way.
    ///
    /// - `matchers` are the selector's label matchers; `filters` are its equality matchers, which
    ///   the provider may rewrite into partition values.
    /// - `label_selector` limits the label columns the evaluation reads; empty means all.
    /// - `streaming` says the caller consumes [`ScanSource::HashSorted`] and [`ScanSource::Blocks`]
    ///   series by series. Only then may a provider return [`ScanSource::Blocks`], whose files are
    ///   read by range instead of cached and index-selected up front; a materializing caller passes
    ///   `false` and reads the table.
    #[allow(clippy::too_many_arguments)]
    async fn create_context(
        &self,
        org_id: &str,
        stream_name: &str,
        time_range: (i64, i64),
        matchers: Matchers,
        label_selector: HashSet<String>,
        filters: &mut [(String, Vec<String>)],
        streaming: bool,
    ) -> Result<Vec<ScanContext>>;

    /// Registers this evaluation with the host's query cancellation service.
    ///
    /// The evaluator deliberately knows nothing about the host service. OSS
    /// and standalone providers use the default implementation, while the
    /// OpenObserve provider supplies a receiver backed by its query manager.
    async fn register_cancellation(
        &self,
        _trace_id: &str,
    ) -> Result<Option<oneshot::Receiver<()>>> {
        Ok(None)
    }
}

/// One context a selector scans, with the source the evaluator reads it from.
pub struct ScanContext {
    pub ctx: SessionContext,
    pub schema: Arc<Schema>,
    pub scan_stats: ScanStats,
    /// `false` once an exact index selection has applied the matchers.
    pub keep_filters: bool,
    pub source: ScanSource,
    /// Errors from nodes that were skipped, so the data read may be incomplete.
    pub warnings: Vec<String>,
    pub label_redaction: LabelRedaction,
}

impl ScanContext {
    /// A context read through its plain table.
    pub fn table(
        ctx: SessionContext,
        schema: Arc<Schema>,
        scan_stats: ScanStats,
        keep_filters: bool,
    ) -> Self {
        Self {
            ctx,
            schema,
            scan_stats,
            keep_filters,
            source: ScanSource::Table,
            warnings: vec![],
            label_redaction: LabelRedaction::Unprotected,
        }
    }

    pub fn with_warnings(mut self, warnings: Vec<String>) -> Self {
        self.warnings = warnings;
        self
    }

    pub fn with_label_redaction(mut self, label_redaction: LabelRedaction) -> Self {
        self.label_redaction = label_redaction;
        self
    }
}

/// The redaction state a context's labels were read under; the series label cache keys on it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum LabelRedaction {
    #[default]
    Unprotected,
    /// Redacted under this digest of the stream's search-time patterns.
    Protected(String),
    /// Redacted on another node under a state this one cannot name, so never cached.
    Unknown,
}

/// How a context's rows are read, fixed when the context is created.
#[derive(Debug, Clone)]
pub enum ScanSource {
    /// The plain table, loaded whole by the materializing path.
    Table,
    /// The table with its `(__hash__, _timestamp)` order declared, streamed series by series.
    HashSorted,
    /// The MIDX blocks of these files, streamed series by series.
    Blocks(Arc<MetricsBlockScan>),
}

impl ScanSource {
    pub fn streams(&self) -> bool {
        !matches!(self, Self::Table)
    }
}

/// Converts `t` to the number of microseconds elapsed since the beginning of
/// the Unix epoch.
pub fn micros_since_epoch(t: SystemTime) -> i64 {
    micros(
        t.duration_since(UNIX_EPOCH)
            .expect("BUG: {t} is earlier than Unix epoch"),
    )
}

pub fn micros(t: Duration) -> i64 {
    t.as_micros()
        .try_into()
        .expect("BUG: time value is too large to fit in i64")
}

pub fn round_step(mut step: i64) -> i64 {
    // align step to seconds
    let second = micros(Duration::from_secs(1));
    if step >= second {
        step -= step % second;
    }
    if step == 0 {
        micros(DEFAULT_STEP)
    } else if step > (60 * second) {
        step - (step % (60 * second))
    } else if step > (10 * second) {
        step - (step % (5 * second))
    } else {
        step
    }
}

pub fn align_start_end(mut start: i64, mut end: i64, step: i64) -> (i64, i64) {
    // Round start to the nearest smaller value divisible by step.
    start -= start % step;
    // Round end to the nearest bigger value divisible by step.
    let adjust = end % step;
    if adjust > 0 {
        end += step - adjust
    }
    (start, end)
}

pub fn adjust_start_end(start: i64, end: i64, step: i64) -> (i64, i64) {
    let points = (end - start) / step + 1;
    if points < MIN_TIMESERIES_POINTS_FOR_TIME_ROUNDING {
        // Too small number of points for rounding.
        return (start, end);
    }

    // Round start and end to values divisible by step in order
    // to enable response caching.
    let (start, mut end) = align_start_end(start, end, step);

    // Make sure that the new number of points is the same as the initial number of points.
    let mut new_points = (end - start) / step + 1;
    while new_points > points {
        end -= step;
        new_points -= 1;
    }

    (start, end)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn secs_micros(s: u64) -> i64 {
        micros(Duration::from_secs(s))
    }

    #[test]
    fn test_round_step_zero_returns_default_step() {
        assert_eq!(round_step(0), micros(DEFAULT_STEP));
    }

    #[test]
    fn test_round_step_sub_second_returns_default_step() {
        let step = secs_micros(5);
        assert_eq!(round_step(step), step);
    }

    #[test]
    fn test_round_step_between_10_and_60s_rounds_to_5s_multiple() {
        let step = secs_micros(23);
        let expected = secs_micros(20);
        assert_eq!(round_step(step), expected);
    }

    #[test]
    fn test_round_step_above_60s_rounds_to_minute_multiple() {
        let step = secs_micros(90);
        let expected = secs_micros(60);
        assert_eq!(round_step(step), expected);
    }

    #[test]
    fn test_round_step_exact_minute_unchanged() {
        let step = secs_micros(120);
        assert_eq!(round_step(step), step);
    }

    #[test]
    fn test_align_start_end_already_aligned() {
        let (s, e) = align_start_end(100, 200, 10);
        assert_eq!(s, 100);
        assert_eq!(e, 200);
    }

    #[test]
    fn test_align_start_end_rounds_start_down() {
        let (s, _) = align_start_end(105, 200, 10);
        assert_eq!(s, 100);
    }

    #[test]
    fn test_align_start_end_rounds_end_up() {
        let (_, e) = align_start_end(100, 205, 10);
        assert_eq!(e, 210);
    }

    #[test]
    fn test_align_start_end_both_misaligned() {
        let (s, e) = align_start_end(13, 27, 10);
        assert_eq!(s, 10);
        assert_eq!(e, 30);
    }

    #[test]
    fn test_adjust_start_end_too_few_points_no_change() {
        let (s, e) = adjust_start_end(0, 80, 10);
        assert_eq!((s, e), (0, 80));
    }

    #[test]
    fn test_adjust_start_end_preserves_point_count_and_aligns() {
        let step = 10i64;
        let start = 105i64;
        let end = 205i64;
        let original_points = (end - start) / step + 1;
        let (new_start, new_end) = adjust_start_end(start, end, step);
        let new_points = (new_end - new_start) / step + 1;
        assert_eq!(new_points, original_points);
        assert_eq!(new_start % step, 0);
    }
}

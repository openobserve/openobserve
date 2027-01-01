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

use std::{collections::VecDeque, sync::Arc, time::Duration};

use config::{
    meta::promql::{
        is_stale_marker,
        value::{
            CounterSeries, EvalContext, ExtrapolationKind, Label, Labels, LabelsExt, RangeValue,
            Sample, Value,
        },
    },
    utils::sort::sort_float,
};
use datafusion::error::{DataFusionError, Result};
use hashbrown::HashMap;
use rayon::prelude::*;
use strum::{EnumString, IntoStaticStr};

use crate::micros;

mod absent;
mod absent_over_time;
mod avg_over_time;
mod changes;
mod clamp;
mod count_over_time;
mod deriv;
mod extrapolated;
mod first_over_time;
mod histogram;
mod holt_winters;
mod idelta;
mod irate;
mod label_join;
mod label_replace;
mod last_over_time;
mod mad_over_time;
mod math_operations;
mod max_over_time;
mod min_over_time;
mod predict_linear;
mod present_over_time;
mod quantile_over_time;
mod resets;
mod scalar;
mod sort;
mod stddev_over_time;
mod stdvar_over_time;
mod sum_over_time;
mod time_operations;
mod ts_of_over_time;
mod vector;

pub(crate) use absent::{absent, absent_labels};
pub(crate) use absent_over_time::absent_over_time;
pub(crate) use clamp::clamp;
pub(crate) use histogram::{
    histogram_fraction, histogram_quantile, histogram_quantiles, native_histogram_guidance,
};
pub(crate) use holt_winters::holt_winters;
pub(crate) use label_join::label_join;
pub(crate) use label_replace::label_replace;
pub(crate) use math_operations::*;
pub(crate) use predict_linear::predict_linear;
pub(crate) use quantile_over_time::quantile_over_time;
pub(crate) use scalar::{min_max_of, scalar};
pub(crate) use sort::sort;
pub(crate) use time_operations::*;
pub(crate) use ts_of_over_time::{sample_time_offset, stored_sample_times};
pub(crate) use vector::vector;

/// Range functions that act like an offset, so they keep the metric name.
const KEEP_METRIC_NAME_FUNCS: [&str; 2] = ["last_over_time", "first_over_time"];

const MIN_OVERLAPPING_WINDOWS: usize = 8;
const MIN_EXTREMUM_SAMPLES: usize = 32;

/// Reference: https://prometheus.io/docs/prometheus/latest/querying/functions/
#[derive(Debug, Clone, Copy, PartialEq, EnumString, IntoStaticStr)]
#[strum(serialize_all = "snake_case")]
pub(crate) enum Func {
    Abs,
    Absent,
    AbsentOverTime,
    Acos,
    Acosh,
    Asin,
    Asinh,
    Atan,
    Atanh,
    AvgOverTime,
    Ceil,
    Changes,
    Clamp,
    ClampMax,
    ClampMin,
    Cos,
    Cosh,
    CountOverTime,
    DayOfMonth,
    DayOfWeek,
    DayOfYear,
    DaysInMonth,
    Deg,
    Delta,
    Deriv,
    Exp,
    FirstOverTime,
    Floor,
    HistogramAvg,
    HistogramCount,
    HistogramFraction,
    HistogramQuantile,
    HistogramQuantiles,
    HistogramStddev,
    HistogramStdvar,
    HistogramSum,
    #[strum(serialize = "holt_winters", serialize = "double_exponential_smoothing")]
    HoltWinters,
    Hour,
    Idelta,
    Increase,
    Irate,
    LabelJoin,
    LabelReplace,
    LastOverTime,
    Ln,
    Log10,
    Log2,
    MadOverTime,
    MaxOf,
    MaxOverTime,
    MinOf,
    MinOverTime,
    Minute,
    Month,
    Pi,
    PredictLinear,
    PresentOverTime,
    QuantileOverTime,
    Rad,
    Rate,
    Resets,
    Round,
    Scalar,
    Sgn,
    Sin,
    Sinh,
    Sort,
    SortByLabel,
    SortByLabelDesc,
    SortDesc,
    Sqrt,
    StddevOverTime,
    StdvarOverTime,
    SumOverTime,
    Tan,
    Tanh,
    Time,
    Timestamp,
    TsOfFirstOverTime,
    TsOfLastOverTime,
    TsOfMaxOverTime,
    TsOfMinOverTime,
    Vector,
    Year,
}

pub(crate) enum SingleArgFunc {
    Value(fn(Value) -> Result<Value>),
    Date(fn(Value) -> Result<Value>),
    Context(fn(Value, &EvalContext) -> Result<Value>),
}

impl SingleArgFunc {
    pub(crate) fn eval(self, input: Value, eval_ctx: &EvalContext) -> Result<Value> {
        match self {
            Self::Value(eval) | Self::Date(eval) => eval(input),
            Self::Context(eval) => eval(input, eval_ctx),
        }
    }
}

impl Func {
    pub(crate) fn single_arg_func(self) -> Option<SingleArgFunc> {
        Some(match self {
            Self::Abs => SingleArgFunc::Value(abs),
            Self::Ceil => SingleArgFunc::Value(ceil),
            Self::Exp => SingleArgFunc::Value(exp),
            Self::Floor => SingleArgFunc::Value(floor),
            Self::Ln => SingleArgFunc::Value(ln),
            Self::Log10 => SingleArgFunc::Value(log10),
            Self::Log2 => SingleArgFunc::Value(log2),
            Self::Sgn => SingleArgFunc::Value(sgn),
            Self::Sqrt => SingleArgFunc::Value(sqrt),
            Self::Sin => SingleArgFunc::Value(sin),
            Self::Cos => SingleArgFunc::Value(cos),
            Self::Tan => SingleArgFunc::Value(tan),
            Self::Asin => SingleArgFunc::Value(asin),
            Self::Acos => SingleArgFunc::Value(acos),
            Self::Atan => SingleArgFunc::Value(atan),
            Self::Sinh => SingleArgFunc::Value(sinh),
            Self::Cosh => SingleArgFunc::Value(cosh),
            Self::Tanh => SingleArgFunc::Value(tanh),
            Self::Asinh => SingleArgFunc::Value(asinh),
            Self::Acosh => SingleArgFunc::Value(acosh),
            Self::Atanh => SingleArgFunc::Value(atanh),
            Self::Deg => SingleArgFunc::Value(deg),
            Self::Rad => SingleArgFunc::Value(rad),
            Self::Timestamp => SingleArgFunc::Value(timestamp),
            Self::Scalar => SingleArgFunc::Context(scalar),
            Self::Vector => SingleArgFunc::Context(vector),
            Self::DayOfMonth => SingleArgFunc::Date(day_of_month),
            Self::DayOfWeek => SingleArgFunc::Date(day_of_week),
            Self::DayOfYear => SingleArgFunc::Date(day_of_year),
            Self::DaysInMonth => SingleArgFunc::Date(days_in_month),
            Self::Hour => SingleArgFunc::Date(hour),
            Self::Minute => SingleArgFunc::Date(minute),
            Self::Month => SingleArgFunc::Date(month),
            Self::Year => SingleArgFunc::Date(year),
            _ => return None,
        })
    }

    /// The single-argument range function this name evaluates through [`eval_range`], if any.
    pub(crate) fn range_func(self) -> Option<Box<dyn RangeFunc>> {
        Some(match self {
            Func::AvgOverTime => Box::new(avg_over_time::AvgOverTimeFunc),
            Func::Changes => Box::new(changes::ChangesFunc),
            Func::CountOverTime => Box::new(count_over_time::CountOverTimeFunc),
            Func::Delta => Box::new(ExtrapolationKind::Delta),
            Func::Deriv => Box::new(deriv::DerivFunc),
            Func::FirstOverTime => Box::new(first_over_time::FirstOverTimeFunc),
            Func::Idelta => Box::new(idelta::IdeltaFunc),
            Func::Increase => Box::new(ExtrapolationKind::Increase),
            Func::Irate => Box::new(irate::IrateFunc),
            Func::LastOverTime => Box::new(last_over_time::LastOverTimeFunc),
            Func::MadOverTime => Box::new(mad_over_time::MadOverTimeFunc),
            Func::MaxOverTime => Box::new(max_over_time::MaxOverTimeFunc),
            Func::MinOverTime => Box::new(min_over_time::MinOverTimeFunc),
            Func::PresentOverTime => Box::new(present_over_time::PresentOverTimeFunc),
            Func::Rate => Box::new(ExtrapolationKind::Rate),
            Func::Resets => Box::new(resets::ResetsFunc),
            Func::StddevOverTime => Box::new(stddev_over_time::StddevOverTimeFunc),
            Func::StdvarOverTime => Box::new(stdvar_over_time::StdvarOverTimeFunc),
            Func::SumOverTime => Box::new(sum_over_time::SumOverTimeFunc),
            Func::TsOfFirstOverTime => Box::new(ts_of_over_time::TsOfOverTimeFunc::First),
            Func::TsOfLastOverTime => Box::new(ts_of_over_time::TsOfOverTimeFunc::Last),
            Func::TsOfMaxOverTime => Box::new(ts_of_over_time::TsOfOverTimeFunc::Max),
            Func::TsOfMinOverTime => Box::new(ts_of_over_time::TsOfOverTimeFunc::Min),
            _ => return None,
        })
    }
}

impl<T: RangeFunc + ?Sized> RangeFunc for Box<T> {
    fn name(&self) -> &'static str {
        (**self).name()
    }

    fn exec(&self, samples: &[Sample], eval_ts: i64, range: &Duration) -> Option<f64> {
        (**self).exec(samples, eval_ts, range)
    }

    fn extremum(&self) -> Option<Extremum> {
        (**self).extremum()
    }

    fn counter_extrapolation(&self) -> Option<ExtrapolationKind> {
        (**self).counter_extrapolation()
    }

    fn reads_stale_markers(&self) -> bool {
        (**self).reads_stale_markers()
    }

    fn returns_sample_time(&self) -> bool {
        (**self).returns_sample_time()
    }
}

impl<T: RangeFunc + ?Sized> RangeFunc for std::sync::Arc<T> {
    fn name(&self) -> &'static str {
        (**self).name()
    }

    fn exec(&self, samples: &[Sample], eval_ts: i64, range: &Duration) -> Option<f64> {
        (**self).exec(samples, eval_ts, range)
    }

    fn extremum(&self) -> Option<Extremum> {
        (**self).extremum()
    }

    fn counter_extrapolation(&self) -> Option<ExtrapolationKind> {
        (**self).counter_extrapolation()
    }

    fn reads_stale_markers(&self) -> bool {
        (**self).reads_stale_markers()
    }

    fn returns_sample_time(&self) -> bool {
        (**self).returns_sample_time()
    }
}

/// Trait for PromQL range vector functions.
///
/// This trait defines the interface for range functions that operate on time series data
/// within a specified time window. Range functions (e.g., `rate()`, `increase()`,
/// `avg_over_time()`) compute values based on samples within a sliding time window `(eval_ts -
/// range, eval_ts]`.
///
/// Range functions are typically used with range vector selectors like `http_requests_total[5m]`,
/// where `5m` specifies the lookback range from the evaluation timestamp.
///
/// # Evaluation Model
///
/// For each evaluation timestamp:
/// 1. A time window is determined: `(eval_ts - range, eval_ts]`
/// 2. Samples within this window are extracted from the time series
/// 3. The `exec()` method processes these samples to compute a single value
/// 4. The result becomes a sample at the evaluation timestamp
///
/// # Examples
///
/// ```ignore
/// struct RateFunc;
///
/// impl RangeFunc for RateFunc {
///     fn name(&self) -> &'static str {
///         "rate"
///     }
///
///     fn exec(&self, samples: &[Sample], eval_ts: i64, range: &Duration) -> Option<f64> {
///         if samples.len() < 2 {
///             return None;
///         }
///         let first = samples.first().unwrap();
///         let last = samples.last().unwrap();
///         let time_delta = (last.timestamp - first.timestamp) as f64 / 1_000_000.0;
///         Some((last.value - first.value) / time_delta)
///     }
/// }
/// ```
pub trait RangeFunc: Send + Sync {
    /// Returns the name of the range function (e.g., "rate", "avg_over_time", "increase").
    fn name(&self) -> &'static str;

    /// Executes the range function on samples within a time window.
    ///
    /// This method processes samples from a single time series that fall within the window
    /// `(eval_ts - range, eval_ts]` and computes a single aggregated value.
    ///
    /// # Parameters
    ///
    /// * `samples` - Samples within the time window, sorted by timestamp in ascending order. May be
    ///   empty if no samples exist in the window.
    /// * `eval_ts` - The evaluation timestamp (in microseconds) for which to compute the result.
    ///   This is the right endpoint of the time window.
    /// * `range` - The duration of the lookback window. The window spans from `eval_ts - range`,
    ///   exclusive, to `eval_ts`, inclusive.
    ///
    /// # Returns
    ///
    /// * `Some(f64)` - The computed value for this time window
    /// * `None` - If the function cannot produce a value (e.g., insufficient samples, invalid data,
    ///   or the result should be omitted)
    fn exec(&self, samples: &[Sample], eval_ts: i64, range: &Duration) -> Option<f64>;

    fn extremum(&self) -> Option<Extremum> {
        None
    }

    /// Counter functions return their extrapolation kind so evaluators can
    /// replace the per-window reset scan with a per-series prefix.
    fn counter_extrapolation(&self) -> Option<ExtrapolationKind> {
        None
    }

    /// Only a bare selector's lookback reads stale markers; every range function ignores them.
    fn reads_stale_markers(&self) -> bool {
        false
    }

    /// Whether the value is a sample's time, which the engine has shifted by the selector's offset.
    fn returns_sample_time(&self) -> bool {
        false
    }
}

pub enum Extremum {
    Min,
    Max,
}

struct RollingExtremum {
    kind: Extremum,
    candidates: VecDeque<usize>,
}

impl RollingExtremum {
    fn update(&mut self, samples: &[Sample], start: usize, end: usize) -> f64 {
        while self.candidates.front().is_some_and(|&i| i < start) {
            self.candidates.pop_front();
        }
        // The newest unexpired index is always at the back, including after scalar windows.
        let next = self.candidates.back().map_or(start, |&i| i + 1);
        for i in next..end {
            let value = samples[i].value;
            while let Some(&last) = self.candidates.back() {
                let previous = samples[last].value;
                // The minimum keeps the first numeric tie. max_by keeps the last.
                let replace = match self.kind {
                    Extremum::Min => value < previous || previous.is_nan(),
                    Extremum::Max => !sort_float(&previous, &value).is_gt(),
                };
                if !replace {
                    break;
                }
                self.candidates.pop_back();
            }
            self.candidates.push_back(i);
        }
        // A nonempty window leaves at least one candidate, with its extremum at the front.
        samples[self.candidates[0]].value
    }
}

/// One series' values of a range function, `(slot, value)` per evaluation timestamp that has
/// one, in slot order: the window advances monotonically over the sorted samples, and a counter
/// function extrapolates from a per-series reset prefix.
pub(crate) struct SeriesRange<'a, F: ?Sized> {
    samples: &'a [Sample],
    func: &'a F,
    range: Duration,
    range_micros: i64,
    timestamps: std::iter::Enumerate<std::slice::Iter<'a, i64>>,
    start_index: usize,
    end_index: usize,
    counter: Option<CounterSeries<'a>>,
    extremum: Option<RollingExtremum>,
    /// The window end an `@` modifier pins every step to.
    pinned: Option<i64>,
}

impl<'a, F: RangeFunc + ?Sized> SeriesRange<'a, F> {
    pub(crate) fn new(
        samples: &'a [Sample],
        func: &'a F,
        range: Duration,
        eval_ctx: &EvalContext,
        timestamps: &'a [i64],
    ) -> Self {
        let range_micros = micros(range);
        // A few overlapping evaluations rarely recover the cost of maintaining candidates.
        let extremum = if timestamps.len() >= MIN_OVERLAPPING_WINDOWS
            && eval_ctx.step > 0
            && range_micros / eval_ctx.step >= MIN_OVERLAPPING_WINDOWS as i64
        {
            func.extremum().map(|kind| RollingExtremum {
                kind,
                candidates: VecDeque::new(),
            })
        } else {
            None
        };
        Self {
            extremum,
            samples,
            func,
            range,
            range_micros,
            timestamps: timestamps.iter().enumerate(),
            start_index: 0,
            end_index: 0,
            counter: CounterSeries::try_new(
                samples,
                func.counter_extrapolation(),
                eval_ctx,
                range_micros,
            ),
            pinned: None,
        }
    }

    pub(crate) fn pinned_at(mut self, at: Option<i64>) -> Self {
        self.pinned = at;
        self
    }
}

impl<F: RangeFunc + ?Sized> Iterator for SeriesRange<'_, F> {
    type Item = (usize, f64);

    fn next(&mut self) -> Option<Self::Item> {
        for (slot, &eval_ts) in self.timestamps.by_ref() {
            let window_end = self.pinned.unwrap_or(eval_ts);
            let window_samples = advance_sample_window(
                self.samples,
                window_end - self.range_micros,
                window_end,
                &mut self.start_index,
                &mut self.end_index,
            );
            if window_samples.is_empty() {
                continue;
            }
            if let Some(extremum) = &mut self.extremum
                && window_samples.len() >= MIN_EXTREMUM_SAMPLES
            {
                let value = extremum.update(self.samples, self.start_index, self.end_index);
                return Some((slot, value));
            }
            let value = match &self.counter {
                Some(counter) => {
                    counter.extrapolate(self.start_index, self.end_index, window_end, self.range)
                }
                None => self.func.exec(window_samples, eval_ts, &self.range),
            };
            if let Some(value) = value {
                return Some((slot, value));
            }
        }
        None
    }
}

/// Whether a range function's output keeps the input's metric name.
pub(crate) fn keeps_metric_name(func_name: &str) -> bool {
    KEEP_METRIC_NAME_FUNCS.contains(&func_name)
}

/// The fused evaluators' view of the same table: a name that resolves to a range function.
pub(crate) fn fusable_range_func(name: &str) -> Option<Box<dyn RangeFunc>> {
    name.parse::<Func>().ok()?.range_func()
}

/// The range function a bare instant selector streams as; it keeps the metric name.
pub(crate) fn instant_lookback_func() -> std::sync::Arc<dyn RangeFunc> {
    std::sync::Arc::new(last_over_time::InstantLookbackFunc)
}

/// Removes the stale markers `func` ignores, before its windows or its `CounterSeries` see them.
pub(crate) fn drop_stale_markers<F: RangeFunc + ?Sized>(samples: &mut Vec<Sample>, func: &F) {
    if !func.reads_stale_markers() {
        samples.retain(|sample| !is_stale_marker(sample.value));
    }
}

pub(crate) fn eval_range<F>(data: Value, func: F, eval_ctx: &EvalContext) -> Result<Value>
where
    F: RangeFunc,
{
    eval_range_at(data, func, eval_ctx, None)
}

/// `eval_range` over the one window ending at `pinned`, still evaluated at every step.
pub(crate) fn eval_range_at<F>(
    data: Value,
    func: F,
    eval_ctx: &EvalContext,
    pinned: Option<i64>,
) -> Result<Value>
where
    F: RangeFunc,
{
    let start = std::time::Instant::now();
    let trace_id = &eval_ctx.trace_id;
    let func_name = func.name();
    log::info!("[trace_id: {trace_id}] [PromQL Timing] eval_range({func_name}) started");

    let data = match data {
        Value::Matrix(v) => {
            log::info!(
                "[trace_id: {trace_id}] [PromQL Timing] eval_range({func_name}) processing {} series",
                v.len()
            );
            v
        }
        Value::None => return Ok(Value::None),
        v => {
            return Err(DataFusionError::Plan(format!(
                "{func_name}: matrix argument expected but got {}",
                v.get_type()
            )));
        }
    };

    // Always use range query path - compute all timestamps at once
    let timestamps = eval_ctx.timestamps();
    log::info!(
        "[trace_id: {trace_id}] [PromQL Timing] eval_range({func_name}) processing {} time points",
        timestamps.len()
    );

    let results: Vec<RangeValue> = data
        .into_par_iter()
        .flat_map(|mut metric| {
            let mut labels = std::mem::take(&mut metric.labels);
            if !keeps_metric_name(func.name()) {
                labels = labels.without_metric_name();
            }
            let time_window = metric.time_window.as_ref().unwrap();
            let range = time_window.range;
            drop_stale_markers(&mut metric.samples, &func);
            let ticks = match pinned {
                Some(_) => timestamps.as_slice(),
                None => active_timestamps(&timestamps, &metric.samples, range),
            };
            if ticks.is_empty() {
                return None;
            }
            let mut result_samples = Vec::with_capacity(ticks.len());
            result_samples.extend(
                SeriesRange::new(&metric.samples, &func, range, eval_ctx, ticks)
                    .pinned_at(pinned)
                    .map(|(slot, value)| Sample::new(ticks[slot], value)),
            );

            if !result_samples.is_empty() {
                Some(RangeValue {
                    labels,
                    samples: result_samples,
                    exemplars: None,
                    time_window: metric.time_window,
                })
            } else {
                None
            }
        })
        .collect();

    log::info!(
        "[trace_id: {trace_id}] [PromQL Timing] eval_range({func_name}) completed in {:?}, produced {} series",
        start.elapsed(),
        results.len()
    );
    Ok(Value::Matrix(results))
}

/// Selects `(window_start, window_end]`, so a sample landing exactly on the left boundary belongs
/// to the previous window only.
pub(crate) fn advance_sample_window<'a>(
    samples: &'a [Sample],
    window_start: i64,
    window_end: i64,
    start_index: &mut usize,
    end_index: &mut usize,
) -> &'a [Sample] {
    while *start_index < samples.len() && samples[*start_index].timestamp <= window_start {
        *start_index += 1;
    }
    if *end_index < *start_index {
        *end_index = *start_index;
    }
    while *end_index < samples.len() && samples[*end_index].timestamp <= window_end {
        *end_index += 1;
    }
    &samples[*start_index..*end_index]
}

/// Upserts a label keeping labels sorted by name; an empty value deletes it, as Prometheus does.
pub(crate) fn set_label(labels: &mut Labels, name: &str, value: &str) {
    labels.retain(|label| label.name != name);
    if !value.is_empty() {
        labels.push(Arc::new(Label::new(name, value)));
    }
    labels.sort();
}

/// Merges series with identical labels; overlapping timestamps are an error, as in Prometheus.
pub(crate) fn merge_same_labelset(matrix: Vec<RangeValue>) -> Result<Vec<RangeValue>> {
    if matrix.len() < 2 {
        return Ok(matrix);
    }
    let mut merged: Vec<RangeValue> = Vec::with_capacity(matrix.len());
    let mut by_signature: HashMap<u64, Vec<usize>> = HashMap::with_capacity(matrix.len());
    let mut touched = Vec::new();
    for series in matrix {
        let slots = by_signature.entry(series.labels.signature()).or_default();
        let Some(&slot) = slots.iter().find(|&&i| merged[i].labels == series.labels) else {
            slots.push(merged.len());
            merged.push(series);
            continue;
        };
        let target = &mut merged[slot];
        target.samples.extend(series.samples);
        if let Some(exemplars) = series.exemplars {
            target.exemplars.get_or_insert_default().extend(exemplars);
        }
        touched.push(slot);
    }
    touched.sort_unstable();
    touched.dedup();
    for slot in touched {
        let samples = &mut merged[slot].samples;
        samples.sort_by_key(|sample| sample.timestamp);
        if samples.windows(2).any(|w| w[0].timestamp == w[1].timestamp) {
            return Err(DataFusionError::Execution(
                "vector cannot contain metrics with the same labelset".into(),
            ));
        }
    }
    Ok(merged)
}

// For unpinned (t - range, t] windows only ticks in [first, last + range) can have values.
fn active_timestamps<'a>(mut ticks: &'a [i64], samples: &[Sample], range: Duration) -> &'a [i64] {
    let (Some(first), Some(last)) = (samples.first(), samples.last()) else {
        return &[];
    };
    if ticks.first().is_some_and(|&t| t < first.timestamp) {
        ticks = &ticks[ticks.partition_point(|&t| t < first.timestamp)..];
    }
    if let Some(end) = last.timestamp.checked_add(micros(range))
        && ticks.last().is_some_and(|&t| t >= end)
    {
        ticks = &ticks[..ticks.partition_point(|&t| t < end)];
    }
    ticks
}

fn map_samples(data: Value, operation: &str, map: impl Fn(&Sample) -> f64 + Sync) -> Result<Value> {
    match data {
        Value::Matrix(mut matrix) => {
            matrix.par_iter_mut().for_each(|series| {
                series.labels = std::mem::take(&mut series.labels).without_metric_name();
                for sample in &mut series.samples {
                    sample.value = map(sample);
                }
            });
            Ok(Value::Matrix(matrix))
        }
        Value::None => Ok(Value::None),
        _ => Err(DataFusionError::Plan(format!(
            "Invalid input for {operation}, expected matrix but got: {:?}",
            data.get_type()
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn range_value(labels: &[(&str, &str)], timestamps: &[i64]) -> RangeValue {
        RangeValue {
            labels: labels
                .iter()
                .map(|(name, value)| Arc::new(Label::new(*name, *value)))
                .collect(),
            samples: timestamps.iter().map(|ts| Sample::new(*ts, 1.0)).collect(),
            exemplars: None,
            time_window: None,
        }
    }

    #[test]
    fn test_merge_same_labelset_merges_disjoint_timestamps() {
        let merged = merge_same_labelset(vec![
            range_value(&[("job", "x")], &[3000]),
            range_value(&[("job", "y")], &[1000]),
            range_value(&[("job", "x")], &[1000, 2000]),
        ])
        .unwrap();
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].labels.get_value("job"), "x");
        let timestamps: Vec<_> = merged[0].samples.iter().map(|s| s.timestamp).collect();
        assert_eq!(timestamps, vec![1000, 2000, 3000]);
        assert_eq!(merged[1].labels.get_value("job"), "y");
    }

    #[test]
    fn test_merge_same_labelset_rejects_overlapping_timestamps() {
        let result = merge_same_labelset(vec![
            range_value(&[("job", "x")], &[1000, 2000]),
            range_value(&[("job", "x")], &[2000]),
        ]);
        assert!(result.is_err());
    }

    #[test]
    fn test_merge_same_labelset_compares_labels_not_only_signature() {
        let merged = merge_same_labelset(vec![
            range_value(&[("a", "bc")], &[1000]),
            range_value(&[("ab", "c")], &[1000]),
        ])
        .unwrap();
        assert_eq!(merged.len(), 2);
    }

    #[test]
    fn rolling_extrema_match_scalar_bits_across_gaps_and_ties() {
        let ctx = EvalContext::new(0, 540, 3, String::new());
        let ticks = ctx.timestamps();
        let range = Duration::from_micros(96);
        for values in [
            [0.0, -0.0, f64::NAN],
            [f64::NAN, f64::from_bits(0x7ff8_0000_0000_0001), f64::NAN],
            [f64::INFINITY, f64::NEG_INFINITY, 3.0],
        ] {
            let samples: Vec<_> = (0..150)
                .chain(300..450)
                .map(|i| Sample::new(i, values[i as usize % values.len()]))
                .collect();
            for name in ["min_over_time", "max_over_time"] {
                let func = fusable_range_func(name).unwrap();
                for pinned in [None, Some(119)] {
                    let actual: Vec<_> = SeriesRange::new(&samples, &func, range, &ctx, &ticks)
                        .pinned_at(pinned)
                        .map(|(i, v)| (i, v.to_bits()))
                        .collect();
                    let expected: Vec<_> = ticks
                        .iter()
                        .enumerate()
                        .filter_map(|(i, &tick)| {
                            let end = pinned.unwrap_or(tick);
                            let lo =
                                samples.partition_point(|s| s.timestamp <= end - micros(range));
                            let hi = samples.partition_point(|s| s.timestamp <= end);
                            func.exec(&samples[lo..hi], tick, &range)
                                .map(|v| (i, v.to_bits()))
                        })
                        .collect();
                    assert_eq!(actual, expected, "{name}, pinned {pinned:?}");
                }
            }
        }
    }

    #[test]
    fn test_series_range_matches_independent_window_selection() {
        let samples = [
            Sample::new(0, 5.0),
            Sample::new(1_000_000, 8.0),
            Sample::new(2_000_000, 2.0),
            Sample::new(5_000_000, 9.0),
        ];
        let ctx = EvalContext::new(3_000_000, 8_000_000, 1_000_000, "test".into());
        let timestamps = ctx.timestamps();
        let range = Duration::from_secs(2);
        for name in [
            "rate",
            "increase",
            "delta",
            "last_over_time",
            "avg_over_time",
            "first_over_time",
            "mad_over_time",
            "ts_of_min_over_time",
            "ts_of_max_over_time",
            "ts_of_last_over_time",
            "ts_of_first_over_time",
        ] {
            let func = fusable_range_func(name).unwrap();
            let actual: Vec<_> =
                SeriesRange::new(&samples, &func, range, &ctx, &timestamps).collect();
            let expected: Vec<_> = timestamps
                .iter()
                .enumerate()
                .filter_map(|(slot, &ts)| {
                    let window: Vec<_> = samples
                        .iter()
                        .copied()
                        .filter(|sample| {
                            sample.timestamp > ts - micros(range) && sample.timestamp <= ts
                        })
                        .collect();
                    if window.is_empty() {
                        return None;
                    }
                    func.exec(&window, ts, &range).map(|value| (slot, value))
                })
                .collect();
            assert_eq!(actual.len(), expected.len(), "{name}");
            for ((slot, value), (expected_slot, expected_value)) in actual.into_iter().zip(expected)
            {
                assert_eq!(slot, expected_slot, "{name}");
                assert!(
                    (value - expected_value).abs() < 1e-12,
                    "{name}: {value} != {expected_value}"
                );
            }
        }
    }

    #[test]
    fn test_func_enum_unknown_returns_err() {
        assert!("unknown_function".parse::<Func>().is_err());
        assert!("".parse::<Func>().is_err());
    }

    #[test]
    fn sparse_matrix_keeps_output_timestamps_and_only_reserves_active_ticks() {
        use config::meta::promql::{STALE_NAN_BITS, value::TimeWindow};

        for base in [-20_i64, 0, i64::MAX - 12] {
            let end = base.saturating_add(100);
            let ctx = EvalContext::new(base, end, 1, String::new());
            let mut input = range_value(&[], &[base, base + 8, base + 12]);
            input.samples[0].value = f64::from_bits(STALE_NAN_BITS);
            input.time_window = Some(TimeWindow::new(Duration::from_micros(5)));
            for pinned in [None, Some(base + 8)] {
                let Value::Matrix(out) = eval_range_at(
                    Value::Matrix(vec![input.clone()]),
                    last_over_time::LastOverTimeFunc,
                    &ctx,
                    pinned,
                )
                .unwrap() else {
                    panic!("expected matrix");
                };
                let samples = &out[0].samples;
                let expected = if pinned.is_some() {
                    base..=end
                } else {
                    base + 8..=base.saturating_add(16)
                };
                assert!(samples.iter().map(|s| s.timestamp).eq(expected));
                assert_eq!(samples.capacity(), samples.len());
            }
        }
    }

    #[test]
    fn test_only_first_and_last_over_time_keep_the_metric_name() {
        for (name, keeps) in [
            ("last_over_time", true),
            ("first_over_time", true),
            ("rate", false),
            ("avg_over_time", false),
            ("mad_over_time", false),
            ("ts_of_last_over_time", false),
        ] {
            let mut series = range_value(
                &[("__name__", "m"), ("job", "x")],
                &[60_000_000, 90_000_000],
            );
            let eval_ctx = EvalContext::new(100_000_000, 100_000_000, 0, "test".into());
            series.time_window = Some(config::meta::promql::value::TimeWindow::new(
                Duration::from_secs(60),
            ));
            let Value::Matrix(out) = eval_range(
                Value::Matrix(vec![series]),
                fusable_range_func(name).unwrap(),
                &eval_ctx,
            )
            .unwrap() else {
                panic!("expected a matrix");
            };
            assert_eq!(keeps_metric_name(name), keeps, "{name}");
            assert_eq!(out[0].labels.len() == 2, keeps, "{name}");
        }
    }

    #[test]
    fn test_advance_sample_window_matches_partition_points() {
        let samples = vec![
            Sample::new(0, 0.0),
            Sample::new(5, 1.0),
            Sample::new(5, 2.0),
            Sample::new(10, 3.0),
            Sample::new(20, 4.0),
        ];
        // Monotonic windows cover both boundaries, overlap, a gap with no
        // samples, and recovery after the gap.
        let windows = [(-5, 0), (0, 5), (4, 10), (11, 15), (15, 20)];
        let mut start_index = 0;
        let mut end_index = 0;

        for (window_start, window_end) in windows {
            let expected_start = samples.partition_point(|s| s.timestamp <= window_start);
            let expected_end = samples.partition_point(|s| s.timestamp <= window_end);
            let expected = &samples[expected_start..expected_end];
            let actual = advance_sample_window(
                &samples,
                window_start,
                window_end,
                &mut start_index,
                &mut end_index,
            );

            assert_eq!(
                actual
                    .iter()
                    .map(|sample| (sample.timestamp, sample.value))
                    .collect::<Vec<_>>(),
                expected
                    .iter()
                    .map(|sample| (sample.timestamp, sample.value))
                    .collect::<Vec<_>>()
            );
        }
    }

    #[test]
    fn test_advance_sample_window_handles_empty_samples() {
        let mut start_index = 0;
        let mut end_index = 0;
        assert!(advance_sample_window(&[], 0, 10, &mut start_index, &mut end_index).is_empty());
    }

    #[test]
    fn test_advance_sample_window_matches_reference_across_generated_windows() {
        for sample_step in [1_i64, 3, 11] {
            let mut samples = Vec::new();
            for i in 0..30 {
                let timestamp = i * sample_step;
                samples.push(Sample::new(timestamp, i as f64));
                if i % 5 == 0 {
                    samples.push(Sample::new(timestamp, -(i as f64)));
                }
            }

            for range in [0_i64, 1, 7, 23] {
                for eval_step in [1_i64, 4, 13] {
                    let mut start_index = 0;
                    let mut end_index = 0;
                    for window_end in (0_i64..100).step_by(eval_step as usize) {
                        let window_start = window_end - range;
                        let expected_start =
                            samples.partition_point(|sample| sample.timestamp <= window_start);
                        let expected_end =
                            samples.partition_point(|sample| sample.timestamp <= window_end);
                        let actual = advance_sample_window(
                            &samples,
                            window_start,
                            window_end,
                            &mut start_index,
                            &mut end_index,
                        );

                        assert_eq!(
                            actual
                                .iter()
                                .map(|sample| (sample.timestamp, sample.value))
                                .collect::<Vec<_>>(),
                            samples[expected_start..expected_end]
                                .iter()
                                .map(|sample| (sample.timestamp, sample.value))
                                .collect::<Vec<_>>()
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn test_advance_sample_window_excludes_left_boundary_sample() {
        let samples = vec![Sample::new(10, 1.0), Sample::new(20, 2.0)];
        let mut start_index = 0;
        let mut end_index = 0;

        let window = advance_sample_window(&samples, 10, 20, &mut start_index, &mut end_index);

        assert_eq!(
            window
                .iter()
                .map(|sample| sample.timestamp)
                .collect::<Vec<_>>(),
            vec![20]
        );
    }

    #[test]
    fn test_advance_sample_window_count_is_alignment_independent() {
        // Prometheus 3 returns 5 samples for a 5m range over 1m-spaced samples at any alignment.
        let spacing = micros(Duration::from_secs(60));
        let samples: Vec<Sample> = (0..20)
            .map(|i| Sample::new(i * spacing, i as f64))
            .collect();
        let range = micros(Duration::from_secs(300));

        for offset in [0, spacing / 6, spacing / 2] {
            let mut start_index = 0;
            let mut end_index = 0;
            for i in 10..20 {
                let window_end = i * spacing + offset;
                let window = advance_sample_window(
                    &samples,
                    window_end - range,
                    window_end,
                    &mut start_index,
                    &mut end_index,
                );

                assert_eq!(window.len(), 5, "offset {offset}, window_end {window_end}");
            }
        }
    }

    #[test]
    fn test_fusable_range_func_whitelist() {
        assert!(fusable_range_func("rate").is_some());
        assert!(fusable_range_func("increase").is_some());
        assert!(fusable_range_func("last_over_time").is_some());
        // Parameterized or special-semantics functions stay on the generic path.
        assert!(fusable_range_func("quantile_over_time").is_none());
        assert!(fusable_range_func("predict_linear").is_none());
        assert!(fusable_range_func("holt_winters").is_none());
        assert!(fusable_range_func("double_exponential_smoothing").is_none());
        assert!(fusable_range_func("absent_over_time").is_none());
        assert!(fusable_range_func("histogram_quantile").is_none());
    }
}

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

use std::{
    cmp::Ordering,
    mem::{size_of, size_of_val},
    sync::Arc,
};

use arrow::{
    array::{
        Array, ArrayRef, AsArray, BooleanArray, Float32Array, Float64Array, Float64Builder,
        ListArray, OffsetBufferBuilder, RecordBatch, UInt64Array,
    },
    datatypes::{DataType, Field, FieldRef, Float32Type, Float64Type, Schema, UInt64Type},
};
use datafusion::{
    common::{Result, ScalarValue, exec_err, internal_err, plan_err},
    functions_aggregate::approx_percentile_cont::ApproxPercentileCont as DfApproxPercentileCont,
    logical_expr::{
        Accumulator, AggregateUDFImpl, ColumnarValue, DistinctHandling, Documentation, EmitTo,
        GroupsAccumulator, Signature,
        function::{AccumulatorArgs, StateFieldsArgs},
    },
    physical_plan::PhysicalExpr,
};

const DEFAULT_MAX_SIZE: usize = 100;
const MAX_PREALLOC_CENTROIDS: usize = 65_536;

/// Drop-in `approx_percentile_cont` UDAF adding a flat `GroupsAccumulator` over DataFusion's
/// T-Digest format.
#[derive(Debug, PartialEq, Eq, Hash)]
pub struct ApproxPercentileCont {
    inner: DfApproxPercentileCont,
}

impl ApproxPercentileCont {
    pub fn new() -> Self {
        Self {
            inner: DfApproxPercentileCont::new(),
        }
    }
}

impl Default for ApproxPercentileCont {
    fn default() -> Self {
        Self::new()
    }
}

impl AggregateUDFImpl for ApproxPercentileCont {
    fn name(&self) -> &str {
        self.inner.name()
    }

    fn signature(&self) -> &Signature {
        self.inner.signature()
    }

    fn return_type(&self, arg_types: &[DataType]) -> Result<DataType> {
        self.inner.return_type(arg_types)
    }

    fn state_fields(&self, args: StateFieldsArgs) -> Result<Vec<FieldRef>> {
        self.inner.state_fields(args)
    }

    fn accumulator(&self, acc_args: AccumulatorArgs) -> Result<Box<dyn Accumulator>> {
        self.inner.accumulator(acc_args)
    }

    fn groups_accumulator_supported(&self, args: AccumulatorArgs) -> bool {
        parse_groups_config(&args).is_ok()
    }

    fn create_groups_accumulator(
        &self,
        args: AccumulatorArgs,
    ) -> Result<Box<dyn GroupsAccumulator>> {
        let cfg = parse_groups_config(&args)?;
        Ok(Box::new(ApproxPercentileGroupsAccumulator::new(cfg)))
    }

    fn supports_within_group_clause(&self) -> bool {
        self.inner.supports_within_group_clause()
    }

    fn documentation(&self) -> Option<&Documentation> {
        self.inner.documentation()
    }

    fn distinct_handling(&self) -> DistinctHandling {
        self.inner.distinct_handling()
    }
}

struct GroupsConfig {
    percentile: f64,
    effective_percentile: f64,
    max_size: usize,
    return_type: DataType,
}

struct ApproxPercentileGroupsAccumulator {
    digests: Vec<TDigest>,
    percentile: f64,
    effective_percentile: f64,
    max_size: usize,
    return_type: DataType,
    centroid_bytes: usize,
    scratch_rows: Vec<(usize, f64)>,
    scratch_vals: Vec<f64>,
    scratch_merge_idx: Vec<(usize, usize)>,
}

impl ApproxPercentileGroupsAccumulator {
    fn new(cfg: GroupsConfig) -> Self {
        Self {
            digests: Vec::new(),
            percentile: cfg.percentile,
            effective_percentile: cfg.effective_percentile,
            max_size: cfg.max_size,
            return_type: cfg.return_type,
            centroid_bytes: 0,
            scratch_rows: Vec::new(),
            scratch_vals: Vec::new(),
            scratch_merge_idx: Vec::new(),
        }
    }

    fn ensure_groups(&mut self, total_num_groups: usize) {
        if self.digests.len() < total_num_groups {
            self.digests
                .resize_with(total_num_groups, || TDigest::new(self.max_size));
        }
    }

    fn replace_digest(&mut self, group_idx: usize, new_digest: TDigest) {
        let old_bytes = self.digests[group_idx].centroid_heap_bytes();
        let new_bytes = new_digest.centroid_heap_bytes();
        self.centroid_bytes = self.centroid_bytes - old_bytes + new_bytes;
        self.digests[group_idx] = new_digest;
    }

    fn take_emitted(&mut self, emit_to: EmitTo) -> Vec<TDigest> {
        let emitted = emit_to.take_needed(&mut self.digests);
        match emit_to {
            EmitTo::All => self.centroid_bytes = 0,
            EmitTo::First(_) => {
                let removed: usize = emitted.iter().map(TDigest::centroid_heap_bytes).sum();
                self.centroid_bytes = self.centroid_bytes.saturating_sub(removed);
            }
        }
        emitted
    }
}

impl GroupsAccumulator for ApproxPercentileGroupsAccumulator {
    fn update_batch(
        &mut self,
        values: &[ArrayRef],
        group_indices: &[usize],
        opt_filter: Option<&BooleanArray>,
        total_num_groups: usize,
    ) -> Result<()> {
        self.ensure_groups(total_num_groups);
        self.scratch_rows.clear();
        collect_group_values(
            &values[0],
            group_indices,
            opt_filter,
            &mut self.scratch_rows,
        )?;
        if self.scratch_rows.is_empty() {
            return Ok(());
        }

        // Sorting by `(group_idx, value)` groups runs and produces sorted slices for TDigest in one
        // pass.
        self.scratch_rows
            .sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.total_cmp(&b.1)));

        let mut i = 0;
        let len = self.scratch_rows.len();
        while i < len {
            let group_idx = self.scratch_rows[i].0;
            self.scratch_vals.clear();
            while i < len && self.scratch_rows[i].0 == group_idx {
                self.scratch_vals.push(self.scratch_rows[i].1);
                i += 1;
            }
            let merged = self.digests[group_idx].merge_sorted_f64(&self.scratch_vals);
            self.replace_digest(group_idx, merged);
        }
        Ok(())
    }

    fn evaluate(&mut self, emit_to: EmitTo) -> Result<ArrayRef> {
        let emitted = self.take_emitted(emit_to);
        let q = self.effective_percentile;
        match self.return_type {
            DataType::Float64 => {
                let arr: Float64Array = emitted
                    .iter()
                    .map(|d| (d.count > 0.0).then(|| d.estimate_quantile(q)))
                    .collect();
                Ok(Arc::new(arr))
            }
            DataType::Float32 => {
                let arr: Float32Array = emitted
                    .iter()
                    .map(|d| (d.count > 0.0).then(|| d.estimate_quantile(q) as f32))
                    .collect();
                Ok(Arc::new(arr))
            }
            ref other => {
                internal_err!("ApproxPercentileGroupsAccumulator: unsupported return type {other}")
            }
        }
    }

    fn state(&mut self, emit_to: EmitTo) -> Result<Vec<ArrayRef>> {
        let emitted = self.take_emitted(emit_to);
        Ok(build_state_arrays(&emitted, self.percentile))
    }

    fn merge_batch(
        &mut self,
        values: &[ArrayRef],
        group_indices: &[usize],
        total_num_groups: usize,
    ) -> Result<()> {
        if values.len() < 6 {
            return exec_err!(
                "approx_percentile_cont merge_batch expected at least 6 state columns, got {}",
                values.len()
            );
        }
        self.ensure_groups(total_num_groups);
        let state_cols = DigestStateColumns::from_arrays(values);

        self.scratch_merge_idx.clear();
        for (row_idx, &group_idx) in group_indices.iter().enumerate() {
            if state_cols.counts.value(row_idx) > 0.0 {
                self.scratch_merge_idx.push((group_idx, row_idx));
            }
        }
        if self.scratch_merge_idx.is_empty() {
            return Ok(());
        }
        self.scratch_merge_idx.sort_by_key(|&(g, _)| g);

        let mut incoming = Vec::new();
        let mut i = 0;
        let len = self.scratch_merge_idx.len();
        while i < len {
            let group_idx = self.scratch_merge_idx[i].0;
            incoming.clear();
            while i < len && self.scratch_merge_idx[i].0 == group_idx {
                let row = self.scratch_merge_idx[i].1;
                incoming.push(state_cols.digest_at(row)?);
                i += 1;
            }
            let merged = if self.digests[group_idx].count == 0.0 && incoming.len() == 1 {
                incoming.pop().unwrap()
            } else {
                let current = &self.digests[group_idx];
                TDigest::merge_digests(incoming.iter().chain(std::iter::once(current)))
            };
            self.replace_digest(group_idx, merged);
        }
        Ok(())
    }

    fn convert_to_state(
        &self,
        values: &[ArrayRef],
        opt_filter: Option<&BooleanArray>,
    ) -> Result<Vec<ArrayRef>> {
        build_single_row_state(&values[0], opt_filter, self.max_size, self.percentile)
    }

    fn size(&self) -> usize {
        size_of_val(self)
            + self.digests.capacity() * size_of::<TDigest>()
            + self.centroid_bytes
            + self.scratch_rows.capacity() * size_of::<(usize, f64)>()
            + self.scratch_vals.capacity() * size_of::<f64>()
            + self.scratch_merge_idx.capacity() * size_of::<(usize, usize)>()
    }

    fn shrink_to_fit(&mut self) {
        self.scratch_rows.clear();
        self.scratch_rows.shrink_to_fit();
        self.scratch_vals.clear();
        self.scratch_vals.shrink_to_fit();
        self.scratch_merge_idx.clear();
        self.scratch_merge_idx.shrink_to_fit();
    }
}

struct DigestStateColumns<'a> {
    max_sizes: &'a UInt64Array,
    sums: &'a Float64Array,
    counts: &'a Float64Array,
    maxs: &'a Float64Array,
    mins: &'a Float64Array,
    centroids_vals: &'a [f64],
    centroids_offsets: &'a [i32],
}

impl<'a> DigestStateColumns<'a> {
    fn from_arrays(values: &'a [ArrayRef]) -> Self {
        let centroids_list = values[5].as_list::<i32>();
        Self {
            max_sizes: values[0].as_primitive::<UInt64Type>(),
            sums: values[1].as_primitive::<Float64Type>(),
            counts: values[2].as_primitive::<Float64Type>(),
            maxs: values[3].as_primitive::<Float64Type>(),
            mins: values[4].as_primitive::<Float64Type>(),
            centroids_vals: centroids_list
                .values()
                .as_primitive::<Float64Type>()
                .values(),
            centroids_offsets: centroids_list.value_offsets(),
        }
    }

    fn digest_at(&self, row: usize) -> Result<TDigest> {
        let start = self.centroids_offsets[row] as usize;
        let end = self.centroids_offsets[row + 1] as usize;
        let slice = &self.centroids_vals[start..end];
        if !slice.len().is_multiple_of(2) {
            return exec_err!("invalid TDigest centroids state length {}", slice.len());
        }
        let max_size = self.max_sizes.value(row) as usize;
        let sum = self.sums.value(row);
        let count = self.counts.value(row);
        let max = self.maxs.value(row);
        let min = self.mins.value(row);
        if min.is_finite() && max.is_finite() && max.total_cmp(&min).is_lt() {
            return exec_err!("invalid TDigest state: max ({max}) is less than min ({min})");
        }
        if !count.is_finite() || count < 0.0 {
            return exec_err!(
                "invalid TDigest state: count must be finite and non-negative, got {count}"
            );
        }
        let mut centroids: Vec<Centroid> = Vec::with_capacity(slice.len() / 2);
        let mut total_weight = 0.0;
        for pair in slice.as_chunks::<2>().0 {
            let (mean, weight) = (pair[0], pair[1]);
            if !(weight.is_finite() && weight > 0.0) {
                return exec_err!(
                    "invalid TDigest state: centroid weight must be finite and positive, got {weight}"
                );
            }
            let centroid = Centroid::new(mean, weight);
            if let Some(prev) = centroids.last()
                && prev.cmp_mean(&centroid).is_gt()
            {
                return exec_err!(
                    "invalid TDigest state: centroids must be sorted by mean, but {} precedes {}",
                    prev.mean,
                    mean
                );
            }
            total_weight += weight;
            centroids.push(centroid);
        }
        if !centroids.is_empty() && !(total_weight.is_finite() && total_weight > 0.0) {
            return exec_err!(
                "invalid TDigest state: total weight must be finite and positive, got {total_weight}"
            );
        }
        if !centroids.is_empty() && max_size == 0 {
            return exec_err!("invalid TDigest state: max_size must be positive");
        }
        Ok(TDigest {
            centroids,
            max_size,
            sum,
            count,
            max,
            min,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct Centroid {
    mean: f64,
    weight: f64,
}

impl Centroid {
    fn new(mean: f64, weight: f64) -> Self {
        Self { mean, weight }
    }

    fn add(&mut self, sum: f64, weight: f64) -> f64 {
        let new_sum = sum + self.weight * self.mean;
        let new_weight = self.weight + weight;
        if new_weight > 0.0 {
            self.weight = new_weight;
            self.mean = new_sum / new_weight;
        }
        new_sum
    }

    fn cmp_mean(&self, other: &Self) -> Ordering {
        self.mean.total_cmp(&other.mean)
    }
}

#[derive(Debug, Clone, PartialEq)]
struct TDigest {
    centroids: Vec<Centroid>,
    max_size: usize,
    sum: f64,
    count: f64,
    max: f64,
    min: f64,
}

impl TDigest {
    fn new(max_size: usize) -> Self {
        Self {
            centroids: Vec::new(),
            max_size,
            sum: 0.0,
            count: 0.0,
            max: f64::NAN,
            min: f64::NAN,
        }
    }

    fn centroid_heap_bytes(&self) -> usize {
        self.centroids.capacity() * size_of::<Centroid>()
    }

    fn k_to_q(k: u64, d: usize) -> f64 {
        let k_div_d = k as f64 / d as f64;
        if k_div_d >= 0.5 {
            let base = 1.0 - k_div_d;
            1.0 - 2.0 * base * base
        } else {
            2.0 * k_div_d * k_div_d
        }
    }

    fn clamp(v: f64, lo: f64, hi: f64) -> f64 {
        if lo.is_nan() || hi.is_nan() {
            return v;
        }
        let (min, max) = if lo > hi { (hi, lo) } else { (lo, hi) };
        v.clamp(min, max)
    }

    fn merge_sorted_f64(&self, sorted_values: &[f64]) -> Self {
        if sorted_values.is_empty() {
            return self.clone();
        }
        let mut result = Self::new(self.max_size);
        result.count = self.count + sorted_values.len() as f64;

        let maybe_min = sorted_values[0];
        let maybe_max = *sorted_values.last().unwrap();
        if self.count > 0.0 {
            result.min = self.min.min(maybe_min);
            result.max = self.max.max(maybe_max);
        } else {
            result.min = maybe_min;
            result.max = maybe_max;
        }

        let mut compressed = reserve_centroids(
            self.max_size,
            self.centroids.len().saturating_add(sorted_values.len()),
        );
        let mut k_limit: u64 = 1;
        let mut q_limit_times_count = Self::k_to_q(k_limit, self.max_size) * result.count;
        k_limit += 1;

        let mut ci = 0;
        let mut vi = 0;
        let mut curr = next_merged_centroid(&self.centroids, &mut ci, sorted_values, &mut vi);
        let mut weight_so_far = curr.weight;
        let mut sums_to_merge = 0.0;
        let mut weights_to_merge = 0.0;

        while ci < self.centroids.len() || vi < sorted_values.len() {
            let next = next_merged_centroid(&self.centroids, &mut ci, sorted_values, &mut vi);
            weight_so_far += next.weight;
            if weight_so_far <= q_limit_times_count {
                sums_to_merge += next.mean * next.weight;
                weights_to_merge += next.weight;
            } else {
                result.sum += curr.add(sums_to_merge, weights_to_merge);
                sums_to_merge = 0.0;
                weights_to_merge = 0.0;
                compressed.push(curr);
                q_limit_times_count = Self::k_to_q(k_limit, self.max_size) * result.count;
                k_limit += 1;
                curr = next;
            }
        }

        result.sum += curr.add(sums_to_merge, weights_to_merge);
        compressed.push(curr);
        compressed.shrink_to_fit();
        compressed.sort_by(Centroid::cmp_mean);
        result.centroids = compressed;
        result
    }

    fn merge_digests<'a>(digests: impl IntoIterator<Item = &'a TDigest>) -> Self {
        let digests: Vec<&TDigest> = digests.into_iter().collect();
        let n_centroids: usize = digests.iter().map(|d| d.centroids.len()).sum();
        if n_centroids == 0 {
            return Self::new(DEFAULT_MAX_SIZE);
        }

        let max_size = digests[0].max_size;
        let mut centroids = Vec::with_capacity(n_centroids);
        let mut starts = Vec::with_capacity(digests.len());
        let mut count = 0.0;
        let mut min = f64::INFINITY;
        let mut max = f64::NEG_INFINITY;

        for digest in &digests {
            starts.push(centroids.len());
            if digest.count > 0.0 {
                min = min.min(digest.min);
                max = max.max(digest.max);
                count += digest.count;
                centroids.extend_from_slice(&digest.centroids);
            }
        }
        if centroids.is_empty() {
            return Self::new(DEFAULT_MAX_SIZE);
        }

        merge_sorted_centroid_runs(&mut centroids, &starts);
        compress_merged_centroids(&mut centroids, max_size, count, min, max)
    }

    fn estimate_quantile(&self, q: f64) -> f64 {
        if self.centroids.is_empty() {
            return 0.0;
        }
        let rank = q * self.count;
        let (pos, t) = if q > 0.5 {
            if q >= 1.0 {
                return self.max;
            }
            find_quantile_from_right(&self.centroids, self.count, rank)
        } else {
            if q <= 0.0 {
                return self.min;
            }
            find_quantile_from_left(&self.centroids, rank)
        };

        let mut delta = 0.0;
        let mut min = self.min;
        let mut max = self.max;
        if self.centroids.len() > 1 {
            if pos == 0 {
                delta = self.centroids[1].mean - self.centroids[0].mean;
                max = self.centroids[1].mean;
            } else if pos == self.centroids.len() - 1 {
                delta = self.centroids[pos].mean - self.centroids[pos - 1].mean;
                min = self.centroids[pos - 1].mean;
            } else {
                delta = (self.centroids[pos + 1].mean - self.centroids[pos - 1].mean) / 2.0;
                min = self.centroids[pos - 1].mean;
                max = self.centroids[pos + 1].mean;
            }
        }

        let weight = self.centroids[pos].weight;
        let value = if weight > 0.0 {
            self.centroids[pos].mean + ((rank - t) / weight - 0.5) * delta
        } else {
            self.centroids[pos].mean
        };
        if !min.is_finite() && min.is_sign_positive() {
            min = f64::NEG_INFINITY;
        }
        if !max.is_finite() && max.is_sign_negative() {
            max = f64::INFINITY;
        }
        Self::clamp(value, min, max)
    }
}

fn reserve_centroids(max_size: usize, input_rows: usize) -> Vec<Centroid> {
    let cap = max_size
        .min(input_rows.saturating_mul(2))
        .min(MAX_PREALLOC_CENTROIDS);
    let mut compressed = Vec::new();
    let _ = compressed.try_reserve(cap);
    compressed
}

fn next_merged_centroid(
    centroids: &[Centroid],
    ci: &mut usize,
    sorted_values: &[f64],
    vi: &mut usize,
) -> Centroid {
    if *ci < centroids.len()
        && (*vi >= sorted_values.len() || centroids[*ci].mean < sorted_values[*vi])
    {
        let c = centroids[*ci];
        *ci += 1;
        c
    } else {
        let v = sorted_values[*vi];
        *vi += 1;
        Centroid::new(v, 1.0)
    }
}

fn merge_sorted_centroid_runs(centroids: &mut [Centroid], starts: &[usize]) {
    let mut merge_buffer = Vec::with_capacity(centroids.len());
    let mut block = 1usize;
    while block < starts.len() {
        for i in (0..starts.len()).step_by(block * 2) {
            if i + block < starts.len() {
                let first = starts[i];
                let middle = starts[i + block];
                let last = if i + 2 * block < starts.len() {
                    starts[i + 2 * block]
                } else {
                    centroids.len()
                };
                external_merge_centroids(centroids, first, middle, last, &mut merge_buffer);
            }
        }
        block *= 2;
    }
}

fn external_merge_centroids(
    centroids: &mut [Centroid],
    first: usize,
    middle: usize,
    last: usize,
    result: &mut Vec<Centroid>,
) {
    result.clear();
    let (mut i, mut j) = (first, middle);
    while i < middle && j < last {
        if centroids[i].cmp_mean(&centroids[j]) == Ordering::Greater {
            result.push(centroids[j]);
            j += 1;
        } else {
            result.push(centroids[i]);
            i += 1;
        }
    }
    result.extend_from_slice(&centroids[i..middle]);
    result.extend_from_slice(&centroids[j..last]);
    centroids[first..last].copy_from_slice(result);
}

fn compress_merged_centroids(
    centroids: &mut [Centroid],
    max_size: usize,
    count: f64,
    min: f64,
    max: f64,
) -> TDigest {
    let mut result = TDigest::new(max_size);
    let mut compressed = reserve_centroids(max_size, centroids.len());
    let mut k_limit: u64 = 1;
    let mut q_limit_times_count = TDigest::k_to_q(k_limit, max_size) * count;

    let mut iter = centroids.iter_mut();
    let mut curr = *iter.next().unwrap();
    let mut weight_so_far = curr.weight;
    let mut sums_to_merge = 0.0;
    let mut weights_to_merge = 0.0;

    for centroid in iter {
        weight_so_far += centroid.weight;
        if weight_so_far <= q_limit_times_count {
            sums_to_merge += centroid.mean * centroid.weight;
            weights_to_merge += centroid.weight;
        } else {
            result.sum += curr.add(sums_to_merge, weights_to_merge);
            sums_to_merge = 0.0;
            weights_to_merge = 0.0;
            compressed.push(curr);
            q_limit_times_count = TDigest::k_to_q(k_limit, max_size) * count;
            k_limit += 1;
            curr = *centroid;
        }
    }

    result.sum += curr.add(sums_to_merge, weights_to_merge);
    compressed.push(curr);
    compressed.shrink_to_fit();
    compressed.sort_by(Centroid::cmp_mean);
    result.count = count;
    result.min = min;
    result.max = max;
    result.centroids = compressed;
    result
}

fn find_quantile_from_right(centroids: &[Centroid], count: f64, rank: f64) -> (usize, f64) {
    let mut t = count;
    for (k, centroid) in centroids.iter().enumerate().rev() {
        t -= centroid.weight;
        if rank >= t {
            return (k, t);
        }
    }
    (0, t)
}

fn find_quantile_from_left(centroids: &[Centroid], rank: f64) -> (usize, f64) {
    let mut t = 0.0;
    for (k, centroid) in centroids.iter().enumerate() {
        if rank < t + centroid.weight {
            return (k, t);
        }
        t += centroid.weight;
    }
    (centroids.len() - 1, t)
}

fn parse_groups_config(args: &AccumulatorArgs) -> Result<GroupsConfig> {
    if args.is_distinct || args.exprs.len() < 2 || args.exprs.len() > 3 {
        return plan_err!("GroupsAccumulator unsupported for this approx_percentile_cont call");
    }
    let data_type = args.expr_fields[0].data_type();
    if !matches!(data_type, DataType::Float32 | DataType::Float64) {
        return plan_err!("GroupsAccumulator only supports Float32/Float64 inputs");
    }
    let percentile = parse_percentile(&args.exprs[1])?;
    let max_size = if args.exprs.len() == 3 {
        parse_max_size(&args.exprs[2])?
    } else {
        DEFAULT_MAX_SIZE
    };
    let is_desc = args
        .order_bys
        .first()
        .is_some_and(|sort_expr| sort_expr.options.descending);
    let effective_percentile = if is_desc {
        1.0 - percentile
    } else {
        percentile
    };
    Ok(GroupsConfig {
        percentile,
        effective_percentile,
        max_size,
        return_type: data_type.clone(),
    })
}

fn extract_scalar(expr: &Arc<dyn PhysicalExpr>) -> Result<ScalarValue> {
    let empty_schema = Arc::new(Schema::empty());
    let batch = RecordBatch::new_empty(empty_schema);
    match expr.evaluate(&batch)? {
        ColumnarValue::Scalar(sv) => Ok(sv),
        ColumnarValue::Array(_) => internal_err!("expected scalar expression"),
    }
}

fn parse_percentile(expr: &Arc<dyn PhysicalExpr>) -> Result<f64> {
    let percentile = match extract_scalar(expr)? {
        ScalarValue::Float32(Some(v)) => v as f64,
        ScalarValue::Float64(Some(v)) => v,
        sv => return plan_err!("percentile must be Float32/Float64 scalar, got {sv}"),
    };
    if !(0.0..=1.0).contains(&percentile) {
        return plan_err!("percentile must be in [0.0, 1.0], got {percentile}");
    }
    Ok(percentile)
}

fn parse_max_size(expr: &Arc<dyn PhysicalExpr>) -> Result<usize> {
    let max_size = match extract_scalar(expr)? {
        ScalarValue::UInt8(Some(q)) if q > 0 => q as usize,
        ScalarValue::UInt16(Some(q)) if q > 0 => q as usize,
        ScalarValue::UInt32(Some(q)) if q > 0 => usize::try_from(q).unwrap_or(usize::MAX),
        ScalarValue::UInt64(Some(q)) if q > 0 => usize::try_from(q).unwrap_or(usize::MAX),
        ScalarValue::Int8(Some(q)) if q > 0 => q as usize,
        ScalarValue::Int16(Some(q)) if q > 0 => q as usize,
        ScalarValue::Int32(Some(q)) if q > 0 => usize::try_from(q).unwrap_or(usize::MAX),
        ScalarValue::Int64(Some(q)) if q > 0 => usize::try_from(q).unwrap_or(usize::MAX),
        sv => return plan_err!("max_size must be a positive integer literal, got {sv}"),
    };
    Ok(max_size)
}

fn collect_group_values(
    array: &ArrayRef,
    group_indices: &[usize],
    opt_filter: Option<&BooleanArray>,
    out: &mut Vec<(usize, f64)>,
) -> Result<()> {
    match array.data_type() {
        DataType::Float64 => {
            let arr = array.as_primitive::<Float64Type>();
            collect_typed_values(arr, |v| v, group_indices, opt_filter, out);
        }
        DataType::Float32 => {
            let arr = array.as_primitive::<Float32Type>();
            collect_typed_values(arr, f64::from, group_indices, opt_filter, out);
        }
        other => {
            return internal_err!("approx_percentile_cont unexpected input type {other}");
        }
    }
    Ok(())
}

fn collect_typed_values<T: arrow::datatypes::ArrowPrimitiveType>(
    arr: &arrow::array::PrimitiveArray<T>,
    to_f64: impl Fn(T::Native) -> f64,
    group_indices: &[usize],
    opt_filter: Option<&BooleanArray>,
    out: &mut Vec<(usize, f64)>,
) {
    let values = arr.values();
    let has_nulls = arr.null_count() > 0;
    match opt_filter {
        None if !has_nulls => {
            out.reserve(values.len());
            for (&g, &v) in group_indices.iter().zip(values.iter()) {
                out.push((g, to_f64(v)));
            }
        }
        None => {
            for (i, (&g, &v)) in group_indices.iter().zip(values.iter()).enumerate() {
                if arr.is_valid(i) {
                    out.push((g, to_f64(v)));
                }
            }
        }
        Some(filter) => {
            for (i, (&g, &v)) in group_indices.iter().zip(values.iter()).enumerate() {
                if filter.is_valid(i) && filter.value(i) && (!has_nulls || arr.is_valid(i)) {
                    out.push((g, to_f64(v)));
                }
            }
        }
    }
}

fn build_state_arrays(digests: &[TDigest], percentile: f64) -> Vec<ArrayRef> {
    let n = digests.len();
    let total_floats: usize = digests.iter().map(|d| d.centroids.len() * 2).sum();

    let mut max_sizes = Vec::with_capacity(n);
    let mut sums = Vec::with_capacity(n);
    let mut counts = Vec::with_capacity(n);
    let mut maxs = Vec::with_capacity(n);
    let mut mins = Vec::with_capacity(n);
    let mut centroids_builder = Float64Builder::with_capacity(total_floats);
    let mut offsets = OffsetBufferBuilder::<i32>::new(n);

    for d in digests {
        max_sizes.push(d.max_size as u64);
        sums.push(d.sum);
        counts.push(d.count);
        maxs.push(d.max);
        mins.push(d.min);
        for c in &d.centroids {
            centroids_builder.append_value(c.mean);
            centroids_builder.append_value(c.weight);
        }
        offsets.push_length(d.centroids.len() * 2);
    }

    let centroids_field = Arc::new(Field::new_list_field(DataType::Float64, true));
    let centroids = ListArray::new(
        centroids_field,
        offsets.finish(),
        Arc::new(centroids_builder.finish()),
        None,
    );

    vec![
        Arc::new(UInt64Array::from(max_sizes)),
        Arc::new(Float64Array::from(sums)),
        Arc::new(Float64Array::from(counts)),
        Arc::new(Float64Array::from(maxs)),
        Arc::new(Float64Array::from(mins)),
        Arc::new(centroids),
        Arc::new(Float64Array::from(vec![percentile; n])),
    ]
}

fn build_single_row_state(
    array: &ArrayRef,
    opt_filter: Option<&BooleanArray>,
    max_size: usize,
    percentile: f64,
) -> Result<Vec<ArrayRef>> {
    let n = array.len();
    let mut sums = Vec::with_capacity(n);
    let mut counts = Vec::with_capacity(n);
    let mut maxs = Vec::with_capacity(n);
    let mut mins = Vec::with_capacity(n);
    let mut centroids_builder = Float64Builder::with_capacity(n * 2);
    let mut offsets = OffsetBufferBuilder::<i32>::new(n);

    for i in 0..n {
        let keep = opt_filter.is_none_or(|f| f.is_valid(i) && f.value(i)) && array.is_valid(i);
        if keep {
            let v = match array.data_type() {
                DataType::Float64 => array.as_primitive::<Float64Type>().value(i),
                DataType::Float32 => f64::from(array.as_primitive::<Float32Type>().value(i)),
                other => return internal_err!("approx_percentile_cont unexpected type {other}"),
            };
            sums.push(v);
            counts.push(1.0);
            maxs.push(v);
            mins.push(v);
            centroids_builder.append_value(v);
            centroids_builder.append_value(1.0);
            offsets.push_length(2);
        } else {
            sums.push(0.0);
            counts.push(0.0);
            maxs.push(f64::NAN);
            mins.push(f64::NAN);
            offsets.push_length(0);
        }
    }

    let centroids_field = Arc::new(Field::new_list_field(DataType::Float64, true));
    let centroids = ListArray::new(
        centroids_field,
        offsets.finish(),
        Arc::new(centroids_builder.finish()),
        None,
    );

    Ok(vec![
        Arc::new(UInt64Array::from(vec![max_size as u64; n])),
        Arc::new(Float64Array::from(sums)),
        Arc::new(Float64Array::from(counts)),
        Arc::new(Float64Array::from(maxs)),
        Arc::new(Float64Array::from(mins)),
        Arc::new(centroids),
        Arc::new(Float64Array::from(vec![percentile; n])),
    ])
}

#[cfg(test)]
mod tests {
    use arrow::array::{Int64Array, StringArray};
    use datafusion::{
        datasource::MemTable,
        logical_expr::AggregateUDF,
        prelude::{SessionConfig, SessionContext},
    };

    use super::*;

    fn make_context(register_fast: bool) -> SessionContext {
        let config = SessionConfig::new()
            .with_target_partitions(4)
            .with_batch_size(16);
        let ctx = SessionContext::new_with_config(config);
        if register_fast {
            ctx.register_udaf(AggregateUDF::from(ApproxPercentileCont::new()));
        }
        let schema = Arc::new(Schema::new(vec![
            Field::new("grp", DataType::Utf8, false),
            Field::new("val_f64", DataType::Float64, true),
            Field::new("val_f32", DataType::Float32, true),
            Field::new("val_i64", DataType::Int64, true),
            Field::new("flag", DataType::Boolean, true),
        ]));

        let mut partitions = Vec::new();
        for p in 0..4 {
            let mut batches = Vec::new();
            for b in 0..3 {
                let mut grps = Vec::new();
                let mut f64s = Vec::new();
                let mut f32s = Vec::new();
                let mut i64s = Vec::new();
                let mut flags = Vec::new();
                for i in 0..20 {
                    let seq = (p * 60 + b * 20 + i) as i64;
                    let grp = match seq % 5 {
                        0 => "g0",
                        1 => "g1",
                        2 => "g2",
                        3 => "g3",
                        _ => "all_null",
                    };
                    grps.push(grp);
                    if grp == "all_null" || seq % 7 == 0 {
                        f64s.push(None);
                        f32s.push(None);
                        i64s.push(None);
                    } else {
                        let v = ((seq * 37) % 1000) as f64 + 0.25;
                        f64s.push(Some(v));
                        f32s.push(Some(v as f32));
                        i64s.push(Some((seq * 37) % 1000));
                    }
                    flags.push(Some(seq % 2 == 0));
                }
                batches.push(
                    RecordBatch::try_new(
                        Arc::clone(&schema),
                        vec![
                            Arc::new(StringArray::from(grps)),
                            Arc::new(Float64Array::from(f64s)),
                            Arc::new(Float32Array::from(f32s)),
                            Arc::new(Int64Array::from(i64s)),
                            Arc::new(BooleanArray::from(flags)),
                        ],
                    )
                    .unwrap(),
                );
            }
            partitions.push(batches);
        }

        let table = MemTable::try_new(schema, partitions).unwrap();
        ctx.register_table("t", Arc::new(table)).unwrap();
        ctx
    }

    async fn run_f64_grouped(ctx: &SessionContext, sql: &str) -> Vec<(String, Option<f64>)> {
        let batches = ctx.sql(sql).await.unwrap().collect().await.unwrap();
        let mut out = Vec::new();
        for batch in batches {
            let grps = batch.column(0).as_string::<i32>();
            let vals = batch.column(1);
            for i in 0..batch.num_rows() {
                let v = if vals.is_null(i) {
                    None
                } else {
                    match vals.data_type() {
                        DataType::Float64 => Some(vals.as_primitive::<Float64Type>().value(i)),
                        DataType::Float32 => {
                            Some(f64::from(vals.as_primitive::<Float32Type>().value(i)))
                        }
                        other => panic!("unexpected type {other}"),
                    }
                };
                out.push((grps.value(i).to_string(), v));
            }
        }
        out
    }

    #[tokio::test]
    async fn test_matches_builtin_approx_percentile_cont_across_queries() {
        let builtin = make_context(false);
        let fast = make_context(true);

        let queries = [
            "SELECT grp, approx_percentile_cont(val_f64, 0.5) FROM t GROUP BY grp ORDER BY grp",
            "SELECT grp, approx_percentile_cont(val_f64, 0.95) FROM t GROUP BY grp ORDER BY grp",
            "SELECT grp, approx_percentile_cont(val_f64, 0.99, 50) FROM t GROUP BY grp ORDER BY grp",
            "SELECT grp, approx_percentile_cont(val_f32, 0.75) FROM t GROUP BY grp ORDER BY grp",
            "SELECT grp, approx_percentile_cont(val_i64, 0.9) FROM t GROUP BY grp ORDER BY grp",
            "SELECT grp, approx_percentile_cont(0.95) WITHIN GROUP (ORDER BY val_f64 ASC) FROM t GROUP BY grp ORDER BY grp",
            "SELECT grp, approx_percentile_cont(0.95) WITHIN GROUP (ORDER BY val_f64 DESC) FROM t GROUP BY grp ORDER BY grp",
            "SELECT grp, approx_percentile_cont(val_f64, 0.5) FILTER (WHERE flag) FROM t GROUP BY grp ORDER BY grp",
        ];

        for sql in queries {
            let expected = run_f64_grouped(&builtin, sql).await;
            let actual = run_f64_grouped(&fast, sql).await;
            assert_eq!(actual.len(), expected.len(), "{sql}");
            for ((eg, ev), (ag, av)) in expected.iter().zip(&actual) {
                assert_eq!(ag, eg, "{sql}");
                match (ev, av) {
                    (None, None) => {}
                    (Some(e), Some(a)) => {
                        assert!(
                            (e - a).abs() <= 1e-6,
                            "{sql} group={eg}: builtin={e}, fast={a}"
                        );
                    }
                    _ => panic!("{sql} group={eg}: builtin={ev:?}, fast={av:?}"),
                }
            }
        }
    }

    #[test]
    fn test_emit_to_first_and_convert_to_state_roundtrip() {
        let cfg = GroupsConfig {
            percentile: 0.5,
            effective_percentile: 0.5,
            max_size: 100,
            return_type: DataType::Float64,
        };
        let mut acc = ApproxPercentileGroupsAccumulator::new(cfg);
        let values: ArrayRef = Arc::new(Float64Array::from(vec![
            Some(10.0),
            Some(20.0),
            Some(30.0),
            Some(100.0),
            Some(200.0),
            None,
        ]));
        let group_indices = [0, 0, 0, 1, 1, 2];
        acc.update_batch(&[Arc::clone(&values)], &group_indices, None, 3)
            .unwrap();

        let first_state = acc.state(EmitTo::First(1)).unwrap();
        assert_eq!(first_state.len(), 7);
        assert_eq!(first_state[0].len(), 1);

        let mut merged = ApproxPercentileGroupsAccumulator::new(GroupsConfig {
            percentile: 0.5,
            effective_percentile: 0.5,
            max_size: 100,
            return_type: DataType::Float64,
        });
        merged.merge_batch(&first_state, &[0], 1).unwrap();
        let eval_first = merged.evaluate(EmitTo::All).unwrap();
        let v0 = eval_first.as_primitive::<Float64Type>().value(0);
        assert!((v0 - 20.0).abs() <= 1e-6, "got {v0}");

        let rest = acc.evaluate(EmitTo::All).unwrap();
        let rest_arr = rest.as_primitive::<Float64Type>();
        assert_eq!(rest_arr.len(), 2);
        assert!((rest_arr.value(0) - 150.0).abs() <= 1e-6);
        assert!(rest_arr.is_null(1));

        let row_state = acc.convert_to_state(&[values], None).unwrap();
        assert_eq!(row_state.len(), 7);
        assert_eq!(row_state[0].len(), 6);
        let mut from_rows = ApproxPercentileGroupsAccumulator::new(GroupsConfig {
            percentile: 0.5,
            effective_percentile: 0.5,
            max_size: 100,
            return_type: DataType::Float64,
        });
        from_rows
            .merge_batch(&row_state, &group_indices, 3)
            .unwrap();
        let res = from_rows.evaluate(EmitTo::All).unwrap();
        let res_arr = res.as_primitive::<Float64Type>();
        assert!((res_arr.value(0) - 20.0).abs() <= 1e-6);
        assert!((res_arr.value(1) - 150.0).abs() <= 1e-6);
        assert!(res_arr.is_null(2));
    }

    #[test]
    fn test_merge_batch_rejects_invalid_tdigest_weights_and_order() {
        let make_state = |centroids: &[f64]| -> Vec<ArrayRef> {
            let mut offsets = OffsetBufferBuilder::<i32>::new(1);
            offsets.push_length(centroids.len());
            let list = ListArray::new(
                Arc::new(Field::new_list_field(DataType::Float64, true)),
                offsets.finish(),
                Arc::new(Float64Array::from(centroids.to_vec())),
                None,
            );
            vec![
                Arc::new(UInt64Array::from(vec![100u64])),
                Arc::new(Float64Array::from(vec![10.0])),
                Arc::new(Float64Array::from(vec![1.0])),
                Arc::new(Float64Array::from(vec![10.0])),
                Arc::new(Float64Array::from(vec![10.0])),
                Arc::new(list),
                Arc::new(Float64Array::from(vec![0.5])),
            ]
        };

        for bad in [
            &[10.0, 0.0][..],
            &[10.0, -1.0][..],
            &[10.0, f64::NAN][..],
            &[20.0, 1.0, 10.0, 1.0][..],
        ] {
            let mut acc = ApproxPercentileGroupsAccumulator::new(GroupsConfig {
                percentile: 0.5,
                effective_percentile: 0.5,
                max_size: 100,
                return_type: DataType::Float64,
            });
            assert!(
                acc.merge_batch(&make_state(bad), &[0], 1).is_err(),
                "expected error for {bad:?}"
            );
        }
    }

    #[tokio::test]
    async fn test_huge_max_size_bounds_allocation_without_panic() {
        let cfg = GroupsConfig {
            percentile: 0.5,
            effective_percentile: 0.5,
            max_size: usize::MAX,
            return_type: DataType::Float64,
        };
        let mut acc = ApproxPercentileGroupsAccumulator::new(cfg);
        let one: ArrayRef = Arc::new(Float64Array::from(vec![Some(42.0)]));
        acc.update_batch(&[one], &[0], None, 1).unwrap();
        let state = acc.state(EmitTo::All).unwrap();

        let mut merged = ApproxPercentileGroupsAccumulator::new(GroupsConfig {
            percentile: 0.5,
            effective_percentile: 0.5,
            max_size: usize::MAX,
            return_type: DataType::Float64,
        });
        merged.merge_batch(&state, &[0], 1).unwrap();
        merged.merge_batch(&state, &[0], 1).unwrap();
        let out = merged.evaluate(EmitTo::All).unwrap();
        let val = out.as_primitive::<Float64Type>().value(0);
        assert!((val - 42.0).abs() <= 1e-6, "got {val}");

        let fast = make_context(true);
        let rows = run_f64_grouped(
            &fast,
            "SELECT grp, approx_percentile_cont(val_f64, 0.5, 9223372036854775807) FROM t GROUP BY grp ORDER BY grp",
        )
        .await;
        assert!(!rows.is_empty());
    }
}

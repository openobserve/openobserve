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

//! A metric's active series before and after labels are merged, counted from `.midx` sidecars.

use std::{
    collections::{BTreeSet, HashSet},
    hash::{DefaultHasher, Hash, Hasher},
};

use metrics_index::block::Index;
use serde::Serialize;

pub const HOUR: i64 = 3_600_000_000;
/// The latest indexed hour is looked for this far back.
pub const LOOKBACK_HOURS: i64 = 24;
/// A set entry takes at most ~2.3 buckets of 9 bytes, and both tables exist while one grows.
pub const BYTES_PER_SERIES: usize = 32;
/// Memory is held ahead for this many series at a time.
const CHUNK: usize = 1024;

/// One stored file of the metric, as the estimate sees it.
#[derive(Clone, Debug, PartialEq)]
pub struct PeriodFile {
    pub min_ts: i64,
    pub max_ts: i64,
    pub records: i64,
    /// A closed-hour file published with its `.midx` sidecar.
    pub indexed: bool,
}

/// Active series of one hour, with every label and with the merged labels removed.
#[derive(Clone, Debug, Default, PartialEq, Serialize, utoipa::ToSchema)]
pub struct SeriesEstimate {
    pub period_start: i64,
    pub period_end: i64,
    pub before: u64,
    pub after: u64,
    /// Distinct values of each label in the hour, in name order; absent when memory ran short.
    pub label_values: Option<Vec<LabelValues>>,
    pub coverage: PeriodCoverage,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, utoipa::ToSchema)]
pub struct LabelValues {
    pub label: String,
    pub values: u64,
}

/// Files of the period with and without a sidecar, and their rows.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct PeriodCoverage {
    pub indexed_files: u64,
    pub indexed_rows: u64,
    pub other_files: u64,
    pub other_rows: u64,
}

/// Distinct series seen so far, with every label and without the merged ones, and each label's
/// values.
#[derive(Debug, Default)]
pub struct SeriesCount {
    names: Vec<String>,
    merged: Vec<usize>,
    before: HashSet<u64>,
    after: HashSet<u64>,
    /// Dropped first when memory runs short; the series counts do not need it.
    values: Option<Vec<HashSet<u64>>>,
}

impl SeriesCount {
    /// `names` must be sorted and the same for every series added.
    pub fn new(names: Vec<String>, merged: &BTreeSet<String>) -> Self {
        let merged = (0..names.len())
            .filter(|&i| merged.contains(&names[i]))
            .collect();
        Self {
            values: Some(vec![HashSet::new(); names.len()]),
            names,
            merged,
            ..Default::default()
        }
    }

    /// Adds one series, values in `names` order; an absent or empty label is no label, as in
    /// PromQL.
    pub fn add_series(&mut self, values: &[Option<&str>]) {
        let hashes: Vec<Option<u64>> = values
            .iter()
            .map(|value| value.filter(|value| !value.is_empty()).map(hash_value))
            .collect();
        self.before.insert(series_hash(&hashes, &[]));
        self.after.insert(series_hash(&hashes, &self.merged));
        if let Some(sets) = &mut self.values {
            for (set, hash) in sets.iter_mut().zip(&hashes) {
                if let Some(hash) = hash {
                    set.insert(*hash);
                }
            }
        }
    }

    /// Adds the series of one sidecar with a block in `[start, end)`, holding memory through
    /// `hold`.
    pub fn add_index(
        &mut self,
        index: &Index,
        start: i64,
        end: i64,
        hold: &mut dyn FnMut(usize) -> bool,
    ) -> anyhow::Result<()> {
        let blocks: Vec<usize> = index
            .blocks
            .iter()
            .enumerate()
            .filter(|(_, meta)| meta.max_timestamp >= start && meta.min_timestamp < end)
            .map(|(block, _)| block)
            .collect();
        for chunk in blocks.chunks(CHUNK) {
            self.hold_for(chunk.len(), hold)?;
            for &block in chunk {
                let values = self
                    .names
                    .iter()
                    .map(|name| index.label_value(block, name))
                    .collect::<anyhow::Result<Vec<_>>>()?;
                self.add_series(&values);
            }
        }
        Ok(())
    }

    pub fn before(&self) -> u64 {
        self.before.len() as u64
    }

    pub fn after(&self) -> u64 {
        self.after.len() as u64
    }

    pub fn label_values(&self) -> Option<Vec<LabelValues>> {
        let sets = self.values.as_ref()?;
        let counts = self.names.iter().zip(sets).map(|(label, set)| LabelValues {
            label: label.clone(),
            values: set.len() as u64,
        });
        Some(counts.collect())
    }

    /// Bytes the sets may hold once `more` series are added.
    pub fn bytes_with(&self, more: usize) -> usize {
        let (mut entries, mut sets) = (self.before.len() + self.after.len(), 2);
        if let Some(values) = &self.values {
            entries += values.iter().map(HashSet::len).sum::<usize>();
            sets += values.len();
        }
        entries
            .saturating_add(sets.saturating_mul(more))
            .saturating_mul(BYTES_PER_SERIES)
    }

    fn hold_for(&mut self, more: usize, hold: &mut dyn FnMut(usize) -> bool) -> anyhow::Result<()> {
        if hold(self.bytes_with(more)) {
            return Ok(());
        }
        if self.values.take().is_some() && hold(self.bytes_with(more)) {
            return Ok(());
        }
        anyhow::bail!(
            "this node's Advisor sample memory is in use or too small for the metric's series"
        )
    }
}

/// Counts one metric's series in the latest indexed hour of the last day, `names` sorted.
#[cfg(feature = "enterprise")]
pub async fn estimate_series(
    org: &str,
    stream: &str,
    names: Vec<String>,
    merged: BTreeSet<String>,
    now: i64,
) -> anyhow::Result<Option<SeriesEstimate>> {
    use anyhow::Context;
    use config::meta::stream::{PartitionTimeLevel, StreamType};
    use metrics_index::{MetricsFileLayout, block::ParentMetadata};

    let trace_id = config::ider::generate_trace_id();
    let files: Vec<_> = search_service::file_list::query(
        &trace_id,
        org,
        StreamType::Metrics,
        stream,
        PartitionTimeLevel::Unset,
        now - LOOKBACK_HOURS * HOUR,
        now,
    )
    .await?
    .into_iter()
    .filter(|file| !file.deleted)
    .collect();
    let views: Vec<PeriodFile> = files
        .iter()
        .map(|file| PeriodFile {
            min_ts: file.meta.min_ts,
            max_ts: file.meta.max_ts,
            records: file.meta.records,
            indexed: MetricsFileLayout::of(&file.key) == Some(MetricsFileLayout::Indexed)
                && file.meta.mindex_size > 0,
        })
        .collect();
    let Some(start) = latest_indexed_hour(&views) else {
        return Ok(None);
    };
    let end = start + HOUR;
    let mut count = SeriesCount::new(names.clone(), &merged);
    let mut held = (Vec::new(), 0usize);
    for (file, view) in files.iter().zip(&views) {
        if !view.indexed || view.max_ts < start || view.min_ts >= end {
            continue;
        }
        let path = MetricsFileLayout::metrics_index_path(&file.key)
            .with_context(|| format!("{} has no sidecar path", file.key))?;
        let parent = ParentMetadata {
            rows: u64::try_from(file.meta.records)?,
            compressed_size: u64::try_from(file.meta.compressed_size)?,
        };
        let index = metrics_index::cached_index(
            &file.account,
            &file.key,
            &path,
            parent,
            file.meta.mindex_size,
            &names,
        )
        .await?;
        (count, held) = tokio::task::spawn_blocking(move || {
            let mut reach = |needed: usize| {
                if needed <= held.1 {
                    return true;
                }
                let Some(permit) = super::port::try_hold_sample(needed - held.1) else {
                    return false;
                };
                held.0.push(permit);
                held.1 = needed;
                true
            };
            let added = count.add_index(&index, start, end, &mut reach);
            added.map(|()| (count, held))
        })
        .await??;
    }
    Ok(Some(SeriesEstimate {
        period_start: start,
        period_end: end,
        before: count.before(),
        after: count.after(),
        label_values: count.label_values(),
        coverage: period_coverage(&views, start, end),
    }))
}

/// The latest hour with an indexed file; a sidecar is written only when its hour closes.
pub fn latest_indexed_hour(files: &[PeriodFile]) -> Option<i64> {
    files
        .iter()
        .filter(|file| file.indexed)
        .map(|file| file.min_ts - file.min_ts.rem_euclid(HOUR))
        .max()
}

/// Counts the files overlapping `[start, end)` by whether they have a sidecar.
pub fn period_coverage(files: &[PeriodFile], start: i64, end: i64) -> PeriodCoverage {
    let mut coverage = PeriodCoverage::default();
    for file in files {
        if file.max_ts < start || file.min_ts >= end {
            continue;
        }
        let rows = u64::try_from(file.records).unwrap_or(0);
        if file.indexed {
            coverage.indexed_files += 1;
            coverage.indexed_rows += rows;
        } else {
            coverage.other_files += 1;
            coverage.other_rows += rows;
        }
    }
    coverage
}

fn hash_value(value: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    value.hash(&mut hasher);
    hasher.finish()
}

fn series_hash(values: &[Option<u64>], skip: &[usize]) -> u64 {
    let mut hasher = DefaultHasher::new();
    for (at, value) in values.iter().enumerate() {
        if let Some(value) = value
            && !skip.contains(&at)
        {
            (at, value).hash(&mut hasher);
        }
    }
    hasher.finish()
}

#[cfg(test)]
mod tests {
    use std::{collections::HashMap, sync::Arc};

    use arrow::{
        array::{Float64Array, Int64Array, RecordBatch, StringArray, UInt64Array},
        datatypes::{DataType, Field, Schema},
    };
    use metrics_index::block::{BlockWriter, MAX_BLOCK_ROWS, ParentMetadata, decode_file};

    use super::*;

    const NAMES: [&str; 4] = ["namespace", "pod", "pod_uid", "service"];

    fn merged(names: &[&str]) -> BTreeSet<String> {
        names.iter().map(|name| name.to_string()).collect()
    }

    /// Two services with two pods each in one namespace; `pod_uid` is unique per pod like `pod`.
    fn pods(labels: &[&str]) -> SeriesCount {
        let mut count = SeriesCount::new(NAMES.map(String::from).to_vec(), &merged(labels));
        for (service, pod, uid) in [
            ("api", "api-0", "u1"),
            ("api", "api-1", "u2"),
            ("web", "web-0", "u3"),
            ("web", "web-1", "u4"),
        ] {
            count.add_series(&[Some("shop"), Some(pod), Some(uid), Some(service)]);
        }
        count
    }

    fn always(_: usize) -> bool {
        true
    }

    #[test]
    fn merging_the_pod_labels_leaves_one_series_per_service() {
        let count = pods(&["pod", "pod_uid"]);
        assert_eq!((count.before(), count.after()), (4, 2));
    }

    #[test]
    fn removing_pod_but_keeping_pod_uid_merges_nothing() {
        let count = pods(&["pod"]);
        assert_eq!((count.before(), count.after()), (4, 4));
    }

    #[test]
    fn every_label_counts_its_distinct_values_in_the_hour() {
        let values = pods(&["pod", "pod_uid"]).label_values().unwrap();
        let counts: Vec<(&str, u64)> = values
            .iter()
            .map(|v| (v.label.as_str(), v.values))
            .collect();
        assert_eq!(
            counts,
            [("namespace", 1), ("pod", 4), ("pod_uid", 4), ("service", 2)]
        );
    }

    #[test]
    fn an_absent_label_and_an_empty_label_are_the_same_series() {
        let mut count = SeriesCount::new(vec!["pod".into(), "zone".into()], &merged(&[]));
        count.add_series(&[Some("a"), None]);
        count.add_series(&[Some("a"), Some("")]);
        assert_eq!(count.before(), 1);
    }

    #[test]
    fn short_memory_drops_the_label_values_first_and_then_refuses() {
        let names = NAMES.map(String::from).to_vec();
        let mut count = SeriesCount::new(names.clone(), &merged(&["pod"]));
        let series_only = count.bytes_with(CHUNK) - NAMES.len() * CHUNK * BYTES_PER_SERIES;
        let mut fits = |bytes: usize| bytes <= series_only;
        count.hold_for(CHUNK, &mut fits).unwrap();
        assert_eq!(count.label_values(), None);

        let mut count = SeriesCount::new(names, &merged(&["pod"]));
        assert!(count.hold_for(1, &mut |_| false).is_err());
    }

    fn sidecar(rows: &[(u64, i64, &str, &str, &str)]) -> Index {
        let schema = Arc::new(Schema::new_with_metadata(
            vec![
                Field::new("__hash__", DataType::UInt64, false),
                Field::new("_timestamp", DataType::Int64, false),
                Field::new("value", DataType::Float64, false),
                Field::new("pod", DataType::Utf8, true),
                Field::new("pod_uid", DataType::Utf8, true),
                Field::new("service", DataType::Utf8, true),
            ],
            HashMap::new(),
        ));
        let column = |at: usize| {
            Arc::new(StringArray::from_iter_values(
                rows.iter().map(|r| [r.2, r.3, r.4][at]),
            ))
        };
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(UInt64Array::from_iter_values(rows.iter().map(|r| r.0))),
                Arc::new(Int64Array::from_iter_values(rows.iter().map(|r| r.1))),
                Arc::new(Float64Array::from_iter_values(rows.iter().map(|_| 1.0))),
                column(0),
                column(1),
                column(2),
            ],
        )
        .unwrap();
        let parent = ParentMetadata {
            rows: rows.len() as u64,
            compressed_size: 1,
        };
        let mut writer = BlockWriter::new(Vec::new(), schema.clone(), MAX_BLOCK_ROWS).unwrap();
        writer.write(&batch).unwrap();
        let blob = writer.finish_for_vortex(parent.clone(), schema).unwrap();
        let labels = ["pod", "pod_uid", "service"].map(String::from);
        decode_file(&blob, &parent, &labels).unwrap()
    }

    #[test]
    fn a_series_in_two_files_counts_once_and_blocks_outside_the_period_not_at_all() {
        let names = ["pod", "pod_uid", "service"].map(String::from);
        let first = sidecar(&[
            (1, 10, "api-0", "u1", "api"),
            (1, 20, "api-0", "u1", "api"),
            (2, 10, "api-1", "u2", "api"),
        ]);
        let second = sidecar(&[
            (1, 30, "api-0", "u1", "api"),
            (3, 30, "web-0", "u3", "web"),
            (4, 500, "web-1", "u4", "web"),
        ]);
        let mut count = SeriesCount::new(names.to_vec(), &merged(&["pod", "pod_uid"]));
        for index in [&first, &second] {
            count.add_index(index, 0, 100, &mut always).unwrap();
        }
        assert_eq!((count.before(), count.after()), (3, 2));
    }

    #[test]
    fn the_period_is_the_latest_hour_with_a_sidecar_and_counts_files_without_one() {
        let file = |min_ts: i64, max_ts: i64, records: i64, indexed: bool| PeriodFile {
            min_ts,
            max_ts,
            records,
            indexed,
        };
        let files = [
            file(HOUR, HOUR + 100, 10, true),
            file(2 * HOUR + 5, 2 * HOUR + 900, 40, true),
            file(2 * HOUR + 10, 2 * HOUR + 50, 6, false),
            file(3 * HOUR, 3 * HOUR + 10, 99, false),
        ];
        let hour = latest_indexed_hour(&files).unwrap();
        assert_eq!(hour, 2 * HOUR);
        assert_eq!(
            period_coverage(&files, hour, hour + HOUR),
            PeriodCoverage {
                indexed_files: 1,
                indexed_rows: 40,
                other_files: 1,
                other_rows: 6,
            }
        );
        assert_eq!(latest_indexed_hour(&files[2..]), None);
    }
}

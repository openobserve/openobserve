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

use std::{collections::HashSet, sync::Arc};

use arrow::{
    buffer::{BooleanBuffer, MutableBuffer},
    util::bit_util,
};
use config::{
    TIMESTAMP_COL_NAME,
    meta::inverted_index::{IndexOptimizeMode, MAX_SIMPLE_TOPN_FIELDS},
    tantivy::query::{
        contains_query::ContainsAutomaton,
        histogram_collector::{
            MultiHistogramCollector, SimpleHistogramCollector, simple_histogram_rank,
        },
        ids_collector::SingleSegmentDocIdCollector,
        topn_collector::TopNCollector,
    },
};
use tantivy::{
    DocId, DocSet, Score, Searcher, TERMINATED,
    collector::{Count, TopDocs},
    query::{EnableScoring, Query},
};

use crate::index::IndexCondition;

#[derive(Debug, Clone)]
pub enum TantivyResult {
    RowIds(Vec<u32>),
    RowIdsSelection(Arc<BooleanBuffer>), // per-row match bitmap, length num_rows
    SelectCandidates(Arc<Vec<(i64, u32)>>), //(_timestamp, doc_id) pairs
    NoMatch,                             // the file should be excluded without building a bitmap
    Count(usize),                        // simple count optimization
    Histogram(Vec<u64>),                 // simple histogram optimization
    MultiHistogram(Vec<(i64, String, u64)>), // multi histogram optimization (with breakdown)
    TopN(Vec<(Vec<String>, u64)>),       // group by top n optimization (1..=4 fields)
    Distinct(HashSet<String>),           // simple distinct optimization
}

impl TantivyResult {
    pub fn get_memory_size(&self) -> usize {
        match self {
            Self::RowIds(row_ids) => {
                row_ids.capacity() * std::mem::size_of::<u32>() + std::mem::size_of::<Vec<u32>>()
            }
            Self::RowIdsSelection(row_ids) => {
                row_ids.inner().len() + std::mem::size_of::<BooleanBuffer>()
            }
            Self::SelectCandidates(candidates) => {
                candidates.capacity() * std::mem::size_of::<(i64, u32)>()
                    + std::mem::size_of::<Vec<(i64, u32)>>()
            }
            Self::NoMatch => 0,
            Self::Count(_) => std::mem::size_of::<usize>(),
            Self::Histogram(histogram) => {
                histogram.capacity() * std::mem::size_of::<u64>() + std::mem::size_of::<Vec<u64>>()
            }
            Self::MultiHistogram(multi_histogram) => {
                multi_histogram
                    .iter()
                    .map(|(_, s, _)| {
                        s.capacity() + std::mem::size_of::<i64>() + std::mem::size_of::<u64>()
                    })
                    .sum::<usize>()
                    + std::mem::size_of::<Vec<(i64, String, u64)>>()
            }
            Self::TopN(top_n) => {
                top_n
                    .iter()
                    .map(|(keys, _)| {
                        keys.iter().map(|s| s.capacity()).sum::<usize>()
                            + std::mem::size_of::<Vec<String>>()
                            + std::mem::size_of::<u64>()
                    })
                    .sum::<usize>()
                    + std::mem::size_of::<Vec<(Vec<String>, u64)>>()
            }
            Self::Distinct(distinct) => {
                distinct.iter().map(|s| s.capacity()).sum::<usize>()
                    + std::mem::size_of::<HashSet<String>>()
            }
        }
    }
}

impl TantivyResult {
    pub fn handle_matched_docs(
        searcher: &Searcher,
        query: Box<dyn Query>,
        records: i64,
    ) -> anyhow::Result<Self> {
        let [segment] = searcher.segment_readers() else {
            anyhow::bail!("expected one segment for a row selection")
        };
        let max_doc = segment.max_doc();
        // The collector handles deletions and the caller validates IDs against mismatched metadata.
        if segment.alive_bitset().is_some() || i64::from(max_doc) != records {
            return Ok(Self::RowIds(
                searcher.search(&query, &SingleSegmentDocIdCollector)?,
            ));
        }

        let weight = query.weight(EnableScoring::disabled_from_searcher(searcher))?;
        let mut bits = None;
        let mut invalid = None;
        weight.for_each_no_score(segment, &mut |docs| {
            if docs.is_empty() {
                return;
            }
            let buffer = bits.get_or_insert_with(|| {
                MutableBuffer::from_len_zeroed((max_doc as usize).div_ceil(8))
            });
            let bytes = buffer.as_slice_mut();
            for &doc in docs {
                if doc >= max_doc {
                    invalid = Some(doc);
                    return;
                }
                bit_util::set_bit(bytes, doc as usize);
            }
        })?;
        if let Some(doc) = invalid {
            anyhow::bail!("doc_id {doc} is out of range, records {records}");
        }
        Ok(match bits {
            Some(buffer) => Self::RowIdsSelection(Arc::new(BooleanBuffer::new(
                buffer.into(),
                0,
                max_doc as usize,
            ))),
            None => Self::NoMatch,
        })
    }

    pub fn handle_simple_select(
        searcher: &Searcher,
        query: Box<dyn Query>,
        limit: usize,
        ascend: bool,
    ) -> anyhow::Result<Self> {
        // Each file holds one immutable segment without deletes, ordered newest first.
        let segment = searcher.segment_reader(0);
        let doc_ids = if ascend {
            searcher
                .search(
                    &query,
                    &TopDocs::with_limit(limit).tweak_score(
                        move |_segment_reader: &tantivy::SegmentReader| {
                            move |doc_id: DocId, _original_score: Score| doc_id as i64
                        },
                    ),
                )?
                .into_iter()
                .map(|(_, doc)| doc.doc_id)
                .collect()
        } else {
            let weight = query.weight(EnableScoring::disabled_from_searcher(searcher))?;
            let mut scorer = weight.scorer(segment, 1.0)?;
            let mut ids = Vec::new();
            while scorer.doc() != TERMINATED {
                ids.push(scorer.doc());
                if ids.len() == limit {
                    break;
                }
                scorer.advance();
            }
            ids
        };

        if doc_ids.is_empty() {
            return Ok(Self::SelectCandidates(Arc::new(Vec::new())));
        }

        // every index file stores _timestamp as a single-valued fast field,
        // one value per doc_id; the caller enforces a single segment
        let ts_col = segment.fast_fields().i64(TIMESTAMP_COL_NAME)?;
        let candidates = doc_ids
            .into_iter()
            .map(|doc_id| {
                let ts = ts_col.first(doc_id).ok_or_else(|| {
                    anyhow::anyhow!(
                        "missing {TIMESTAMP_COL_NAME} fast-field value for doc_id {doc_id}"
                    )
                })?;
                Ok((ts, doc_id))
            })
            .collect::<anyhow::Result<Vec<_>>>()?;
        Ok(Self::SelectCandidates(Arc::new(candidates)))
    }

    pub fn handle_simple_count(searcher: &Searcher, query: Box<dyn Query>) -> anyhow::Result<Self> {
        let res = searcher.search(&query, &Count)?;
        Ok(Self::Count(res))
    }

    pub fn handle_simple_histogram(
        searcher: &Searcher,
        query: Box<dyn Query>,
        condition: &IndexCondition,
        idx_optimize_rule: IndexOptimizeMode,
        file_in_range: bool,
        file_min_ts: i64,
        file_max_ts: i64,
    ) -> anyhow::Result<Self> {
        let IndexOptimizeMode::SimpleHistogram(min_value, bucket_width, num_buckets, ts_offset) =
            idx_optimize_rule
        else {
            return Err(anyhow::anyhow!("invalid index optimize rule"));
        };
        // RANK fast path only when no extra _timestamp-range was ANDed in
        // (file fully in range) and the filter is match-all or a single term
        let (rank_eligible, term_field) = if file_in_range {
            if condition.is_condition_all() {
                (true, None)
            } else if let Some(tv) = condition.single_equal_term() {
                (true, Some(tv))
            } else {
                (false, None)
            }
        } else {
            (false, None)
        };

        // RANK fast path; None falls back to the collector below
        if rank_eligible
            && let Some(counts) = simple_histogram_rank(
                searcher,
                TIMESTAMP_COL_NAME,
                term_field.as_ref().map(|(f, v)| (f.as_str(), v.as_str())),
                min_value,
                bucket_width,
                num_buckets,
                ts_offset,
                file_min_ts,
                file_max_ts,
            )?
        {
            return Ok(Self::Histogram(counts));
        }

        let res = searcher.search(
            &query,
            &SimpleHistogramCollector::new(
                TIMESTAMP_COL_NAME.to_string(),
                min_value,
                bucket_width,
                num_buckets,
                ts_offset,
            ),
        )?;

        Ok(Self::Histogram(res))
    }

    pub fn handle_simple_multi_histogram(
        searcher: &Searcher,
        query: Box<dyn Query>,
        min_value: i64,
        max_value: i64,
        bucket_width: u64,
        ts_offset: i64,
        breakdown_field: &str,
    ) -> anyhow::Result<Self> {
        let res = searcher.search(
            &query,
            &MultiHistogramCollector::new(
                TIMESTAMP_COL_NAME.to_string(),
                breakdown_field.to_string(),
                min_value,
                max_value,
                bucket_width,
                ts_offset,
            ),
        )?;

        Ok(Self::MultiHistogram(res))
    }

    pub fn handle_simple_top_n(
        searcher: &Searcher,
        query: Box<dyn Query>,
        fields: &[String],
        limit: usize,
        ascend: bool,
    ) -> anyhow::Result<Self> {
        if fields.is_empty() || fields.len() > MAX_SIMPLE_TOPN_FIELDS {
            anyhow::bail!(
                "handle_simple_top_n requires 1..={MAX_SIMPLE_TOPN_FIELDS} fields, got {}",
                fields.len()
            );
        }

        // a single ordinal fits a u32 key, two pack into a u64, three or four need a u128
        let results = if fields.len() == 1 {
            let collector = TopNCollector::<u32>::new(fields.to_vec(), limit, ascend);
            searcher.search(&query, &collector)?
        } else if fields.len() == 2 {
            let collector = TopNCollector::<u64>::new(fields.to_vec(), limit, ascend);
            searcher.search(&query, &collector)?
        } else {
            let collector = TopNCollector::<u128>::new(fields.to_vec(), limit, ascend);
            searcher.search(&query, &collector)?
        };

        Ok(Self::TopN(results))
    }

    pub fn handle_simple_distinct(
        searcher: &Searcher,
        index_condition: &IndexCondition,
        field: &str,
        limit: usize,
        ascend: bool,
    ) -> anyhow::Result<Self> {
        let mut distinct_values: Vec<String> = Vec::with_capacity(limit * 4);
        let field = searcher.schema().get_field(field).unwrap();
        if let Some((value, case_sensitive)) = index_condition.get_str_match_condition() {
            for seg in searcher.segment_readers() {
                let index = seg.inverted_index(field).unwrap();
                let mut terms = index
                    .terms()
                    .search(ContainsAutomaton::new(&value, case_sensitive))
                    .into_stream()
                    .unwrap();
                while let Some((term, _)) = terms.next() {
                    if ascend && distinct_values.len() >= limit {
                        break;
                    }
                    // null values are indexed as empty strings, skip them
                    if term.is_empty() {
                        continue;
                    }
                    distinct_values.push(String::from_utf8(term.to_vec()).unwrap());
                }
            }
        } else {
            for seg in searcher.segment_readers() {
                let index = seg.inverted_index(field).unwrap();
                let mut terms = index.terms().stream().unwrap();
                while let Some((term, _)) = terms.next() {
                    if ascend && distinct_values.len() >= limit {
                        break;
                    }
                    // null values are indexed as empty strings, skip them
                    if term.is_empty() {
                        continue;
                    }
                    distinct_values.push(String::from_utf8(term.to_vec()).unwrap());
                }
            }
        }
        if !ascend {
            distinct_values.reverse();
            distinct_values.truncate(limit);
        }
        Ok(Self::Distinct(distinct_values.into_iter().collect()))
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    #[test]
    fn matched_docs_select_exact_rows_including_a_partial_last_byte() {
        use tantivy::{Term, query::TermQuery, schema::IndexRecordOption};

        let mut schema = tantivy::schema::SchemaBuilder::new();
        let field = schema.add_text_field("service", tantivy::schema::STRING);
        let index = tantivy::Index::create_in_ram(schema.build());
        let mut writer = index.writer_with_num_threads(1, 15_000_000).unwrap();
        for i in 0..11 {
            let service = if i % 2 == 0 { "api" } else { "web" };
            writer
                .add_document(tantivy::doc!(field => service))
                .unwrap();
        }
        writer.commit().unwrap();
        let searcher = index.reader().unwrap().searcher();
        let query = |value| {
            Box::new(TermQuery::new(
                Term::from_field_text(field, value),
                IndexRecordOption::Basic,
            ))
        };
        let result = TantivyResult::handle_matched_docs(&searcher, query("api"), 11).unwrap();
        let TantivyResult::RowIdsSelection(rows) = result else {
            panic!("expected a row bitmap");
        };
        assert_eq!(rows.len(), 11);
        assert_eq!(rows.values(), &[0b0101_0101, 0b0000_0101]);
        assert!(matches!(
            TantivyResult::handle_matched_docs(&searcher, query("missing"), 11).unwrap(),
            TantivyResult::NoMatch
        ));

        // Unaligned file metadata needs the existing row-id checks before building a bitmap.
        for records in [0, 10, 12] {
            let result =
                TantivyResult::handle_matched_docs(&searcher, query("api"), records).unwrap();
            let TantivyResult::RowIds(ids) = result else {
                panic!("expected row ids");
            };
            assert_eq!(ids, [0, 2, 4, 6, 8, 10]);
        }
    }

    #[test]
    fn test_handle_simple_select_reads_candidate_timestamps() {
        const MARGIN_IN_BYTES: usize = 1_000_000;
        const MEMORY_BUDGET_NUM_BYTES_MIN: usize = ((MARGIN_IN_BYTES as u32) * 15u32) as usize;

        let mut schema_builder = tantivy::schema::SchemaBuilder::new();
        let ts_field = schema_builder.add_i64_field(TIMESTAMP_COL_NAME, tantivy::schema::FAST);
        let schema = schema_builder.build();
        let index = tantivy::index::Index::create_in_ram(schema);
        let mut writer = index
            .writer_with_num_threads(1, MEMORY_BUDGET_NUM_BYTES_MIN)
            .unwrap();
        // rows are stored newest first, matching the descending doc_id
        // ranking assumption of handle_simple_select
        for ts in [100i64, 90, 80, 70] {
            writer.add_document(tantivy::doc!(ts_field => ts)).unwrap();
        }
        writer.commit().unwrap();
        let searcher = index.reader().unwrap().searcher();

        let result = TantivyResult::handle_simple_select(
            &searcher,
            Box::new(tantivy::query::AllQuery),
            2,
            false,
        )
        .unwrap();
        match result {
            TantivyResult::SelectCandidates(candidates) => {
                let mut candidates = (*candidates).clone();
                candidates.sort_unstable();
                assert_eq!(candidates, vec![(90, 1), (100, 0)]);
            }
            other => panic!("expected SelectCandidates, got {other:?}"),
        }

        // ascending order picks the highest doc ids (oldest rows)
        let result = TantivyResult::handle_simple_select(
            &searcher,
            Box::new(tantivy::query::AllQuery),
            2,
            true,
        )
        .unwrap();
        match result {
            TantivyResult::SelectCandidates(candidates) => {
                let mut candidates = (*candidates).clone();
                candidates.sort_unstable();
                assert_eq!(candidates, vec![(70, 3), (80, 2)]);
            }
            other => panic!("expected SelectCandidates, got {other:?}"),
        }
    }

    #[test]
    fn test_handle_simple_select_limits_term_matches_in_timestamp_order() {
        let mut schema = tantivy::schema::SchemaBuilder::new();
        let ts_field = schema.add_i64_field(TIMESTAMP_COL_NAME, tantivy::schema::FAST);
        let svc_field = schema.add_text_field("svc", tantivy::schema::STRING);
        let index = tantivy::index::Index::create_in_ram(schema.build());
        let mut writer = index.writer_with_num_threads(1, 15_000_000).unwrap();
        for (ts, svc) in [
            (100i64, "web"),
            (90, "api"),
            (80, "web"),
            (70, "api"),
            (60, "web"),
            (50, "api"),
            (40, "web"),
        ] {
            writer
                .add_document(tantivy::doc!(ts_field => ts, svc_field => svc))
                .unwrap();
        }
        writer.commit().unwrap();
        let searcher = index.reader().unwrap().searcher();

        for (ascend, expected) in [(false, [(90, 1), (70, 3)]), (true, [(50, 5), (70, 3)])] {
            let query = tantivy::query::TermQuery::new(
                tantivy::Term::from_field_text(svc_field, "api"),
                tantivy::schema::IndexRecordOption::Basic,
            );
            let result =
                TantivyResult::handle_simple_select(&searcher, Box::new(query), 2, ascend).unwrap();
            let TantivyResult::SelectCandidates(candidates) = result else {
                panic!("expected candidates, got {result:?}");
            };
            assert_eq!(candidates.as_slice(), expected, "ascend={ascend}");
        }
    }

    #[test]
    fn test_handle_simple_distinct_skips_null_terms() {
        use crate::index::{Condition, IndexCondition};

        let mut schema_builder = tantivy::schema::SchemaBuilder::new();
        let svc_field = schema_builder.add_text_field("svc", tantivy::schema::STRING);
        let index = tantivy::index::Index::create_in_ram(schema_builder.build());
        let mut writer = index.writer_with_num_threads(1, 15_000_000).unwrap();
        // null values are indexed as empty strings (see tantivy_utils index_builder)
        for svc in ["", "ziox", "", "ingress-nginx"] {
            writer
                .add_document(tantivy::doc!(svc_field => svc))
                .unwrap();
        }
        writer.commit().unwrap();
        let searcher = index.reader().unwrap().searcher();

        let mut condition = IndexCondition::new(Vec::new());
        condition.add_condition(Condition::All());
        let result =
            TantivyResult::handle_simple_distinct(&searcher, &condition, "svc", 10, true).unwrap();
        match result {
            TantivyResult::Distinct(values) => {
                assert_eq!(
                    values,
                    HashSet::from(["ingress-nginx".to_string(), "ziox".to_string()])
                );
            }
            other => panic!("expected Distinct, got {other:?}"),
        }
    }

    #[test]
    fn test_handle_simple_select_missing_timestamp_returns_error() {
        let mut schema_builder = tantivy::schema::SchemaBuilder::new();
        schema_builder.add_i64_field(TIMESTAMP_COL_NAME, tantivy::schema::FAST);
        let index = tantivy::index::Index::create_in_ram(schema_builder.build());
        let mut writer = index.writer_with_num_threads(1, 15_000_000).unwrap();
        writer.add_document(tantivy::doc!()).unwrap();
        writer.commit().unwrap();
        let searcher = index.reader().unwrap().searcher();

        let error = TantivyResult::handle_simple_select(
            &searcher,
            Box::new(tantivy::query::AllQuery),
            1,
            false,
        )
        .unwrap_err();
        assert!(
            error
                .to_string()
                .contains("missing _timestamp fast-field value for doc_id 0")
        );
    }

    #[test]
    fn test_select_candidates_memory_size() {
        let result = TantivyResult::SelectCandidates(Arc::new(vec![(100i64, 1u32), (99, 2)]));
        assert!(result.get_memory_size() >= 2 * std::mem::size_of::<(i64, u32)>());
    }

    #[test]
    fn test_tantivy_result_get_memory_size_count() {
        let result = TantivyResult::Count(12345);
        let memory_size = result.get_memory_size();

        assert_eq!(memory_size, std::mem::size_of::<usize>());
    }

    #[test]
    fn test_tantivy_result_get_memory_size_histogram() {
        let histogram = vec![10u64, 20u64, 30u64, 40u64];
        let result = TantivyResult::Histogram(histogram);
        let memory_size = result.get_memory_size();

        // Should include Vec overhead + capacity * size_of(u64)
        assert!(memory_size > 0);
        assert!(memory_size >= std::mem::size_of::<Vec<u64>>());
    }

    #[test]
    fn test_tantivy_result_get_memory_size_top_n() {
        let top_n = vec![
            (vec!["term1".to_string()], 100u64),
            (vec!["term2".to_string(), "sub1".to_string()], 200u64),
            (vec!["term3".to_string(), "sub2".to_string()], 150u64),
        ];
        let result = TantivyResult::TopN(top_n);
        let memory_size = result.get_memory_size();

        // Should include Vec overhead + string capacities + u64 sizes
        assert!(memory_size > 0);
        assert!(memory_size >= std::mem::size_of::<Vec<(Vec<String>, u64)>>());
    }

    #[test]
    fn test_tantivy_result_get_memory_size_distinct() {
        let mut distinct = HashSet::new();
        distinct.insert("value1".to_string());
        distinct.insert("value2".to_string());
        distinct.insert("value3".to_string());

        let result = TantivyResult::Distinct(distinct);
        let memory_size = result.get_memory_size();

        // Should include HashSet overhead + string capacities
        assert!(memory_size > 0);
        assert!(memory_size >= std::mem::size_of::<HashSet<String>>());
    }

    #[test]
    fn test_memory_size_edge_cases() {
        // Test with empty collections
        let result = TantivyResult::RowIdsSelection(Arc::new(BooleanBuffer::new_unset(0)));
        let memory_size = result.get_memory_size();
        assert_eq!(memory_size, std::mem::size_of::<BooleanBuffer>());

        let result = TantivyResult::RowIds(Vec::new());
        let memory_size = result.get_memory_size();
        assert!(memory_size >= std::mem::size_of::<Vec<u32>>());

        let result = TantivyResult::Histogram(vec![]);
        let memory_size = result.get_memory_size();
        assert!(memory_size >= std::mem::size_of::<Vec<u64>>());

        let result = TantivyResult::TopN(vec![]);
        let memory_size = result.get_memory_size();
        assert_eq!(memory_size, std::mem::size_of::<Vec<(String, u64)>>());

        let result = TantivyResult::Distinct(HashSet::new());
        let memory_size = result.get_memory_size();
        assert_eq!(memory_size, std::mem::size_of::<HashSet<String>>());
    }
}

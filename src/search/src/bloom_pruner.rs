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

//! Search-side bloom prune layer — transposed (block-major) read.
//! Any fetch, parse, or missing-field error falls back to keeping the affected files.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use config::meta::stream::{FileKey, StreamType};
use futures::stream::{self, StreamExt};
use infra::bloom::{
    BLOOM_FOOTER_CACHE, BloomReader,
    path::bloom_path,
    sbbf::{BLOCK_BYTES, check_block_with_mask, mask_from_hash},
};
use object_store::{GetOptions, GetRange};

use super::index::{Condition, IndexCondition};

/// Initial tail probe size; larger footers trigger a second exact read.
const BLOOM_SUFFIX_PROBE_BYTES: u64 = 16 * 1024;
/// Past this term count, combined SBBF FPP approaches 1 and range fetches scan most of the matrix.
const MAX_BLOOM_PREDICATE_TERMS: usize = 128;

/// Disjunction of `field = value` terms; files pass if any term is "maybe" or has no bloom info.
struct Predicate {
    terms: Vec<Term>,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Term {
    field: Arc<str>,
    value: String,
}

struct TermCheck {
    field_idx: usize,
    fetch_idx: usize,
    mask: [u32; 8],
}

struct ResolvedTerm {
    field_idx: usize,
    range: std::ops::Range<u64>,
    mask: [u32; 8],
}

struct GroupPlan {
    ranges: Vec<std::ops::Range<u64>>,
    fields: Vec<Arc<str>>,
    predicates: Vec<Vec<TermCheck>>,
    had_skipped_predicate: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FileVerdict {
    Hit,
    NoInfo,
    Drop,
}

enum GroupResult {
    Ok(Vec<(usize, FileVerdict)>),
    Err(String, FetchError),
}

/// Folded into a warning and keep-all in `prune`; bloom failures never fail a query.
#[derive(Debug, thiserror::Error)]
enum FetchError {
    #[error("object store: {0}")]
    Store(#[from] object_store::Error),
    #[error("bloom parse: {0:?}")]
    Parse(infra::bloom::ReadError),
    #[error("row count mismatch: expected {expected} got {got}")]
    RowMismatch { expected: usize, got: usize },
}

/// Prunes `files` using bloom-decidable parts of `index_condition`.
/// Files with `bloom_ver == 0` or missing bloom info are always kept.
pub async fn prune(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    files: Vec<FileKey>,
    index_condition: &IndexCondition,
    bloom_indexed_fields: Vec<String>,
) -> Vec<FileKey> {
    let bloom_indexed_fields = bloom_indexed_fields.into_iter().collect::<HashSet<_>>();
    let predicates = collect_decidable(index_condition, &bloom_indexed_fields);
    if predicates.is_empty() {
        return files;
    }
    let predicates = predicates.as_slice();

    // 1. Split files by whether they have a bloom_ver assigned.
    let total_input = files.len();
    let mut without_bloom: Vec<FileKey> = Vec::new();
    let mut with_bloom: Vec<FileKey> = Vec::with_capacity(files.len());
    for f in files {
        if f.meta.bloom_ver == 0 {
            without_bloom.push(f);
        } else {
            with_bloom.push(f);
        }
    }
    if with_bloom.is_empty() {
        log::warn!(
            "[trace_id {trace_id}] search->bloom: stream {org_id}/{stream_type}/{stream_name}, \
             all {total_input} files have bloom_ver=0 — no `.bf` covers any of them. \
             Likely causes: compactor hasn't built `.bf` for this hour yet, or these files \
             produced no blooms (target field not in tantivy schema at build time, or \
             index_size=0). Falling through, no pruning applied."
        );
        return without_bloom;
    }
    log::info!(
        "[trace_id {trace_id}] search->bloom: stream {org_id}/{stream_type}/{stream_name}, \
         input={total_input} (with_bloom={}, without_bloom={}), \
         predicates=[{}]",
        with_bloom.len(),
        without_bloom.len(),
        predicates
            .iter()
            .map(describe_predicate)
            .collect::<Vec<_>>()
            .join(", ")
    );

    // 2. Group by (date, bloom_ver) — one .bf per group.
    type Group = (String, i64);
    let mut groups: HashMap<Group, Vec<usize>> = HashMap::new();
    let mut date_for: Vec<Option<String>> = vec![None; with_bloom.len()];
    for (i, f) in with_bloom.iter().enumerate() {
        let date = match config::utils::parquet::parse_file_key_columns(&f.key) {
            Ok((_, d, _)) => d,
            Err(_) => continue,
        };
        date_for[i] = Some(date.clone());
        groups.entry((date, f.meta.bloom_ver)).or_default().push(i);
    }

    // 3. Plan per-group work. With the transposed layout the fetch unit is one block-row per
    //    (predicate, value) — shared by every file in the group — so we just carry the group's file
    //    indices.
    struct GroupSpec {
        group: Group,
        account: String,
        path: String,
        file_idxs: Vec<usize>,
    }
    let specs: Vec<GroupSpec> = groups
        .into_iter()
        .map(|((date, ver), idxs)| {
            let path = bloom_path(org_id, stream_type, stream_name, &date, ver);
            let account = infra::storage::get_account(org_id, &path).unwrap_or_default();
            GroupSpec {
                group: (date, ver),
                account,
                path,
                file_idxs: idxs,
            }
        })
        .collect();

    // 4. Run each group: fetch footer → compute 32-byte ranges → batched range GETs → run
    //    check_block per target. Outer concurrency is config-driven.
    let total_groups = specs.len();
    let with_bloom_ref = &with_bloom;
    let concurrency = bloom_prefetch_concurrency();
    let results: Vec<(Group, GroupResult)> = stream::iter(specs)
        .map(|spec| async move {
            let group = spec.group.clone();
            let res = run_group(
                trace_id,
                &spec.account,
                &spec.path,
                &spec.file_idxs,
                predicates,
                with_bloom_ref,
            )
            .await;
            (group, res)
        })
        .buffer_unordered(concurrency)
        .collect()
        .await;

    let mut verdicts: Vec<Option<FileVerdict>> = vec![None; with_bloom.len()];
    for (_, result) in &results {
        match result {
            GroupResult::Ok(group_verdicts) => {
                for &(file_idx, verdict) in group_verdicts {
                    verdicts[file_idx] = Some(verdict);
                }
            }
            GroupResult::Err(path, e) => {
                log::warn!(
                    "[trace_id {trace_id}] search->bloom: group `{path}` failed: {e}; keeping its files"
                );
            }
        }
    }

    let mut kept = without_bloom;
    let mut kept_no_info = 0usize;
    let mut kept_predicate_hit = 0usize;
    let mut dropped = 0usize;
    let mut kept_unparseable_key = 0usize;
    let mut kept_bucket_failed = 0usize;
    for (idx, f) in with_bloom.into_iter().enumerate() {
        if date_for[idx].is_none() {
            kept_unparseable_key += 1;
            kept.push(f);
            continue;
        }
        let Some(verdict) = verdicts[idx] else {
            kept_bucket_failed += 1;
            kept.push(f);
            continue;
        };
        match verdict {
            FileVerdict::Hit => {
                kept_predicate_hit += 1;
                kept.push(f);
            }
            FileVerdict::NoInfo => {
                kept_no_info += 1;
                kept.push(f);
            }
            FileVerdict::Drop => dropped += 1,
        }
    }
    log::info!(
        "[trace_id {trace_id}] search->bloom: stream {org_id}/{stream_type}/{stream_name}, \
         groups={total_groups}, input={total_input}, kept={} \
         (predicate_hit={kept_predicate_hit}, no_info={kept_no_info}, \
         bucket_failed={kept_bucket_failed}, unparseable_key={kept_unparseable_key}, \
         no_bloom={}), dropped={dropped}",
        kept.len(),
        kept.len() - kept_predicate_hit - kept_no_info - kept_bucket_failed - kept_unparseable_key
    );
    kept
}

fn bloom_prefetch_concurrency() -> usize {
    config::get_config().limit.query_thread_num.max(1)
}

async fn run_group(
    trace_id: &str,
    account: &str,
    path: &str,
    file_idxs: &[usize],
    predicates: &[Predicate],
    with_bloom: &[FileKey],
) -> GroupResult {
    let (total_size, suffix) = match get_footer_suffix(account, path).await {
        Ok(x) => x,
        Err(e) => return GroupResult::Err(path.to_string(), e),
    };
    let reader = match BloomReader::parse_suffix(&suffix, total_size) {
        Ok(r) => r,
        Err(e) => return GroupResult::Err(path.to_string(), FetchError::Parse(e)),
    };

    let plan = plan_group(&reader, predicates);
    if plan.ranges.is_empty() {
        let footer_fields: Vec<&str> = reader.fields().collect();
        let requested_fields: Vec<&str> = predicates
            .iter()
            .flat_map(|p| p.terms.iter().map(|t| t.field.as_ref()))
            .collect();
        log::warn!(
            "[trace_id {trace_id}] search->bloom: group `{path}`: no rows resolved — \
             footer fields=[{}], requested=[{}]. Likely cause: stream \
             `bloom_filter_fields ∩ index_fields` at build time differed from the queried \
             field. Keeping all files in this group.",
            footer_fields.join(", "),
            requested_fields.join(", "),
        );
        return GroupResult::Ok(
            file_idxs
                .iter()
                .map(|&idx| (idx, FileVerdict::NoInfo))
                .collect(),
        );
    }

    let fetched = match infra::cache::storage::get_ranges(account, &path.into(), &plan.ranges).await
    {
        Ok(v) => v,
        Err(e) => return GroupResult::Err(path.to_string(), FetchError::Store(e)),
    };
    if fetched.len() != plan.ranges.len() {
        return GroupResult::Err(
            path.to_string(),
            FetchError::RowMismatch {
                expected: plan.ranges.len(),
                got: fetched.len(),
            },
        );
    }

    GroupResult::Ok(evaluate_group(
        &reader, &plan, &fetched, file_idxs, with_bloom,
    ))
}

/// Drops predicates with any field absent from `reader` (always `NoInfo`) and sorts/dedups ranges
/// so storage can coalesce reads without duplicate fetches.
fn plan_group(reader: &BloomReader, predicates: &[Predicate]) -> GroupPlan {
    let mut fields: Vec<Arc<str>> = Vec::new();
    let mut field_to_idx: HashMap<Arc<str>, usize> = HashMap::new();
    let mut ranges: Vec<std::ops::Range<u64>> = Vec::new();
    let mut pred_specs: Vec<Vec<ResolvedTerm>> = Vec::new();
    let mut had_skipped_predicate = false;

    for pred in predicates {
        let mut resolved = Vec::with_capacity(pred.terms.len());
        let mut all_present = true;
        for term in &pred.terms {
            let Some((range, hash)) = reader.row_range(&term.field, term.value.as_bytes()) else {
                all_present = false;
                break;
            };
            resolved.push((term.field.clone(), range, mask_from_hash(hash)));
        }
        if !all_present {
            had_skipped_predicate = true;
            continue;
        }
        let mut spec = Vec::with_capacity(resolved.len());
        for (field, range, mask) in resolved {
            let field_idx = *field_to_idx.entry(field.clone()).or_insert_with(|| {
                let idx = fields.len();
                fields.push(field);
                idx
            });
            ranges.push(range.clone());
            spec.push(ResolvedTerm {
                field_idx,
                range,
                mask,
            });
        }
        pred_specs.push(spec);
    }

    ranges.sort_unstable_by_key(|r| (r.start, r.end));
    ranges.dedup();
    let predicates = pred_specs
        .into_iter()
        .map(|spec| {
            spec.into_iter()
                .map(|term| {
                    // Every `range` was pushed into `ranges` before sorting/deduping.
                    let fetch_idx = ranges
                        .binary_search_by_key(&(term.range.start, term.range.end), |r| {
                            (r.start, r.end)
                        })
                        .unwrap();
                    TermCheck {
                        field_idx: term.field_idx,
                        fetch_idx,
                        mask: term.mask,
                    }
                })
                .collect()
        })
        .collect();

    GroupPlan {
        ranges,
        fields,
        predicates,
        had_skipped_predicate,
    }
}

fn evaluate_group<B: AsRef<[u8]>>(
    reader: &BloomReader,
    plan: &GroupPlan,
    fetched: &[B],
    file_idxs: &[usize],
    with_bloom: &[FileKey],
) -> Vec<(usize, FileVerdict)> {
    let mut verdicts = Vec::with_capacity(file_idxs.len());
    let mut cols: Vec<Option<usize>> = Vec::with_capacity(plan.fields.len());
    for &file_idx in file_idxs {
        let file_id = with_bloom[file_idx].id as u64;
        cols.clear();
        for field in &plan.fields {
            cols.push(reader.column_index(field, file_id));
        }
        let mut saw_no_info = plan.had_skipped_predicate;
        let mut dropped = false;
        for pred in &plan.predicates {
            let mut matched_or_unknown = false;
            for term in pred {
                let Some(col) = cols[term.field_idx] else {
                    saw_no_info = true;
                    matched_or_unknown = true;
                    break;
                };
                let off = col * BLOCK_BYTES;
                let Some(block) = fetched[term.fetch_idx].as_ref().get(off..off + BLOCK_BYTES)
                else {
                    saw_no_info = true;
                    matched_or_unknown = true;
                    break;
                };
                // `get` returned exactly BLOCK_BYTES bytes, so the conversion cannot fail.
                let block: &[u8; BLOCK_BYTES] = block.try_into().unwrap();
                if check_block_with_mask(block, &term.mask) {
                    matched_or_unknown = true;
                    break;
                }
            }
            if !matched_or_unknown {
                dropped = true;
                break;
            }
        }
        let verdict = if dropped {
            FileVerdict::Drop
        } else if saw_no_info {
            FileVerdict::NoInfo
        } else {
            FileVerdict::Hit
        };
        verdicts.push((file_idx, verdict));
    }
    verdicts
}

fn describe_predicate(p: &Predicate) -> String {
    let mut fields: Vec<&str> = p.terms.iter().map(|t| t.field.as_ref()).collect();
    fields.dedup();
    format!("{}({})", fields.join("|"), p.terms.len())
}

/// Footer suffix retrieval: footer cache → suffix-range GET on miss.
/// Returns (total_size, suffix_bytes) in both branches.
///
/// Two-step read: the first probe pulls a fixed tail
/// (`BLOOM_SUFFIX_PROBE_BYTES`), which covers the whole footer for the common
/// case (few fields / a few hundred files). When the footer is bigger than
/// the probe — many bloom fields, or a large `max_files_per_bf` — we re-read
/// exactly `footer_len + 8` from the tail so a big `.bf` still prunes instead
/// of silently falling back to keep-all.
async fn get_footer_suffix(account: &str, path: &str) -> Result<(u64, bytes::Bytes), FetchError> {
    if let Some((total, suffix)) = BLOOM_FOOTER_CACHE.get(path) {
        return Ok((total, suffix));
    }

    let (total, suffix) = fetch_suffix(account, path, BLOOM_SUFFIX_PROBE_BYTES).await?;
    let suffix = match footer_shortfall(&suffix, total) {
        Some(needed) => fetch_suffix(account, path, needed).await?.1,
        None => suffix,
    };

    BLOOM_FOOTER_CACHE.put(path.to_string(), total, suffix.clone());
    Ok((total, suffix))
}

/// One `Suffix(n)` GET. Returns (total_file_size, suffix_bytes).
async fn fetch_suffix(
    account: &str,
    path: &str,
    n: u64,
) -> Result<(u64, bytes::Bytes), FetchError> {
    let opts = GetOptions {
        range: Some(GetRange::Suffix(n)),
        ..Default::default()
    };
    let res = infra::cache::storage::get_opts(account, &path.into(), opts).await?;
    let total = res.meta.size;
    let suffix = res.bytes().await?;
    Ok((total, suffix))
}

/// If the footer doesn't fully fit in `suffix`, return how many trailing
/// bytes to re-read (`footer_len + footer_len_field + magic`). The last 8
/// bytes of any `.bf` are `footer_len(4) + MAGIC(4)`, and the probe always
/// includes them, so we can read `footer_len` here. Returns `None` when the
/// footer already fits, the suffix is too short to hold the trailer, or
/// `footer_len` is implausible (corrupt) — let `parse_suffix` reject those.
fn footer_shortfall(suffix: &[u8], total: u64) -> Option<u64> {
    let n = suffix.len();
    if n < 8 {
        return None;
    }
    let footer_len = u32::from_le_bytes(suffix[n - 8..n - 4].try_into().ok()?) as u64;
    let needed = footer_len + 8;
    if needed <= n as u64 || needed > total {
        return None;
    }
    Some(needed)
}

/// Pull the bloom-decidable predicates out of a top-level `IndexCondition`.
///
/// Each top-level (AND'd) condition is run through [`try_predicate`]; those
/// that fold cleanly become bloom checks, the rest are silently skipped (the
/// affected files pass the bloom step untouched).
///
/// `bloom_indexed_fields` is the stream's `bloom_filter_fields ∩ index_fields`
/// — passing an unrelated field would just waste IO on guaranteed misses.
fn collect_decidable(
    cond: &IndexCondition,
    bloom_indexed_fields: &HashSet<String>,
) -> Vec<Predicate> {
    cond.conditions
        .iter()
        .filter_map(|c| try_predicate(c, bloom_indexed_fields))
        .collect()
}

/// Drops an `Or` if any branch is undecidable, since partial OR pruning would drop matching files.
fn try_predicate(cond: &Condition, bloom_indexed_fields: &HashSet<String>) -> Option<Predicate> {
    let mut terms = Vec::new();
    collect_terms(cond, bloom_indexed_fields, &mut terms)?;
    terms.sort();
    terms.dedup();
    if terms.len() > MAX_BLOOM_PREDICATE_TERMS {
        return None;
    }
    Some(Predicate { terms })
}

fn collect_terms(
    cond: &Condition,
    bloom_indexed_fields: &HashSet<String>,
    terms: &mut Vec<Term>,
) -> Option<()> {
    match cond {
        Condition::Equal(field, value) if bloom_indexed_fields.contains(field) => {
            terms.push(Term {
                field: Arc::from(field.as_str()),
                value: value.clone(),
            });
            Some(())
        }
        Condition::In(field, values, false)
            if bloom_indexed_fields.contains(field) && !values.is_empty() =>
        {
            let field: Arc<str> = Arc::from(field.as_str());
            terms.extend(values.iter().map(|value| Term {
                field: field.clone(),
                value: value.clone(),
            }));
            Some(())
        }
        Condition::Or(items) if !items.is_empty() => items
            .iter()
            .try_for_each(|item| collect_terms(item, bloom_indexed_fields, terms)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use config::meta::stream::{FileKey, FileMeta};
    use infra::bloom::{BloomBuilder, BloomReader, BloomWriter};

    use super::*;

    const TRACE_AND_CONVERSATION: [&str; 2] = ["trace_id", "gen_ai_conversation_id"];

    fn fk(key: &str, bloom_ver: i64) -> FileKey {
        let mut k = FileKey::new(0, "default".into(), key.into(), FileMeta::default(), false);
        k.meta.bloom_ver = bloom_ver;
        k
    }

    fn fields(names: &[&str]) -> HashSet<String> {
        names.iter().map(|s| s.to_string()).collect()
    }

    fn cond(conditions: Vec<Condition>) -> IndexCondition {
        let mut c = IndexCondition::new(Vec::new());
        for x in conditions {
            c.add_condition(x);
        }
        c
    }

    fn single_field_values(p: &Predicate, field: &str) -> Vec<String> {
        assert!(
            p.terms.iter().all(|t| t.field.as_ref() == field),
            "{:?}",
            p.terms
        );
        p.terms.iter().map(|t| t.value.clone()).collect()
    }

    fn eq(field: &str, value: &str) -> Condition {
        Condition::Equal(field.into(), value.into())
    }

    fn term(field: &str, value: &str) -> Term {
        Term {
            field: Arc::from(field),
            value: value.into(),
        }
    }

    // ---- collect_decidable dispatch ----

    #[test]
    fn test_collect_equal_on_indexed_field() {
        let c = cond(vec![Condition::Equal("trace_id".into(), "abc".into())]);
        let p = collect_decidable(&c, &fields(&["trace_id"]));
        assert_eq!(p.len(), 1);
        assert_eq!(
            single_field_values(&p[0], "trace_id"),
            vec!["abc".to_string()]
        );
    }

    #[test]
    fn test_collect_skips_non_indexed_field() {
        let c = cond(vec![Condition::Equal("body".into(), "abc".into())]);
        assert!(collect_decidable(&c, &fields(&["trace_id"])).is_empty());
    }

    #[test]
    fn test_collect_positive_in() {
        let c = cond(vec![Condition::In(
            "trace_id".into(),
            vec!["a".into(), "b".into()],
            false,
        )]);
        let p = collect_decidable(&c, &fields(&["trace_id"]));
        assert_eq!(p.len(), 1);
        assert_eq!(
            single_field_values(&p[0], "trace_id"),
            vec!["a".to_string(), "b".to_string()]
        );
    }

    #[test]
    fn test_collect_skips_empty_and_negated_in() {
        let empty = cond(vec![Condition::In("trace_id".into(), vec![], false)]);
        assert!(collect_decidable(&empty, &fields(&["trace_id"])).is_empty());
        let negated = cond(vec![Condition::In(
            "trace_id".into(),
            vec!["a".into()],
            true,
        )]);
        assert!(collect_decidable(&negated, &fields(&["trace_id"])).is_empty());
    }

    #[test]
    fn test_collect_skips_negation_and_strmatch() {
        let c = cond(vec![
            Condition::NotEqual("trace_id".into(), "abc".into()),
            Condition::StrMatch("trace_id".into(), "abc".into(), true),
        ]);
        assert!(collect_decidable(&c, &fields(&["trace_id"])).is_empty());
    }

    // ---- same-field Or folding ----

    #[test]
    fn test_collect_same_field_or_of_equals_flattens() {
        // `trace_id = b OR trace_id = a` → one Predicate, values sorted+deduped
        // (semantically `trace_id IN (a, b)`).
        let c = cond(vec![Condition::Or(vec![
            Condition::Equal("trace_id".into(), "b".into()),
            Condition::Equal("trace_id".into(), "a".into()),
        ])]);
        let p = collect_decidable(&c, &fields(&["trace_id"]));
        assert_eq!(p.len(), 1);
        assert_eq!(
            single_field_values(&p[0], "trace_id"),
            vec!["a".to_string(), "b".to_string()]
        );
    }

    #[test]
    fn test_collect_same_field_or_mixed_eq_and_in_flattens() {
        // `trace_id = a OR trace_id IN (b, c)` → one Predicate { values: [a, b, c] }
        let c = cond(vec![Condition::Or(vec![
            Condition::Equal("trace_id".into(), "a".into()),
            Condition::In("trace_id".into(), vec!["b".into(), "c".into()], false),
        ])]);
        let p = collect_decidable(&c, &fields(&["trace_id"]));
        assert_eq!(p.len(), 1);
        assert_eq!(
            single_field_values(&p[0], "trace_id"),
            vec!["a".to_string(), "b".to_string(), "c".to_string()]
        );
    }

    #[test]
    fn test_collect_nested_or_chain_flattens() {
        // (trace_id = 1 OR trace_id = 2) OR trace_id = 3 → one Predicate.
        let inner = Condition::Or(vec![
            Condition::Equal("trace_id".into(), "1".into()),
            Condition::Equal("trace_id".into(), "2".into()),
        ]);
        let outer = Condition::Or(vec![inner, Condition::Equal("trace_id".into(), "3".into())]);
        let p = collect_decidable(&cond(vec![outer]), &fields(&["trace_id"]));
        assert_eq!(p.len(), 1);
        assert_eq!(
            single_field_values(&p[0], "trace_id"),
            vec!["1".to_string(), "2".to_string(), "3".to_string()]
        );
    }

    #[test]
    fn test_collect_or_dedups_values() {
        // `trace_id = a OR trace_id IN (a, b)` → values = [a, b], one row each.
        let c = cond(vec![Condition::Or(vec![
            Condition::Equal("trace_id".into(), "a".into()),
            Condition::In("trace_id".into(), vec!["a".into(), "b".into()], false),
        ])]);
        let p = collect_decidable(&c, &fields(&["trace_id"]));
        assert_eq!(p.len(), 1);
        assert_eq!(
            single_field_values(&p[0], "trace_id"),
            vec!["a".to_string(), "b".to_string()]
        );
    }

    #[test]
    fn test_collect_cross_field_or_folds_into_one_predicate() {
        let c = cond(vec![Condition::Or(vec![
            eq("trace_id", "a"),
            Condition::Or(vec![
                eq("service", "x"),
                Condition::In("trace_id".into(), vec!["b".into()], false),
            ]),
        ])]);
        let p = collect_decidable(&c, &fields(&["trace_id", "service"]));
        assert_eq!(p.len(), 1);
        assert_eq!(
            p[0].terms,
            vec![
                term("service", "x"),
                term("trace_id", "a"),
                term("trace_id", "b")
            ]
        );
    }

    #[test]
    fn test_collect_or_with_an_undecidable_branch_is_dropped() {
        // Pruning on the decidable branches alone would drop files only the other branch matches.
        let undecidable = [
            eq("body", "unindexed"),
            Condition::NotEqual("service".into(), "x".into()),
            Condition::Not(Box::new(eq("service", "x"))),
            Condition::StrMatch("service".into(), "x".into(), true),
            Condition::In("service".into(), vec!["x".into()], true),
            Condition::In("service".into(), vec![], false),
            Condition::And(vec![eq("service", "x"), eq("trace_id", "b")]),
            Condition::MatchAll("x".into()),
            Condition::Or(vec![]),
        ];
        for branch in undecidable {
            let c = cond(vec![Condition::Or(vec![
                eq("trace_id", "a"),
                branch.clone(),
            ])]);
            assert!(
                collect_decidable(&c, &fields(&["trace_id", "service"])).is_empty(),
                "{branch:?}"
            );
        }
        assert!(
            collect_decidable(&cond(vec![Condition::Or(vec![])]), &fields(&["trace_id"]))
                .is_empty()
        );
    }

    #[test]
    fn test_collect_skips_predicate_above_max_terms() {
        let exact: Vec<String> = (0..MAX_BLOOM_PREDICATE_TERMS)
            .map(|i| format!("t-{i}"))
            .collect();
        let mut over = exact.clone();
        over.push("t-overflow".to_string());
        let mut deduped = exact.clone();
        deduped.extend(exact.clone());

        assert_eq!(
            collect_decidable(
                &cond(vec![Condition::In("trace_id".into(), exact, false)]),
                &fields(&["trace_id"])
            )
            .len(),
            1
        );
        assert!(
            collect_decidable(
                &cond(vec![Condition::In("trace_id".into(), over, false)]),
                &fields(&["trace_id"])
            )
            .is_empty()
        );
        assert_eq!(
            collect_decidable(
                &cond(vec![Condition::In("trace_id".into(), deduped, false)]),
                &fields(&["trace_id"])
            )
            .len(),
            1
        );
    }

    #[test]
    fn test_collect_or_with_negated_in_skipped() {
        // Any leaf we can't fold (here a negated In) collapses the whole Or.
        let c = cond(vec![Condition::Or(vec![
            Condition::Equal("trace_id".into(), "a".into()),
            Condition::In("trace_id".into(), vec!["b".into()], true),
        ])]);
        assert!(collect_decidable(&c, &fields(&["trace_id"])).is_empty());
    }

    #[test]
    fn test_collect_or_on_non_indexed_field_skipped() {
        // Both branches positive Eq on the same name, but the field is not in
        // the bloom-indexed set — leaves fold to None, whole Or is dropped.
        let c = cond(vec![Condition::Or(vec![
            Condition::Equal("body".into(), "a".into()),
            Condition::Equal("body".into(), "b".into()),
        ])]);
        assert!(collect_decidable(&c, &fields(&["trace_id"])).is_empty());
    }

    #[test]
    fn test_collect_or_alongside_and_top_level() {
        // Top-level AND of (same-field Or) + (Equal on a different bloom field):
        // both produce a Predicate; pruner ANDs them.
        let c = cond(vec![
            Condition::Or(vec![
                Condition::Equal("trace_id".into(), "a".into()),
                Condition::Equal("trace_id".into(), "b".into()),
            ]),
            Condition::Equal("user_id".into(), "u-1".into()),
        ]);
        let p = collect_decidable(&c, &fields(&["trace_id", "user_id"]));
        assert_eq!(p.len(), 2);
        let trace = p
            .iter()
            .find(|p| p.terms[0].field.as_ref() == "trace_id")
            .unwrap();
        assert_eq!(
            single_field_values(trace, "trace_id"),
            vec!["a".to_string(), "b".to_string()]
        );
        let user = p
            .iter()
            .find(|p| p.terms[0].field.as_ref() == "user_id")
            .unwrap();
        assert_eq!(
            single_field_values(user, "user_id"),
            vec!["u-1".to_string()]
        );
    }

    #[test]
    fn test_collect_multiple_top_level_ands() {
        // Top-level AND: each prunable predicate is picked; non-prunable ones
        // (here the NotEqual) are ignored.
        let c = cond(vec![
            Condition::Equal("trace_id".into(), "x".into()),
            Condition::NotEqual("body".into(), "noise".into()),
            Condition::Equal("user_id".into(), "u-1".into()),
        ]);
        let p = collect_decidable(&c, &fields(&["trace_id", "user_id"]));
        assert_eq!(p.len(), 2);
        assert!(p.iter().any(|x| x.terms[0].field.as_ref() == "trace_id"));
        assert!(p.iter().any(|x| x.terms[0].field.as_ref() == "user_id"));
    }

    fn sample_bf() -> (Vec<u8>, BloomReader, Vec<FileKey>) {
        let nb = infra::bloom::num_blocks_for(100, 0.01);
        let mut bb = BloomBuilder::new();
        let rows: [(u64, &str, Option<&str>); 4] = [
            (1, "t1", Some("s-other-1")),
            (2, "t-other-2", Some("s1")),
            (3, "t-other-3", Some("s-other-3")),
            (4, "t-other-4", None),
        ];
        for (id, trace, conversation) in rows {
            let i = bb.begin_with_blocks(id, "trace_id", nb);
            bb.insert(i, trace.as_bytes());
            if let Some(conversation) = conversation {
                let i = bb.begin_with_blocks(id, "gen_ai_conversation_id", nb);
                bb.insert(i, conversation.as_bytes());
            }
        }
        let blob = BloomWriter::serialize(bb.finish()).unwrap();
        let reader = BloomReader::parse(&blob).unwrap();
        let files: Vec<FileKey> = rows
            .iter()
            .map(|(id, ..)| {
                FileKey::new(
                    *id as i64,
                    "default".into(),
                    String::new(),
                    FileMeta::default(),
                    false,
                )
            })
            .collect();
        (blob, reader, files)
    }

    fn evaluate_sample(
        conditions: Vec<Condition>,
        bloom_fields: &[&str],
    ) -> (GroupPlan, Vec<FileVerdict>) {
        let (blob, reader, files) = sample_bf();
        let predicates = collect_decidable(&cond(conditions), &fields(bloom_fields));
        let plan = plan_group(&reader, &predicates);
        let fetched: Vec<&[u8]> = plan
            .ranges
            .iter()
            .map(|r| &blob[r.start as usize..r.end as usize])
            .collect();
        let idxs: Vec<usize> = (0..files.len()).collect();
        let verdicts = if plan.ranges.is_empty() {
            vec![FileVerdict::NoInfo; files.len()]
        } else {
            evaluate_group(&reader, &plan, &fetched, &idxs, &files)
                .into_iter()
                .map(|(_, v)| v)
                .collect()
        };
        (plan, verdicts)
    }

    fn kept_files(conditions: Vec<Condition>, bloom_fields: &[&str]) -> Vec<bool> {
        evaluate_sample(conditions, bloom_fields)
            .1
            .into_iter()
            .map(|v| v != FileVerdict::Drop)
            .collect()
    }

    #[test]
    fn test_prune_single_field_equality_and_in() {
        assert_eq!(
            kept_files(vec![eq("trace_id", "t1")], &TRACE_AND_CONVERSATION),
            [true, false, false, false]
        );
        let any_of = Condition::In("trace_id".into(), vec!["t1".into(), "absent".into()], false);
        assert_eq!(
            kept_files(vec![any_of], &TRACE_AND_CONVERSATION),
            [true, false, false, false]
        );
    }

    #[test]
    fn test_prune_cross_field_or_keeps_every_file_any_branch_may_match() {
        let or = Condition::Or(vec![
            eq("trace_id", "t1"),
            eq("gen_ai_conversation_id", "s1"),
        ]);
        // File 4 has no conversation column, so its branch cannot be ruled out.
        let (_, verdicts) = evaluate_sample(vec![or], &TRACE_AND_CONVERSATION);
        assert_eq!(
            verdicts,
            [
                FileVerdict::Hit,
                FileVerdict::Hit,
                FileVerdict::Drop,
                FileVerdict::NoInfo
            ]
        );
    }

    #[test]
    fn test_prune_nested_or_and_top_level_and() {
        let nested = Condition::Or(vec![
            Condition::Or(vec![
                eq("trace_id", "t1"),
                eq("gen_ai_conversation_id", "s1"),
            ]),
            Condition::In("trace_id".into(), vec!["t-other-3".into()], false),
        ]);
        assert_eq!(
            kept_files(vec![nested], &TRACE_AND_CONVERSATION),
            [true, true, true, true]
        );
        let both = vec![
            Condition::Or(vec![
                eq("gen_ai_conversation_id", "s1"),
                eq("trace_id", "t1"),
            ]),
            eq("trace_id", "t-other-2"),
        ];
        assert_eq!(
            kept_files(both, &TRACE_AND_CONVERSATION),
            [false, true, false, false]
        );
    }

    #[test]
    fn test_prune_or_branch_on_field_missing_from_bf_skips_fetch_and_keeps_all() {
        let or = Condition::Or(vec![eq("trace_id", "t1"), eq("user_id", "u1")]);
        let (plan, verdicts) = evaluate_sample(vec![or], &["trace_id", "user_id"]);
        assert!(plan.ranges.is_empty());
        assert!(plan.had_skipped_predicate);
        assert_eq!(verdicts, [FileVerdict::NoInfo; 4]);

        // An AND'd predicate whose field is present still prunes non-matching files.
        let combined = vec![
            Condition::Or(vec![eq("trace_id", "t1"), eq("user_id", "u1")]),
            eq("gen_ai_conversation_id", "s1"),
        ];
        let (plan, verdicts) =
            evaluate_sample(combined, &["trace_id", "gen_ai_conversation_id", "user_id"]);
        assert_eq!(plan.ranges.len(), 1);
        assert!(plan.had_skipped_predicate);
        assert_eq!(
            verdicts,
            [
                FileVerdict::Drop,
                FileVerdict::NoInfo,
                FileVerdict::Drop,
                FileVerdict::NoInfo,
            ]
        );
    }

    #[test]
    fn test_plan_group_sorts_and_dedups_ranges() {
        let values: Vec<String> = (0..64).map(|i| format!("v-{i}")).collect();
        let c = Condition::Or(vec![
            Condition::In("trace_id".into(), values.clone(), false),
            Condition::In("gen_ai_conversation_id".into(), values, false),
        ]);
        let (plan, _) = evaluate_sample(vec![c], &TRACE_AND_CONVERSATION);
        assert!(!plan.ranges.is_empty());
        assert!(plan.ranges.windows(2).all(|w| w[0].end <= w[1].start));
        // Duplicate block hashes across 128 terms collapse into fewer unique ranges.
        assert!(plan.ranges.len() < 128);
    }

    #[test]
    fn test_prune_or_with_undecidable_branch_keeps_all() {
        let or = Condition::Or(vec![
            eq("trace_id", "t1"),
            Condition::Not(Box::new(eq("gen_ai_conversation_id", "s1"))),
        ]);
        assert_eq!(
            kept_files(vec![or], &TRACE_AND_CONVERSATION),
            [true, true, true, true]
        );
    }

    #[tokio::test]
    async fn test_files_without_bloom_pass_through() {
        let files = vec![
            fk("files/o/logs/s/2026/05/08/14/a.parquet", 0),
            fk("files/o/logs/s/2026/05/08/14/b.parquet", 0),
        ];
        let c = cond(vec![Condition::Equal("trace_id".into(), "x".into())]);
        let kept = prune(
            "tid",
            "o",
            StreamType::Logs,
            "s",
            files.clone(),
            &c,
            vec!["trace_id".to_string()],
        )
        .await;
        assert_eq!(kept.len(), files.len());
    }

    #[tokio::test]
    async fn test_no_decidable_predicate_keeps_everything() {
        let files = vec![fk("files/o/logs/s/2026/05/08/14/a.parquet", 123)];
        // A NotEqual is not bloom-decidable → prune returns input untouched.
        let c = cond(vec![Condition::NotEqual("trace_id".into(), "x".into())]);
        let kept = prune(
            "tid",
            "o",
            StreamType::Logs,
            "s",
            files.clone(),
            &c,
            vec!["trace_id".to_string()],
        )
        .await;
        assert_eq!(kept.len(), 1);
    }

    #[tokio::test]
    async fn test_missing_bf_keeps_all_files_in_group() {
        let files = vec![fk("files/o/logs/missing/2026/05/08/14/a.parquet", 9_999)];
        let c = cond(vec![Condition::Equal("trace_id".into(), "x".into())]);
        let kept = prune(
            "tid",
            "o",
            StreamType::Logs,
            "missing",
            files.clone(),
            &c,
            vec!["trace_id".to_string()],
        )
        .await;
        assert_eq!(kept.len(), 1);
    }

    #[tokio::test]
    async fn test_unparseable_key_kept() {
        let files = vec![fk("not-a-files-path", 1234)];
        let c = cond(vec![Condition::Equal("trace_id".into(), "x".into())]);
        let kept = prune(
            "tid",
            "o",
            StreamType::Logs,
            "s",
            files,
            &c,
            vec!["trace_id".to_string()],
        )
        .await;
        assert_eq!(kept.len(), 1);
    }

    #[test]
    fn test_footer_shortfall() {
        let total = 10_000u64;
        let mut s = vec![0u8; 64]; // last 8 bytes = footer_len(4) + magic(4)
        // footer fits within the 64-byte suffix (needed = 40 + 8 = 48 <= 64)
        s[56..60].copy_from_slice(&40u32.to_le_bytes());
        assert_eq!(footer_shortfall(&s, total), None);
        // footer bigger than the suffix → re-read footer_len + 8
        s[56..60].copy_from_slice(&5000u32.to_le_bytes());
        assert_eq!(footer_shortfall(&s, total), Some(5008));
        // implausible footer_len (> total) → None, let parse reject it
        s[56..60].copy_from_slice(&20_000u32.to_le_bytes());
        assert_eq!(footer_shortfall(&s, total), None);
        // too short to even hold the trailer → None
        assert_eq!(footer_shortfall(&[0u8; 4], total), None);
    }

    /// A `.bf` whose footer exceeds a small probe must still parse once we
    /// re-read exactly `footer_shortfall` bytes from the tail — the two-step
    /// read that keeps large `.bf`s prunable instead of falling back.
    #[test]
    fn test_large_footer_two_step_parse() {
        // 300 files in one field → footer ≈ 3.6 KB, well over a 256 B probe.
        let mut bb = BloomBuilder::new();
        for fid in 0..300u64 {
            let i = bb.begin_with_blocks(fid, "trace_id", 4);
            bb.insert(i, format!("v-{fid}").as_bytes());
        }
        let blob = BloomWriter::serialize(bb.finish()).unwrap();
        let total = blob.len() as u64;

        // Small probe that does NOT cover the whole footer.
        let probe = 256.min(blob.len());
        let small = &blob[blob.len() - probe..];
        let needed = footer_shortfall(small, total).expect("footer exceeds the small probe");

        // Re-read exactly `needed` trailing bytes and parse — must succeed.
        let big = &blob[blob.len() - needed as usize..];
        let r = BloomReader::parse_suffix(big, total).expect("parse with precise footer suffix");
        assert!(r.column_index("trace_id", 0).is_some());
        assert!(r.column_index("trace_id", 299).is_some());
    }
}

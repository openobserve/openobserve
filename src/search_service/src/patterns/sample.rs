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

use ::search::sql::rewriter::add_ordering_term::check_or_add_order_by_timestamp;
use config::{
    TIMESTAMP_COL_NAME,
    meta::{
        search::{Request, Response},
        stream::StreamType,
    },
    utils::json,
};
use futures::StreamExt;
use infra::errors::Error;

use super::slices::{can_slice_extraction, count_and_split, extraction_slice_ranges, fetch_share};
use crate::streaming::execution::apply_range_warning;

/// How many extraction slices to fetch at once. Extraction cost is dominated by
/// per-slice round trips (each slice's read is bounded by its own limit), so
/// concurrency turns wall time from the sum of the slices into the max.
const EXTRACTION_FETCH_CONCURRENCY: usize = 4;

/// How one time slice is read for the extraction sample.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SliceFetch {
    Skip,
    Newest(i64),
    BothEnds { newest: i64, oldest: i64 },
}

/// The caller every slice search runs as.
pub(super) struct SliceSearch<'a> {
    pub(super) trace_id: &'a str,
    pub(super) org_id: &'a str,
    pub(super) user_id: &'a str,
}

/// Fetch the log-pattern sample: one response per time slice, `total` holding its row count.
pub(super) async fn fetch_extraction_sample(
    ctx: &SliceSearch<'_>,
    req: &Request,
    req_size: i64,
    window: (i64, i64),
    range_error: &str,
) -> Result<Vec<Response>, Error> {
    let trace_id = ctx.trace_id;
    let slices = extraction_slice_ranges(window);

    let (ranges, rows) = if can_slice_extraction(&req.query.sql) {
        count_and_split(ctx, req, slices, req_size).await
    } else {
        (vec![[window.0, window.1]], None)
    };
    let slice_size = fetch_share(req_size, rows.as_deref(), ranges.len());
    let oldest_sql = oldest_first_sql(&req.query.sql);

    let mut slots = Vec::new();
    let mut reqs = Vec::new();
    for (i, &range) in ranges.iter().enumerate() {
        let rows_i = rows.as_ref().map(|r| r[i]);
        let (newest, oldest) = match plan_slice_fetch(rows_i, slice_size, oldest_sql.is_some()) {
            SliceFetch::Skip => continue,
            SliceFetch::Newest(n) => (n, 0),
            SliceFetch::BothEnds { newest, oldest } => (newest, oldest),
        };
        slots.push(i);
        reqs.push(slice_request(req, range, newest, None));
        if let Some(sql) = oldest_sql.as_deref().filter(|_| oldest > 0) {
            slots.push(i);
            reqs.push(slice_request(req, range, oldest, Some(sql)));
        }
    }

    let mut slices: Vec<Option<Response>> = vec![None; ranges.len()];
    let mut failed = vec![false; ranges.len()];
    let mut last_error = None;
    // A slice's newest-first result always precedes its oldest-first one.
    for (i, result) in slots.into_iter().zip(run_slices(ctx, "f", reqs).await) {
        match result {
            Ok(res) => {
                slices[i] = Some(match slices[i].take() {
                    None => res,
                    Some(newest) => merge_both_ends(newest, res),
                });
            }
            // One slice failing shouldn't sink the whole extraction.
            Err(e) => {
                log::warn!(
                    "[PATTERNS trace_id {trace_id}] Pattern extraction: slice failed, continuing: {e}"
                );
                failed[i] = true;
                last_error = Some(e);
            }
        }
    }

    // A slice that ran but carries `function_error` (e.g. a failed CAST) is a
    // failure, not an empty window.
    let slice_errors = drop_failed_slices(&mut slices, &mut failed);
    let mut responses = build_sample(&ranges, slices, &failed, rows.as_deref(), req_size as usize);
    if responses.is_empty() && last_error.is_none() && !slice_errors.is_empty() {
        last_error = Some(infra::errors::Error::Message(slice_errors.join("; ")));
    }
    // Every fetched slice failed: surface the error rather than report an empty window.
    if responses.is_empty()
        && let Some(e) = last_error
    {
        return Err(e);
    }

    if let Some(first) = responses.first_mut() {
        first.function_error.extend(slice_errors);
    }

    let fetched: usize = responses.iter().map(|r| r.hits.len()).sum();
    for res in &mut responses {
        apply_range_warning(res, range_error, window.0, window.1);
    }

    log::info!(
        "[PATTERNS trace_id {trace_id}] Pattern extraction: fetched {fetched} rows from {} time slices",
        ranges.len()
    );
    Ok(responses)
}

/// Runs `reqs` with a few in flight at once and returns their results in input order.
pub(super) async fn run_slices(
    ctx: &SliceSearch<'_>,
    label: &str,
    reqs: Vec<Request>,
) -> Vec<Result<Response, Error>> {
    let searches = reqs.into_iter().enumerate().map(|(i, req)| async move {
        // Streaming mode: a slice belongs to one extraction and is never cached on its own.
        crate::cache::search(
            &format!("{}-{label}{i}", ctx.trace_id),
            ctx.org_id,
            StreamType::Logs,
            Some(ctx.user_id.to_string()),
            &req,
            String::new(),
            true,
            None,
            false,
        )
        .await
    });
    futures::stream::iter(searches)
        .buffered(EXTRACTION_FETCH_CONCURRENCY)
        .collect()
        .await
}

/// `req` narrowed to one slice and `size` rows, optionally with replacement SQL [pure].
pub(super) fn slice_request(
    req: &Request,
    [start, end]: [i64; 2],
    size: i64,
    sql: Option<&str>,
) -> Request {
    let mut slice_req = req.clone();
    slice_req.query.start_time = start;
    slice_req.query.end_time = end;
    slice_req.query.size = size;
    slice_req.query.from = 0;
    if let Some(sql) = sql {
        slice_req.query.sql = sql.to_string();
    }
    slice_req
}

/// Empties slices that returned no rows and carry `function_error`, marks them failed and
/// returns the distinct messages. A partial slice that still has rows is kept.
fn drop_failed_slices(slices: &mut [Option<Response>], failed: &mut [bool]) -> Vec<String> {
    let mut errors: Vec<String> = Vec::new();
    for (slot, failed) in slices.iter_mut().zip(failed.iter_mut()) {
        if !slot
            .as_ref()
            .is_some_and(|r| !r.function_error.is_empty() && r.hits.is_empty())
        {
            continue;
        }
        *failed = true;
        for e in slot.take().into_iter().flat_map(|r| r.function_error) {
            if !errors.contains(&e) {
                errors.push(e);
            }
        }
    }
    errors
}

/// How to read a slice of `rows` rows within `limit` [pure].
fn plan_slice_fetch(rows: Option<usize>, limit: i64, can_read_oldest: bool) -> SliceFetch {
    match rows {
        Some(0) => SliceFetch::Skip,
        Some(n) if can_read_oldest && n as i64 > limit => SliceFetch::BothEnds {
            newest: limit / 2,
            oldest: limit - limit / 2,
        },
        _ => SliceFetch::Newest(limit),
    }
}

/// `sql` reading its oldest rows first, or `None` when the SQL already picks its own order [pure].
fn oldest_first_sql(sql: &str) -> Option<String> {
    let asc = check_or_add_order_by_timestamp(sql, true).ok()?;
    let desc = check_or_add_order_by_timestamp(sql, false).ok()?;
    (asc != desc).then_some(asc)
}

/// Slice responses trimmed to `budget`, tagged with why the sample is partial [pure].
fn build_sample(
    ranges: &[[i64; 2]],
    slices: Vec<Option<Response>>,
    failed: &[bool],
    rows: Option<&[usize]>,
    budget: usize,
) -> Vec<Response> {
    let mut kept_ranges = Vec::new();
    let mut fetched = Vec::new();
    let mut responses = Vec::new();
    for (i, slice) in slices.into_iter().enumerate() {
        let Some(mut res) = slice.filter(|_| !failed[i]) else {
            continue;
        };
        if let Some(rows) = rows {
            res.total = rows[i];
        }
        kept_ranges.push(ranges[i]);
        fetched.push(res.hits.len());
        responses.push(res);
    }

    // The accumulator overwrites its earliest rows once over its cap, so trim to it here.
    trim_slices_to_budget(&mut responses, budget);

    let mut reasons = Vec::new();
    if rows.is_none() {
        // Without counts every kept row stands for itself, so shares stay the sample's own.
        for res in &mut responses {
            res.total = res.hits.len();
        }
        if ranges.len() > 1 {
            let reason = "Pattern percentages reflect the sample only: rows per time slice could not be counted";
            reasons.push(reason.to_string());
        }
    }
    let failed_slices = failed.iter().filter(|f| **f).count();
    if failed_slices > 0 {
        reasons.push(format!(
            "Patterns built from {} of {} time ranges",
            ranges.len() - failed_slices,
            ranges.len()
        ));
    }
    let bursts = (0..responses.len())
        .filter(|&i| is_thin_burst(fetched[i], &responses[i], kept_ranges[i]))
        .count();
    if bursts > 0 {
        reasons.push(format!(
            "Patterns sampled only part of a dense burst in {bursts} time slices; patterns from the rest of a burst may be missing"
        ));
    }
    mark_partial(&mut responses, reasons);
    responses
}

/// One slice response from its newest-first then oldest-first reads, no row twice [pure].
fn merge_both_ends(mut newest: Response, oldest: Response) -> Response {
    // Rows tied on the boundary timestamp can come back from both reads.
    let newest_from = newest.hits.iter().filter_map(hit_ts).min();
    let oldest_hits: Vec<json::Value> = oldest
        .hits
        .into_iter()
        .filter(|h| match (newest_from, hit_ts(h)) {
            (Some(from), Some(t)) => t < from,
            _ => true,
        })
        .collect();
    newest.hits.extend(oldest_hits);
    newest.scan_records += oldest.scan_records;
    newest.scan_size += oldest.scan_size;
    newest.is_partial |= oldest.is_partial;
    newest.function_error.extend(oldest.function_error);
    newest
}

/// Whether a slice whose fetch fell short of its rows kept rows spanning under half of it [pure].
fn is_thin_burst(fetched: usize, res: &Response, [start, end]: [i64; 2]) -> bool {
    if res.total <= fetched {
        return false;
    }
    let (lo, hi) = res
        .hits
        .iter()
        .filter_map(hit_ts)
        .fold((i64::MAX, i64::MIN), |(lo, hi), t| (lo.min(t), hi.max(t)));
    lo <= hi && (hi - lo) * 2 < end - start
}

fn hit_ts(hit: &json::Value) -> Option<i64> {
    hit.get(TIMESTAMP_COL_NAME).and_then(|v| v.as_i64())
}

/// Trim slices to `budget` max-min fairly, keeping evenly spaced rows and each slice's `total`.
fn trim_slices_to_budget(responses: &mut [Response], budget: usize) {
    let total: usize = responses.iter().map(|r| r.hits.len()).sum();
    if total <= budget || responses.is_empty() {
        return;
    }

    // Allocate ascending by size: each step hands out an even share of what's
    // left, so any slack from a small slice rolls into the larger ones.
    let mut order: Vec<usize> = (0..responses.len()).collect();
    order.sort_by_key(|&i| responses[i].hits.len());

    let mut allowance = vec![0usize; responses.len()];
    let mut remaining = budget;
    let mut slices_left = responses.len();
    for &i in &order {
        let share = remaining / slices_left.max(1);
        let take = responses[i].hits.len().min(share);
        allowance[i] = take;
        remaining -= take;
        slices_left -= 1;
    }

    for (i, res) in responses.iter_mut().enumerate() {
        res.hits = spread(std::mem::take(&mut res.hits), allowance[i]);
        res.size = res.hits.len() as i64;
    }
}

/// `keep` rows evenly spaced across `hits`, so a slice stays covered end to end [pure].
fn spread(hits: Vec<json::Value>, keep: usize) -> Vec<json::Value> {
    let len = hits.len();
    if keep >= len {
        return hits;
    }
    let mut k = 0;
    hits.into_iter()
        .enumerate()
        .filter(|&(i, _)| {
            let take = k < keep && i == k * len / keep;
            k += usize::from(take);
            take
        })
        .map(|(_, h)| h)
        .collect()
}

fn mark_partial(responses: &mut [Response], reasons: Vec<String>) {
    let Some(first) = responses.first_mut() else {
        return;
    };
    for reason in reasons {
        first.set_partial(true, reason);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn slice_with(n: usize) -> Response {
        Response {
            hits: (0..n).map(|i| serde_json::json!({ "i": i })).collect(),
            total: n,
            ..Default::default()
        }
    }

    #[test]
    fn test_drop_failed_slices_removes_errored_and_dedupes() {
        let mut bad = slice_with(0);
        bad.function_error = vec!["cast error".into()];
        let mut bad2 = slice_with(0);
        bad2.function_error = vec!["cast error".into()];
        let mut slices = vec![Some(slice_with(3)), Some(bad), Some(bad2), None];
        let mut failed = vec![false; 4];
        let errors = drop_failed_slices(&mut slices, &mut failed);
        assert_eq!(slices.iter().filter(|s| s.is_some()).count(), 1);
        assert_eq!(failed, vec![false, true, true, false]);
        assert_eq!(errors, vec!["cast error".to_string()]);
    }

    #[test]
    fn test_drop_failed_slices_keeps_partial_slice_with_rows() {
        let mut partial = slice_with(3);
        partial.function_error = vec!["partial".into()];
        let mut slices = vec![Some(partial)];
        let mut failed = vec![false];
        assert!(drop_failed_slices(&mut slices, &mut failed).is_empty());
        assert!(slices[0].is_some() && !failed[0]);
    }

    #[test]
    fn test_drop_failed_slices_keeps_clean_slices() {
        let mut slices = vec![Some(slice_with(0)), Some(slice_with(2))];
        let mut failed = vec![false; 2];
        assert!(drop_failed_slices(&mut slices, &mut failed).is_empty());
        assert_eq!(failed, vec![false; 2]);
        assert!(slices.iter().all(Option::is_some));
    }

    #[test]
    fn test_trim_slices_under_budget_is_untouched() {
        let mut slices = vec![slice_with(10), slice_with(20)];
        trim_slices_to_budget(&mut slices, 100);
        assert_eq!(slices[0].hits.len(), 10);
        assert_eq!(slices[1].hits.len(), 20);
    }

    #[test]
    fn test_trim_slices_keeps_every_slice_represented() {
        // The bug this guards: handing the accumulator more than its cap makes
        // it overwrite the earliest slices, so they vanish from the sample.
        // Every slice must survive the trim with a share of the budget.
        let mut slices = vec![
            slice_with(2500),
            slice_with(2500),
            slice_with(2500),
            slice_with(2500),
            slice_with(2500),
            slice_with(2500),
        ];
        trim_slices_to_budget(&mut slices, 10_000);

        let total: usize = slices.iter().map(|s| s.hits.len()).sum();
        assert_eq!(total, 10_000, "must fill the budget exactly");
        for (i, s) in slices.iter().enumerate() {
            assert!(!s.hits.is_empty(), "slice {i} was dropped entirely");
        }
    }

    #[test]
    fn test_trim_slices_redistributes_slack_from_small_slices() {
        // A sparse slice keeps everything it has; its unused share goes to the
        // fuller slices rather than being wasted.
        let mut slices = vec![slice_with(10), slice_with(5000), slice_with(5000)];
        trim_slices_to_budget(&mut slices, 3000);

        let total: usize = slices.iter().map(|s| s.hits.len()).sum();
        assert_eq!(total, 3000);
        assert_eq!(slices[0].hits.len(), 10, "small slice keeps all its rows");
        assert!(slices[1].hits.len() > 1000 && slices[2].hits.len() > 1000);
    }

    #[test]
    fn test_trim_slices_keeps_each_slice_row_count() {
        let mut slices = vec![slice_with(5000), slice_with(5000)];
        slices[0].total = 80_000;
        trim_slices_to_budget(&mut slices, 1000);
        assert_eq!((slices[0].total, slices[1].total), (80_000, 5000));
        for s in &slices {
            assert_eq!(s.size, s.hits.len() as i64);
        }
    }

    #[test]
    fn test_trim_keeps_rows_spread_across_each_slice() {
        // A slice read newest-first in full must not keep only its newest rows.
        let mut slices = vec![slice_with(10)];
        trim_slices_to_budget(&mut slices, 5);
        let kept: Vec<u64> = slices[0]
            .hits
            .iter()
            .filter_map(|h| h["i"].as_u64())
            .collect();
        assert_eq!(kept, vec![0, 2, 4, 6, 8]);
    }

    #[test]
    fn test_plan_slice_fetch() {
        // (rows, can read oldest first) -> plan, for a limit of 100
        let both = SliceFetch::BothEnds {
            newest: 50,
            oldest: 50,
        };
        let cases = [
            (Some(0), true, SliceFetch::Skip),
            (Some(100), true, SliceFetch::Newest(100)),
            (Some(101), true, both),
            (Some(101), false, SliceFetch::Newest(100)),
            (None, true, SliceFetch::Newest(100)),
        ];
        for (rows, can_read_oldest, expected) in cases {
            assert_eq!(
                plan_slice_fetch(rows, 100, can_read_oldest),
                expected,
                "{rows:?}"
            );
        }
    }

    #[test]
    fn test_oldest_first_sql_only_when_sql_has_no_order() {
        let cases = [
            (
                "SELECT * FROM \"s\" WHERE a = 1",
                Some("SELECT * FROM \"s\" WHERE a = 1 ORDER BY _timestamp ASC"),
            ),
            ("SELECT * FROM \"s\" ORDER BY code DESC", None),
            ("not sql", None),
        ];
        for (sql, expected) in cases {
            assert_eq!(oldest_first_sql(sql).as_deref(), expected, "{sql}");
        }
    }

    #[test]
    fn test_merge_both_ends_appends_the_oldest_read() {
        let newest = Response {
            hits: vec![json::json!("n0"), json::json!("n1"), json::json!("n2")],
            scan_records: 3,
            ..Default::default()
        };
        let oldest = Response {
            hits: vec![json::json!("o0")],
            scan_records: 1,
            ..Default::default()
        };
        let merged = merge_both_ends(newest, oldest);
        assert_eq!(
            merged.hits,
            vec![
                json::json!("n0"),
                json::json!("n1"),
                json::json!("n2"),
                json::json!("o0")
            ]
        );
        assert_eq!(merged.scan_records, 4);
    }

    #[test]
    fn test_merge_both_ends_drops_rows_both_reads_returned() {
        let at = |ts: &[i64]| Response {
            hits: ts
                .iter()
                .map(|t| json::json!({ "_timestamp": t }))
                .collect(),
            ..Default::default()
        };
        let merged = merge_both_ends(at(&[9, 7, 7]), at(&[1, 7, 7]));
        let ts: Vec<i64> = merged.hits.iter().filter_map(hit_ts).collect();
        assert_eq!(ts, vec![9, 7, 7, 1]);
    }

    #[test]
    fn test_build_sample() {
        let at = |ts: &[i64]| Response {
            hits: ts
                .iter()
                .map(|t| json::json!({ "_timestamp": t }))
                .collect(),
            ..Default::default()
        };
        let ranges = [[0, 100], [100, 200], [200, 300]];
        let slices = || vec![Some(at(&[40, 60])), Some(at(&[100, 199])), Some(at(&[250]))];
        let reasons = |r: &[Response]| r[0].function_error.join(" | ");

        // Counted: slice rows as totals, a narrow truncated slice is a burst, failed drops.
        let counted = build_sample(
            &ranges,
            slices(),
            &[false, false, true],
            Some(&[50, 90, 7]),
            100,
        );
        assert_eq!(
            counted.iter().map(|r| r.total).collect::<Vec<_>>(),
            vec![50, 90]
        );
        assert!(counted[0].is_partial);
        assert!(reasons(&counted).contains("Patterns built from 2 of 3 time ranges"));
        assert!(reasons(&counted).contains("dense burst in 1 time slices"));

        // Not counted: totals are the rows the trim kept.
        let uncounted = build_sample(&ranges, slices(), &[false; 3], None, 3);
        assert_eq!(
            uncounted
                .iter()
                .map(|r| (r.total, r.hits.len()))
                .collect::<Vec<_>>(),
            vec![(1, 1), (1, 1), (1, 1)]
        );
        assert!(reasons(&uncounted).contains("rows per time slice could not be counted"));
        assert!(!reasons(&uncounted).contains("dense burst"));

        let clean = build_sample(&ranges, slices(), &[false; 3], Some(&[2, 2, 1]), 100);
        assert!(!clean[0].is_partial);

        // One uncounted range: its sample shares are already the window's.
        let whole = build_sample(&[[0, 300]], vec![Some(at(&[40]))], &[false], None, 100);
        assert!(!whole[0].is_partial);
    }

    #[test]
    fn test_is_thin_burst() {
        let at = |ts: &[i64], total: usize| Response {
            hits: ts
                .iter()
                .map(|t| json::json!({ "_timestamp": t }))
                .collect(),
            total,
            ..Default::default()
        };
        // (kept timestamps, slice rows, rows fetched) -> thin burst, for a slice [0, 100)
        let cases: [(&[i64], usize, usize, bool); 6] = [
            (&[40, 60], 10, 2, true),
            (&[0, 99], 10, 2, false),
            (&[40, 60], 2, 2, false),
            (&[], 10, 2, false),
            (&[0, 50], 10, 2, false),
            // Read in full, only the budget trim cut it: the whole burst was sampled.
            (&[40, 60], 10, 10, false),
        ];
        for (ts, rows, fetched, expected) in cases {
            assert_eq!(
                is_thin_burst(fetched, &at(ts, rows), [0, 100]),
                expected,
                "{ts:?} {rows}"
            );
        }
    }
}

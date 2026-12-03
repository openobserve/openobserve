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

//! Fold a search's streamed events back into one `Response`, for callers that need the one-shot
//! shape: the in-process agent partition mode and the MCP tools that read a search stream.

use serde::{Deserialize, Serialize};

use crate::{meta::search::Response, utils::json};

const STREAM_CANCELLED_MSG: &str =
    "the search was cancelled before it finished; results are partial";
const STREAM_UNFINISHED_MSG: &str =
    "the search stream ended before it finished; results are partial";

/// The `error` event of a search stream, or a stream that could not be read.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct StreamError {
    pub code: u16,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggestions: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
    /// The application error code; `code` is the HTTP status.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<u16>,
}

#[derive(Deserialize)]
struct MetadataEvent {
    results: Response,
    #[serde(default)]
    streaming_aggs: bool,
}

#[derive(Deserialize)]
struct HitsEvent {
    hits: Vec<json::Value>,
}

/// A search stream's SSE body folded as it arrives; a page counts once the stream moves past it.
/// A cancelled stream, or one cut before `[[DONE]]`, is partial.
#[derive(Debug, Default)]
pub struct SseFold {
    pending: Vec<u8>,
    event: Option<String>,
    data: Vec<String>,
    data_bytes: usize,
    merged: Option<Response>,
    merged_bytes: usize,
    page: Option<Page>,
    end: Option<StreamEnd>,
    error: Option<StreamError>,
    row_limit: Option<usize>,
    byte_limit: Option<usize>,
    oversize: Option<usize>,
    results: usize,
}

impl SseFold {
    /// Keeps at most `rows` hits, so a capped result never holds the rows it drops.
    pub fn with_row_limit(rows: Option<usize>) -> Self {
        Self {
            row_limit: rows,
            ..Default::default()
        }
    }

    /// Stops folding once the result would hold more than `bytes`, before the event is parsed.
    pub fn with_byte_limit(mut self, bytes: usize) -> Self {
        self.byte_limit = Some(bytes);
        self
    }

    /// Fold the complete events in `chunk`; the number that showed the search moving on.
    pub fn push(&mut self, chunk: &[u8]) -> usize {
        self.pending.extend_from_slice(chunk);
        let mut progressed = 0;
        let mut start = 0;
        while self.end.is_none()
            && let Some(n) = self.pending[start..].iter().position(|b| *b == b'\n')
        {
            let end = start + n;
            let line = String::from_utf8_lossy(&self.pending[start..end]).into_owned();
            start = end + 1;
            progressed += usize::from(self.line(line.strip_suffix('\r').unwrap_or(&line)));
        }
        self.pending.drain(..start);
        if self.end.is_none() {
            self.check_size(self.retained_bytes());
        }
        progressed
    }

    /// The bytes the result would have held when it passed the byte limit.
    pub fn oversize(&self) -> Option<usize> {
        self.oversize
    }

    /// A terminal frame (`[[DONE]]`, `[[CANCELLED]]` or `error`) arrived; nothing after it counts.
    pub fn is_finished(&self) -> bool {
        self.end.is_some()
    }

    /// Result and metadata events folded so far.
    pub fn results(&self) -> usize {
        self.results
    }

    /// Bytes held for the result: rows and metadata kept plus the event still arriving.
    pub fn retained_bytes(&self) -> usize {
        self.held_bytes() + self.pending.len()
    }

    /// The folded result, or the stream's `error` event.
    pub fn finish(mut self) -> Result<Response, StreamError> {
        if let Some(error) = self.error.take() {
            return Err(error);
        }
        // An unfinished aggregate page holds only some groups; the last complete one stays.
        if let Some(page) = self.page.take()
            && !(page.aggs && self.merged.is_some())
        {
            fold_page(&mut self.merged, page.results, page.aggs);
        }
        let mut res = self.merged.unwrap_or_default();
        match self.end {
            Some(StreamEnd::Done) => {}
            Some(StreamEnd::Cancelled) => mark_partial(&mut res, STREAM_CANCELLED_MSG),
            _ => mark_partial(&mut res, STREAM_UNFINISHED_MSG),
        }
        Ok(res)
    }

    /// Read one line; true when it completed an event that shows progress.
    fn line(&mut self, line: &str) -> bool {
        if line.is_empty() {
            return self.dispatch();
        }
        if let Some(v) = line.strip_prefix("event:") {
            self.event = Some(v.trim().to_string());
        } else if let Some(v) = line.strip_prefix("data:") {
            let v = v.strip_prefix(' ').unwrap_or(v);
            self.data_bytes += v.len();
            self.data.push(v.to_string());
            self.check_size(self.held_bytes());
        }
        false
    }

    fn held_bytes(&self) -> usize {
        self.merged_bytes + self.page.as_ref().map_or(0, |p| p.bytes) + self.data_bytes
    }

    fn check_size(&mut self, bytes: usize) {
        if self.byte_limit.is_some_and(|limit| bytes > limit) {
            self.oversize = Some(bytes);
            self.end = Some(StreamEnd::Oversize);
        }
    }

    fn dispatch(&mut self) -> bool {
        if self.end.is_some() {
            return false;
        }
        let name = self.event.take();
        let data = std::mem::take(&mut self.data).join("\n");
        self.data_bytes = 0;
        match (name.as_deref(), data.as_str()) {
            (_, "[[DONE]]") => self.close(StreamEnd::Done),
            (_, "[[CANCELLED]]") => self.close(StreamEnd::Cancelled),
            (Some("error"), data) => {
                self.error = Some(parse_event(data).unwrap_or_else(|e| e));
                self.end = Some(StreamEnd::Failed);
            }
            (Some("search_response_metadata"), data) => match parse_event::<MetadataEvent>(data) {
                Ok(meta) => {
                    self.close_page();
                    self.results += 1;
                    self.page = Some(Page {
                        results: meta.results,
                        aggs: meta.streaming_aggs,
                        bytes: data.len(),
                    });
                    return true;
                }
                Err(e) => self.fail(e),
            },
            (Some("search_response_hits"), data) => match parse_event::<HitsEvent>(data) {
                Ok(hits) => {
                    self.results += 1;
                    self.add_hits(hits.hits);
                    return true;
                }
                Err(e) => self.fail(e),
            },
            (Some("progress"), data) if !data.trim().is_empty() => {
                self.close_page();
                return true;
            }
            _ => {}
        }
        false
    }

    fn add_hits(&mut self, mut hits: Vec<json::Value>) {
        let page = self.page.get_or_insert_with(Default::default);
        let held = page.results.hits.len()
            + if page.aggs {
                0
            } else {
                self.merged.as_ref().map_or(0, |m| m.hits.len())
            };
        let room = self
            .row_limit
            .map_or(usize::MAX, |l| l.saturating_sub(held));
        hits.truncate(room);
        page.bytes += hits.iter().map(json_bytes).sum::<usize>();
        page.results.hits.extend(hits);
    }

    fn close_page(&mut self) {
        let Some(page) = self.page.take() else {
            return;
        };
        if page.aggs {
            self.merged_bytes = page.bytes;
        } else {
            self.merged_bytes += page.bytes;
        }
        fold_page(&mut self.merged, page.results, page.aggs);
    }

    fn close(&mut self, end: StreamEnd) {
        self.close_page();
        self.end = Some(end);
    }

    fn fail(&mut self, error: StreamError) {
        self.error = Some(error);
        self.end = Some(StreamEnd::Failed);
    }
}

/// One partition's page while its hits arrive.
#[derive(Debug, Default)]
struct Page {
    results: Response,
    aggs: bool,
    bytes: usize,
}

/// How a search stream ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StreamEnd {
    Done,
    Cancelled,
    Failed,
    Oversize,
}

/// Fold one partition's page: a streaming-aggs page holds the merged state so far and replaces
/// the last; a plain page appends its hits, already in scan order, and adds its counters.
pub fn fold_page(merged: &mut Option<Response>, mut results: Response, streaming_aggs: bool) {
    let Some(acc) = merged.as_mut() else {
        results.total = results.hits.len();
        *merged = Some(results);
        return;
    };

    if streaming_aggs {
        // keep cumulative scan/took counters, replace the data
        results.scan_size += acc.scan_size;
        results.idx_scan_size += acc.idx_scan_size;
        results.scan_records += acc.scan_records;
        results.took += acc.took;
        results.took_detail.add(&acc.took_detail);
        results.is_partial |= acc.is_partial;
        for e in std::mem::take(&mut acc.function_error).into_iter().rev() {
            if !results.function_error.contains(&e) {
                results.function_error.insert(0, e);
            }
        }
        results.total = results.hits.len();
        *merged = Some(results);
        return;
    }

    acc.hits.append(&mut results.hits);
    acc.total = acc.hits.len();
    acc.scan_size += results.scan_size;
    acc.idx_scan_size += results.idx_scan_size;
    acc.scan_records += results.scan_records;
    acc.took += results.took;
    acc.took_detail.add(&results.took_detail);
    acc.cached_ratio = acc.cached_ratio.max(results.cached_ratio);
    acc.result_cache_ratio = acc.result_cache_ratio.max(results.result_cache_ratio);
    acc.is_partial |= results.is_partial;
    for e in results.function_error {
        if !acc.function_error.contains(&e) {
            acc.function_error.push(e);
        }
    }
    if results.new_start_time.is_some() {
        acc.new_start_time = results.new_start_time;
        acc.new_end_time = results.new_end_time;
    }
    if acc.order_by.is_none() {
        acc.order_by = results.order_by;
    }
    if acc.histogram_interval.is_none() {
        acc.histogram_interval = results.histogram_interval;
    }
}

/// Mark `res` partial with `reason`, once.
pub fn mark_partial(res: &mut Response, reason: &str) {
    res.is_partial = true;
    if !res.function_error.iter().any(|e| e == reason) {
        res.function_error.push(reason.to_string());
    }
}

/// Fold the SSE body of a search stream into one `Response`, or its `error` event.
pub fn collect_sse(body: &str) -> Result<Response, StreamError> {
    let mut fold = SseFold::default();
    fold.push(body.as_bytes());
    fold.finish()
}

fn json_bytes(value: &json::Value) -> usize {
    json::to_string(value).map_or(0, |s| s.len())
}

fn parse_event<T: serde::de::DeserializeOwned>(data: &str) -> Result<T, StreamError> {
    json::from_str(data).map_err(|e| StreamError {
        code: 500,
        message: format!("unreadable search stream event: {e}"),
        ..Default::default()
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        meta::search::{StreamResponses, TimeOffset},
        utils::json::json,
    };

    fn page(hits: Vec<json::Value>, scan_size: usize) -> Response {
        Response {
            hits,
            scan_size,
            took: 10,
            ..Default::default()
        }
    }

    fn sse(events: &[StreamResponses]) -> String {
        events
            .iter()
            .flat_map(|e| e.to_chunks())
            .map(|chunk| String::from_utf8(chunk.unwrap().to_vec()).unwrap())
            .collect()
    }

    fn partition(hits: Vec<json::Value>, aggs: bool) -> StreamResponses {
        StreamResponses::SearchResponse {
            results: Response {
                trace_id: "t1".to_string(),
                ..page(hits, 100)
            },
            streaming_aggs: aggs,
            streaming_id: None,
            time_offset: TimeOffset {
                start_time: 0,
                end_time: 1,
            },
        }
    }

    #[test]
    fn fold_page_merges_partitions_like_the_one_shot_response() {
        let mut merged = None;
        fold_page(&mut merged, page(vec![json!({"a": 1})], 100), false);
        let mut second = page(vec![json!({"a": 2}), json!({"a": 3})], 50);
        second.function_error = vec!["range clamped".to_string()];
        second.is_partial = true;
        fold_page(&mut merged, second.clone(), false);
        fold_page(&mut merged, second, false);
        let res = merged.unwrap();
        assert_eq!(
            (res.hits.len(), res.total, res.scan_size, res.took),
            (5, 5, 200, 30)
        );
        assert!(res.is_partial);
        assert_eq!(res.function_error, vec!["range clamped"]);

        let mut merged = None;
        let mut partial = page(vec![json!({"cnt": 10})], 100);
        partial.function_error = vec!["partition failed".to_string()];
        partial.is_partial = true;
        fold_page(&mut merged, partial, true);
        fold_page(&mut merged, page(vec![json!({"cnt": 25})], 60), true);
        let res = merged.unwrap();
        assert_eq!(res.hits, vec![json!({"cnt": 25})]);
        assert_eq!((res.scan_size, res.took), (160, 20));
        assert!(res.is_partial);
        assert_eq!(res.function_error, vec!["partition failed"]);
    }

    #[test]
    fn collect_sse_reassembles_what_the_stream_wrote() {
        let rows = |r: std::ops::Range<i64>| r.map(|i| json!({"i": i})).collect::<Vec<_>>();
        let error = StreamResponses::Error {
            code: 400,
            message: "unknown field 'x'".to_string(),
            error_detail: None,
            hint: None,
            suggestions: Some(vec!["xx".to_string()]),
            trace_id: Some("t1".to_string()),
            error_code: Some(20004),
        };
        let hits_only = StreamResponses::SearchResponseHits { hits: rows(9..10) };
        // (case, events on the wire, hits read back, is_partial, error code)
        type Case = (
            &'static str,
            Vec<StreamResponses>,
            Vec<json::Value>,
            bool,
            Option<u16>,
        );
        let cases: Vec<Case> = vec![
            ("empty", vec![StreamResponses::Done], vec![], false, None),
            (
                "pages append in order",
                vec![
                    StreamResponses::Progress { percent: 10 },
                    partition(rows(0..2), false),
                    partition(rows(2..5), false),
                    StreamResponses::Done,
                ],
                rows(0..5),
                false,
                None,
            ),
            (
                "hits split across chunks join their page",
                vec![
                    partition(rows(0..1), false),
                    hits_only,
                    StreamResponses::Done,
                ],
                vec![json!({"i": 0}), json!({"i": 9})],
                false,
                None,
            ),
            (
                "streaming aggs replace",
                vec![
                    partition(vec![json!({"n": 1})], true),
                    partition(vec![json!({"n": 3})], true),
                    StreamResponses::Done,
                ],
                vec![json!({"n": 3})],
                false,
                None,
            ),
            (
                "cancelled",
                vec![partition(rows(0..2), false), StreamResponses::Cancelled],
                rows(0..2),
                true,
                None,
            ),
            (
                "cut before done",
                vec![partition(rows(0..2), false)],
                rows(0..2),
                true,
                None,
            ),
            (
                "error mid-stream",
                vec![partition(rows(0..2), false), error, StreamResponses::Done],
                vec![],
                false,
                Some(400),
            ),
        ];
        for (case, events, hits, partial, code) in cases {
            match collect_sse(&sse(&events)) {
                Ok(res) => {
                    assert_eq!(code, None, "{case}");
                    assert_eq!(res.hits, hits, "{case}");
                    assert_eq!(res.total, hits.len(), "{case}");
                    assert_eq!(res.is_partial, partial, "{case}");
                    assert_eq!(!res.function_error.is_empty(), partial, "{case}");
                    if !hits.is_empty() {
                        assert_eq!(res.trace_id, "t1", "{case}");
                    }
                }
                Err(e) => {
                    assert_eq!(Some(e.code), code, "{case}");
                    assert_eq!(e.suggestions, Some(vec!["xx".to_string()]), "{case}");
                    assert_eq!(e.trace_id.as_deref(), Some("t1"), "{case}");
                    assert_eq!(e.error_code, Some(20004), "{case}");
                }
            }
        }
    }

    fn metadata_only(aggs: bool) -> String {
        sse(&[StreamResponses::SearchResponseMetadata {
            results: page(vec![], 1),
            streaming_aggs: aggs,
            streaming_id: None,
            time_offset: TimeOffset {
                start_time: 0,
                end_time: 1,
            },
        }])
    }

    #[test]
    fn a_terminal_frame_ends_the_fold_and_later_bytes_are_ignored() {
        let rows = |r: std::ops::Range<i64>| r.map(|i| json!({"i": i})).collect::<Vec<_>>();
        let mut fold = SseFold::default();
        fold.push(sse(&[partition(rows(0..2), false), StreamResponses::Done]).as_bytes());
        assert!(fold.is_finished());
        fold.push(sse(&[partition(rows(2..4), false)]).as_bytes());
        let res = fold.finish().unwrap();
        assert_eq!((res.hits, res.is_partial), (rows(0..2), false));

        let mut fold = SseFold::default();
        fold.push(sse(&[partition(rows(0..1), false), StreamResponses::Cancelled]).as_bytes());
        assert!(fold.is_finished());
        assert!(fold.finish().unwrap().is_partial);
    }

    #[test]
    fn an_incomplete_trailing_event_keeps_the_rows_before_it() {
        let rows = |r: std::ops::Range<i64>| r.map(|i| json!({"i": i})).collect::<Vec<_>>();
        let body = format!(
            "{}event: search_response_hits\ndata: {{\"hits\":[{{\"i\"",
            sse(&[partition(rows(0..2), false)])
        );
        let res = collect_sse(&body).unwrap();
        assert_eq!((res.hits, res.is_partial), (rows(0..2), true));
    }

    #[test]
    fn an_unfinished_aggregate_page_keeps_the_last_complete_one() {
        let first = sse(&[partition(vec![json!({"n": 1})], true)]);
        for (case, tail) in [
            ("metadata then silence", metadata_only(true)),
            (
                "metadata and part of its hits",
                format!(
                    "{}{}",
                    metadata_only(true),
                    sse(&[StreamResponses::SearchResponseHits {
                        hits: vec![json!({"n": 0})]
                    }])
                ),
            ),
        ] {
            let res = collect_sse(&format!("{first}{tail}")).unwrap();
            assert_eq!(res.hits, vec![json!({"n": 1})], "{case}");
            assert!(res.is_partial, "{case}");
        }
        let progressed = format!(
            "{first}{}{}",
            sse(&[StreamResponses::Progress { percent: 50 }]),
            sse(&[partition(vec![json!({"n": 2})], true)])
        );
        let res = collect_sse(&progressed).unwrap();
        assert_eq!(res.hits, vec![json!({"n": 1})], "the open page is not done");
        let only = collect_sse(&sse(&[partition(vec![json!({"n": 5})], true)])).unwrap();
        assert_eq!(only.hits, vec![json!({"n": 5})], "nothing complete to keep");
    }

    #[test]
    fn the_fold_holds_only_the_rows_it_keeps() {
        let wide = |n: i64| vec![json!({"n": n, "pad": "x".repeat(10_000)})];
        let mut fold = SseFold::default();
        for n in 0..20 {
            fold.push(sse(&[partition(wide(n), true)]).as_bytes());
        }
        assert!(fold.retained_bytes() < 25_000, "{}", fold.retained_bytes());
        fold.push(sse(&[StreamResponses::Done]).as_bytes());
        assert_eq!(fold.finish().unwrap().hits[0]["n"], json!(19));

        let rows = |r: std::ops::Range<i64>| r.map(|i| json!({"i": i})).collect::<Vec<_>>();
        let mut fold = SseFold::with_row_limit(Some(3));
        let body = sse(&[
            partition(rows(0..2), false),
            partition(rows(2..4), false),
            partition(rows(4..9), false),
            StreamResponses::Done,
        ]);
        for byte in body.as_bytes() {
            fold.push(std::slice::from_ref(byte));
        }
        assert_eq!(fold.finish().unwrap().hits, rows(0..3));
    }

    #[test]
    fn held_bytes_count_metadata_and_the_rows_actually_kept() {
        let mut meta = page(vec![], 1);
        meta.function_error = vec!["e".repeat(20_000)];
        let mut fold = SseFold::default();
        fold.push(
            sse(&[StreamResponses::SearchResponseMetadata {
                results: meta,
                streaming_aggs: false,
                streaming_id: None,
                time_offset: TimeOffset {
                    start_time: 0,
                    end_time: 1,
                },
            }])
            .as_bytes(),
        );
        assert!(fold.retained_bytes() >= 20_000, "{}", fold.retained_bytes());

        let mut hits = vec![json!({"pad": "x".repeat(10_000)})];
        hits.extend((0..200).map(|i| json!({"i": i})));
        let mut fold = SseFold::with_row_limit(Some(1));
        fold.push(sse(&[partition(hits, false)]).as_bytes());
        assert!(fold.retained_bytes() >= 10_000, "{}", fold.retained_bytes());
        assert!(fold.retained_bytes() < 11_000, "{}", fold.retained_bytes());
    }

    #[test]
    fn an_event_over_the_byte_limit_is_refused_before_it_is_parsed() {
        let big = vec![json!({"pad": "x".repeat(50_000)})];
        let body = sse(&[
            partition(vec![json!({"i": 0})], false),
            StreamResponses::SearchResponseHits { hits: big },
            StreamResponses::Done,
        ]);
        for bytewise in [false, true] {
            let mut fold = SseFold::default().with_byte_limit(10_000);
            if bytewise {
                for byte in body.as_bytes() {
                    fold.push(std::slice::from_ref(byte));
                }
            } else {
                fold.push(body.as_bytes());
            }
            assert!(fold.is_finished(), "bytewise {bytewise}");
            assert!(
                fold.oversize().is_some_and(|b| b > 10_000),
                "bytewise {bytewise}"
            );
            let res = fold.finish().unwrap();
            assert_eq!(res.hits, vec![json!({"i": 0})], "bytewise {bytewise}");
            assert!(res.is_partial, "bytewise {bytewise}");
        }
    }
}

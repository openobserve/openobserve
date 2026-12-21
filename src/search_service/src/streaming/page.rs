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

use config::{
    QUERY_WITH_NO_LIMIT, get_config,
    meta::search::{CAPPED_RESULTS_MSG, Request, Response},
    utils::sql::is_explain_query,
};

/// The `from`/`size` page a request asks for, counted across partitions.
pub(crate) struct Pagination {
    /// Rows the page asks for; only positive sizes cap the page.
    pub(crate) req_size: i64,
    /// The request's size, which an EXPLAIN still fetches with although nothing caps it.
    fetch_size: i64,
    curr_res_size: i64,
    /// Pagination restarts at the first partition and skips `from` rows across partitions.
    hits_to_skip: i64,
    /// Every streaming aggs chunk holds all rows so far, so each one skips `from` again.
    from: i64,
    /// The request asked for no size: the page is the default limit plus one row, which is
    /// dropped and the page flagged capped once a fetch brings it.
    capped: bool,
    /// Set once that row came, so a page short of rows the VRL dropped still stops.
    cut: bool,
}

impl Pagination {
    pub(crate) fn new(req: &Request, capped: bool) -> Self {
        // EXPLAIN hits are plan rows, which the requested result size must not cap.
        let req_size = if is_explain_query(&req.query.sql) {
            -1
        } else {
            req.query.size
        };
        Self {
            req_size,
            fetch_size: req.query.size,
            curr_res_size: 0,
            hits_to_skip: req.query.from,
            from: req.query.from,
            capped,
            cut: false,
        }
    }

    /// Drops the row past a capped page when a fetch of `asked` rows brought it, and flags the
    /// cut; true when it cut. Runs before the VRL, which may drop rows.
    pub(crate) fn cap(&mut self, res: &mut Response, asked: i64, streaming_aggs: bool) -> bool {
        if !self.capped {
            return false;
        }

        res.size = self.req_size - 1;
        if asked <= 0 || (res.hits.len() as i64) < asked {
            return false;
        }

        res.hits.truncate(asked as usize - 1);
        res.total = res.hits.len();
        self.flag(res, streaming_aggs);
        true
    }

    /// Rows a partition still has to fetch: the requested ones plus those still to skip.
    pub(crate) fn rows_to_fetch(&self, streaming_aggs: bool) -> i64 {
        if self.fetch_size <= 0 {
            return self.fetch_size;
        }
        if streaming_aggs {
            return self.fetch_size + self.from;
        }

        let left = if self.req_size != -1 {
            self.fetch_size - self.curr_res_size
        } else {
            self.fetch_size
        };
        left + self.hits_to_skip
    }

    /// Drops the rows `from` still skips off the front of a partition result.
    pub(crate) fn skip(&mut self, res: &mut Response, streaming_aggs: bool) {
        let to_skip = if streaming_aggs {
            self.from
        } else {
            self.hits_to_skip
        };
        let skip = to_skip.min(res.hits.len() as i64);
        if skip <= 0 {
            return;
        }

        res.hits.drain(..skip as usize);
        res.total = res.hits.len();
        res.size = res.total as i64;
        if !streaming_aggs {
            self.hits_to_skip -= skip;
        }
    }

    /// Counts the rows of `res` toward the page and cuts the rows past the requested size; a
    /// capped page is cut to the default limit, flagged; true when that cut dropped rows.
    pub(crate) fn take(&mut self, res: &mut Response, streaming_aggs: bool) -> bool {
        let rows = res.total as i64;
        // A streaming aggs chunk holds every row so far and replaces the last, so it counts alone.
        let before = if streaming_aggs {
            0
        } else {
            self.curr_res_size
        };
        if !streaming_aggs {
            self.curr_res_size += rows;
        }

        // Rows a VRL adds past a capped page never met the look-ahead row's check.
        let page = self.req_size - i64::from(self.capped);
        if self.req_size <= 0 || before + rows < page {
            return false;
        }

        let allowed = (page - before) as usize;
        let dropped = res.hits.len() > allowed;
        res.hits.truncate(allowed);
        res.total = res.hits.len();
        if !(self.capped && dropped) {
            return false;
        }

        self.flag(res, streaming_aggs);
        true
    }

    /// Never true under streaming aggs, whose rows only count once the last partition merges.
    pub(crate) fn is_full(&self) -> bool {
        self.cut || (self.req_size > 0 && self.curr_res_size >= self.req_size)
    }

    fn flag(&mut self, res: &mut Response, streaming_aggs: bool) {
        res.is_partial = true;
        if !res.function_error.iter().any(|e| e == CAPPED_RESULTS_MSG) {
            res.function_error.push(CAPPED_RESULTS_MSG.to_string());
        }
        self.cut = !streaming_aggs;
    }
}

/// The page a request of `size` rows that asked for no size gets: the default limit, unless it
/// asked for no limit at all.
pub(crate) fn default_page(size: i64) -> Option<i64> {
    let default_limit = get_config().limit.query_default_limit;
    (size <= 0 && size > QUERY_WITH_NO_LIMIT && default_limit > 0).then_some(default_limit)
}

#[cfg(test)]
mod tests {
    use config::{
        QUERY_WITH_NO_LIMIT,
        meta::search::{CAPPED_RESULTS_MSG, Request, Response, SearchEventType},
    };

    use super::Pagination;

    fn request(size: i64, from: i64) -> Request {
        let mut req = Request {
            search_type: Some(SearchEventType::UI),
            ..Default::default()
        };
        req.query.size = size;
        req.query.from = from;
        req
    }

    fn page(size: i64, from: i64) -> Pagination {
        Pagination::new(&request(size, from), false)
    }

    fn rows(n: usize) -> Response {
        Response {
            hits: (0..n).map(|i| serde_json::json!({ "i": i })).collect(),
            total: n,
            ..Default::default()
        }
    }

    #[test]
    fn take_cuts_the_rows_past_the_requested_size() {
        let mut page = page(5, 0);
        let mut first = rows(3);
        page.take(&mut first, false);
        assert_eq!(first.hits.len(), 3);
        assert!(!page.is_full());
        let mut second = rows(4);
        page.take(&mut second, false);
        assert_eq!((second.hits.len(), second.total), (2, 2));
        assert!(page.is_full());
    }

    #[test]
    fn skip_spans_partitions_and_fetches_the_skipped_rows() {
        let mut page = page(2, 3);
        assert_eq!(page.rows_to_fetch(false), 5);
        let mut first = rows(2);
        page.skip(&mut first, false);
        assert!(first.hits.is_empty());
        let mut second = rows(4);
        page.skip(&mut second, false);
        assert_eq!(second.hits[0]["i"], 1);
        assert_eq!(page.rows_to_fetch(false), 2);
    }

    #[test]
    fn unlimited_page_keeps_fetching_across_partitions() {
        let mut page = page(QUERY_WITH_NO_LIMIT, 3);
        assert_eq!(page.rows_to_fetch(false), QUERY_WITH_NO_LIMIT);
        assert_eq!(page.rows_to_fetch(true), QUERY_WITH_NO_LIMIT);

        let mut first = rows(2);
        page.skip(&mut first, false);
        page.take(&mut first, false);
        assert!(first.hits.is_empty());
        assert!(!page.is_full());
        assert_eq!(page.rows_to_fetch(false), QUERY_WITH_NO_LIMIT);

        let mut second = rows(4);
        page.skip(&mut second, false);
        page.take(&mut second, false);
        assert_eq!(second.hits[0]["i"], 1);
        assert_eq!(second.hits.len(), 3);
        assert!(!page.is_full());
    }

    #[test]
    fn default_limit_sizes_survive_offsets_and_partitions() {
        for size in [-998, -1, 0] {
            let mut page = page(size, 3);
            assert_eq!(page.rows_to_fetch(false), size);
            assert_eq!(page.rows_to_fetch(true), size);

            let mut first = rows(5);
            page.skip(&mut first, false);
            page.take(&mut first, false);
            assert_eq!(first.hits.len(), 2);
            assert_eq!(page.rows_to_fetch(false), size);
        }
    }

    /// A capped page of five rows, which resolve asks for as six.
    fn capped(from: i64) -> Pagination {
        Pagination::new(&request(6, from), true)
    }

    #[test]
    fn a_capped_page_drops_the_row_past_it_and_flags_the_cut() {
        let mut page = capped(0);
        assert_eq!(page.rows_to_fetch(false), 6);
        let mut first = rows(3);
        assert!(!page.cap(&mut first, 6, false));
        page.take(&mut first, false);
        assert_eq!(first.size, 5);
        assert!(!first.is_partial && !page.is_full());

        assert_eq!(page.rows_to_fetch(false), 3);
        let mut second = rows(3);
        assert!(page.cap(&mut second, 3, false));
        page.take(&mut second, false);
        assert_eq!((second.hits.len(), second.total), (2, 2));
        assert!(second.is_partial);
        assert_eq!(second.function_error, vec![CAPPED_RESULTS_MSG]);
        assert!(page.is_full());
    }

    #[test]
    fn a_capped_page_holding_exactly_the_limit_reads_one_more_row() {
        let mut page = capped(0);
        let mut first = rows(5);
        assert!(!page.cap(&mut first, 6, false));
        page.take(&mut first, false);
        assert!(!first.is_partial && !page.is_full());

        assert_eq!(page.rows_to_fetch(false), 1);
        let mut empty = rows(0);
        assert!(!page.cap(&mut empty, 1, false));
        page.take(&mut empty, false);
        assert!(!page.is_full());
    }

    #[test]
    fn rows_a_vrl_adds_past_a_capped_page_are_cut_and_flagged() {
        let mut page = capped(0);
        let mut res = rows(3);
        assert!(!page.cap(&mut res, 6, false));

        // A result array VRL grew the chunk past the page.
        let mut res = rows(7);
        assert!(page.take(&mut res, false));
        assert_eq!((res.hits.len(), res.total), (5, 5));
        assert!(res.is_partial);
        assert_eq!(res.function_error, vec![CAPPED_RESULTS_MSG]);
        assert!(page.is_full());
    }

    #[test]
    fn the_rows_a_capped_page_skips_do_not_count_toward_it() {
        let mut page = capped(3);
        assert_eq!(page.rows_to_fetch(false), 9);
        let mut res = rows(9);
        assert!(page.cap(&mut res, 9, false));
        page.skip(&mut res, false);
        page.take(&mut res, false);
        assert_eq!(res.hits.len(), 5);
        assert_eq!(res.hits[0]["i"], 3);
        assert!(page.is_full());
    }

    #[test]
    fn a_plan_past_the_page_is_cut_to_it() {
        let mut capped = capped(0);
        let mut res = rows(9);
        assert!(capped.cap(&mut res, 6, false));
        assert_eq!(res.hits.len(), 5);

        let mut page = page(5, 0);
        let mut res = rows(9);
        assert!(!page.cap(&mut res, 5, false));
        page.take(&mut res, false);
        assert_eq!((res.hits.len(), res.total), (5, 5));
    }

    #[test]
    fn each_streaming_aggs_chunk_is_capped_on_its_own() {
        let mut page = capped(2);
        for _ in 0..2 {
            assert_eq!(page.rows_to_fetch(true), 8);
            let mut chunk = rows(8);
            assert!(page.cap(&mut chunk, 8, true));
            page.skip(&mut chunk, true);
            assert_eq!(chunk.hits.len(), 5);
        }
        assert!(!page.is_full());
    }

    #[test]
    fn rows_a_vrl_adds_to_a_streaming_aggs_chunk_are_cut_without_counting() {
        for (mut page, flagged) in [(page(2, 0), false), (capped(0), true)] {
            let page_size = page.req_size - i64::from(page.capped);
            for _ in 0..2 {
                // A result array VRL grew the chunk past the page.
                let mut chunk = rows(page_size as usize + 1);
                assert_eq!(page.take(&mut chunk, true), flagged);
                assert_eq!(chunk.hits.len() as i64, page_size);
                assert_eq!(chunk.is_partial, flagged);
            }

            assert!(!page.is_full());
        }
    }

    #[test]
    fn only_a_capped_page_is_flagged() {
        for mut page in [page(5, 0), page(QUERY_WITH_NO_LIMIT, 0)] {
            assert!(!page.cap(&mut rows(5), 5, false));
        }
    }

    #[test]
    fn every_streaming_aggs_chunk_skips_from_again() {
        let mut page = page(2, 3);

        for _ in 0..2 {
            assert_eq!(page.rows_to_fetch(true), 5);
            let mut chunk = rows(5);
            page.skip(&mut chunk, true);
            assert_eq!(chunk.hits[0]["i"], 3);
            assert_eq!((chunk.hits.len(), chunk.total), (2, 2));
        }
    }
}

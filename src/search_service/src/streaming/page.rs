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
    meta::search::{Request, Response},
    utils::sql::is_explain_query,
};

/// Size and range accounting shared by every step of one streaming page.
pub(crate) struct PageBudget {
    /// Rows the page asks for; -1 is unlimited.
    pub(crate) req_size: i64,
    /// The request's size, which an EXPLAIN still fetches with although nothing caps it.
    fetch_size: i64,
    curr_res_size: i64,
    /// Pagination restarts at the first partition and skips `from` rows across partitions.
    hits_to_skip: i64,
    pub(crate) window: (i64, i64),
    /// Microseconds of the window searched so far, for progress events.
    searched: i64,
}

impl PageBudget {
    pub(crate) fn new(req: &Request) -> Self {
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
            window: (req.query.start_time, req.query.end_time),
            searched: 0,
        }
    }

    /// Rows a partition still has to fetch: the requested ones plus those still to skip.
    pub(crate) fn rows_needed(&self, streaming_aggs: bool) -> i64 {
        let left = if self.req_size != -1 && !streaming_aggs {
            self.fetch_size - self.curr_res_size
        } else {
            self.fetch_size
        };
        left + self.hits_to_skip
    }

    /// Drops the rows `from` still skips off the front of a partition result.
    pub(crate) fn drop_skipped_rows(&mut self, res: &mut Response) {
        let skip = self.hits_to_skip.min(res.total as i64);
        if skip > 0 {
            res.hits.drain(..skip as usize);
            res.total = res.hits.len();
            res.size = res.total as i64;
            self.hits_to_skip -= skip;
        }
    }

    /// Counts the rows of `res` toward the page and cuts the rows past the requested size.
    pub(crate) fn take_rows(&mut self, res: &mut Response) {
        let rows = res.total as i64;
        self.curr_res_size += rows;
        if self.req_size > 0 && self.curr_res_size >= self.req_size {
            let allowed = (self.req_size - (self.curr_res_size - rows)) as usize;
            res.hits.truncate(allowed);
            res.total = res.hits.len();
        }
    }

    /// Never true under streaming aggs, whose rows only count once the last partition merges.
    pub(crate) fn is_full(&self) -> bool {
        self.req_size != -1 && self.req_size != 0 && self.curr_res_size >= self.req_size
    }

    /// Counts the partition `[start, end]` as searched and returns the share of the window
    /// searched so far, in percent, whatever order the partitions run in.
    pub(crate) fn progress(&mut self, start: i64, end: i64) -> usize {
        let (window_start, window_end) = self.window;
        if window_end <= window_start {
            return 0;
        }
        self.searched += end - start;
        let share = self.searched as f32 / (window_end - window_start) as f32;
        // Round away from 0% and 100%, so neither shows before the search starts or ends.
        let percent = if share < 0.5 {
            (share * 100.0).ceil()
        } else {
            (share * 100.0).floor()
        };
        (percent as usize).min(100)
    }
}

#[cfg(test)]
mod tests {
    use config::meta::search::{Request, Response, SearchEventType};

    use super::PageBudget;

    fn page(size: i64, from: i64) -> PageBudget {
        let mut req = Request {
            search_type: Some(SearchEventType::UI),
            ..Default::default()
        };
        req.query.size = size;
        req.query.from = from;
        PageBudget::new(&req)
    }

    fn rows(n: usize) -> Response {
        Response {
            hits: (0..n).map(|i| serde_json::json!({ "i": i })).collect(),
            total: n,
            ..Default::default()
        }
    }

    fn window(start: i64, end: i64) -> PageBudget {
        PageBudget {
            window: (start, end),
            ..page(10, 0)
        }
    }

    #[test]
    fn progress_adds_up_the_searched_partitions_and_stays_within_0_and_100() {
        assert_eq!(window(200, 100).progress(0, 100), 0);
        assert_eq!(window(100, 100).progress(0, 100), 0);
        assert_eq!(window(0, 1000).progress(0, 0), 0);
        assert_eq!(window(0, 1000).progress(0, 2000), 100);

        let mut budget = window(0, 1000);
        assert_eq!(budget.progress(750, 1000), 25);
        assert_eq!(budget.progress(500, 750), 50);
        assert_eq!(budget.progress(0, 500), 100);
    }

    #[test]
    fn take_rows_cuts_the_rows_past_the_requested_size() {
        let mut page = page(5, 0);
        let mut first = rows(3);
        page.take_rows(&mut first);
        assert_eq!(first.hits.len(), 3);
        assert!(!page.is_full());
        let mut second = rows(4);
        page.take_rows(&mut second);
        assert_eq!((second.hits.len(), second.total), (2, 2));
        assert!(page.is_full());
    }

    #[test]
    fn drop_skipped_rows_spans_partitions_and_fetches_the_skipped_rows() {
        let mut page = page(2, 3);
        assert_eq!(page.rows_needed(false), 5);
        let mut first = rows(2);
        page.drop_skipped_rows(&mut first);
        assert!(first.hits.is_empty());
        let mut second = rows(4);
        page.drop_skipped_rows(&mut second);
        assert_eq!(second.hits[0]["i"], 1);
        assert_eq!(page.rows_needed(false), 2);
    }
}

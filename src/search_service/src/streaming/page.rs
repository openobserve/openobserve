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
    meta::{
        search::{Request, Response, SearchEventType},
        sql::OrderBy,
    },
    utils::sql::is_explain_query,
};

/// Size and range accounting shared by every step of one streaming page.
pub(crate) struct PageBudget {
    /// Rows the page asks for; -1 is unlimited.
    pub(crate) req_size: i64,
    curr_res_size: i64,
    /// Pagination restarts at the first partition and skips `from` rows across partitions.
    hits_to_skip: i64,
    /// The page window and its scan order, for progress events.
    pub(crate) window: (i64, i64),
    order: OrderBy,
}

impl PageBudget {
    pub(crate) fn new(req: &Request, scan_order: OrderBy) -> Self {
        // EXPLAIN hits are plan rows, which the requested result size must not cap.
        let req_size = if is_explain_query(&req.query.sql) {
            -1
        } else {
            req.query.size
        };
        let order = if partitions_newest_first(req) {
            OrderBy::Desc
        } else {
            scan_order
        };
        Self {
            req_size,
            curr_res_size: 0,
            hits_to_skip: req.query.from,
            window: (req.query.start_time, req.query.end_time),
            order,
        }
    }

    /// Rows a partition still has to fetch: the requested ones plus those still to skip.
    pub(crate) fn rows_needed(&self, size: i64, streaming_aggs: bool) -> i64 {
        let left = if self.req_size != -1 && !streaming_aggs {
            size - self.curr_res_size
        } else {
            size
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

    /// The share of the window searched once the partition `[start, end]` is done, in percent.
    pub(crate) fn progress(&self, start: i64, end: i64) -> usize {
        let (window_start, window_end) = self.window;
        if window_end <= window_start {
            return 0;
        }
        let done = if self.order == OrderBy::Desc {
            window_end - start
        } else {
            end - window_start
        };
        let share = done as f32 / (window_end - window_start) as f32;
        // Round away from 0% and 100%, so neither shows before the search starts or ends.
        let percent = if share < 0.5 {
            (share * 100.0).ceil()
        } else {
            (share * 100.0).floor()
        };
        (percent as usize).min(100)
    }
}

/// Dashboards and non-UI searches without a size limit stream the newest partition first.
pub(crate) fn partitions_newest_first(req: &Request) -> bool {
    let search_type = req.search_type.expect("populate search_type");
    search_type == SearchEventType::Dashboards
        || (req.query.size == -1 && search_type != SearchEventType::UI)
}

#[cfg(test)]
mod tests {
    use config::meta::{
        search::{Request, Response, SearchEventType},
        sql::OrderBy,
    };

    use super::PageBudget;

    fn page(size: i64, from: i64) -> PageBudget {
        let mut req = Request {
            search_type: Some(SearchEventType::UI),
            ..Default::default()
        };
        req.query.size = size;
        req.query.from = from;
        PageBudget::new(&req, OrderBy::Desc)
    }

    fn rows(n: usize) -> Response {
        Response {
            hits: (0..n).map(|i| serde_json::json!({ "i": i })).collect(),
            total: n,
            ..Default::default()
        }
    }

    fn window(start: i64, end: i64, order: OrderBy) -> PageBudget {
        PageBudget {
            window: (start, end),
            order,
            ..page(10, 0)
        }
    }

    #[test]
    fn progress_follows_the_scan_order_and_stays_within_0_and_100() {
        assert_eq!(window(200, 100, OrderBy::Asc).progress(0, 100), 0);
        assert_eq!(window(100, 100, OrderBy::Asc).progress(0, 100), 0);
        assert_eq!(window(0, 1000, OrderBy::Asc).progress(0, 0), 0);
        assert_eq!(window(0, 1000, OrderBy::Asc).progress(0, 250), 25);
        assert_eq!(window(0, 1000, OrderBy::Desc).progress(750, 1000), 25);
        assert_eq!(window(0, 1000, OrderBy::Desc).progress(0, 500), 100);
        assert_eq!(window(0, 1000, OrderBy::Asc).progress(0, 2000), 100);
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
        assert_eq!(page.rows_needed(2, false), 5);
        let mut first = rows(2);
        page.drop_skipped_rows(&mut first);
        assert!(first.hits.is_empty());
        let mut second = rows(4);
        page.drop_skipped_rows(&mut second);
        assert_eq!(second.hits[0]["i"], 1);
        assert_eq!(page.rows_needed(2, false), 2);
    }
}

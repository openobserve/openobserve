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
pub(crate) struct PageState {
    /// Rows the page asks for; -1 is unlimited.
    pub(crate) req_size: i64,
    curr_res_size: i64,
    /// Pagination restarts at the first partition and skips `from` rows across partitions.
    hits_to_skip: i64,
    /// The page window and its scan order, for progress events.
    pub(crate) window: (i64, i64),
    pub(crate) order: OrderBy,
    /// Partition trace ids carry a number unless the page is one partition.
    pub(crate) numbered: bool,
    pub(crate) partitions_run: usize,
    /// Set when the max query range shortened the window; every page then reports it.
    pub(crate) range_warning: Option<String>,
    pub(crate) range_budget: Option<RangeBudget>,
}

impl PageState {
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
            numbered: false,
            partitions_run: 0,
            range_warning: None,
            range_budget: None,
        }
    }

    /// Rows a partition still has to fetch: the requested ones plus those still to skip.
    pub(crate) fn rows_to_fetch(&self, size: i64, streaming_aggs: bool) -> i64 {
        let left = if self.req_size != -1 && !streaming_aggs {
            size - self.curr_res_size
        } else {
            size
        };
        left + self.hits_to_skip
    }

    /// Drops the rows `from` still skips off the front of a partition result.
    pub(crate) fn skip(&mut self, res: &mut Response) {
        let skip = self.hits_to_skip.min(res.total as i64);
        if skip > 0 {
            res.hits = res.hits[skip as usize..].to_vec();
            res.total = res.hits.len();
            res.size = res.total as i64;
            self.hits_to_skip -= skip;
        }
    }

    /// Counts `rows` of `res` toward the page and cuts the rows past the requested size.
    pub(crate) fn count(&mut self, res: &mut Response, rows: i64) {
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

    pub(crate) fn budget_spent(&self) -> bool {
        self.range_budget.as_ref().is_some_and(|b| b.hours <= 0.0)
    }
}

/// Hours of uncached data a page around a cached range may still scan.
pub(crate) struct RangeBudget {
    pub(crate) hours: f64,
    /// The window reported as searched once the budget runs out.
    pub(crate) partial_window: (i64, i64),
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

    use super::PageState;

    fn page(size: i64, from: i64) -> PageState {
        let mut req = Request {
            search_type: Some(SearchEventType::UI),
            ..Default::default()
        };
        req.query.size = size;
        req.query.from = from;
        PageState::new(&req, OrderBy::Desc)
    }

    fn rows(n: usize) -> Response {
        Response {
            hits: (0..n).map(|i| serde_json::json!({ "i": i })).collect(),
            total: n,
            ..Default::default()
        }
    }

    #[test]
    fn count_cuts_the_rows_past_the_requested_size() {
        let mut page = page(5, 0);
        let mut first = rows(3);
        page.count(&mut first, 3);
        assert_eq!(first.hits.len(), 3);
        assert!(!page.is_full());
        let mut second = rows(4);
        page.count(&mut second, 4);
        assert_eq!((second.hits.len(), second.total), (2, 2));
        assert!(page.is_full());
    }

    #[test]
    fn skip_spans_partitions_and_fetches_the_skipped_rows() {
        let mut page = page(2, 3);
        assert_eq!(page.rows_to_fetch(2, false), 5);
        let mut first = rows(2);
        page.skip(&mut first);
        assert!(first.hits.is_empty());
        let mut second = rows(4);
        page.skip(&mut second);
        assert_eq!(second.hits[0]["i"], 1);
        assert_eq!(page.rows_to_fetch(2, false), 2);
    }
}

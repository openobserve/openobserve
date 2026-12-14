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

//! Edge calls per 5-minute slice, as the incident linker reads them. Plain data; the read lives
//! in `read.rs`.

use super::resolve::CLIENT_TYPE_USER;

pub const SLICE_MICROS: i64 = 300 * 1_000_000;

/// Slice `i` covers `(slice_end(i) - 5 min, slice_end(i)]`; every end is a multiple of 5 minutes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Grid {
    /// Microseconds; the end of slice 0.
    pub start: i64,
    pub len: usize,
}

impl Grid {
    /// Every slice end from `from` to `to`, both aligned down to 5 minutes; one slice at least.
    pub fn spanning(from: i64, to: i64) -> Self {
        let last = to - to.rem_euclid(SLICE_MICROS);
        let first = from - from.rem_euclid(SLICE_MICROS);
        let len = ((last - first).max(0) / SLICE_MICROS) as usize + 1;
        Self {
            start: last - (len as i64 - 1) * SLICE_MICROS,
            len,
        }
    }

    pub fn end(&self) -> i64 {
        self.slice_end(self.len - 1)
    }

    pub fn slice_end(&self, i: usize) -> i64 {
        self.start + i as i64 * SLICE_MICROS
    }

    /// `None` for a timestamp off the grid.
    pub fn index_of(&self, ts: i64) -> Option<usize> {
        let offset = ts.checked_sub(self.start)?;
        let on_grid = offset >= 0 && offset % SLICE_MICROS == 0;
        on_grid
            .then_some((offset / SLICE_MICROS) as usize)
            .filter(|i| *i < self.len)
    }

    /// The slices whose end lies in `(from, to]`; none when no slice of the grid does.
    pub fn slices_between(&self, from: i64, to: i64) -> Option<(usize, usize)> {
        if to < self.start {
            return None;
        }
        let hi = (((to - self.start) / SLICE_MICROS) as usize).min(self.len - 1);
        let lo = if from < self.start {
            0
        } else {
            ((from - self.start) / SLICE_MICROS) as usize + 1
        };
        (lo <= hi).then_some((lo, hi))
    }

    /// The slice `ts` falls in, clamped to the grid.
    pub fn floor_index(&self, ts: i64) -> usize {
        let offset = (ts - self.start).max(0) / SLICE_MICROS;
        (offset as usize).min(self.len - 1)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct EdgeKey {
    pub trace_stream: String,
    pub agent_env: String,
    pub client: String,
    pub server: String,
}

/// Calls per slice of one edge key, with the types of its latest variant.
#[derive(Clone, Debug, PartialEq)]
pub struct EdgeSeries {
    pub key: EdgeKey,
    pub client_type: String,
    pub connection_type: String,
    pub calls: Vec<f64>,
}

impl EdgeSeries {
    pub fn is_entry(&self) -> bool {
        self.client_type == CLIENT_TYPE_USER
    }
}

/// Calls and failed calls per slice on one grid; a point the engine left out is no calls.
#[derive(Clone, Debug, PartialEq)]
pub struct EdgeSlices {
    pub grid: Grid,
    pub calls: Vec<EdgeSeries>,
    /// Only for edge keys with a failed-call series.
    pub failed: Vec<EdgeSeries>,
}

#[cfg(test)]
mod tests {
    use chrono::{TimeZone, Utc};

    use super::*;

    fn wednesday() -> i64 {
        Utc.with_ymd_and_hms(2026, 12, 9, 12, 0, 0)
            .unwrap()
            .timestamp_micros()
    }

    #[test]
    fn a_grid_spans_aligned_slice_ends_from_its_start_to_its_end() {
        let day = 24 * 3600 * 1_000_000;
        let grid = Grid::spanning(wednesday() - day + 7, wednesday() + 123_456);
        assert_eq!(grid.end(), wednesday());
        assert_eq!(grid.start, wednesday() - day);
        assert_eq!(grid.len, 288 + 1);
        assert_eq!(grid.index_of(grid.end()), Some(grid.len - 1));
        assert_eq!(grid.index_of(grid.start), Some(0));
        assert_eq!(grid.index_of(grid.start + 1), None);
        assert_eq!(grid.index_of(grid.end() + SLICE_MICROS), None);
        assert_eq!(grid.floor_index(grid.end() + day), grid.len - 1);
        assert_eq!(grid.floor_index(grid.start + SLICE_MICROS + 1), 1);
        let reversed = Grid::spanning(wednesday(), wednesday() - day);
        assert_eq!((reversed.start, reversed.len), (wednesday() - day, 1));
    }

    #[test]
    fn slices_between_takes_the_slice_ends_in_a_left_open_span() {
        let grid = Grid::spanning(wednesday() - 3600 * 1_000_000, wednesday());
        let end = grid.end();
        let at = |slices_back: i64| end - slices_back * SLICE_MICROS;
        assert_eq!(
            grid.slices_between(at(3), at(0)),
            Some((grid.len - 3, grid.len - 1))
        );
        // an off-grid start keeps the slice that ends after it
        assert_eq!(
            grid.slices_between(at(3) + 1, at(0) - 1),
            Some((grid.len - 3, grid.len - 2))
        );
        assert_eq!(grid.slices_between(at(1), at(1)), None);
        assert_eq!(grid.slices_between(end, end + SLICE_MICROS), None);
        assert_eq!(
            grid.slices_between(grid.start - SLICE_MICROS, grid.start),
            Some((0, 0))
        );
        assert_eq!(grid.slices_between(0, grid.start - 1), None);
    }

    #[test]
    fn only_a_user_client_is_an_entry_edge() {
        let series = |client_type: &str| EdgeSeries {
            key: EdgeKey {
                trace_stream: "traces".to_string(),
                agent_env: String::new(),
                client: "user".to_string(),
                server: "web".to_string(),
            },
            client_type: client_type.to_string(),
            connection_type: String::new(),
            calls: vec![],
        };
        assert!(series(CLIENT_TYPE_USER).is_entry());
        assert!(!series("").is_entry());
    }
}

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

/// How much of a search's time window its partitions have covered so far.
pub(crate) struct TimeProgress {
    window: (i64, i64),
    /// Microseconds of the window searched so far.
    searched: i64,
}

impl TimeProgress {
    pub(crate) fn new(window: (i64, i64)) -> Self {
        Self {
            window,
            searched: 0,
        }
    }

    /// Counts the partition `[start, end]` as searched and returns the share of the window
    /// searched so far, in percent, whatever order the partitions run in.
    pub(crate) fn advance(&mut self, start: i64, end: i64) -> usize {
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
    use super::TimeProgress;

    #[test]
    fn advance_adds_up_the_searched_partitions_and_stays_within_0_and_100() {
        assert_eq!(TimeProgress::new((200, 100)).advance(0, 100), 0);
        assert_eq!(TimeProgress::new((100, 100)).advance(0, 100), 0);
        assert_eq!(TimeProgress::new((0, 1000)).advance(0, 0), 0);
        assert_eq!(TimeProgress::new((0, 1000)).advance(0, 2000), 100);

        let mut progress = TimeProgress::new((0, 1000));
        assert_eq!(progress.advance(750, 1000), 25);
        assert_eq!(progress.advance(500, 750), 50);
        assert_eq!(progress.advance(0, 500), 100);
    }
}

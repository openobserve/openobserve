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

//! Span weights from the OpenTelemetry sampling threshold `ot=th` in a span's `tracestate`.

use std::sync::atomic::{AtomicI64, Ordering};

use config::utils::time::now_micros;

/// Column holding a span's adjusted count. Written only when the count is above 1, so
/// unsampled streams never gain it, and read as `COALESCE(o2_sampling_adjusted_count, 1)`.
pub const O2_SAMPLING_ADJUSTED_COUNT: &str = "o2_sampling_adjusted_count";

/// Without a cap about 128 spans at `th:ffffffffffffff` (2^56 each) overflow the catalog's
/// `CAST(SUM(weight) AS BIGINT)` and fail the whole query.
pub const MAX_ADJUSTED_COUNT: f64 = 1_000_000.0;

const MAX_THRESHOLD_DIGITS: usize = 14;
const TWO_POW_56: f64 = 72_057_594_037_927_936.0;
const CLAMP_WARN_INTERVAL_MICROS: i64 = 60_000_000;

static LAST_CLAMP_WARN_MICROS: AtomicI64 = AtomicI64::new(0);

/// Adjusted count of a span from its `tracestate`, or `None` when the span carries no valid
/// `ot=th` value or was kept with probability 1.
pub fn adjusted_count(trace_state: &str) -> Option<f64> {
    let threshold = ot_threshold(trace_state)?;
    let count = TWO_POW_56 / (TWO_POW_56 - threshold as f64);
    if count > MAX_ADJUSTED_COUNT {
        warn_clamped(trace_state);
        return Some(MAX_ADJUSTED_COUNT);
    }
    (count > 1.0).then_some(count)
}

/// The `th` value of the `ot` member, as a 56-bit threshold.
fn ot_threshold(trace_state: &str) -> Option<u64> {
    let ot = trace_state
        .split(',')
        .find_map(|member| member.trim().strip_prefix("ot="))?;
    let th = ot.split(';').find_map(|field| field.strip_prefix("th:"))?;
    parse_threshold(th)
}

fn warn_clamped(trace_state: &str) {
    let now = now_micros();
    let last = LAST_CLAMP_WARN_MICROS.load(Ordering::Relaxed);
    if now - last >= CLAMP_WARN_INTERVAL_MICROS
        && LAST_CLAMP_WARN_MICROS
            .compare_exchange(last, now, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
    {
        log::warn!(
            "[TRACES] span weight from tracestate {trace_state:?} clamped to {MAX_ADJUSTED_COUNT}; \
             further clamps are not logged for a minute"
        );
    }
}

fn parse_threshold(th: &str) -> Option<u64> {
    let valid = !th.is_empty()
        && th.len() <= MAX_THRESHOLD_DIGITS
        && th
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if !valid {
        return None;
    }
    let value = u64::from_str_radix(th, 16).ok()?;
    // Trailing zeros are dropped on the wire, so pad back to 14 digits.
    Some(value << (4 * (MAX_THRESHOLD_DIGITS - th.len())))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(actual: Option<f64>, expected: f64) -> bool {
        actual.is_some_and(|a| (a - expected).abs() < 1e-9 * expected)
    }

    #[test]
    fn reads_common_thresholds() {
        // 50%
        assert!(close(adjusted_count("ot=th:8"), 2.0));
        // 25%
        assert!(close(adjusted_count("ot=th:c"), 4.0));
        // 10% as written by tail_sampling with the usetracestate gate
        assert!(close(adjusted_count("ot=th:e6666666666666"), 10.0));
        // 10% as written by probabilistic_sampler in proportional mode
        let short = adjusted_count("ot=th:e666").unwrap();
        assert!((short - 10.0).abs() < 0.01, "{short}");
    }

    #[test]
    fn kept_with_probability_one_has_no_weight() {
        assert_eq!(adjusted_count("ot=th:0"), None);
        assert_eq!(adjusted_count("ot=th:00000000000000"), None);
    }

    #[test]
    fn finds_th_among_other_fields_and_vendors() {
        assert!(close(adjusted_count("ot=rv:abcdef01234567;th:8"), 2.0));
        assert!(close(
            adjusted_count("vendor=x, ot=th:8;rv:00112233445566"),
            2.0
        ));
        assert!(close(adjusted_count("congo=t61rcWkgMzE,ot=th:c"), 4.0));
    }

    #[test]
    fn ignores_missing_or_invalid_thresholds() {
        for trace_state in [
            "",
            "vendor=value",
            "ot=rv:abcdef01234567",
            "ot=th:",
            "ot=th:E6",              // uppercase is not allowed
            "ot=th:g1",              // not hex
            "ot=th:123456789abcdef", // 15 digits
            "not-ot=th:8",
        ] {
            assert_eq!(adjusted_count(trace_state), None, "{trace_state}");
        }
    }

    #[test]
    fn caps_the_weight() {
        assert_eq!(
            adjusted_count("ot=th:ffffffffffffff"),
            Some(MAX_ADJUSTED_COUNT)
        );
    }
}

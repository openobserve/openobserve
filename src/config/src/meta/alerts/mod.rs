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

pub mod ack;
pub mod action_items;
pub mod aggregation_level;
pub mod alert;
pub mod alert_calibration;
pub mod auto_investigate;
pub mod change_events;
pub mod composite;
pub mod condition_ops;
pub mod content_spec;
pub mod dispatch;
pub mod grouping;
pub mod housekeeping;
pub mod incident_chat;
pub mod incident_chat_commands;
pub mod incident_custom_fields;
pub mod incident_fields;
pub mod incident_teams;
pub mod incident_workflows;
pub mod incidents;
pub mod insights;
pub mod lease;
pub mod level;
pub mod merge;
pub mod notification_kind;
pub mod priority;
pub mod prom_rule;
pub mod rca_runs;
pub mod rca_steering;
pub mod recovery;
pub mod reviews;
pub mod similarity;
pub mod state;
pub mod state_level;
pub mod tags;
pub mod what_changed;

use std::str::FromStr;

use chrono::{Duration, FixedOffset, LocalResult, Offset, TimeZone, Timelike, Utc};
use chrono_tz::Tz;
use cron::Schedule;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{
    meta::search::SearchEventType,
    stats::MemorySize,
    utils::{
        json::{Map, Value},
        rand::get_rand_num_within,
    },
};

/// Minimum silence applied to a realtime alert after each notification, even
/// when the alert's own silence is 0 — without a floor, every matching
/// ingestion request sends a notification and its db writes.
const REALTIME_MIN_SILENCE_SECS: i64 = 30;
// Wider than any zone's clock change, so both copies of a repeated local time are seen.
const CLOCK_CHANGE_WINDOW_HOURS: i64 = 3;

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema, PartialEq, Default)]
#[serde(default)]
pub struct TriggerCondition {
    /// (minutes)
    pub period: i64, // 10 minutes
    #[serde(default)]
    pub operator: Operator, // >=
    #[serde(default)]
    pub threshold: i64, // 3 times = CRITICAL level
    /// Warning threshold, sharing `operator` with `threshold` — one operator
    /// for both levels, no mixed directions (T-2). `None` = single-level
    /// alert, i.e. exactly the legacy behaviour.
    /// Validated by `level::validate_thresholds` — "less severe" is
    /// direction-dependent, so this is NOT simply `< threshold`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning_threshold: Option<i64>,
    /// Whether a Warning-level match delivers a notification (D11).
    /// `None` = true — warnings notify unless explicitly opted out.
    /// Persisted in `trigger_thresholds`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notify_on_warning: Option<bool>,
    /// (seconds)
    #[serde(default)]
    pub frequency: i64, // 1 minute
    #[serde(default)]
    pub cron: String, // Cron Expression
    #[serde(default)]
    pub frequency_type: FrequencyType,
    #[serde(default)]
    /// (minutes)
    pub silence: i64, // silence for 10 minutes after fire an alert
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timezone: Option<String>,
    /// (seconds)
    #[serde(default)]
    pub tolerance_in_secs: Option<i64>,
    #[serde(default = "default_align_time")]
    pub align_time: bool,
}

pub fn default_align_time() -> bool {
    true
}

impl MemorySize for TriggerCondition {
    fn mem_size(&self) -> usize {
        std::mem::size_of::<TriggerCondition>() + self.timezone.mem_size()
    }
}

/// Get the current timezone offset in minutes for a given IANA timezone string
/// This automatically accounts for DST transitions
/// Falls back to the provided timezone_offset if parsing fails
fn get_timezone_from_string(
    timezone_str: Option<&str>,
    fallback_offset: i32,
) -> Result<Tz, FixedOffset> {
    if let Some(tz_str) = timezone_str
        && let Ok(tz) = unwrap_browser_time(tz_str).parse::<Tz>()
    {
        return Ok(tz);
    }
    // Fallback to FixedOffset for backward compatibility
    Err(fixed_offset(fallback_offset).unwrap_or_else(|| Utc.fix()))
}

/// Get timezone offset in minutes from a Tz timezone at a specific point in time
/// This is important for DST: the offset can be different in winter vs summer
fn get_offset_minutes_from_tz(tz: &Tz, at_time: chrono::DateTime<Utc>) -> i32 {
    let local_time = at_time.with_timezone(tz);
    local_time.offset().fix().local_minus_utc() / 60
}

/// Next cron fire strictly after `after`, with the cron matched against `tz` wall-clock time.
pub(crate) fn next_cron_in_zone(
    schedule: &Schedule,
    tz: &Tz,
    after: chrono::DateTime<Utc>,
) -> Option<chrono::DateTime<Utc>> {
    let offset_now = get_offset_minutes_from_tz(tz, after);
    let fixed = schedule
        .after(&after.with_timezone(&fixed_offset(offset_now)?))
        .next()
        .map(|t| t.with_timezone(&Utc));
    let window = Duration::hours(CLOCK_CHANGE_WINDOW_HOURS);
    // Two clock changes never fall within a day, so equal offsets at both ends rule one out.
    if let Some(t) = fixed
        && t - after <= Duration::days(1)
        && get_offset_minutes_from_tz(tz, t) == offset_now
        && get_offset_minutes_from_tz(tz, after - window) == offset_now
    {
        return Some(t);
    }
    next_cron_across_clock_change(schedule, tz, after)
}

/// Next cron fire after `after` in the named zone when it parses, else at `tz_offset` minutes.
pub fn next_cron_after(
    schedule: &Schedule,
    timezone: Option<&str>,
    tz_offset: i32,
    after: chrono::DateTime<Utc>,
) -> Option<chrono::DateTime<Utc>> {
    match timezone.and_then(|name| unwrap_browser_time(name).parse::<Tz>().ok()) {
        Some(tz) => next_cron_in_zone(schedule, &tz, after),
        None => schedule
            .after(&after.with_timezone(&fixed_offset(tz_offset)?))
            .next()
            .map(|t| t.with_timezone(&Utc)),
    }
}

/// Fires in `(after, until]` and the first after `until`, in the named zone or at `tz_offset`.
pub fn cron_fires_between(
    schedule: &Schedule,
    timezone: Option<&str>,
    tz_offset: i32,
    after: chrono::DateTime<Utc>,
    until: chrono::DateTime<Utc>,
) -> Option<(Vec<chrono::DateTime<Utc>>, chrono::DateTime<Utc>)> {
    match timezone.and_then(|name| unwrap_browser_time(name).parse::<Tz>().ok()) {
        Some(tz) => {
            // The on-time case: nothing is due by `until`, so the hours-wide walk is skipped.
            let first = next_cron_in_zone(schedule, &tz, after)?;
            if first > until {
                return Some((vec![], first));
            }
            Some((
                cron_fires_in_zone(schedule, &tz, after, until),
                next_cron_in_zone(schedule, &tz, until.max(after))?,
            ))
        }
        None => {
            let mut fires = schedule
                .after(&after.with_timezone(&fixed_offset(tz_offset)?))
                .map(|t| t.with_timezone(&Utc));
            let mut within = Vec::new();
            loop {
                let t = fires.next()?;
                if t > until {
                    return Some((within, t));
                }
                within.push(t);
            }
        }
    }
}

/// Every fire in `(after, until]` from one walk of the readings, not one rescan per fire.
fn cron_fires_in_zone(
    schedule: &Schedule,
    tz: &Tz,
    after: chrono::DateTime<Utc>,
    until: chrono::DateTime<Utc>,
) -> Vec<chrono::DateTime<Utc>> {
    let shift = Duration::hours(CLOCK_CHANGE_WINDOW_HOURS);
    let local_after = after.with_timezone(tz).naive_local();
    let local_until = until.with_timezone(tz).naive_local();
    let mut fires: Vec<_> = schedule
        .after(&Utc.from_utc_datetime(&(local_after - shift)))
        .map(|reading| reading.naive_utc())
        .take_while(|local| *local <= local_until + shift)
        .flat_map(|local| reading_instants(tz, local, shift))
        .flatten()
        .filter(|t| *t > after && *t <= until)
        .collect();
    // A repeated hour maps later readings to earlier instants, so the walk is not in order.
    fires.sort_unstable();
    fires.dedup();
    fires
}

/// The zone inside the UI's `Browser Time (<zone>)` option, else `name` unchanged.
fn unwrap_browser_time(name: &str) -> &str {
    name.get(..12)
        .filter(|prefix| prefix.eq_ignore_ascii_case("browser time"))
        .and_then(|_| name[12..].trim().strip_prefix('('))
        .and_then(|zone| zone.strip_suffix(')'))
        .map_or(name, str::trim)
}

fn next_cron_across_clock_change(
    schedule: &Schedule,
    tz: &Tz,
    after: chrono::DateTime<Utc>,
) -> Option<chrono::DateTime<Utc>> {
    let shift = Duration::hours(CLOCK_CHANGE_WINDOW_HOURS);
    let local_after = after.with_timezone(tz).naive_local();
    let mut best: Option<chrono::DateTime<Utc>> = None;
    // The cron walks local wall-clock readings, carried in a `Utc` value as a plain clock.
    for reading in schedule.after(&Utc.from_utc_datetime(&(local_after - shift))) {
        let local = reading.naive_utc();
        if best.is_some_and(|b| local > b.with_timezone(tz).naive_local() + shift) {
            break;
        }
        for t in reading_instants(tz, local, shift).into_iter().flatten() {
            if t > after && best.is_none_or(|b| t < b) {
                best = Some(t);
            }
        }
    }
    best
}

/// The instants a local wall-clock `reading` names in `tz`: two in a repeated hour, one otherwise.
fn reading_instants(
    tz: &Tz,
    local: chrono::NaiveDateTime,
    shift: Duration,
) -> [Option<chrono::DateTime<Utc>>; 2] {
    match tz.from_local_datetime(&local) {
        LocalResult::Single(t) => [Some(t.with_timezone(&Utc)), None],
        LocalResult::Ambiguous(first, second) => [
            Some(first.with_timezone(&Utc)),
            Some(second.with_timezone(&Utc)),
        ],
        // A skipped reading runs at that reading in the offset in force before the change.
        LocalResult::None => [skipped_reading_instant(tz, local, shift), None],
    }
}

fn skipped_reading_instant(
    tz: &Tz,
    local: chrono::NaiveDateTime,
    shift: Duration,
) -> Option<chrono::DateTime<Utc>> {
    let before = tz.from_local_datetime(&(local - shift)).earliest()?;
    let offset = Duration::seconds(before.offset().fix().local_minus_utc() as i64);
    Some(Utc.from_utc_datetime(&(local - offset)))
}

impl TriggerCondition {
    // TODO: Currently, the frequency for alert is in seconds, but the
    // frequency for derived stream is in minutes. This needs to be fixed for alert.
    /// freq_in_secs is true if the frequency is in seconds, false if it is in minutes
    pub fn get_next_trigger_time_non_aligned(
        &self,
        freq_in_secs: bool,
        timezone_offset: i32,
        apply_silence: bool,
        start_from: Option<i64>,
    ) -> Result<i64, anyhow::Error> {
        let frequency = if freq_in_secs {
            self.frequency
        } else {
            self.frequency
                .checked_mul(60)
                .ok_or_else(|| anyhow::anyhow!("frequency is out of range"))?
        };
        let tolerance = match self.tolerance_in_secs {
            Some(tolerance) if tolerance > 0 => {
                Duration::seconds(get_rand_num_within(0, tolerance as u64) as i64)
                    .num_microseconds()
                    .unwrap()
            }
            _ => 0,
        };
        let start_utc = start_from.map_or(Ok(Utc::now()), |from| {
            chrono::DateTime::<Utc>::from_timestamp_micros(from)
                .ok_or_else(|| anyhow::anyhow!("Error converting start_from value to timestamp"))
        })?;

        if self.frequency_type == FrequencyType::Cron {
            let schedule = Schedule::from_str(&self.cron)?;
            let after = if apply_silence {
                Duration::try_minutes(self.silence)
                    .and_then(|silence| start_utc.checked_add_signed(silence))
                    .ok_or_else(|| anyhow::anyhow!("silence is out of range"))?
            } else {
                start_utc
            };
            let next = match get_timezone_from_string(self.timezone.as_deref(), timezone_offset) {
                Ok(tz) => next_cron_in_zone(&schedule, &tz, after).map(|t| t.timestamp_micros()),
                Err(_) => {
                    let tz_offset = fixed_offset(timezone_offset).ok_or_else(|| {
                        anyhow::anyhow!("timezone offset {timezone_offset} minutes is out of range")
                    })?;
                    schedule
                        .after(&after.with_timezone(&tz_offset))
                        .next()
                        .map(|t| t.timestamp_micros())
                }
            };
            next.ok_or_else(|| anyhow::anyhow!("cron schedule has no future occurrence"))?
                .checked_add(tolerance)
                .ok_or_else(|| anyhow::anyhow!("tolerance is out of range"))
        } else if apply_silence {
            // silence is in minutes, frequency is in seconds
            // When the silence period is less than the frequency, the alert runs after the silence
            // period completely ignoring the frequency. So, if frequency is 60 mins and
            // silence is 10 mins, the condition is satisfied, in that case, the alert
            // will run after 10 mins of silence period. To avoid this scenario, we
            // should use the max of (frequency, silence) as the next_run_at.
            // Silence period is in minutes, and the frequency is in seconds.
            let delta = self
                .silence
                .checked_mul(60)
                .map(|silence| std::cmp::max(frequency, silence));
            delta
                .and_then(|delta| micros_after(start_utc.timestamp_micros(), delta, tolerance))
                .ok_or_else(|| anyhow::anyhow!("frequency/silence is out of range"))
        } else {
            micros_after(start_utc.timestamp_micros(), frequency, tolerance)
                .ok_or_else(|| anyhow::anyhow!("frequency is out of range"))
        }
    }

    /// Aligns the next trigger time to the previous interval boundary
    /// `next_run_at` is the timestamp to align
    /// `timezone_offset` is the timezone offset in minutes
    /// `frequency` is the frequency in seconds
    /// Returns the aligned timestamp
    /// Next trigger time should align with the pipeline timezone time
    /// if the frequency is 5 mins., and it is 11:03:00 now, the next trigger time should be
    /// 11:05:00
    pub fn align_time(
        next_run_at: i64,
        timezone_offset: i32,
        frequency: Option<i64>,
        timezone_str: Option<&str>,
    ) -> i64 {
        // Try to get DST-aware timezone offset if timezone string is provided
        let dt_utc = chrono::DateTime::from_timestamp_micros(next_run_at).unwrap_or_default();

        let current_offset_minutes = match get_timezone_from_string(timezone_str, timezone_offset) {
            Ok(tz) => {
                // Using Tz - DST-aware timezone, get the offset at next_run_at time
                get_offset_minutes_from_tz(&tz, dt_utc)
            }
            Err(_) => {
                // Fallback to provided timezone_offset for backward compatibility
                timezone_offset
            }
        };

        // Convert the timestamp to a DateTime with the calculated timezone offset
        let Some(timezone) = fixed_offset(current_offset_minutes) else {
            return next_run_at;
        };
        let dt = dt_utc.with_timezone(&timezone);

        // Get the minute and second of the next_run_at time
        let minute = dt.minute() as i64;
        let second = dt.second() as i64;

        let minutes_to_subtract = match frequency {
            Some(freq) if freq > 0 => {
                // Convert frequency from seconds to minutes
                let mut frequency_minutes = freq / 60;

                // in case received frequency is less than 60 s
                if frequency_minutes == 0 {
                    frequency_minutes = 1;
                }

                // Calculate how many minutes to subtract to reach the previous interval boundary
                let minutes_to_subtract = minute % frequency_minutes;

                // If we're exactly at an interval boundary and seconds are 0, don't adjust
                if minutes_to_subtract == 0 && second == 0 {
                    0
                } else {
                    minutes_to_subtract
                }
            }
            _ => 0,
        };

        // Create a new DateTime with the aligned time
        let aligned_dt = dt
            .checked_sub_signed(chrono::Duration::minutes(minutes_to_subtract))
            .unwrap_or(dt)
            .with_second(0)
            .unwrap_or(dt)
            .with_nanosecond(0)
            .unwrap_or(dt);

        // Convert back to microsecond timestamp
        aligned_dt.timestamp_micros()
    }

    /// Get the next trigger time aligned to the previous interval boundary
    /// `freq_in_secs` is true if the frequency is in seconds, false if it is in minutes
    /// `timezone_offset` is the timezone offset in minutes
    /// `apply_silence` is true if the silence period is applied, false otherwise
    pub fn get_aligned_next_trigger_time(
        &self,
        freq_in_secs: bool,
        timezone_offset: i32,
        apply_silence: bool,
        start_from: Option<i64>,
    ) -> Result<i64, anyhow::Error> {
        let next_run_at = self.get_next_trigger_time_non_aligned(
            freq_in_secs,
            timezone_offset,
            apply_silence,
            start_from,
        )?;
        // Cron frequency is handled by the cron library, so we don't need to align it
        if self.frequency_type != FrequencyType::Cron {
            // `align_time` expects frequency in seconds, so convert if necessary
            let frequency = if freq_in_secs {
                self.frequency
            } else {
                self.frequency * 60
            };
            Ok(Self::align_time(
                next_run_at,
                timezone_offset,
                Some(frequency),
                self.timezone.as_deref(),
            ))
        } else {
            Ok(next_run_at)
        }
    }

    pub fn get_next_trigger_time(
        &self,
        freq_in_secs: bool,
        timezone_offset: i32,
        apply_silence: bool,
        start_from: Option<i64>,
    ) -> Result<i64, anyhow::Error> {
        if self.align_time {
            self.get_aligned_next_trigger_time(
                freq_in_secs,
                timezone_offset,
                apply_silence,
                start_from,
            )
        } else {
            self.get_next_trigger_time_non_aligned(
                freq_in_secs,
                timezone_offset,
                apply_silence,
                start_from,
            )
        }
    }

    /// Effective realtime-alert silence in microseconds: the alert's own
    /// silence (minutes) floored by [`REALTIME_MIN_SILENCE_SECS`].
    pub fn effective_silence_micros(&self) -> i64 {
        self.silence
            .saturating_mul(60)
            .max(REALTIME_MIN_SILENCE_SECS)
            .saturating_mul(1_000_000)
    }

    /// The realtime floor alone, without the alert's own silence.
    pub fn min_silence_micros() -> i64 {
        REALTIME_MIN_SILENCE_SECS * 1_000_000
    }
}

impl TriggerCondition {
    /// Rejects the list/pattern operators, which a numeric threshold cannot evaluate.
    pub fn validate_threshold_operator(&self) -> Result<(), String> {
        reject_extended_threshold_operator("trigger condition", self.operator)
    }

    /// How long a group of this alert may go unobserved before M-7 resolves it,
    /// in microseconds, measured from `last_seen`.
    ///
    /// Two schedule shapes, and they cannot share an implementation. A fixed
    /// frequency is a constant, so `K × frequency` is the whole answer. A cron
    /// alert's numeric `frequency` is **not** the cadence it runs at, and the
    /// gap between consecutive fires is not even constant (weekday-only,
    /// monthly, DST), so its deadline has to be read off the schedule itself —
    /// anchored to this row's `last_seen` so it cannot drift between sweeps.
    pub fn group_resolve_threshold_micros(&self, last_seen: i64, k: i64, tz_offset: i32) -> i64 {
        use crate::meta::alerts::grouping::{
            cron_resolve_threshold_micros, resolve_threshold_micros,
        };

        if self.frequency_type != FrequencyType::Cron {
            return resolve_threshold_micros(self.frequency, k);
        }

        // An unparseable expression or an out-of-range timestamp must never
        // resolve a live group: saturating high leaves the row alone until the
        // schedule can be read, while any finite fallback would resolve groups
        // on a cadence nobody configured.
        let (Ok(schedule), Some(anchor)) = (
            Schedule::from_str(&self.cron),
            chrono::DateTime::from_timestamp_micros(last_seen),
        ) else {
            return i64::MAX;
        };

        let take = k.max(0) as usize;
        let occurrences: Vec<i64> =
            match get_timezone_from_string(self.timezone.as_deref(), tz_offset) {
                Ok(tz) => {
                    std::iter::successors(next_cron_in_zone(&schedule, &tz, anchor), |prev| {
                        next_cron_in_zone(&schedule, &tz, *prev)
                    })
                    .take(take)
                    .map(|d| d.timestamp_micros())
                    .collect()
                }
                Err(fixed) => schedule
                    .after(&anchor.with_timezone(&fixed))
                    .take(take)
                    .map(|d| d.timestamp_micros())
                    .collect(),
            };
        cron_resolve_threshold_micros(last_seen, occurrences, k)
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct TriggerEvalResults {
    pub data: Option<Vec<Map<String, Value>>>,
    pub end_time: i64,
    pub query_took: Option<i64>,
    /// Severity of the matched threshold (`alerts_2.md` Feature 1).
    /// `None` when nothing matched, or for evaluations with no level axis.
    /// Always `Some` when `data` is `Some` for a condition-bearing module.
    pub level: Option<level::AlertLevel>,
    /// The value that was compared — row count, or the aggregate for
    /// aggregation alerts. Recorded on the trigger record (T-9) so history can
    /// show "112 vs 100". For count alerts this is a LOWER BOUND once the
    /// search cap is reached (`alerts_2.md` §7.5).
    pub actual_value: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule_value: Option<String>,
    /// Which group/series produced `actual_value` ("host=b,region=eu"), for
    /// grouped aggregation and PromQL alerts (T-9). `None` for count alerts —
    /// a row count has no group identity.
    pub group_label: Option<String>,
    /// True when `actual_value` is a LOWER BOUND, not exact: the legacy
    /// SingleQuery count path fetched exactly its cap, so the true count may
    /// be higher (§7.5). History renders a `≥` prefix. Hybrid evaluations are
    /// always exact.
    pub value_is_lower_bound: bool,
    /// Per-group view of this evaluation — `Some` only for an alert that opted
    /// in to multi-alerts (M-9). `None` puts state persistence on exactly the
    /// path it took before this feature existed.
    ///
    /// Classification happens during evaluation rather than at persist time
    /// because that is where the aggregation's own thresholds are in scope:
    /// `TriggerCondition.threshold` is the group-COUNT gate for an aggregation
    /// alert, so classifying against it there would compare aggregates to a
    /// count.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_classification: Option<grouping::GroupClassification>,
    /// The evaluation completed but **observed nothing** — an SLO alert whose
    /// every window was frozen (stale watermark, coverage under the floor,
    /// superseded generation; `alerts_2.md` §7.6). Categorically different
    /// from "evaluated and nothing matched": a frozen run must not be recorded
    /// as `Ok`, or a measurement outage reads as a recovery for every
    /// burn-rate alert in the org (D34). Only `Slo` evaluations set this, and
    /// only with `data: None` and `level: None`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub frozen: bool,
}

#[derive(Clone, Default, Debug, Serialize, Deserialize, ToSchema, PartialEq)]
pub struct CompareHistoricData {
    #[serde(rename = "offSet")]
    pub offset: String,
}

impl MemorySize for CompareHistoricData {
    fn mem_size(&self) -> usize {
        std::mem::size_of::<CompareHistoricData>() + self.offset.mem_size()
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, ToSchema)]
pub enum FrequencyType {
    #[serde(rename = "cron")]
    Cron,
    #[serde(rename = "minutes")]
    #[default]
    Minutes,
}

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema, PartialEq, Default)]
pub struct QueryCondition {
    #[serde(default)]
    #[serde(rename = "type")]
    pub query_type: QueryType,
    #[schema(value_type = Option<Object>)]
    pub conditions: Option<AlertConditionParams>,
    pub sql: Option<String>,
    pub promql: Option<String>,              // (cpu usage / cpu total)
    pub promql_condition: Option<Condition>, // value >= 80
    /// WARNING value for the PromQL condition (alerts_2.md Feature 1).
    ///
    /// A sibling field rather than a member of `Condition`, which is shared by
    /// every filter in the product and must not grow alert-specific knobs.
    /// Shares `promql_condition.operator` with critical. `None` = single-level.
    ///
    /// Lenient deserialization: this arrives through
    /// `CreateAlertRequestBody`'s `#[serde(flatten)]`, which buffers via
    /// `Value`, where `arbitrary_precision` makes a number a map (D61).
    /// Without it a FRACTIONAL warning is rejected while an integer one works
    /// — found by end-to-end testing.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::meta::slo::lenient_f64::deserialize_opt"
    )]
    pub promql_warning_value: Option<f64>,
    /// Per-group alerting for a PromQL alert (M-9), where a "group" is one
    /// returned SERIES.
    ///
    /// A sibling of `promql_condition` rather than a member of
    /// [`Aggregation::multi_alert`], because a PromQL alert has no
    /// `aggregation` at all — its grouping is expressed in the PromQL itself
    /// (`sum by (pod) (…)`), not in a `group_by` column list.
    ///
    /// The group key is the series' FULL label set. That is what a series'
    /// identity already is in Prometheus, and it means the expression stays
    /// the single place grouping is decided — a separate label picker could
    /// only ever disagree with the `by (…)` clause beside it.
    ///
    /// `#[serde(default)]` carries the same backward-compatibility guarantee
    /// as its aggregation counterpart: an alert stored before this field
    /// existed deserializes to `false` and keeps its collapsed evaluation
    /// byte-for-byte. Nothing is inferred from the query returning several
    /// series — that would change paging cadence for every existing PromQL
    /// alert that happens to be unaggregated.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub promql_multi_alert: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub promql_rule_mode: bool,
    pub aggregation: Option<Aggregation>,
    #[serde(default)]
    pub vrl_function: Option<String>,
    #[serde(default)]
    pub search_event_type: Option<SearchEventType>,
    #[serde(default)]
    pub multi_time_range: Option<Vec<CompareHistoricData>>,
    /// Feature 5 (D42): the SLO condition, when `query_type` is `Slo`.
    ///
    /// Persisted in its own `alerts.query_slo_condition` column following the
    /// `query_aggregation` precedent — deliberately not `trigger_thresholds`,
    /// whose documented scope is threshold and level configuration only (D1).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slo_condition: Option<crate::meta::slo::condition::SloCondition>,
}

impl QueryCondition {
    /// Rejects the list/pattern operators on the aggregation `having` and the PromQL condition.
    pub fn validate_threshold_operators(&self) -> Result<(), String> {
        if let Some(agg) = self.aggregation.as_ref() {
            reject_extended_threshold_operator("aggregation having", agg.having.operator)?;
        }
        if let Some(cond) = self.promql_condition.as_ref() {
            reject_extended_threshold_operator("PromQL condition", cond.operator)?;
        }
        Ok(())
    }

    /// Whether this alert evaluates and pages per group.
    ///
    /// The aggregation and PromQL families store the opt-in in different places
    /// because they define a group differently — an aggregation alert by its
    /// `group_by` columns, a PromQL alert by each returned series' labels.
    /// Every caller downstream of evaluation cares only about the answer, so
    /// asking through one accessor is what keeps a family from being silently
    /// honoured by only half the dispatch path.
    ///
    /// **SLO alerts answer `false`, and that is correct — do not "fix" it.**
    /// `SloCondition.multi_alert` exists (SA-13) and `slo::evaluate` does read
    /// every group when it is set, but only to pick the WORST one:
    /// `evaluate_slo_alert` collapses the results into a single `level` +
    /// `group_label` and never populates `group_classification`. Per-group
    /// state rows are written only when a classification exists
    /// (`persist_alert_run_state`), so an SLO alert has none, and SA-13's
    /// "reuses Feature 3 verbatim" is not yet implemented.
    ///
    /// Returning `true` here would therefore switch OFF the alert-level
    /// delivery decision — silence windows, the escalation baseline,
    /// `notify_on_warning` — with nothing per-group to replace it, because no
    /// per-group dispatch runs. That is a regression, not a fix. When SA-13
    /// lands, this arm changes at the same time as the dispatch that justifies
    /// it. Pinned by `test_slo_alerts_deliberately_answer_false`.
    pub fn multi_alert_enabled(&self) -> bool {
        match self.query_type {
            QueryType::PromQL => self.promql_multi_alert,
            _ => self.aggregation.as_ref().is_some_and(|a| a.multi_alert),
        }
    }
}

impl MemorySize for QueryCondition {
    fn mem_size(&self) -> usize {
        std::mem::size_of::<QueryCondition>()
            + self.query_type.to_string().mem_size()
            + self.conditions.mem_size()
            + self.sql.mem_size()
            + self.promql.mem_size()
            + self.promql_condition.mem_size()
            + self.aggregation.mem_size()
            + self.vrl_function.mem_size()
            + self.multi_time_range.mem_size()
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize, ToSchema)]
#[serde(untagged)]
pub enum ConditionList {
    OrNode {
        or: Vec<ConditionList>,
    },
    AndNode {
        and: Vec<ConditionList>,
    },
    NotNode {
        not: Box<ConditionList>,
    },
    /// This variant handles data serialized in `Vec<Condition>`
    /// where all conditions are evaluated as conjunction
    #[serde(serialize_with = "serialize_legacy_conditions")]
    LegacyConditions(Vec<Condition>),
    EndCondition(Condition),
}

impl ConditionList {
    /// Save-time value checks for the extended operators; other operators always pass.
    pub fn validate_operator_values(&self) -> Result<(), String> {
        match self {
            ConditionList::OrNode { or: nodes } | ConditionList::AndNode { and: nodes } => nodes
                .iter()
                .try_for_each(ConditionList::validate_operator_values),
            ConditionList::NotNode { not } => not.validate_operator_values(),
            ConditionList::LegacyConditions(conditions) => conditions.iter().try_for_each(|c| {
                condition_ops::validate_condition_value(
                    &c.column,
                    &c.operator,
                    &c.value,
                    c.is_case_insensitive(),
                )
            }),
            ConditionList::EndCondition(c) => condition_ops::validate_condition_value(
                &c.column,
                &c.operator,
                &c.value,
                c.is_case_insensitive(),
            ),
        }
    }
}

impl MemorySize for ConditionList {
    fn mem_size(&self) -> usize {
        std::mem::size_of::<ConditionList>()
            + match self {
                ConditionList::OrNode { or } => or.mem_size(),
                ConditionList::AndNode { and } => and.mem_size(),
                ConditionList::NotNode { not } => not.mem_size(),
                ConditionList::LegacyConditions(conditions) => conditions.mem_size(),
                ConditionList::EndCondition(condition) => condition.mem_size(),
            }
    }
}

// Custom serializer function to serialize LegacyConditions as AndNode
fn serialize_legacy_conditions<S>(
    conditions: &[Condition],
    serializer: S,
) -> Result<S::Ok, S::Error>
where
    S: serde::Serializer,
{
    use serde::ser::SerializeMap;

    // Transform the Vec<Condition> into EndCondition variants
    let end_conditions: Vec<ConditionList> = conditions
        .iter()
        .map(|condition| ConditionList::EndCondition(condition.clone()))
        .collect();

    // If there are no conditions, serialize as an empty "and" array
    if end_conditions.is_empty() {
        let mut map = serializer.serialize_map(Some(1))?;
        map.serialize_entry("and", &Vec::<ConditionList>::new())?;
        map.end()
    } else {
        // Serialize as an AndNode
        let mut map = serializer.serialize_map(Some(1))?;
        map.serialize_entry("and", &end_conditions)?;
        map.end()
    }
}

impl ConditionList {
    /// Calculates the depth of the condition list tree
    /// An EndCondition has depth 1
    /// Other nodes have depth 1 + max depth of their children
    pub fn depth(&self) -> usize {
        match self {
            ConditionList::OrNode { or } => {
                let mut max_child_depth = 0;
                for child in or {
                    let child_depth = child.depth();
                    max_child_depth = max_child_depth.max(child_depth);
                }
                max_child_depth + 1
            }
            ConditionList::LegacyConditions(_) => 1,
            ConditionList::AndNode { and } => {
                let mut max_child_depth = 0;
                for child in and {
                    let child_depth = child.depth();
                    max_child_depth = max_child_depth.max(child_depth);
                }
                max_child_depth + 1
            }
            ConditionList::NotNode { not } => not.depth() + 1,
            ConditionList::EndCondition(_) => 1,
        }
    }

    /// Checks if the condition list is empty (has no actual conditions)
    /// Used for validation to ensure condition nodes have meaningful conditions
    pub fn has_conditions(&self) -> bool {
        match self {
            ConditionList::OrNode { or } => !or.is_empty(),
            ConditionList::AndNode { and } => !and.is_empty(),
            ConditionList::LegacyConditions(conditions) => !conditions.is_empty(),
            ConditionList::NotNode { .. } => true,
            ConditionList::EndCondition(_) => true,
        }
    }
}

// Define a separate iterator struct for ConditionList
pub struct ConditionListIterator {
    inner: Vec<ConditionList>,
    index: usize,
}

impl Iterator for ConditionListIterator {
    type Item = ConditionList;

    fn next(&mut self) -> Option<Self::Item> {
        if self.index < self.inner.len() {
            let item = self.inner[self.index].clone();
            self.index += 1;
            Some(item)
        } else {
            None
        }
    }
}

// Implement IntoIterator for ConditionList
impl IntoIterator for ConditionList {
    type Item = ConditionList;
    type IntoIter = ConditionListIterator;

    fn into_iter(self) -> Self::IntoIter {
        let inner = match self {
            ConditionList::OrNode { or } => or,
            ConditionList::AndNode { and } => and,
            ConditionList::LegacyConditions(conditions) => conditions
                .into_iter()
                .map(ConditionList::EndCondition)
                .collect(),
            ConditionList::NotNode { not } => vec![*not],
            ConditionList::EndCondition(condition) => vec![ConditionList::EndCondition(condition)],
        };
        ConditionListIterator { inner, index: 0 }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema, PartialEq)]
pub struct Aggregation {
    pub group_by: Option<Vec<String>>,
    pub function: AggFunction,
    /// CRITICAL threshold. `having.value` is untyped (`serde_json::Value`) and
    /// may be an int, a float, or a numeric string.
    pub having: Condition,
    /// WARNING threshold, sharing `having.operator` and `having.column` with
    /// critical (alerts_2.md §4.4). `None` = single-level aggregation alert,
    /// i.e. exactly the legacy behaviour. Stored as f64 because aggregate
    /// values (averages, percentiles) are not integers.
    /// Same lenient deserialization as `promql_warning_value`, for the same
    /// reason (D61) — aggregate warnings are the field most likely to be
    /// fractional.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::meta::slo::lenient_f64::deserialize_opt"
    )]
    pub warning_value: Option<f64>,
    /// Opt-in to per-group evaluation — multi-alerts, `alerts_2.md` M-9/D26.
    ///
    /// `#[serde(default)]` is the whole backward-compatibility guarantee: an
    /// aggregation stored before this field existed cannot contain it, so it
    /// deserializes to `false` and the alert keeps its legacy collapsed
    /// evaluation byte-for-byte. Nothing is inferred from `group_by` being
    /// present — that would silently change paging cadence and reset silence
    /// fingerprints for every existing grouped alert.
    ///
    /// Validated by [`grouping::validate_multi_alert`] (M-10): requires a
    /// non-empty `group_by`, an orderable `having.operator`, and "any group"
    /// count gates.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub multi_alert: bool,
}

impl MemorySize for Aggregation {
    fn mem_size(&self) -> usize {
        std::mem::size_of::<Aggregation>()
            + self.group_by.mem_size()
            + self.function.to_string().mem_size()
            + self.having.mem_size()
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ToSchema)]
pub enum AggFunction {
    #[serde(rename = "avg")]
    Avg,
    #[serde(rename = "min")]
    Min,
    #[serde(rename = "max")]
    Max,
    #[serde(rename = "sum")]
    Sum,
    #[serde(rename = "count")]
    Count,
    #[serde(rename = "median")]
    Median,
    #[serde(rename = "p50")]
    P50,
    #[serde(rename = "p75")]
    P75,
    #[serde(rename = "p90")]
    P90,
    #[serde(rename = "p95")]
    P95,
    #[serde(rename = "p99")]
    P99,
}

impl std::fmt::Display for AggFunction {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AggFunction::Avg => write!(f, "avg"),
            AggFunction::Min => write!(f, "min"),
            AggFunction::Max => write!(f, "max"),
            AggFunction::Sum => write!(f, "sum"),
            AggFunction::Count => write!(f, "count"),
            AggFunction::Median => write!(f, "median"),
            AggFunction::P50 => write!(f, "p50"),
            AggFunction::P75 => write!(f, "p75"),
            AggFunction::P90 => write!(f, "p90"),
            AggFunction::P95 => write!(f, "p95"),
            AggFunction::P99 => write!(f, "p99"),
        }
    }
}

impl FromStr for AggFunction {
    type Err = &'static str;
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Ok(match s.to_lowercase().as_str() {
            "avg" => AggFunction::Avg,
            "min" => AggFunction::Min,
            "max" => AggFunction::Max,
            "sum" => AggFunction::Sum,
            "count" => AggFunction::Count,
            "median" => AggFunction::Median,
            "p50" => AggFunction::P50,
            "p75" => AggFunction::P75,
            "p90" => AggFunction::P90,
            "p95" => AggFunction::P95,
            "p99" => AggFunction::P99,
            _ => return Err("invalid aggregation function"),
        })
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, ToSchema)]
pub enum QueryType {
    #[default]
    #[serde(rename = "custom")]
    Custom,
    #[serde(rename = "sql")]
    SQL,
    #[serde(rename = "promql")]
    PromQL,
    /// Feature 5 (D28). An SLO alert is an ordinary `alerts` row whose
    /// condition reads precomputed SLO status rather than running a query —
    /// which is what lets five alerts on one SLO cost five cheap status reads
    /// and ZERO extra raw-data scans.
    #[serde(rename = "slo")]
    Slo,
}

impl std::fmt::Display for QueryType {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            QueryType::Custom => write!(f, "custom"),
            QueryType::SQL => write!(f, "sql"),
            QueryType::PromQL => write!(f, "promql"),
            QueryType::Slo => write!(f, "slo"),
        }
    }
}

impl From<&str> for QueryType {
    fn from(s: &str) -> Self {
        match s.to_lowercase().as_str() {
            "custom" => QueryType::Custom,
            "sql" => QueryType::SQL,
            "promql" => QueryType::PromQL,
            "slo" => QueryType::Slo,
            _ => QueryType::Custom,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Condition {
    pub column: String,
    pub operator: Operator,
    #[schema(value_type = Object)]
    pub value: Value,
    /// Legacy flag: honoured only by the V2 in-memory evaluators, never by the extended operators.
    #[serde(default)]
    pub ignore_case: bool,
    /// Case-insensitive matching for every string operator on every evaluation path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub case_insensitive: Option<bool>,
}

impl Condition {
    /// Case folding on every operator; the legacy `ignore_case` never applies here.
    pub fn is_case_insensitive(&self) -> bool {
        self.case_insensitive.unwrap_or(false)
    }
}

impl MemorySize for Condition {
    fn mem_size(&self) -> usize {
        std::mem::size_of::<Condition>()
            + self.column.mem_size()
            + self.value.to_string().mem_size()
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub enum Operator {
    #[serde(rename = "=")]
    #[default]
    EqualTo,
    #[serde(rename = "!=")]
    #[serde(alias = "<>")]
    NotEqualTo,
    #[serde(rename = ">")]
    GreaterThan,
    #[serde(rename = ">=")]
    GreaterThanEquals,
    #[serde(rename = "<")]
    LessThan,
    #[serde(rename = "<=")]
    LessThanEquals,
    #[serde(rename = "contains")]
    #[serde(alias = "Contains", alias = "str_match")]
    Contains,
    #[serde(rename = "not_contains")]
    #[serde(alias = "NotContains", alias = "Not Contains")]
    NotContains,
    #[serde(rename = "is_null")]
    #[serde(alias = "IsNull", alias = "Is Null")]
    IsNull,
    #[serde(rename = "is_not_null")]
    #[serde(alias = "IsNotNull", alias = "Is Not Null")]
    IsNotNull,
    #[serde(rename = "is_empty")]
    #[serde(alias = "IsEmpty")]
    IsEmpty,
    #[serde(rename = "is_not_empty")]
    #[serde(alias = "IsNotEmpty")]
    IsNotEmpty,
    #[serde(rename = "in")]
    #[serde(alias = "IN")]
    In,
    #[serde(rename = "not_in")]
    #[serde(alias = "NOT IN")]
    NotIn,
    #[serde(rename = "starts_with")]
    #[serde(alias = "Starts With")]
    StartsWith,
    #[serde(rename = "ends_with")]
    #[serde(alias = "Ends With")]
    EndsWith,
    #[serde(rename = "re_match")]
    #[serde(alias = "regex")]
    ReMatch,
    #[serde(rename = "re_not_match")]
    #[serde(alias = "not_regex")]
    ReNotMatch,
}

impl Operator {
    /// Operators added with the shared filter builder; only these get save-time value checks.
    pub fn is_extended(&self) -> bool {
        matches!(
            self,
            Operator::In
                | Operator::NotIn
                | Operator::StartsWith
                | Operator::EndsWith
                | Operator::ReMatch
                | Operator::ReNotMatch
        )
    }
}

impl std::fmt::Display for Operator {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Operator::EqualTo => write!(f, "="),
            Operator::NotEqualTo => write!(f, "!="),
            Operator::GreaterThan => write!(f, ">"),
            Operator::GreaterThanEquals => write!(f, ">="),
            Operator::LessThan => write!(f, "<"),
            Operator::LessThanEquals => write!(f, "<="),
            Operator::Contains => write!(f, "contains"),
            Operator::NotContains => write!(f, "not contains"),
            Operator::IsNull => write!(f, "is null"),
            Operator::IsNotNull => write!(f, "is not null"),
            Operator::IsEmpty => write!(f, "is empty"),
            Operator::IsNotEmpty => write!(f, "is not empty"),
            Operator::In => write!(f, "in"),
            Operator::NotIn => write!(f, "not in"),
            Operator::StartsWith => write!(f, "starts with"),
            Operator::EndsWith => write!(f, "ends with"),
            Operator::ReMatch => write!(f, "matches regex"),
            Operator::ReNotMatch => write!(f, "does not match regex"),
        }
    }
}

// Condition system v2 for pipeline conditions with linear evaluation
// This provides an alternative to the tree-based ConditionList (v1) for expressing
// mixed boolean operations with natural left-to-right ordering

#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "UPPERCASE")]
pub enum LogicalOperator {
    And,
    Or,
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize, ToSchema)]
#[serde(tag = "filterType", rename_all = "lowercase")]
pub enum ConditionItem {
    Condition(ConditionItemCondition),
    Group {
        #[serde(rename = "logicalOperator")]
        logical_operator: LogicalOperator,
        conditions: Vec<ConditionItem>,
    },
}

impl MemorySize for ConditionItem {
    fn mem_size(&self) -> usize {
        std::mem::size_of::<ConditionItem>()
            + match self {
                ConditionItem::Condition(v) => v.mem_size(),
                ConditionItem::Group { conditions, .. } => conditions.mem_size(),
            }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize, ToSchema)]
pub struct ConditionItemCondition {
    pub column: String,
    pub operator: Operator,
    #[schema(value_type = Object)]
    pub value: Value,
    /// Legacy flag: honoured only by the V2 in-memory evaluators, never by the extended operators.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ignore_case: Option<bool>,
    /// Case-insensitive matching for every string operator on every evaluation path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub case_insensitive: Option<bool>,
    #[serde(rename = "logicalOperator")]
    pub logical_operator: LogicalOperator,
}

impl ConditionItemCondition {
    /// V2 in-memory case folding; legacy `ignore_case` counts only on the original operators.
    pub fn in_memory_case_insensitive(&self) -> bool {
        let explicit = self.case_insensitive.unwrap_or(false);
        if self.operator.is_extended() {
            return explicit;
        }
        self.ignore_case.unwrap_or(false) || explicit
    }
}

impl MemorySize for ConditionItemCondition {
    fn mem_size(&self) -> usize {
        std::mem::size_of::<ConditionItemCondition>()
            + self.column.mem_size()
            + self.value.to_string().mem_size()
    }
}

impl ConditionItem {
    /// Get the logical operator for this condition item
    pub fn logical_operator(&self) -> &LogicalOperator {
        match self {
            ConditionItem::Condition(v) => &v.logical_operator,
            ConditionItem::Group {
                logical_operator, ..
            } => logical_operator,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConditionGroup {
    pub filter_type: String, // Always "group"
    #[serde(rename = "logicalOperator")]
    pub logical_operator: LogicalOperator,
    pub conditions: Vec<ConditionItem>,
}

impl MemorySize for ConditionGroup {
    fn mem_size(&self) -> usize {
        std::mem::size_of::<ConditionGroup>()
            + self.filter_type.mem_size()
            + self.conditions.mem_size()
    }
}

impl ConditionGroup {
    /// Checks if the condition group has conditions
    pub fn has_conditions(&self) -> bool {
        !self.conditions.is_empty()
    }

    /// Validates the condition group structure
    pub fn validate(&self) -> Result<(), String> {
        if self.filter_type != "group" {
            return Err(format!(
                "Invalid filterType: expected 'group', got '{}'",
                self.filter_type
            ));
        }

        if !self.has_conditions() {
            return Err("Condition Group should have atleast 1 condition".to_owned());
        }
        Ok(())
    }

    /// Save-time value checks for the extended operators; other operators always pass.
    pub fn validate_operator_values(&self) -> Result<(), String> {
        validate_items_operator_values(&self.conditions)
    }
}

/// Versioned condition parameters for alerts
/// Supports both v1 (tree-based ConditionList) and v2 (linear ConditionGroup)
#[derive(Clone, Debug, PartialEq, ToSchema)]
pub enum AlertConditionParams {
    /// v1 format: Tree-based ConditionList (default when no version field)
    V1(ConditionList),
    /// v2 format: Linear ConditionGroup (version: 2)
    V2(ConditionGroup),
}

impl AlertConditionParams {
    /// Save-time value checks for the extended operators; other operators always pass.
    pub fn validate_operator_values(&self) -> Result<(), String> {
        match self {
            AlertConditionParams::V1(conditions) => conditions.validate_operator_values(),
            AlertConditionParams::V2(conditions) => conditions.validate_operator_values(),
        }
    }
}

impl MemorySize for AlertConditionParams {
    fn mem_size(&self) -> usize {
        std::mem::size_of::<AlertConditionParams>()
            + match self {
                AlertConditionParams::V1(conditions) => conditions.mem_size(),
                AlertConditionParams::V2(conditions) => conditions.mem_size(),
            }
    }
}

impl<'de> Deserialize<'de> for AlertConditionParams {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        use serde::de::Error;
        use serde_json::Value;

        let value = Value::deserialize(deserializer)?;

        // Get version field, default to 1 if not present
        let version = value.get("version").and_then(|v| v.as_u64()).unwrap_or(1);

        match version {
            1 => {
                let conditions: ConditionList = serde_json::from_value(value).map_err(|e| {
                    D::Error::custom(format!("Failed to parse V1 conditions: {}", e))
                })?;
                Ok(AlertConditionParams::V1(conditions))
            }
            2 => {
                // Get conditions field
                let conditions_value = value
                    .get("conditions")
                    .ok_or_else(|| D::Error::custom("conditions field missing for v2"))?;

                let conditions: ConditionGroup = serde_json::from_value(conditions_value.clone())
                    .map_err(|e| {
                    D::Error::custom(format!("Failed to parse V2 conditions: {}", e))
                })?;
                Ok(AlertConditionParams::V2(conditions))
            }
            _ => Err(D::Error::custom(format!(
                "Unsupported version: {}",
                version
            ))),
        }
    }
}

impl Serialize for AlertConditionParams {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        use serde::ser::SerializeStruct;

        match self {
            AlertConditionParams::V1(conditions) => {
                // V1: Serialize directly as ConditionList (no version field)
                conditions.serialize(serializer)
            }
            AlertConditionParams::V2(conditions) => {
                // V2: Include version field
                let mut state = serializer.serialize_struct("AlertConditionParams", 2)?;
                state.serialize_field("version", &2)?;
                state.serialize_field("conditions", conditions)?;
                state.end()
            }
        }
    }
}

/// Returns `None` for an offset of a full day or more, which `FixedOffset` cannot represent.
pub fn fixed_offset(offset_minutes: i32) -> Option<FixedOffset> {
    offset_minutes
        .checked_mul(60)
        .and_then(FixedOffset::east_opt)
}

fn reject_extended_threshold_operator(place: &str, operator: Operator) -> Result<(), String> {
    if operator.is_extended() {
        return Err(format!(
            "Operator '{operator}' is not supported in the {place}; use =, !=, >, >=, < or <="
        ));
    }
    Ok(())
}

fn validate_items_operator_values(items: &[ConditionItem]) -> Result<(), String> {
    items.iter().try_for_each(|item| match item {
        ConditionItem::Condition(c) => condition_ops::validate_condition_value(
            &c.column,
            &c.operator,
            &c.value,
            c.in_memory_case_insensitive(),
        ),
        ConditionItem::Group { conditions, .. } => validate_items_operator_values(conditions),
    })
}

/// `start_micros + secs + tolerance`, or `None` when any step overflows.
fn micros_after(start_micros: i64, secs: i64, tolerance: i64) -> Option<i64> {
    Duration::try_seconds(secs)
        .and_then(|d| d.num_microseconds())
        .and_then(|d| start_micros.checked_add(d))
        .and_then(|t| t.checked_add(tolerance))
}

#[cfg(test)]
mod test {
    use chrono::{DateTime, FixedOffset, TimeZone};

    use super::*;

    #[test]
    fn test_align_time() {
        // Test case 1: Align to 5-minute intervals
        let timezone = FixedOffset::east_opt(0).unwrap(); // UTC
        let dt = timezone.with_ymd_and_hms(2025, 1, 1, 11, 3, 0).unwrap();
        let next_run_at = dt.timestamp_micros();
        let aligned_time = TriggerCondition::align_time(next_run_at, 0, Some(300), None); // 5 minutes in seconds
        let aligned_dt = DateTime::from_timestamp_micros(aligned_time).unwrap();
        assert_eq!(aligned_dt.hour(), 11);
        assert_eq!(aligned_dt.minute(), 0);
        assert_eq!(aligned_dt.second(), 0);

        // Test case 2: Align to 1-hour intervals
        let dt = timezone.with_ymd_and_hms(2025, 1, 1, 17, 19, 30).unwrap();
        let next_run_at = dt.timestamp_micros();
        let aligned_time = TriggerCondition::align_time(next_run_at, 0, Some(3600), None); // 1 hour in seconds
        let aligned_dt = DateTime::from_timestamp_micros(aligned_time).unwrap();
        assert_eq!(aligned_dt.hour(), 17);
        assert_eq!(aligned_dt.minute(), 0);
        assert_eq!(aligned_dt.second(), 0);

        // Test case 3: Align to 1-minute intervals
        let dt = timezone.with_ymd_and_hms(2025, 1, 1, 17, 19, 11).unwrap();
        let next_run_at = dt.timestamp_micros();
        let aligned_time = TriggerCondition::align_time(next_run_at, 0, Some(60), None); // 1 minute in seconds
        let aligned_dt = DateTime::from_timestamp_micros(aligned_time).unwrap();
        assert_eq!(aligned_dt.hour(), 17);
        assert_eq!(aligned_dt.minute(), 19);
        assert_eq!(aligned_dt.second(), 0);

        // Test case 4: Already at interval boundary
        let dt = timezone.with_ymd_and_hms(2025, 1, 1, 17, 0, 0).unwrap();
        let next_run_at = dt.timestamp_micros();
        let aligned_time = TriggerCondition::align_time(next_run_at, 0, Some(3600), None); // 1 hour in seconds
        let aligned_dt = DateTime::from_timestamp_micros(aligned_time).unwrap();
        assert_eq!(aligned_dt.hour(), 17);
        assert_eq!(aligned_dt.minute(), 0);
        assert_eq!(aligned_dt.second(), 0);

        // Test case 5: Different timezone (UTC+8)
        let timezone = FixedOffset::east_opt(8 * 60 * 60).unwrap(); // UTC+8
        let dt = timezone.with_ymd_and_hms(2025, 1, 1, 17, 19, 30).unwrap();
        let next_run_at = dt.timestamp_micros();
        // `align_time` expects frequency in minutes, so convert 8 hours to minutes
        let aligned_time = TriggerCondition::align_time(next_run_at, 8 * 60, Some(3600), None); // 1 hour in seconds
        let aligned_dt = DateTime::from_timestamp_micros(aligned_time)
            .unwrap()
            .with_timezone(&timezone);
        assert_eq!(aligned_dt.hour(), 17);
        assert_eq!(aligned_dt.minute(), 0);
        assert_eq!(aligned_dt.second(), 0);
    }

    #[test]
    fn test_align_time_with_dst_aware_timezone() {
        // Test that align_time uses DST-aware timezone offset when timezone string is provided
        use chrono::TimeZone;

        // Winter date: January 15, 2025, 11:03:00 in Los Angeles (PST)
        let winter_date_pst = chrono_tz::America::Los_Angeles
            .with_ymd_and_hms(2025, 1, 15, 11, 3, 0)
            .unwrap();
        let winter_timestamp = winter_date_pst.timestamp_micros();

        // Test with DST-aware timezone string
        let aligned_winter = TriggerCondition::align_time(
            winter_timestamp,
            -480,      // PST fallback
            Some(300), // 5 minutes
            Some("America/Los_Angeles"),
        );
        let aligned_winter_dt = DateTime::from_timestamp_micros(aligned_winter)
            .unwrap()
            .with_timezone(&chrono_tz::America::Los_Angeles);

        // Should align to 11:00 AM
        assert_eq!(aligned_winter_dt.hour(), 11);
        assert_eq!(aligned_winter_dt.minute(), 0);
        assert_eq!(aligned_winter_dt.second(), 0);

        // Summer date: July 15, 2025, 11:03:00 in Los Angeles (PDT)
        let summer_date_pdt = chrono_tz::America::Los_Angeles
            .with_ymd_and_hms(2025, 7, 15, 11, 3, 0)
            .unwrap();
        let summer_timestamp = summer_date_pdt.timestamp_micros();

        // Test with DST-aware timezone string
        let aligned_summer = TriggerCondition::align_time(
            summer_timestamp,
            -420,      // PDT fallback
            Some(300), // 5 minutes
            Some("America/Los_Angeles"),
        );
        let aligned_summer_dt = DateTime::from_timestamp_micros(aligned_summer)
            .unwrap()
            .with_timezone(&chrono_tz::America::Los_Angeles);

        // Should also align to 11:00 AM
        assert_eq!(aligned_summer_dt.hour(), 11);
        assert_eq!(aligned_summer_dt.minute(), 0);
        assert_eq!(aligned_summer_dt.second(), 0);

        // The UTC times should be different due to DST
        let winter_utc = DateTime::from_timestamp_micros(aligned_winter).unwrap();
        let summer_utc = DateTime::from_timestamp_micros(aligned_summer).unwrap();

        // Winter: 11 AM PST = 7 PM UTC (UTC-8)
        assert_eq!(winter_utc.hour(), 19);
        // Summer: 11 AM PDT = 6 PM UTC (UTC-7)
        assert_eq!(summer_utc.hour(), 18);

        // Test fallback behavior: without timezone string, should use fixed offset
        let aligned_no_tz = TriggerCondition::align_time(
            winter_timestamp,
            -480,
            Some(300),
            None, // No timezone string
        );
        let aligned_no_tz_dt = DateTime::from_timestamp_micros(aligned_no_tz)
            .unwrap()
            .with_timezone(&FixedOffset::west_opt(8 * 60 * 60).unwrap());

        assert_eq!(aligned_no_tz_dt.hour(), 11);
        assert_eq!(aligned_no_tz_dt.minute(), 0);
    }

    #[test]
    fn test_get_next_trigger_time_non_aligned() {
        // Test case 1: Regular frequency (5 minutes)
        let condition = TriggerCondition {
            frequency: 300, // 5 minutes in seconds
            frequency_type: FrequencyType::Minutes,
            ..Default::default()
        };
        let result = condition
            .get_next_trigger_time_non_aligned(true, 0, false, None)
            .unwrap();
        let dt = DateTime::from_timestamp_micros(result).unwrap();
        let after_5_minutes = Utc::now() + Duration::minutes(5);
        assert_eq!(dt.minute(), after_5_minutes.minute());

        // Test case 2: Cron expression
        let condition = TriggerCondition {
            frequency: 300,
            frequency_type: FrequencyType::Cron,
            cron: "0 */5 * * * *".to_string(), // Every 5 minutes
            ..Default::default()
        };
        let result = condition
            .get_next_trigger_time_non_aligned(true, 0, false, None)
            .unwrap();
        let dt = DateTime::from_timestamp_micros(result).unwrap();
        assert_eq!(dt.minute() % 5, 0);
        assert_eq!(dt.second(), 0);

        // Test case 3: With silence period
        let condition = TriggerCondition {
            frequency: 300,
            silence: 10, // 10 minutes silence
            ..Default::default()
        };
        let result = condition
            .get_next_trigger_time_non_aligned(true, 0, true, None)
            .unwrap();
        let dt = DateTime::from_timestamp_micros(result).unwrap();
        // The next trigger should be after the silence period
        let now = Utc::now();
        let silence_end = now + Duration::minutes(10);
        assert_eq!(dt.minute(), silence_end.minute());

        // Test case 4: With tolerance
        let condition = TriggerCondition {
            frequency: 300,
            tolerance_in_secs: Some(60), // 1 minute tolerance
            ..Default::default()
        };
        let result = condition
            .get_next_trigger_time_non_aligned(true, 0, false, None)
            .unwrap();
        let dt = DateTime::from_timestamp_micros(result).unwrap();
        // The next trigger should be within the tolerance range
        let now = Utc::now();
        let expected = now + Duration::minutes(5);
        let min_expected = expected - Duration::minutes(1);
        let max_expected = expected + Duration::minutes(1);
        assert!(dt >= min_expected && dt <= max_expected);
    }

    #[test]
    fn test_get_aligned_next_trigger_time() {
        // Test case 1: Regular frequency with alignment
        let condition = TriggerCondition {
            frequency: 300, // 5 minutes in seconds
            frequency_type: FrequencyType::Minutes,
            ..Default::default()
        };

        // Mock the current time for testing
        let result = condition
            .get_aligned_next_trigger_time(true, 0, false, None)
            .unwrap();
        let dt = DateTime::from_timestamp_micros(result).unwrap();

        // The next trigger should be aligned to the previous 5-minute boundary
        // If current time is 11:03:00, the next trigger should be at 11:05:00
        let now = Utc::now();
        let expected = now + Duration::minutes(6);
        assert!(dt < expected);
        assert_eq!(dt.minute() % 5, 0);
        assert_eq!(dt.second(), 0);

        // Test case 2: Cron expression (should not be aligned)
        let condition = TriggerCondition {
            frequency: 300,
            frequency_type: FrequencyType::Cron,
            cron: "0 */5 * * * *".to_string(), // Every 5 minutes at 0th second
            ..Default::default()
        };

        // For cron expressions, the time should not be aligned by our function
        // as it's handled by the cron library
        let result = condition
            .get_aligned_next_trigger_time(true, 0, false, None)
            .unwrap();
        let dt = DateTime::from_timestamp_micros(result).unwrap();

        // The next trigger should still be at a 5-minute boundary, but this is
        // handled by the cron library, not our alignment function
        assert_eq!(dt.minute() % 5, 0);
        assert_eq!(dt.second(), 0);
    }

    #[test]
    fn test_deserialize_backcompat_condition_list() {
        let test_cases = vec![
            (
                r#"[{"value": "10", "column": "e2e", "operator": "=", "ignore_case": false}]"#,
                ConditionList::LegacyConditions(vec![Condition {
                    column: "e2e".into(),
                    operator: Operator::EqualTo,
                    value: Value::String("10".into()),
                    ignore_case: false,
                    case_insensitive: None,
                }]),
            ),
            (
                r#"[{"value": "monitor", "column": "k8s_namespace_name", "operator": "not_contains", "ignore_case": false}]"#,
                ConditionList::LegacyConditions(vec![Condition {
                    column: "k8s_namespace_name".into(),
                    operator: Operator::NotContains,
                    value: Value::String("monitor".into()),
                    ignore_case: false,
                    case_insensitive: None,
                }]),
            ),
            (
                r#"[{"value": "something", "column": "body", "operator": "contains", "ignore_case": false}]"#,
                ConditionList::LegacyConditions(vec![Condition {
                    column: "body".into(),
                    operator: Operator::Contains,
                    value: Value::String("something".into()),
                    ignore_case: false,
                    case_insensitive: None,
                }]),
            ),
            (
                r#"[{"value": "error", "column": "level", "operator": "=", "ignore_case": false}]"#,
                ConditionList::LegacyConditions(vec![Condition {
                    column: "level".into(),
                    operator: Operator::EqualTo,
                    value: Value::String("error".into()),
                    ignore_case: false,
                    case_insensitive: None,
                }]),
            ),
            (r#"[]"#, ConditionList::LegacyConditions(vec![])),
        ];

        for (json, expected) in test_cases {
            println!("Testing: {json}");
            let deserialized: ConditionList = serde_json::from_str(json).unwrap_or_else(|e| {
                panic!("Failed to deserialize '{json}': {e}");
            });

            // Use pattern matching to verify enum variant
            assert!(
                matches!(deserialized, ConditionList::LegacyConditions(_)),
                "Expected LegacyConditions variant for '{json}'"
            );

            // Then verify equality with the expected value
            assert_eq!(deserialized, expected, "Value mismatch for '{json}'");
        }

        // Test the full backcompat case
        let backcompat_condition_list = r#"[
        {
            "column": "level",
            "operator": "=",
            "value": "error",
            "ignore_case": false
        },
        {
            "column": "job",
            "operator": "=",
            "value": "something",
            "ignore_case": false
        }
        ]"#;

        let expected_legacy_condition_list: ConditionList =
            serde_json::from_str(backcompat_condition_list).unwrap();
        assert_eq!(
            expected_legacy_condition_list,
            ConditionList::LegacyConditions(vec![
                Condition {
                    column: "level".into(),
                    operator: Operator::EqualTo,
                    value: Value::String("error".into()),
                    ignore_case: false,
                    case_insensitive: None,
                },
                Condition {
                    column: "job".to_string(),
                    operator: Operator::EqualTo,
                    value: Value::String("something".into()),
                    ignore_case: false,
                    case_insensitive: None,
                }
            ])
        );
    }

    #[test]
    fn test_deserialize_not_condition_list() {
        let and_condition_list = r#"{
            "not": {
                "and": [
                    {
                        "column": "level",
                        "operator": "=",
                        "value": "error",
                        "ignore_case": false
                    },
                    {
                        "column": "job",
                        "operator": "=",
                        "value": "something",
                        "ignore_case": false
                    }
                ]
            }
        }"#;
        let expected_not_condition_list: ConditionList =
            serde_json::from_str(and_condition_list).unwrap();
        assert_eq!(
            expected_not_condition_list,
            ConditionList::NotNode {
                not: {
                    Box::new(ConditionList::AndNode {
                        and: vec![
                            ConditionList::EndCondition(Condition {
                                column: "level".into(),
                                operator: Operator::EqualTo,
                                value: Value::String("error".into()),
                                ignore_case: false,
                                case_insensitive: None,
                            }),
                            ConditionList::EndCondition(Condition {
                                column: "job".to_string(),
                                operator: Operator::EqualTo,
                                value: Value::String("something".into()),
                                ignore_case: false,
                                case_insensitive: None,
                            }),
                        ],
                    })
                }
            }
        );
    }

    #[test]
    fn test_deserialize_simple_condition_list() {
        let and_condition_list = r#"{
        "and": [
        {
            "column": "level",
            "operator": "=",
            "value": "error",
            "ignore_case": false
        },
        {
            "column": "job",
            "operator": "=",
            "value": "something",
            "ignore_case": false
        }
        ]}"#;
        let expected_and_condition_list: ConditionList =
            serde_json::from_str(and_condition_list).unwrap();
        assert_eq!(
            expected_and_condition_list,
            ConditionList::AndNode {
                and: vec![
                    ConditionList::EndCondition(Condition {
                        column: "level".into(),
                        operator: Operator::EqualTo,
                        value: Value::String("error".into()),
                        ignore_case: false,
                        case_insensitive: None,
                    }),
                    ConditionList::EndCondition(Condition {
                        column: "job".to_string(),
                        operator: Operator::EqualTo,
                        value: Value::String("something".into()),
                        ignore_case: false,
                        case_insensitive: None,
                    })
                ]
            }
        );
    }

    #[test]
    fn test_deserialize_complex_condition_list() {
        let complex_condition_list = r#"{
        "or": [
            {
                "and": [
                    {
                        "column": "column1",
                        "operator": "=",
                        "value": "value1",
                        "ignore_case": true
                    },
                    {
                        "column": "level",
                        "operator": "=",
                        "value": "error",
                        "ignore_case": false
                    }
                ]
            },
            {
                "column": "column3",
                "operator": ">",
                "value": "value3",
                "ignore_case": false
            }
        ]
        }"#;
        let expected_complex_condition_list: ConditionList =
            serde_json::from_str(complex_condition_list).unwrap();
        assert_eq!(
            expected_complex_condition_list,
            ConditionList::OrNode {
                or: vec![
                    ConditionList::AndNode {
                        and: vec![
                            ConditionList::EndCondition(Condition {
                                column: "column1".into(),
                                operator: Operator::EqualTo,
                                value: Value::String("value1".into()),
                                ignore_case: true,
                                case_insensitive: None,
                            }),
                            ConditionList::EndCondition(Condition {
                                column: "level".to_string(),
                                operator: Operator::EqualTo,
                                value: Value::String("error".into()),
                                ignore_case: false,
                                case_insensitive: None,
                            })
                        ]
                    },
                    ConditionList::EndCondition(Condition {
                        column: "column3".to_string(),
                        operator: Operator::GreaterThan,
                        value: Value::String("value3".into()),
                        ignore_case: false,
                        case_insensitive: None,
                    })
                ]
            }
        );
    }

    #[test]
    fn test_serialize_legacy_conditions() {
        // Create a LegacyConditions variant with some test conditions
        let legacy_conditions = ConditionList::LegacyConditions(vec![
            Condition {
                column: "level".into(),
                operator: Operator::EqualTo,
                value: Value::String("error".into()),
                ignore_case: false,
                case_insensitive: None,
            },
            Condition {
                column: "job".into(),
                operator: Operator::EqualTo,
                value: Value::String("something".into()),
                ignore_case: false,
                case_insensitive: None,
            },
        ]);

        // Serialize to JSON
        let serialized =
            serde_json::to_string_pretty(&legacy_conditions).expect("Failed to serialize");

        // Expected format is an AndNode structure
        let expected_json = r#"{
  "and": [
    {
      "column": "level",
      "operator": "=",
      "value": "error",
      "ignore_case": false
    },
    {
      "column": "job",
      "operator": "=",
      "value": "something",
      "ignore_case": false
    }
  ]
}"#;

        // Compare the serialized JSON with the expected format
        assert_eq!(serialized, expected_json);

        // Verify empty array case
        let empty_legacy_conditions = ConditionList::LegacyConditions(vec![]);
        let serialized =
            serde_json::to_string_pretty(&empty_legacy_conditions).expect("Failed to serialize");
        let expected_json = r#"{
  "and": []
}"#;
        assert_eq!(serialized, expected_json);
    }

    #[test]
    fn test_get_next_trigger_time_with_dst_winter_and_summer() {
        // Test DST-aware scheduling using specific start_from timestamps
        // This verifies that alerts scheduled during winter vs summer use correct offsets

        use chrono::TimeZone;

        // Winter date: January 15, 2025, 10:00 AM UTC (PST period)
        let winter_date = Utc.with_ymd_and_hms(2025, 1, 15, 10, 0, 0).unwrap();
        let winter_start_from = winter_date.timestamp_micros();

        // Summer date: July 15, 2025, 10:00 AM UTC (PDT period)
        let summer_date = Utc.with_ymd_and_hms(2025, 7, 15, 10, 0, 0).unwrap();
        let summer_start_from = summer_date.timestamp_micros();

        // Create alert scheduled for 9:00 AM Pacific Time every day
        let condition = TriggerCondition {
            frequency: 300,
            frequency_type: FrequencyType::Cron,
            cron: "0 0 9 * * *".to_string(), // Every day at 9:00 AM
            timezone: Some("America/Los_Angeles".to_string()),
            ..Default::default()
        };

        // Test with winter start time (should use PST offset: UTC-8 = -480 minutes)
        let winter_result = condition.get_next_trigger_time_non_aligned(
            true,
            -480, // PST fallback
            false,
            Some(winter_start_from),
        );
        assert!(winter_result.is_ok(), "Winter scheduling should succeed");

        // Test with summer start time (should use PDT offset: UTC-7 = -420 minutes)
        let summer_result = condition.get_next_trigger_time_non_aligned(
            true,
            -480, // Even if fallback is PST, actually PDT should be used
            false,
            Some(summer_start_from),
        );
        assert!(summer_result.is_ok(), "Summer scheduling should succeed");

        // Verify both schedule at 9:00 AM local time
        use chrono_tz::America::Los_Angeles;

        let winter_timestamp = winter_result.unwrap();
        let winter_dt = DateTime::from_timestamp_micros(winter_timestamp).unwrap();
        let winter_la = winter_dt.with_timezone(&Los_Angeles);
        assert_eq!(
            winter_la.hour(),
            9,
            "Winter alert should fire at 9 AM LA time"
        );
        assert_eq!(winter_la.minute(), 0);

        let summer_timestamp = summer_result.unwrap();
        let summer_dt = DateTime::from_timestamp_micros(summer_timestamp).unwrap();
        let summer_la = summer_dt.with_timezone(&Los_Angeles);
        assert_eq!(
            summer_la.hour(),
            9,
            "Summer alert should fire at 9 AM LA time"
        );
        assert_eq!(summer_la.minute(), 0);

        // The UTC times should be different due to DST
        // Winter: 9 AM PST = 5 PM UTC (UTC-8)
        // Summer: 9 AM PDT = 4 PM UTC (UTC-7)
        assert_eq!(winter_dt.hour(), 17, "Winter: 9 AM PST = 5 PM UTC");
        assert_eq!(summer_dt.hour(), 16, "Summer: 9 AM PDT = 4 PM UTC");
    }

    #[test]
    fn test_dst_transition_dates() {
        // Test scheduling around actual DST transition dates
        // In 2025, for America/Los_Angeles:
        // - DST starts: March 9, 2025 at 2:00 AM (becomes 3:00 AM)
        // - DST ends: November 2, 2025 at 2:00 AM (becomes 1:00 AM)

        use chrono::TimeZone;

        let condition = TriggerCondition {
            frequency: 300,
            frequency_type: FrequencyType::Cron,
            cron: "0 0 14 * * *".to_string(), // Every day at 2:00 PM (14:00)
            timezone: Some("America/Los_Angeles".to_string()),
            ..Default::default()
        };

        // Day before DST starts: March 8, 2025, 10:00 AM UTC (still PST)
        let before_spring_dst = Utc.with_ymd_and_hms(2025, 3, 8, 10, 0, 0).unwrap();
        let result_before = condition.get_next_trigger_time_non_aligned(
            true,
            -480,
            false,
            Some(before_spring_dst.timestamp_micros()),
        );
        assert!(
            result_before.is_ok(),
            "Scheduling before DST transition should work"
        );

        // Day after DST starts: March 10, 2025, 10:00 AM UTC (now PDT)
        let after_spring_dst = Utc.with_ymd_and_hms(2025, 3, 10, 10, 0, 0).unwrap();
        let result_after = condition.get_next_trigger_time_non_aligned(
            true,
            -420, // Changed to PDT
            false,
            Some(after_spring_dst.timestamp_micros()),
        );
        assert!(
            result_after.is_ok(),
            "Scheduling after DST transition should work"
        );

        // Both should schedule at 2:00 PM local time
        use chrono_tz::America::Los_Angeles;

        let before_dt = DateTime::from_timestamp_micros(result_before.unwrap())
            .unwrap()
            .with_timezone(&Los_Angeles);
        assert_eq!(before_dt.hour(), 14, "Before DST: should fire at 2 PM");

        let after_dt = DateTime::from_timestamp_micros(result_after.unwrap())
            .unwrap()
            .with_timezone(&Los_Angeles);
        assert_eq!(after_dt.hour(), 14, "After DST: should fire at 2 PM");
    }

    #[test]
    fn test_get_timezone_from_string() {
        // Test valid timezone string
        let result = get_timezone_from_string(Some("America/Los_Angeles"), -480);
        assert!(result.is_ok());

        // Test invalid timezone string (should fallback to FixedOffset)
        let result = get_timezone_from_string(Some("Invalid/Timezone"), -480);
        assert!(result.is_err());

        // Test None timezone (should fallback to FixedOffset)
        let result = get_timezone_from_string(None, -480);
        assert!(result.is_err());

        // Test UTC
        let result = get_timezone_from_string(Some("UTC"), 0);
        assert!(result.is_ok());
    }

    #[test]
    fn test_get_next_trigger_time_with_dst_aware_timezone() {
        // Test our get_next_trigger_time_non_aligned function with DST-aware timezone
        // This tests the complete flow: timezone string parsing -> offset calculation -> cron
        // scheduling

        // Test 1: Alert with valid timezone string (DST-aware)
        let condition_dst_aware = TriggerCondition {
            frequency: 300,
            frequency_type: FrequencyType::Cron,
            cron: "0 0 9 * * *".to_string(), // Every day at 9:00 AM
            timezone: Some("America/Los_Angeles".to_string()),
            ..Default::default()
        };

        // Should successfully calculate next trigger time using DST-aware offset
        let result = condition_dst_aware.get_next_trigger_time_non_aligned(true, -480, false, None);
        assert!(
            result.is_ok(),
            "DST-aware timezone scheduling should succeed"
        );

        let timestamp = result.unwrap();
        let dt = DateTime::from_timestamp_micros(timestamp).unwrap();

        // The alert should be scheduled for 9 AM in Los Angeles time
        use chrono_tz::America::Los_Angeles;
        let dt_la = dt.with_timezone(&Los_Angeles);
        assert_eq!(dt_la.hour(), 9, "Alert should fire at 9 AM LA time");
        assert_eq!(dt_la.minute(), 0);

        // Test 2: Alert with invalid timezone string (falls back to offset)
        let condition_fallback = TriggerCondition {
            frequency: 300,
            frequency_type: FrequencyType::Cron,
            cron: "0 0 9 * * *".to_string(),
            timezone: Some("Invalid/Timezone".to_string()),
            ..Default::default()
        };

        // Should still work by falling back to provided timezone_offset
        let result = condition_fallback.get_next_trigger_time_non_aligned(true, -480, false, None);
        assert!(
            result.is_ok(),
            "Should fallback to timezone_offset when timezone string is invalid"
        );

        // Test 3: Test with different timezones to verify DST-awareness
        let timezones_to_test = vec![
            ("America/New_York", -300), // EST/EDT
            ("America/Chicago", -360),  // CST/CDT
            ("America/Denver", -420),   // MST/MDT
            ("Europe/London", 0),       // GMT/BST
        ];

        for (tz_name, fallback_offset) in timezones_to_test {
            let condition = TriggerCondition {
                frequency: 300,
                frequency_type: FrequencyType::Cron,
                cron: "0 0 9 * * *".to_string(),
                timezone: Some(tz_name.to_string()),
                ..Default::default()
            };

            let result =
                condition.get_next_trigger_time_non_aligned(true, fallback_offset, false, None);
            assert!(
                result.is_ok(),
                "Timezone {} should work with DST-awareness",
                tz_name
            );
        }
    }

    #[test]
    fn test_cron_next_run_across_dst_change_keeps_local_time() {
        use chrono::TimeZone;
        use chrono_tz::America::Los_Angeles;

        let condition = TriggerCondition {
            frequency_type: FrequencyType::Cron,
            cron: "0 0 9 * * *".to_string(),
            timezone: Some("America/Los_Angeles".to_string()),
            ..Default::default()
        };
        let cases = [
            (
                Utc.with_ymd_and_hms(2026, 10, 31, 17, 46, 0).unwrap(),
                Utc.with_ymd_and_hms(2026, 11, 1, 17, 0, 0).unwrap(),
            ),
            (
                Utc.with_ymd_and_hms(2026, 3, 7, 18, 0, 0).unwrap(),
                Utc.with_ymd_and_hms(2026, 3, 8, 16, 0, 0).unwrap(),
            ),
        ];
        for (start, expected) in cases {
            let next = condition
                .get_next_trigger_time_non_aligned(
                    true,
                    -420,
                    false,
                    Some(start.timestamp_micros()),
                )
                .unwrap();
            assert_eq!(next, expected.timestamp_micros(), "start {start}");
            let local = DateTime::from_timestamp_micros(next)
                .unwrap()
                .with_timezone(&Los_Angeles);
            assert_eq!((local.hour(), local.minute()), (9, 0), "start {start}");
            assert_eq!(
                condition.group_resolve_threshold_micros(start.timestamp_micros(), 1, -420),
                next - start.timestamp_micros(),
                "start {start}"
            );
        }
    }

    #[test]
    fn group_resolve_threshold_uses_the_offset_of_a_legacy_cron_alert() {
        use chrono::TimeZone;

        let hour = 3_600_000_000;
        let legacy = TriggerCondition {
            frequency_type: FrequencyType::Cron,
            cron: "0 0 9 * * *".to_string(),
            timezone: None,
            ..Default::default()
        };
        let ist_run = Utc.with_ymd_and_hms(2026, 6, 15, 3, 30, 0).unwrap();
        assert_eq!(
            legacy.group_resolve_threshold_micros(ist_run.timestamp_micros(), 1, 330),
            24 * hour
        );
        let edt_run = Utc.with_ymd_and_hms(2026, 7, 1, 13, 0, 0).unwrap();
        assert_eq!(
            legacy.group_resolve_threshold_micros(edt_run.timestamp_micros(), 3, -240),
            72 * hour
        );
        let ny = TriggerCondition {
            timezone: Some("America/New_York".to_string()),
            ..legacy
        };
        let last_edt_run = Utc.with_ymd_and_hms(2026, 10, 31, 13, 0, 0).unwrap();
        assert_eq!(
            ny.group_resolve_threshold_micros(last_edt_run.timestamp_micros(), 1, -240),
            25 * hour
        );
    }

    #[test]
    fn next_cron_after_reads_the_zone_inside_browser_time() {
        use chrono::TimeZone;

        let nine_am = Schedule::from_str("0 0 9 * * *").unwrap();
        let utc = |m, d, h| Utc.with_ymd_and_hms(2026, m, d, h, 0, 0).unwrap();
        for wrapped in [
            "Browser Time (America/New_York)",
            "browser time (America/New_York)",
        ] {
            assert_eq!(
                next_cron_after(&nine_am, Some(wrapped), -240, utc(11, 1, 12)),
                Some(utc(11, 1, 14)),
                "{wrapped}"
            );
            assert_eq!(
                next_cron_after(&nine_am, Some(wrapped), -300, utc(3, 8, 12)),
                Some(utc(3, 8, 13)),
                "{wrapped}"
            );
        }
        assert_eq!(unwrap_browser_time("Browser Time"), "Browser Time");
        assert_eq!(unwrap_browser_time("Asia/Kolkata"), "Asia/Kolkata");
    }

    #[test]
    fn cron_fires_between_matches_stepping_next_cron_in_zone_across_dst() {
        use chrono::TimeZone;

        let ny: Tz = "America/New_York".parse().unwrap();
        let windows = [
            (
                Utc.with_ymd_and_hms(2026, 3, 7, 12, 0, 0).unwrap(),
                Utc.with_ymd_and_hms(2026, 3, 9, 12, 0, 0).unwrap(),
            ),
            (
                Utc.with_ymd_and_hms(2026, 10, 31, 12, 0, 0).unwrap(),
                Utc.with_ymd_and_hms(2026, 11, 2, 12, 0, 0).unwrap(),
            ),
        ];
        let at = |m, d, h, mi| Utc.with_ymd_and_hms(2026, m, d, h, mi, 0).unwrap();
        // Stepping a seconds cron rescans hours per fire, so its windows only straddle the change.
        let seconds_windows = [
            (at(3, 8, 6, 50), at(3, 8, 7, 10)),
            (at(11, 1, 5, 50), at(11, 1, 6, 10)),
        ];
        let cases = [
            ("0/5 * * * * *", &seconds_windows),
            ("0 */5 * * * *", &windows),
            ("0 0 * * * *", &windows),
            ("0 30 1 * * *", &windows),
            ("0 30 2 * * *", &windows),
        ];
        for (cron, cron_windows) in cases {
            let schedule = Schedule::from_str(cron).unwrap();
            for &(after, until) in cron_windows {
                let mut stepped = vec![];
                let mut next = next_cron_in_zone(&schedule, &ny, after).unwrap();
                while next <= until {
                    stepped.push(next);
                    next = next_cron_in_zone(&schedule, &ny, next).unwrap();
                }
                let got = cron_fires_between(&schedule, Some("America/New_York"), 0, after, until);
                assert_eq!(got, Some((stepped, next)), "{cron} {after}");
            }
        }
    }

    #[test]
    fn cron_fires_between_returns_only_the_next_fire_when_nothing_is_due() {
        use chrono::TimeZone;

        let schedule = Schedule::from_str("0 0 9 * * *").unwrap();
        let at = |d, h| Utc.with_ymd_and_hms(2026, 11, d, h, 0, 0).unwrap();
        for (after, until) in [(at(1, 5), at(1, 6)), (at(1, 13), at(1, 13))] {
            assert_eq!(
                cron_fires_between(&schedule, Some("America/New_York"), -240, after, until),
                Some((vec![], at(1, 14))),
                "{after}"
            );
        }
        assert_eq!(
            cron_fires_between(
                &schedule,
                Some("America/New_York"),
                -240,
                at(1, 13),
                at(1, 14)
            ),
            Some((vec![at(1, 14)], at(2, 14)))
        );
    }

    #[test]
    fn cron_fires_between_counts_every_five_seconds_across_fall_back() {
        use chrono::TimeZone;

        let schedule = Schedule::from_str("0/5 * * * * *").unwrap();
        let after = Utc.with_ymd_and_hms(2026, 11, 1, 5, 0, 0).unwrap();
        let until = Utc.with_ymd_and_hms(2026, 11, 1, 8, 0, 0).unwrap();
        let (fires, next) =
            cron_fires_between(&schedule, Some("America/New_York"), -240, after, until).unwrap();
        assert_eq!(fires.len(), 2160);
        assert!(
            fires
                .windows(2)
                .all(|w| w[1] - w[0] == Duration::seconds(5))
        );
        assert_eq!(next, until + Duration::seconds(5));
    }

    #[test]
    fn cron_fires_between_uses_the_offset_without_a_zone_name() {
        use chrono::TimeZone;

        let schedule = Schedule::from_str("0 0 9 * * *").unwrap();
        let at = |d, h, m| Utc.with_ymd_and_hms(2026, 6, d, h, m, 0).unwrap();
        assert_eq!(
            cron_fires_between(&schedule, None, 330, at(15, 3, 30), at(16, 3, 30)),
            Some((vec![at(16, 3, 30)], at(17, 3, 30)))
        );
        assert_eq!(
            cron_fires_between(&schedule, None, 1440, at(15, 0, 0), at(16, 0, 0)),
            None
        );
    }

    #[test]
    fn test_cron_next_run_inside_dst_change_hours() {
        use chrono::TimeZone;

        let la: Tz = "America/Los_Angeles".parse().unwrap();
        let at = |h, m| Utc.with_ymd_and_hms(2026, 11, 1, h, m, 0).unwrap();
        let spring = |h, m| Utc.with_ymd_and_hms(2026, 3, 8, h, m, 0).unwrap();
        let next =
            |cron: &str, after| next_cron_in_zone(&Schedule::from_str(cron).unwrap(), &la, after);
        let cases = [
            ("0 */5 * * * *", at(9, 10), at(9, 15)),
            ("0 */5 * * * *", at(8, 55), at(9, 0)),
            ("0 0 * * * *", at(8, 0), at(9, 0)),
            // 02:30 does not exist on the spring-forward day, so it runs at 03:30 PDT.
            ("0 30 2 * * *", spring(9, 0), spring(10, 30)),
            ("0 30 2 * * *", spring(9, 30), spring(10, 30)),
            ("0 30 2 * * *", spring(10, 10), spring(10, 30)),
            ("0 30 1 1 11 * 2026", at(8, 30), at(9, 30)),
        ];
        for (cron, after, expected) in cases {
            assert_eq!(next(cron, after), Some(expected), "{cron} after {after}");
        }

        let london: Tz = "Europe/London".parse().unwrap();
        let sparse = Schedule::from_str("0 30 1 25 10 * 2026,2028").unwrap();
        let first_copy = Utc.with_ymd_and_hms(2026, 10, 25, 0, 30, 0).unwrap();
        assert_eq!(
            next_cron_in_zone(&sparse, &london, first_copy),
            Some(Utc.with_ymd_and_hms(2026, 10, 25, 1, 30, 0).unwrap())
        );
    }

    #[test]
    fn test_condition_group_serialization() {
        // Test simple ConditionGroup serialization
        let condition_json = r#"{
            "filterType": "group",
            "logicalOperator": "AND",
            "conditions": [
                {
                    "filterType": "condition",
                    "column": "status",
                    "operator": "=",
                    "value": "error",
                    "logicalOperator": "AND"
                },
                {
                    "filterType": "condition",
                    "column": "level",
                    "operator": "=",
                    "value": "critical",
                    "logicalOperator": "OR"
                }
            ]
        }"#;

        let condition_group: ConditionGroup = serde_json::from_str(condition_json).unwrap();
        assert_eq!(condition_group.filter_type, "group");
        assert_eq!(condition_group.logical_operator, LogicalOperator::And);
        assert_eq!(condition_group.conditions.len(), 2);

        // Test serialization back to JSON
        let serialized = serde_json::to_value(&condition_group).unwrap();
        assert_eq!(serialized["filterType"], "group");
        assert_eq!(serialized["logicalOperator"], "AND");
    }

    #[test]
    fn test_condition_group_with_nested_groups() {
        let condition_json = r#"{
            "filterType": "group",
            "logicalOperator": "AND",
            "conditions": [
                {
                    "filterType": "condition",
                    "column": "status",
                    "operator": "=",
                    "value": "error",
                    "logicalOperator": "AND"
                },
                {
                    "filterType": "group",
                    "logicalOperator": "AND",
                    "conditions": [
                        {
                            "filterType": "condition",
                            "column": "service",
                            "operator": "=",
                            "value": "api",
                            "logicalOperator": "OR"
                        },
                        {
                            "filterType": "condition",
                            "column": "service",
                            "operator": "=",
                            "value": "web",
                            "logicalOperator": "AND"
                        }
                    ]
                }
            ]
        }"#;

        let condition_group: ConditionGroup = serde_json::from_str(condition_json).unwrap();
        assert_eq!(condition_group.conditions.len(), 2);

        // Check nested group
        if let ConditionItem::Group { conditions, .. } = &condition_group.conditions[1] {
            assert_eq!(conditions.len(), 2);
        } else {
            panic!("Expected nested group");
        }
    }

    #[test]
    fn test_condition_item_logical_operator() {
        let condition_item = ConditionItem::Condition(ConditionItemCondition {
            column: "status".to_string(),
            operator: Operator::EqualTo,
            value: Value::String("error".to_string()),
            ignore_case: None,
            case_insensitive: None,
            logical_operator: LogicalOperator::And,
        });

        assert_eq!(*condition_item.logical_operator(), LogicalOperator::And);

        let group_item = ConditionItem::Group {
            logical_operator: LogicalOperator::Or,
            conditions: vec![],
        };

        assert_eq!(*group_item.logical_operator(), LogicalOperator::Or);
    }

    #[test]
    fn test_condition_group_validation() {
        // Valid condition group (needs at least 2 conditions)
        let condition_group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![
                ConditionItem::Condition(ConditionItemCondition {
                    column: "status".to_string(),
                    operator: Operator::EqualTo,
                    value: Value::String("error".to_string()),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::And,
                }),
                ConditionItem::Condition(ConditionItemCondition {
                    column: "level".to_string(),
                    operator: Operator::EqualTo,
                    value: Value::String("critical".to_string()),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::And,
                }),
            ],
        };
        assert!(condition_group.validate().is_ok());

        // Invalid filter type
        let invalid_condition_group = ConditionGroup {
            filter_type: "invalid".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![
                ConditionItem::Condition(ConditionItemCondition {
                    column: "status".to_string(),
                    operator: Operator::EqualTo,
                    value: Value::String("error".to_string()),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::And,
                }),
                ConditionItem::Condition(ConditionItemCondition {
                    column: "level".to_string(),
                    operator: Operator::EqualTo,
                    value: Value::String("critical".to_string()),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::And,
                }),
            ],
        };
        assert!(invalid_condition_group.validate().is_err());

        // Empty conditions (should fail - needs at least 2)
        let empty_condition_group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![],
        };
        assert!(empty_condition_group.validate().is_err());
    }

    #[test]
    fn test_backward_compatibility_with_fixed_offset() {
        // Test that alerts without timezone string still work with FixedOffset
        // This ensures backward compatibility for existing alerts
        let condition = TriggerCondition {
            frequency: 300,
            frequency_type: FrequencyType::Cron,
            cron: "0 0 9 * * *".to_string(), // Every day at 9:00 AM
            timezone: None,                  // No timezone string
            ..Default::default()
        };

        // This should fallback to FixedOffset and still work
        let result = condition.get_next_trigger_time_non_aligned(true, -480, false, None);
        assert!(
            result.is_ok(),
            "Alerts without timezone string should fallback to FixedOffset"
        );
    }

    #[test]
    fn test_dst_aware_scheduling_with_silence() {
        // Test DST-aware timezone offset calculation with silence period
        // This ensures silence periods are correctly calculated with DST-aware offsets

        let condition = TriggerCondition {
            frequency: 300,
            frequency_type: FrequencyType::Cron,
            cron: "0 0 9 * * *".to_string(), // Every day at 9:00 AM
            timezone: Some("America/New_York".to_string()),
            silence: 30, // 30 minutes silence
            ..Default::default()
        };

        // Test with silence period applied
        let result_with_silence = condition.get_next_trigger_time_non_aligned(
            true, -300, // EST fallback offset
            true, // apply_silence = true
            None,
        );
        assert!(
            result_with_silence.is_ok(),
            "DST-aware timezone with silence should work"
        );

        // Test without silence period
        let result_no_silence = condition.get_next_trigger_time_non_aligned(
            true, -300, false, // apply_silence = false
            None,
        );
        assert!(
            result_no_silence.is_ok(),
            "DST-aware timezone without silence should work"
        );

        // Verify that silence actually affects the next run time
        let timestamp_with_silence = result_with_silence.unwrap();
        let timestamp_no_silence = result_no_silence.unwrap();

        // With silence should be later than without silence
        // (though they might be equal if next cron occurrence is after silence period)
        assert!(
            timestamp_with_silence >= timestamp_no_silence,
            "Silence period should delay or maintain next run time"
        );
    }

    #[test]
    fn test_get_offset_minutes_from_tz() {
        use chrono_tz::{America::New_York, Europe::London, UTC};

        let now = Utc::now();

        // UTC should always have offset 0
        let utc_offset = get_offset_minutes_from_tz(&UTC, now);
        assert_eq!(utc_offset, 0);

        // New York and London will have different offsets based on current time
        let ny_offset = get_offset_minutes_from_tz(&New_York, now);
        let london_offset = get_offset_minutes_from_tz(&London, now);

        // New York is west of UTC (negative offset)
        assert!(ny_offset < 0);
        // London is close to UTC (0 or +60 during BST)
        assert!((0..=60).contains(&london_offset));
    }

    #[test]
    fn test_alert_condition_params_v2_deserialization() {
        // Test V2 format deserialization
        let v2_json = r#"{
            "version": 2,
            "conditions": {
                "filterType": "group",
                "logicalOperator": "AND",
                "conditions": [
                    {
                        "filterType": "condition",
                        "column": "level",
                        "operator": "=",
                        "value": "error",
                        "logicalOperator": "AND"
                    },
                    {
                        "filterType": "condition",
                        "column": "service",
                        "operator": "=",
                        "value": "api",
                        "logicalOperator": "OR"
                    }
                ]
            }
        }"#;

        let result: Result<AlertConditionParams, _> = serde_json::from_str(v2_json);
        assert!(
            result.is_ok(),
            "V2 deserialization failed: {:?}",
            result.err()
        );

        let params = result.unwrap();
        match params {
            AlertConditionParams::V2(group) => {
                assert_eq!(group.filter_type, "group");
                assert_eq!(group.logical_operator, LogicalOperator::And);
                assert_eq!(group.conditions.len(), 2);
            }
            _ => panic!("Expected V2 variant"),
        }
    }

    #[test]
    fn test_alert_condition_params_v1_deserialization() {
        // Test V1 format deserialization (without version field)
        let v1_json = r#"{
            "and": [
                {
                    "column": "level",
                    "operator": "=",
                    "value": "error",
                    "ignore_case": false
                },
                {
                    "column": "service",
                    "operator": "=",
                    "value": "api",
                    "ignore_case": false
                }
            ]
        }"#;

        let result: Result<AlertConditionParams, _> = serde_json::from_str(v1_json);
        assert!(
            result.is_ok(),
            "V1 deserialization failed: {:?}",
            result.err()
        );

        let params = result.unwrap();
        match params {
            AlertConditionParams::V1(conditions) => {
                assert!(matches!(conditions, ConditionList::AndNode { .. }));
            }
            _ => panic!("Expected V1 variant"),
        }
    }

    #[test]
    fn test_query_condition_v2_deserialization() {
        // Test full QueryCondition with V2 format
        let query_condition_json = r#"{
            "type": "custom",
            "conditions": {
                "version": 2,
                "conditions": {
                    "filterType": "group",
                    "logicalOperator": "AND",
                    "conditions": [
                        {
                            "filterType": "condition",
                            "column": "level",
                            "operator": "=",
                            "value": "error",
                            "logicalOperator": "AND"
                        },
                        {
                            "filterType": "condition",
                            "column": "service",
                            "operator": "=",
                            "value": "api",
                            "logicalOperator": "OR"
                        }
                    ]
                }
            },
            "sql": null,
            "promql": null,
            "aggregation": null,
            "promql_condition": null,
            "vrl_function": null,
            "multi_time_range": null
        }"#;

        let result: Result<QueryCondition, _> = serde_json::from_str(query_condition_json);
        assert!(
            result.is_ok(),
            "QueryCondition deserialization failed: {:?}",
            result.err()
        );

        let query_cond = result.unwrap();
        assert_eq!(query_cond.query_type, QueryType::Custom);
        assert!(query_cond.conditions.is_some());

        match query_cond.conditions.unwrap() {
            AlertConditionParams::V2(group) => {
                assert_eq!(group.filter_type, "group");
                assert_eq!(group.logical_operator, LogicalOperator::And);
                assert_eq!(group.conditions.len(), 2);
            }
            _ => panic!("Expected V2 variant"),
        }
    }

    #[test]
    fn test_query_condition_v2_with_empty_strings() {
        // Test with empty strings for optional fields (like the user's curl payload)
        let query_condition_json = r#"{
            "type": "custom",
            "conditions": {
                "version": 2,
                "conditions": {
                    "filterType": "group",
                    "logicalOperator": "AND",
                    "conditions": [
                        {
                            "filterType": "condition",
                            "column": "level",
                            "operator": "=",
                            "value": "error",
                            "logicalOperator": "AND"
                        },
                        {
                            "filterType": "condition",
                            "column": "service",
                            "operator": "=",
                            "value": "api",
                            "logicalOperator": "OR"
                        }
                    ]
                }
            },
            "sql": "",
            "promql": "",
            "aggregation": null,
            "promql_condition": null,
            "vrl_function": null,
            "multi_time_range": []
        }"#;

        let result: Result<QueryCondition, _> = serde_json::from_str(query_condition_json);
        assert!(
            result.is_ok(),
            "QueryCondition deserialization with empty strings failed: {:?}",
            result.err()
        );

        let query_cond = result.unwrap();
        assert_eq!(query_cond.query_type, QueryType::Custom);
        assert!(query_cond.conditions.is_some());

        match query_cond.conditions.unwrap() {
            AlertConditionParams::V2(group) => {
                assert_eq!(group.filter_type, "group");
                assert_eq!(group.logical_operator, LogicalOperator::And);
                assert_eq!(group.conditions.len(), 2);
            }
            _ => panic!("Expected V2 variant"),
        }

        // Verify empty strings are treated as Some("") not None
        assert!(query_cond.sql.is_some());
        assert_eq!(query_cond.sql.unwrap(), "");
    }

    #[test]
    fn test_exact_user_payload() {
        // Test the exact structure from the user's curl command
        let user_json = r#"{
  "type": "custom",
  "conditions": {
    "version": 2,
    "conditions": {
      "filterType": "group",
      "logicalOperator": "AND",
      "conditions": [
        {
          "filterType": "condition",
          "column": "level",
          "operator": "=",
          "value": "error",
          "logicalOperator": "AND"
        },
        {
          "filterType": "condition",
          "column": "service",
          "operator": "=",
          "value": "api",
          "logicalOperator": "OR"
        }
      ]
    }
  },
  "sql": null,
  "promql": null,
  "aggregation": null,
  "promql_condition": null,
  "vrl_function": null,
  "search_event_type": null,
  "multi_time_range": null
}"#;

        println!("Testing user JSON...");
        let result: Result<QueryCondition, _> = serde_json::from_str(user_json);

        if let Err(ref e) = result {
            println!("Deserialization error: {}", e);

            // Try parsing just the conditions field
            let value: serde_json::Value = serde_json::from_str(user_json).unwrap();
            if let Some(conditions) = value.get("conditions") {
                println!("Conditions value: {:#?}", conditions);
                let cond_result: Result<AlertConditionParams, _> =
                    serde_json::from_value(conditions.clone());
                println!(
                    "Direct AlertConditionParams parse result: {:?}",
                    cond_result
                );
            }
        }

        assert!(
            result.is_ok(),
            "User payload deserialization failed: {:?}",
            result.err()
        );
    }

    #[test]
    fn test_default_align_time() {
        assert!(default_align_time());
    }

    #[test]
    fn test_agg_function_display() {
        assert_eq!(AggFunction::Avg.to_string(), "avg");
        assert_eq!(AggFunction::Min.to_string(), "min");
        assert_eq!(AggFunction::Max.to_string(), "max");
        assert_eq!(AggFunction::Sum.to_string(), "sum");
        assert_eq!(AggFunction::Count.to_string(), "count");
        assert_eq!(AggFunction::Median.to_string(), "median");
        assert_eq!(AggFunction::P50.to_string(), "p50");
        assert_eq!(AggFunction::P75.to_string(), "p75");
        assert_eq!(AggFunction::P90.to_string(), "p90");
        assert_eq!(AggFunction::P95.to_string(), "p95");
        assert_eq!(AggFunction::P99.to_string(), "p99");
    }

    #[test]
    fn test_agg_function_try_from_str() {
        assert_eq!("avg".parse::<AggFunction>().unwrap(), AggFunction::Avg);
        assert_eq!("AVG".parse::<AggFunction>().unwrap(), AggFunction::Avg);
        assert_eq!("min".parse::<AggFunction>().unwrap(), AggFunction::Min);
        assert_eq!("max".parse::<AggFunction>().unwrap(), AggFunction::Max);
        assert_eq!("sum".parse::<AggFunction>().unwrap(), AggFunction::Sum);
        assert_eq!("count".parse::<AggFunction>().unwrap(), AggFunction::Count);
        assert_eq!(
            "median".parse::<AggFunction>().unwrap(),
            AggFunction::Median
        );
        assert_eq!("p50".parse::<AggFunction>().unwrap(), AggFunction::P50);
        assert_eq!("p75".parse::<AggFunction>().unwrap(), AggFunction::P75);
        assert_eq!("p90".parse::<AggFunction>().unwrap(), AggFunction::P90);
        assert_eq!("p95".parse::<AggFunction>().unwrap(), AggFunction::P95);
        assert_eq!("p99".parse::<AggFunction>().unwrap(), AggFunction::P99);
        assert!("unknown".parse::<AggFunction>().is_err());
    }

    // ── multi_alert_enabled: one question, two storage locations ────────────

    fn agg_with_multi(multi: bool) -> Aggregation {
        Aggregation {
            group_by: Some(vec!["host".to_string()]),
            function: AggFunction::Avg,
            having: Condition {
                column: "alert_agg_value".to_string(),
                operator: Operator::GreaterThan,
                value: serde_json::json!(90),
                ignore_case: false,
                case_insensitive: None,
            },
            warning_value: None,
            multi_alert: multi,
        }
    }

    #[test]
    fn test_multi_alert_enabled_reads_the_aggregation_for_sql_alerts() {
        let q = QueryCondition {
            query_type: QueryType::SQL,
            aggregation: Some(agg_with_multi(true)),
            ..Default::default()
        };
        assert!(q.multi_alert_enabled());
    }

    #[test]
    fn test_multi_alert_enabled_reads_the_promql_flag_for_promql_alerts() {
        let q = QueryCondition {
            query_type: QueryType::PromQL,
            promql_multi_alert: true,
            ..Default::default()
        };
        assert!(q.multi_alert_enabled());
    }

    /// The cross-family trap. A PromQL alert carrying a stray aggregation must
    /// NOT be treated as per-group: its rows have no `group_by` columns, so the
    /// aggregation extractor would hand every series the same empty label set
    /// and collapse them into one group.
    #[test]
    fn test_a_promql_alert_ignores_an_aggregation_multi_alert_flag() {
        let q = QueryCondition {
            query_type: QueryType::PromQL,
            promql_multi_alert: false,
            aggregation: Some(agg_with_multi(true)),
            ..Default::default()
        };
        assert!(!q.multi_alert_enabled());
    }

    /// And the mirror: a SQL alert must not be switched on by the PromQL flag,
    /// which nothing in its evaluation path would honour.
    #[test]
    fn test_a_sql_alert_ignores_the_promql_multi_alert_flag() {
        let q = QueryCondition {
            query_type: QueryType::SQL,
            promql_multi_alert: true,
            aggregation: Some(agg_with_multi(false)),
            ..Default::default()
        };
        assert!(!q.multi_alert_enabled());
    }

    /// SLO alerts must answer `false` until SA-13 actually lands.
    ///
    /// `slo_condition.multi_alert` reads every group, but only so
    /// `evaluate_slo_alert` can pick the worst; it never builds a
    /// `GroupClassification`, and group state rows are written only when one
    /// exists. So there is no per-group dispatch for an SLO alert — and
    /// answering `true` would switch off the ALERT-level delivery decision
    /// (silence, escalation baseline, notify_on_warning) with nothing to
    /// replace it. This test is the tripwire for anyone who reads
    /// `SloCondition.multi_alert` and assumes the accessor is missing a case.
    #[test]
    fn test_slo_alerts_deliberately_answer_false() {
        let q = QueryCondition {
            query_type: QueryType::Slo,
            aggregation: None,
            ..Default::default()
        };
        assert!(
            !q.multi_alert_enabled(),
            "turning this true silences SLO alerts: it disables alert-level \
             delivery gating, and no per-group dispatch runs for QueryType::Slo. \
             Land SA-13's dispatch first, in the same change."
        );
    }

    #[test]
    fn test_multi_alert_enabled_is_false_by_default_for_every_query_type() {
        for qt in [
            QueryType::Custom,
            QueryType::SQL,
            QueryType::PromQL,
            QueryType::Slo,
        ] {
            let q = QueryCondition {
                query_type: qt.clone(),
                ..Default::default()
            };
            assert!(!q.multi_alert_enabled(), "{qt} defaulted to enabled");
        }
    }

    // ── Upgrade safety for the new flag ─────────────────────────────────────

    /// THE guarantee (M-9/D26): every PromQL alert already stored was
    /// serialized without this field. If it read back as anything but `false`,
    /// all of them would switch to per-series evaluation on deploy — different
    /// paging cadence, and every in-flight silence fingerprint invalidated.
    #[test]
    fn test_promql_multi_alert_defaults_to_false_when_absent_from_stored_json() {
        let stored = serde_json::json!({
            "type": "promql",
            "promql": "up == 0",
        });
        let parsed: QueryCondition = serde_json::from_value(stored).expect("deserializable");
        assert!(!parsed.promql_multi_alert);
        assert!(!parsed.multi_alert_enabled());
    }

    /// `skip_serializing_if` keeps the field out of the payload when off, so
    /// turning the feature on never rewrites rows that are not using it.
    #[test]
    fn test_promql_multi_alert_is_omitted_from_json_when_off() {
        let q = QueryCondition {
            query_type: QueryType::PromQL,
            promql_multi_alert: false,
            ..Default::default()
        };
        let v = serde_json::to_value(&q).expect("serializable");
        assert!(v.get("promql_multi_alert").is_none(), "{v}");
    }

    #[test]
    fn test_promql_multi_alert_round_trips_when_on() {
        let q = QueryCondition {
            query_type: QueryType::PromQL,
            promql_multi_alert: true,
            ..Default::default()
        };
        let v = serde_json::to_value(&q).expect("serializable");
        assert_eq!(v.get("promql_multi_alert"), Some(&serde_json::json!(true)));
        let back: QueryCondition = serde_json::from_value(v).expect("deserializable");
        assert!(back.promql_multi_alert);
    }

    #[test]
    fn test_query_type_display() {
        assert_eq!(QueryType::Custom.to_string(), "custom");
        assert_eq!(QueryType::SQL.to_string(), "sql");
        assert_eq!(QueryType::PromQL.to_string(), "promql");
    }

    #[test]
    fn test_query_type_from_str() {
        assert_eq!(QueryType::from("custom"), QueryType::Custom);
        assert_eq!(QueryType::from("sql"), QueryType::SQL);
        assert_eq!(QueryType::from("SQL"), QueryType::SQL);
        assert_eq!(QueryType::from("promql"), QueryType::PromQL);
        assert_eq!(QueryType::from("unknown"), QueryType::Custom);
    }

    #[test]
    fn test_operator_display() {
        assert_eq!(Operator::EqualTo.to_string(), "=");
        assert_eq!(Operator::NotEqualTo.to_string(), "!=");
        assert_eq!(Operator::GreaterThan.to_string(), ">");
        assert_eq!(Operator::GreaterThanEquals.to_string(), ">=");
        assert_eq!(Operator::LessThan.to_string(), "<");
        assert_eq!(Operator::LessThanEquals.to_string(), "<=");
        assert_eq!(Operator::Contains.to_string(), "contains");
        assert_eq!(Operator::NotContains.to_string(), "not contains");
    }

    #[test]
    fn test_condition_group_has_conditions_empty() {
        let group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![],
        };
        assert!(!group.has_conditions());
    }

    #[test]
    fn test_condition_group_has_conditions_non_empty() {
        let group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![ConditionItem::Condition(ConditionItemCondition {
                column: "level".to_string(),
                operator: Operator::EqualTo,
                value: serde_json::Value::String("error".to_string()),
                ignore_case: Some(false),
                case_insensitive: None,
                logical_operator: LogicalOperator::And,
            })],
        };
        assert!(group.has_conditions());
    }

    #[test]
    fn test_condition_group_validate_empty() {
        let group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![],
        };
        // Empty group is invalid
        assert!(group.validate().is_err());
    }

    #[test]
    fn test_condition_group_validate_wrong_filter_type() {
        let group = ConditionGroup {
            filter_type: "condition".to_string(), // wrong — must be "group"
            logical_operator: LogicalOperator::And,
            conditions: vec![ConditionItem::Condition(ConditionItemCondition {
                column: "level".to_string(),
                operator: Operator::EqualTo,
                value: serde_json::Value::String("error".to_string()),
                ignore_case: None,
                case_insensitive: None,
                logical_operator: LogicalOperator::And,
            })],
        };
        assert!(group.validate().is_err());
    }

    #[test]
    fn test_condition_group_validate_non_empty() {
        let group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![ConditionItem::Condition(ConditionItemCondition {
                column: "status".to_string(),
                operator: Operator::GreaterThan,
                value: serde_json::Value::Number(serde_json::Number::from(400)),
                ignore_case: None,
                case_insensitive: None,
                logical_operator: LogicalOperator::And,
            })],
        };
        assert!(group.validate().is_ok());
    }

    #[test]
    fn test_alert_condition_params_unsupported_version_returns_error() {
        // version 3 → _ => Err branch in Deserialize
        let json = r#"{"version": 3, "conditions": {}}"#;
        let result: Result<AlertConditionParams, _> = serde_json::from_str(json);
        assert!(result.is_err());
        let msg = result.unwrap_err().to_string();
        assert!(msg.contains("Unsupported version"), "unexpected: {msg}");
    }

    #[test]
    fn test_alert_condition_params_v2_missing_conditions_returns_error() {
        // version 2 without "conditions" field → error
        let json = r#"{"version": 2}"#;
        let result: Result<AlertConditionParams, _> = serde_json::from_str(json);
        assert!(result.is_err());
        let msg = result.unwrap_err().to_string();
        assert!(
            msg.contains("conditions field missing"),
            "unexpected: {msg}"
        );
    }

    #[test]
    fn test_alert_condition_params_v1_serialize_roundtrip() {
        // V1 serialize → delegates to ConditionList::serialize
        let conditions = ConditionList::AndNode {
            and: vec![ConditionList::EndCondition(Condition {
                column: "level".to_string(),
                operator: Operator::EqualTo,
                value: serde_json::Value::String("error".to_string()),
                ignore_case: false,
                case_insensitive: None,
            })],
        };
        let params = AlertConditionParams::V1(conditions);
        let serialized = serde_json::to_string(&params).unwrap();
        assert!(
            serialized.contains("\"and\""),
            "V1 should serialize as ConditionList"
        );
        assert!(
            !serialized.contains("\"version\""),
            "V1 should have no version field"
        );
    }

    #[test]
    fn test_alert_condition_params_v2_serialize_includes_version() {
        // V2 serialize → includes version:2 field
        let group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![],
        };
        let params = AlertConditionParams::V2(group);
        let serialized = serde_json::to_string(&params).unwrap();
        assert!(
            serialized.contains("\"version\":2"),
            "V2 should include version:2"
        );
        assert!(
            serialized.contains("\"conditions\""),
            "V2 should include conditions field"
        );
    }

    #[test]
    fn test_frequency_type_serde() {
        let cron = serde_json::to_string(&FrequencyType::Cron).unwrap();
        assert_eq!(cron, "\"cron\"");
        let minutes = serde_json::to_string(&FrequencyType::Minutes).unwrap();
        assert_eq!(minutes, "\"minutes\"");
        let back: FrequencyType = serde_json::from_str(&cron).unwrap();
        assert_eq!(back, FrequencyType::Cron);
        let back2: FrequencyType = serde_json::from_str(&minutes).unwrap();
        assert_eq!(back2, FrequencyType::Minutes);
        // default = Minutes
        let d: FrequencyType = Default::default();
        assert_eq!(d, FrequencyType::Minutes);
    }

    #[test]
    fn test_logical_operator_serde_uppercase() {
        let and = serde_json::to_string(&LogicalOperator::And).unwrap();
        assert_eq!(and, "\"AND\"");
        let or = serde_json::to_string(&LogicalOperator::Or).unwrap();
        assert_eq!(or, "\"OR\"");
        let back_and: LogicalOperator = serde_json::from_str(&and).unwrap();
        assert_eq!(back_and, LogicalOperator::And);
        let back_or: LogicalOperator = serde_json::from_str(&or).unwrap();
        assert_eq!(back_or, LogicalOperator::Or);
    }

    #[test]
    fn test_operator_serde_roundtrip() {
        let cases = [
            (Operator::EqualTo, "\"=\""),
            (Operator::NotEqualTo, "\"!=\""),
            (Operator::GreaterThan, "\">\""),
            (Operator::GreaterThanEquals, "\">=\""),
            (Operator::LessThan, "\"<\""),
            (Operator::LessThanEquals, "\"<=\""),
            (Operator::Contains, "\"contains\""),
            (Operator::NotContains, "\"not_contains\""),
        ];
        for (variant, expected) in cases {
            let s = serde_json::to_string(&variant).unwrap();
            assert_eq!(s, expected);
            let back: Operator = serde_json::from_str(&s).unwrap();
            assert_eq!(back, variant);
        }
    }

    #[test]
    fn test_trigger_condition_timezone_none_absent_from_json() {
        let tc = TriggerCondition {
            timezone: None,
            ..Default::default()
        };
        let json = serde_json::to_value(&tc).unwrap();
        assert!(!json.as_object().unwrap().contains_key("timezone"));
    }

    #[test]
    fn test_trigger_condition_timezone_some_present_in_json() {
        let tc = TriggerCondition {
            timezone: Some("America/New_York".to_string()),
            ..Default::default()
        };
        let json = serde_json::to_value(&tc).unwrap();
        let obj = json.as_object().unwrap();
        assert!(obj.contains_key("timezone"));
        assert_eq!(obj["timezone"], serde_json::json!("America/New_York"));
    }

    #[test]
    fn test_condition_item_condition_ignore_case_none_absent_from_json() {
        let cic = ConditionItemCondition {
            column: "level".to_string(),
            operator: Operator::EqualTo,
            value: serde_json::json!("error"),
            ignore_case: None,
            case_insensitive: None,
            logical_operator: LogicalOperator::And,
        };
        let json = serde_json::to_value(&cic).unwrap();
        assert!(!json.as_object().unwrap().contains_key("ignore_case"));
    }

    #[test]
    fn test_condition_item_condition_ignore_case_some_present_in_json() {
        let cic = ConditionItemCondition {
            column: "level".to_string(),
            operator: Operator::EqualTo,
            value: serde_json::json!("error"),
            ignore_case: Some(true),
            case_insensitive: None,
            logical_operator: LogicalOperator::Or,
        };
        let json = serde_json::to_value(&cic).unwrap();
        let obj = json.as_object().unwrap();
        assert!(obj.contains_key("ignore_case"));
        assert_eq!(obj["ignore_case"], serde_json::json!(true));
    }

    fn make_end_condition() -> ConditionList {
        ConditionList::EndCondition(Condition {
            column: "field".to_string(),
            operator: Operator::EqualTo,
            value: serde_json::json!("value"),
            ignore_case: false,
            case_insensitive: None,
        })
    }

    #[test]
    fn test_condition_list_depth_end_condition() {
        assert_eq!(make_end_condition().depth(), 1);
    }

    #[test]
    fn test_condition_list_depth_legacy_conditions() {
        let cond = ConditionList::LegacyConditions(vec![Condition {
            column: "c".to_string(),
            operator: Operator::EqualTo,
            value: serde_json::json!(1),
            ignore_case: false,
            case_insensitive: None,
        }]);
        assert_eq!(cond.depth(), 1);
    }

    #[test]
    fn test_condition_list_depth_and_node() {
        let node = ConditionList::AndNode {
            and: vec![make_end_condition(), make_end_condition()],
        };
        assert_eq!(node.depth(), 2);
    }

    #[test]
    fn test_condition_list_depth_or_node() {
        let node = ConditionList::OrNode {
            or: vec![make_end_condition()],
        };
        assert_eq!(node.depth(), 2);
    }

    #[test]
    fn test_condition_list_depth_not_node() {
        let node = ConditionList::NotNode {
            not: Box::new(make_end_condition()),
        };
        assert_eq!(node.depth(), 2);
    }

    #[test]
    fn test_condition_list_depth_nested() {
        let inner = ConditionList::AndNode {
            and: vec![make_end_condition()],
        };
        let outer = ConditionList::OrNode { or: vec![inner] };
        // outer (depth 1) → inner AndNode (depth 2) → EndCondition (depth 1): total 3
        assert_eq!(outer.depth(), 3);
    }

    #[test]
    fn test_condition_list_has_conditions_end_condition() {
        assert!(make_end_condition().has_conditions());
    }

    #[test]
    fn test_condition_list_has_conditions_not_node() {
        let node = ConditionList::NotNode {
            not: Box::new(make_end_condition()),
        };
        assert!(node.has_conditions());
    }

    #[test]
    fn test_condition_list_has_conditions_and_node_empty() {
        let node = ConditionList::AndNode { and: vec![] };
        assert!(!node.has_conditions());
    }

    #[test]
    fn test_condition_list_has_conditions_or_node_non_empty() {
        let node = ConditionList::OrNode {
            or: vec![make_end_condition()],
        };
        assert!(node.has_conditions());
    }

    #[test]
    fn test_condition_list_has_conditions_legacy_empty() {
        let node = ConditionList::LegacyConditions(vec![]);
        assert!(!node.has_conditions());
    }

    #[test]
    fn test_condition_list_into_iter_and_node() {
        let node = ConditionList::AndNode {
            and: vec![make_end_condition(), make_end_condition()],
        };
        let items: Vec<_> = node.into_iter().collect();
        assert_eq!(items.len(), 2);
    }

    #[test]
    fn test_condition_list_into_iter_or_node() {
        let node = ConditionList::OrNode {
            or: vec![make_end_condition()],
        };
        let items: Vec<_> = node.into_iter().collect();
        assert_eq!(items.len(), 1);
    }

    #[test]
    fn test_condition_list_into_iter_not_node() {
        let node = ConditionList::NotNode {
            not: Box::new(make_end_condition()),
        };
        let items: Vec<_> = node.into_iter().collect();
        assert_eq!(items.len(), 1);
    }

    #[test]
    fn test_condition_list_into_iter_end_condition() {
        let node = make_end_condition();
        let items: Vec<_> = node.into_iter().collect();
        assert_eq!(items.len(), 1);
        assert!(matches!(items[0], ConditionList::EndCondition(_)));
    }

    #[test]
    fn test_condition_list_into_iter_legacy_conditions() {
        let cond = Condition {
            column: "x".to_string(),
            operator: Operator::GreaterThan,
            value: serde_json::json!(5),
            ignore_case: false,
            case_insensitive: None,
        };
        let node = ConditionList::LegacyConditions(vec![cond]);
        let items: Vec<_> = node.into_iter().collect();
        assert_eq!(items.len(), 1);
        assert!(matches!(items[0], ConditionList::EndCondition(_)));
    }

    fn cron_trigger(cron: &str) -> TriggerCondition {
        TriggerCondition {
            frequency_type: FrequencyType::Cron,
            cron: cron.to_string(),
            ..Default::default()
        }
    }

    #[test]
    fn get_next_trigger_time_draws_tolerance_below_256_secs_so_i64_max_is_harmless() {
        let tc = TriggerCondition {
            frequency: 60,
            tolerance_in_secs: Some(i64::MAX),
            ..Default::default()
        };
        assert!(tc.get_next_trigger_time(true, 0, false, None).is_ok());
    }

    #[test]
    fn get_next_trigger_time_rejects_i64_max_frequency() {
        let tc = TriggerCondition {
            frequency: i64::MAX,
            ..Default::default()
        };
        assert!(tc.get_next_trigger_time(true, 0, false, None).is_err());
        assert!(tc.get_next_trigger_time(false, 0, false, None).is_err());
    }

    #[test]
    fn get_next_trigger_time_rejects_i64_max_silence() {
        let tc = TriggerCondition {
            frequency: 60,
            silence: i64::MAX,
            ..Default::default()
        };
        assert!(tc.get_next_trigger_time(true, 0, true, None).is_err());
    }

    #[test]
    fn get_next_trigger_time_rejects_i64_max_silence_on_a_cron() {
        let tc = TriggerCondition {
            silence: i64::MAX,
            ..cron_trigger("0 0 * * * *")
        };
        assert!(tc.get_next_trigger_time(true, 0, true, None).is_err());
    }

    #[test]
    fn get_next_trigger_time_rejects_a_silence_past_the_last_representable_date() {
        let tc = TriggerCondition {
            silence: 300_000 * 365 * 24 * 60,
            ..cron_trigger("0 0 * * * *")
        };
        assert!(tc.get_next_trigger_time(true, 0, true, None).is_err());
    }

    #[test]
    fn get_next_trigger_time_rejects_a_full_day_tz_offset_on_a_cron() {
        let tc = cron_trigger("0 0 * * * *");
        assert!(tc.get_next_trigger_time(true, 1440, false, None).is_err());
        assert!(
            tc.get_next_trigger_time(true, i32::MAX, false, None)
                .is_err()
        );
    }

    #[test]
    fn get_next_trigger_time_skips_alignment_for_a_full_day_tz_offset() {
        let tc = TriggerCondition {
            frequency: 300,
            align_time: true,
            ..Default::default()
        };
        let start = 1_700_000_123_000_000;
        assert_eq!(
            tc.get_next_trigger_time(true, 1440, false, Some(start))
                .unwrap(),
            start + 300_000_000
        );
    }

    #[test]
    fn get_next_trigger_time_rejects_a_cron_with_no_future_occurrence() {
        let tc = cron_trigger("0 0 0 1 1 * 2020");
        assert!(tc.get_next_trigger_time(true, 0, false, None).is_err());
        assert!(tc.get_next_trigger_time(true, 0, true, None).is_err());
    }

    #[test]
    fn a_browser_time_label_schedules_in_its_zone_like_the_catch_up() {
        use chrono::TimeZone;

        let label = "Browser Time (America/New_York)";
        assert_eq!(
            get_timezone_from_string(Some(label), -240),
            Ok(chrono_tz::America::New_York)
        );
        let condition = TriggerCondition {
            frequency_type: FrequencyType::Cron,
            cron: "0 0 9 * * *".to_string(),
            timezone: Some(label.to_string()),
            ..Default::default()
        };
        let start = Utc.with_ymd_and_hms(2026, 11, 1, 12, 0, 0).unwrap();
        let next = condition
            .get_next_trigger_time_non_aligned(true, -240, false, Some(start.timestamp_micros()))
            .unwrap();
        let schedule = Schedule::from_str(&condition.cron).unwrap();
        assert_eq!(
            Some(next),
            next_cron_after(&schedule, Some(label), -240, start).map(|t| t.timestamp_micros())
        );
        assert_eq!(
            next,
            Utc.with_ymd_and_hms(2026, 11, 1, 14, 0, 0)
                .unwrap()
                .timestamp_micros()
        );
    }

    #[test]
    fn get_timezone_from_string_falls_back_to_utc_for_a_full_day_offset() {
        assert_eq!(get_timezone_from_string(None, 1440), Err(Utc.fix()));
        assert_eq!(get_timezone_from_string(None, i32::MAX), Err(Utc.fix()));
    }
    #[test]
    fn test_rule_mode_is_explicit_and_defaults_off() {
        let query: QueryCondition =
            serde_json::from_value(serde_json::json!({"type":"promql","promql":"foo > 0"}))
                .unwrap();
        assert!(!query.promql_rule_mode);
        let query = QueryCondition {
            promql_rule_mode: true,
            promql_multi_alert: true,
            query_type: QueryType::PromQL,
            ..Default::default()
        };
        let serialized = serde_json::to_value(&query).unwrap();
        assert_eq!(
            serialized.get("promql_rule_mode"),
            Some(&serde_json::json!(true))
        );
        assert!(serialized.get("prom_rule_mode").is_none());
        let round_trip: QueryCondition = serde_json::from_value(serialized).unwrap();
        assert!(round_trip.promql_rule_mode);
        assert!(round_trip.promql_multi_alert);
    }

    #[test]
    fn test_operator_aliases_deserialize_and_serialize_canonically() {
        let cases = [
            ("=", Operator::EqualTo, "="),
            ("<>", Operator::NotEqualTo, "!="),
            ("Contains", Operator::Contains, "contains"),
            ("str_match", Operator::Contains, "contains"),
            ("Not Contains", Operator::NotContains, "not_contains"),
            ("NotContains", Operator::NotContains, "not_contains"),
            ("Is Null", Operator::IsNull, "is_null"),
            ("Is Not Null", Operator::IsNotNull, "is_not_null"),
            ("in", Operator::In, "in"),
            ("IN", Operator::In, "in"),
            ("not_in", Operator::NotIn, "not_in"),
            ("NOT IN", Operator::NotIn, "not_in"),
            ("starts_with", Operator::StartsWith, "starts_with"),
            ("Starts With", Operator::StartsWith, "starts_with"),
            ("ends_with", Operator::EndsWith, "ends_with"),
            ("Ends With", Operator::EndsWith, "ends_with"),
            ("re_match", Operator::ReMatch, "re_match"),
            ("regex", Operator::ReMatch, "re_match"),
            ("re_not_match", Operator::ReNotMatch, "re_not_match"),
            ("not_regex", Operator::ReNotMatch, "re_not_match"),
        ];
        for (input, expected, canonical) in cases {
            let op: Operator = serde_json::from_value(Value::String(input.to_string())).unwrap();
            assert_eq!(op, expected, "{input}");
            assert_eq!(
                serde_json::to_value(op).unwrap(),
                Value::String(canonical.to_string())
            );
        }
        assert!(serde_json::from_value::<Operator>(Value::String("like".to_string())).is_err());
    }

    #[test]
    fn test_saved_v2_group_round_trips_byte_identically() {
        let json = r#"{"filterType":"group","logicalOperator":"AND","conditions":[{"filterType":"condition","column":"level","operator":"=","value":"error","logicalOperator":"AND"},{"filterType":"group","logicalOperator":"OR","conditions":[{"filterType":"condition","column":"msg","operator":"contains","value":"x","ignore_case":true,"logicalOperator":"OR"}]}]}"#;
        let group: ConditionGroup = serde_json::from_str(json).unwrap();
        assert_eq!(serde_json::to_string(&group).unwrap(), json);
        assert!(group.validate_operator_values().is_ok());
    }

    #[test]
    fn test_validate_operator_values_only_checks_extended_operators() {
        let group = |op: &str, value: serde_json::Value| -> ConditionGroup {
            serde_json::from_value(serde_json::json!({
                "filterType": "group",
                "logicalOperator": "AND",
                "conditions": [{
                    "filterType": "group",
                    "logicalOperator": "AND",
                    "conditions": [{
                        "filterType": "condition", "column": "c", "operator": op,
                        "value": value, "logicalOperator": "AND"
                    }]
                }]
            }))
            .unwrap()
        };
        assert!(
            group("=", serde_json::json!([]))
                .validate_operator_values()
                .is_ok()
        );
        assert!(
            group("contains", serde_json::json!("("))
                .validate_operator_values()
                .is_ok()
        );
        assert!(
            group("in", serde_json::json!(["a"]))
                .validate_operator_values()
                .is_ok()
        );
        assert!(
            group("in", serde_json::json!([]))
                .validate_operator_values()
                .is_err()
        );
        assert!(
            group("re_match", serde_json::json!("("))
                .validate_operator_values()
                .is_err()
        );

        let list: ConditionList = serde_json::from_value(serde_json::json!({
            "not": {"or": [
                {"column": "c", "operator": "=", "value": "a", "ignore_case": false},
                {"column": "c", "operator": "not_regex", "value": "[", "ignore_case": false}
            ]}
        }))
        .unwrap();
        assert!(list.validate_operator_values().is_err());
        let legacy: ConditionList = serde_json::from_value(serde_json::json!([
            {"column": "c", "operator": "NotContains", "value": "", "ignore_case": false}
        ]))
        .unwrap();
        assert!(legacy.validate_operator_values().is_ok());
    }

    #[test]
    fn test_legacy_ignore_case_folds_only_original_operators() {
        let leaf = |op: &str, flag: &str| -> ConditionItemCondition {
            let mut v = serde_json::json!({
                "column": "c", "operator": op, "value": "a", "logicalOperator": "AND"
            });
            v[flag] = serde_json::json!(true);
            serde_json::from_value(v).unwrap()
        };
        for op in ["=", "!=", "contains", "not_contains"] {
            assert!(leaf(op, "ignore_case").in_memory_case_insensitive(), "{op}");
        }
        for op in [
            "in",
            "not_in",
            "starts_with",
            "ends_with",
            "re_match",
            "re_not_match",
        ] {
            assert!(
                !leaf(op, "ignore_case").in_memory_case_insensitive(),
                "{op}"
            );
            assert!(
                leaf(op, "case_insensitive").in_memory_case_insensitive(),
                "{op}"
            );
        }
        let v1: Condition = serde_json::from_value(serde_json::json!({
            "column": "c", "operator": "in", "value": ["a"], "ignore_case": true
        }))
        .unwrap();
        assert!(!v1.is_case_insensitive());
    }

    #[test]
    fn test_threshold_operators_reject_only_extended_operators() {
        for op in [
            Operator::GreaterThanEquals,
            Operator::EqualTo,
            Operator::Contains,
        ] {
            let tc = TriggerCondition {
                operator: op,
                ..Default::default()
            };
            assert!(tc.validate_threshold_operator().is_ok(), "{op:?}");
        }
        for op in [
            Operator::In,
            Operator::NotIn,
            Operator::StartsWith,
            Operator::EndsWith,
            Operator::ReMatch,
            Operator::ReNotMatch,
        ] {
            let tc = TriggerCondition {
                operator: op,
                ..Default::default()
            };
            let err = tc.validate_threshold_operator().unwrap_err();
            assert!(err.contains("trigger condition"), "{err}");
        }
    }

    #[test]
    fn test_query_condition_rejects_extended_having_and_promql_operators() {
        let cond = |operator| Condition {
            column: "v".to_string(),
            operator,
            value: Value::from(1),
            ignore_case: false,
            case_insensitive: None,
        };
        let mut qc = QueryCondition::default();
        assert!(qc.validate_threshold_operators().is_ok());

        qc.promql_condition = Some(cond(Operator::GreaterThan));
        assert!(qc.validate_threshold_operators().is_ok());
        qc.promql_condition = Some(cond(Operator::ReMatch));
        let err = qc.validate_threshold_operators().unwrap_err();
        assert!(err.contains("PromQL condition"), "{err}");

        qc.promql_condition = None;
        qc.aggregation = Some(Aggregation {
            group_by: None,
            function: AggFunction::Count,
            having: cond(Operator::In),
            warning_value: None,
            multi_alert: false,
        });
        let err = qc.validate_threshold_operators().unwrap_err();
        assert!(err.contains("aggregation having"), "{err}");
    }
}

// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

use std::{collections::BTreeMap, time::Duration};

use anyhow::Context;
use common::meta::incidents_v2::{RecoverySettings, incidents_v2_enabled, recovery_settings};
use config::{
    get_config,
    meta::{
        autoresolve::PreFixValues,
        slo::{Slo, SloStatusView, window::align_down},
        stream::StreamType,
    },
    utils::time::now_micros,
};
use futures::{StreamExt, TryStreamExt, stream};
use sea_orm::DatabaseConnection;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;

use super::{
    Check, HOUR, MINUTE, Measure, PreparedWatch, QueryRunner, Reading, SECOND, SampleScope,
    alert_backfill_start, alert_revision_floor, alert_revision_matches, empty_target, incident,
    load_slo_signal, measure, measure_query_scopes, sample_scopes, slo_read_denial,
    slo_scope_readings, worst_reading,
};
use crate::slo::{
    job::trailing_slices_sql, reconcile::tombstones_possible, service::slo_window_view,
};

const WINDOW_US: i64 = 10 * MINUTE;
const MAX_POINTS: usize = 20;
const PARALLEL_READS: usize = 4;
const BASELINE_INTERVALS: i64 = 2;

#[derive(Clone, Deserialize, Serialize, ToSchema)]
pub(in crate::alerts::incidents) struct PreFixSample {
    pub ts: i64,
    pub value: Option<f64>,
}

impl PreFixSample {
    fn of_reading(ts: i64, reading: Reading) -> Self {
        let value = reading
            .value
            .filter(|value| reading.verdict.has_signal() && value.is_finite());
        Self { ts, value }
    }
}

#[derive(Clone, Copy)]
struct CaptureWindow {
    lower: i64,
    cutoff: i64,
}

impl CaptureWindow {
    fn incident_history(onset: i64, cutoff: i64) -> Self {
        Self {
            lower: onset.max(cutoff.saturating_sub(WINDOW_US)),
            cutoff,
        }
    }

    fn grid(self, secs: i64) -> impl Iterator<Item = i64> {
        let interval = secs.max(1) * SECOND;
        let lower = align_down(self.lower, interval);
        let upper = align_down(self.cutoff.saturating_sub(1), interval);
        let count = upper.saturating_sub(lower).div_euclid(interval).max(0) + 1;
        (0..count)
            .map(move |step| upper - step * interval)
            .filter(move |ts| self.contains(*ts))
    }

    fn contains(self, ts: i64) -> bool {
        (self.lower..self.cutoff).contains(&ts)
    }
}

type SloSlices = BTreeMap<String, BTreeMap<i64, (f64, f64)>>;
type ScopedSamples = Vec<(i64, Vec<Reading>)>;

pub(in crate::alerts::incidents) async fn capture(
    db: &DatabaseConnection,
    row: &incident::Model,
    mut watch: PreparedWatch,
) -> PreparedWatch {
    let PreparedWatch::Checks(checks, _) = &mut watch else {
        return watch;
    };
    if !incidents_v2_enabled() || !checks.iter().any(supported) {
        return watch;
    }
    let settings = recovery_settings();
    let window = CaptureWindow::incident_history(
        row.impact_start_at.unwrap_or(row.first_alert_at),
        now_micros(),
    );
    let timeout = Duration::from_secs(settings.query_timeout_secs as u64);
    match tokio::time::timeout(timeout, capture_checks(db, checks, window, &settings)).await {
        Ok(captured) => {
            for (index, points) in captured {
                let check = &mut checks[index];
                if let Err(error) = set_samples(check, |samples| *samples = points) {
                    log::warn!("[INCIDENTS] Saving pre-fix capture for {}: {error}", row.id);
                }
            }
        }
        Err(error) => log::warn!(
            "[INCIDENTS] Pre-fix recovery capture for {}: {error}",
            row.id
        ),
    }
    watch
}

pub(in crate::alerts::incidents) async fn capture_for_run(
    db: &DatabaseConnection,
    checks: &mut [Check],
    trigger_at: i64,
) {
    let settings = RecoverySettings {
        permission_cache_secs: 0,
        ..recovery_settings()
    };
    let window = baseline_window(trigger_at, settings.grid_secs);
    stream::iter(checks.iter_mut())
        .for_each_concurrent(PARALLEL_READS, |check| async move {
            let values = capture_baseline(db, check, window, &settings)
                .await
                .unwrap_or_else(|error| {
                    log::warn!(
                        "[INCIDENTS] Pre-fix baseline for {}: {error:#}",
                        check.incident_id
                    );
                    PreFixValues::new()
                });
            match serde_json::to_string(&values) {
                Ok(encoded) => check.pre_fix_values = Some(encoded),
                Err(error) => log::warn!(
                    "[INCIDENTS] Saving pre-fix baseline for {}: {error}",
                    check.incident_id
                ),
            }
        })
        .await;
}

pub(in crate::alerts::incidents) fn crop(
    onset: i64,
    mut checks: Vec<Check>,
    trigger_at: i64,
) -> Vec<Check> {
    if !incidents_v2_enabled() {
        return checks;
    }
    let window = CaptureWindow::incident_history(onset, trigger_at);
    for check in checks
        .iter_mut()
        .filter(|check| stored_samples(check).is_some())
    {
        if let Err(error) = set_samples(check, |samples| {
            samples.retain(|sample| window.contains(sample.ts))
        }) {
            log::warn!(
                "[INCIDENTS] Cropping pre-fix capture for {}: {error}",
                check.incident_id
            );
        }
    }
    checks
}

pub(in crate::alerts::incidents) fn stored_samples(check: &Check) -> Option<Vec<PreFixSample>> {
    if !supported(check) {
        return None;
    }
    let samples = serde_json::from_str::<Measure>(&check.measure)
        .ok()?
        .pre_fix_samples;
    samples
        .iter()
        .any(|sample| sample.value.is_some())
        .then_some(samples)
}

fn supported(check: &Check) -> bool {
    matches!(check.source.as_str(), "traces_red" | "slo")
}

fn baseline_window(trigger_at: i64, grid_secs: i64) -> CaptureWindow {
    CaptureWindow {
        lower: trigger_at.saturating_sub(BASELINE_INTERVALS * grid_secs.max(1) * SECOND),
        cutoff: trigger_at,
    }
}

async fn capture_baseline(
    db: &DatabaseConnection,
    check: &Check,
    window: CaptureWindow,
    settings: &RecoverySettings,
) -> anyhow::Result<PreFixValues> {
    let scopes = sample_scopes(check)?;
    if check.source == "slo" {
        // The live SLO rollup can already contain post-trigger data.
        let timeout = Duration::from_secs(settings.query_timeout_secs.max(1) as u64);
        let samples = tokio::time::timeout(
            timeout,
            slo_scope_samples(db, check, &scopes, window, settings),
        )
        .await
        .context("Recovery SLO baseline query timed out")??;
        return Ok(baseline_values(
            &scopes,
            samples.into_iter().rev().map(|(_, readings)| readings),
        ));
    }
    let mut samples = Vec::new();
    for ts in window.grid(settings.grid_secs) {
        match measure_query_scopes(check, &scopes, ts, settings).await {
            Ok(readings) => samples.push(readings),
            Err(error) => log::warn!(
                "[INCIDENTS] Pre-fix baseline sample for {}: {error:#}",
                check.incident_id
            ),
        }
    }
    Ok(baseline_values(&scopes, samples))
}

fn baseline_values(
    scopes: &[SampleScope],
    newest_first: impl IntoIterator<Item = Vec<Reading>>,
) -> PreFixValues {
    let mut values = PreFixValues::new();
    for readings in newest_first {
        for (scope, reading) in scopes.iter().zip(readings) {
            if reading.verdict.has_signal()
                && let Some(value) = reading.value.filter(|value| value.is_finite())
            {
                values
                    .entry(scope.region.clone().unwrap_or_default())
                    .or_insert(value);
            }
        }
    }
    values.retain(|_, value| *value > 0.0);
    values
}

async fn capture_checks(
    db: &DatabaseConnection,
    checks: &[Check],
    window: CaptureWindow,
    settings: &RecoverySettings,
) -> Vec<(usize, Vec<PreFixSample>)> {
    let mut captured = Vec::new();
    for (index, check) in checks.iter().enumerate() {
        let samples = match check.source.as_str() {
            "traces_red" => trace_samples(db, check, window, settings).await,
            "slo" => slo_samples(db, check, window, settings).await,
            _ => continue,
        };
        match samples {
            Ok(points) if points.iter().any(|sample| sample.value.is_some()) => {
                captured.push((index, points));
            }
            Ok(_) => {}
            Err(error) => log::warn!(
                "[INCIDENTS] Pre-fix recovery capture for {}: {error:#}",
                check.incident_id
            ),
        }
    }
    captured
}

fn set_samples(
    check: &mut Check,
    update: impl FnOnce(&mut Vec<PreFixSample>),
) -> serde_json::Result<()> {
    let mut measure: Measure = serde_json::from_str(&check.measure)?;
    update(&mut measure.pre_fix_samples);
    if measure
        .pre_fix_samples
        .iter()
        .all(|sample| sample.value.is_none())
    {
        measure.pre_fix_samples.clear();
    }
    check.measure = serde_json::to_string(&measure)?;
    Ok(())
}

async fn trace_samples(
    db: &DatabaseConnection,
    check: &Check,
    window: CaptureWindow,
    settings: &RecoverySettings,
) -> anyhow::Result<Vec<PreFixSample>> {
    let grid: Vec<_> = window.grid(settings.grid_secs).take(MAX_POINTS).collect();
    stream::iter(grid.into_iter().rev().map(|ts| async move {
        measure(db, check, ts, settings)
            .await
            .map(|(reading, _)| PreFixSample::of_reading(ts, reading))
    }))
    .buffered(PARALLEL_READS)
    .try_collect()
    .await
}

async fn slo_samples(
    db: &DatabaseConnection,
    check: &Check,
    window: CaptureWindow,
    settings: &RecoverySettings,
) -> anyhow::Result<Vec<PreFixSample>> {
    let scopes = sample_scopes(check)?;
    let samples = slo_scope_samples(db, check, &scopes, window, settings).await?;
    Ok(aggregate_slo_samples(check, samples))
}

async fn slo_scope_samples(
    db: &DatabaseConnection,
    check: &Check,
    scopes: &[SampleScope],
    window: CaptureWindow,
    settings: &RecoverySettings,
) -> anyhow::Result<ScopedSamples> {
    let id = check.source_ref.as_deref().unwrap_or("");
    let Some((slo, sources)) = load_slo_signal(db, &check.org_id, id).await? else {
        return Ok(Vec::new());
    };
    if slo_read_denial(check, scopes, &slo, &sources, 0)
        .await?
        .is_some()
        || scopes
            .iter()
            .any(|scope| scope.measure.slo_generation != Some(slo.definition_generation))
    {
        return Ok(Vec::new());
    }
    let Some(status) = infra::table::slo::load_status(db, id, "")
        .await?
        .filter(|status| status.definition_generation == slo.definition_generation)
    else {
        return Ok(Vec::new());
    };
    let Some(watermark) = status.watermark_end else {
        return Ok(Vec::new());
    };
    let ends = slo_ends(&slo, window, settings.grid_secs);
    let Some((&first, rest)) = ends.split_first() else {
        return Ok(Vec::new());
    };
    if first > watermark {
        return Ok(Vec::new());
    }
    let last = rest.last().copied().unwrap_or(first).min(watermark);
    let from = first - slo.definition.window_secs;
    let grouped = scopes.iter().any(|scope| scope.region.is_some());
    let slices = read_slices(check, &slo, (from, last), window.cutoff, grouped, settings).await?;
    let revision = if let Some(revision) = sources.alert_revision {
        if !alert_revision_matches(db, &slo, revision).await? {
            return Ok(Vec::new());
        }
        Some((
            alert_revision_floor(&slo, revision),
            alert_backfill_start(db, &slo).await?,
        ))
    } else {
        None
    };
    if !infra::table::slos::get(db, &check.org_id, id)
        .await?
        .is_some_and(|current| current.definition_generation == slo.definition_generation)
    {
        return Ok(Vec::new());
    }
    Ok(slo_scope_points(
        check, scopes, &slo, &slices, &ends, watermark, revision,
    ))
}

fn aggregate_slo_samples(check: &Check, samples: ScopedSamples) -> Vec<PreFixSample> {
    samples
        .into_iter()
        .map(|(ts, readings)| PreFixSample::of_reading(ts, worst_reading(check, readings)))
        .collect()
}

fn slo_ends(slo: &Slo, window: CaptureWindow, grid_secs: i64) -> Vec<i64> {
    let interval = slo.definition.slice_interval_secs;
    let mut ends = Vec::new();
    for ts in window.grid(grid_secs) {
        let grid = ts.div_euclid(SECOND);
        let end = align_down(grid, interval);
        if window.contains(end * SECOND) && ends.last() != Some(&end) {
            ends.push(end);
            if ends.len() == MAX_POINTS {
                break;
            }
        }
    }
    ends.reverse();
    ends
}

async fn read_slices(
    check: &Check,
    slo: &Slo,
    (from, to): (i64, i64),
    cutoff: i64,
    grouped: bool,
    settings: &RecoverySettings,
) -> anyhow::Result<SloSlices> {
    let target = empty_target(StreamType::Logs);
    let runner = QueryRunner {
        org: &check.org_id,
        user: &check.created_by,
        target: &target,
        timeout_secs: settings.query_timeout_secs,
    };
    let tombstones = tombstones_possible(slo).await;
    let bounds = ((from * SECOND).saturating_sub(HOUR).max(0), cutoff);
    let mut slices = SloSlices::new();
    for grouped in [false, true].into_iter().take(if grouped { 2 } else { 1 }) {
        let sql = trailing_slices_sql(
            &slo.id,
            slo.definition_generation,
            from,
            to,
            tombstones,
            grouped,
        );
        let response = runner.sql(sql, bounds, None).await?;
        for row in response.hits {
            add_slice(&mut slices, &row)?;
        }
    }
    Ok(slices)
}

fn add_slice(slices: &mut SloSlices, row: &Value) -> anyhow::Result<()> {
    let group = row["group_key"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("Missing SLO slice group"))?;
    let at = row["slice_start"]
        .as_i64()
        .ok_or_else(|| anyhow::anyhow!("Missing SLO slice start"))?;
    let good = row["good"]
        .as_f64()
        .ok_or_else(|| anyhow::anyhow!("Missing SLO slice good count"))?;
    let total = row["total"]
        .as_f64()
        .ok_or_else(|| anyhow::anyhow!("Missing SLO slice total count"))?;
    let group = slices.entry(group.to_owned()).or_default();
    anyhow::ensure!(
        group.insert(at, (good, total)).is_none(),
        "Duplicate SLO slice"
    );
    Ok(())
}

fn slo_scope_points(
    check: &Check,
    scopes: &[SampleScope],
    slo: &Slo,
    slices: &SloSlices,
    ends: &[i64],
    watermark: i64,
    revision: Option<(i64, Option<i64>)>,
) -> ScopedSamples {
    ends.iter()
        .map(|&end| {
            let from = end - slo.definition.window_secs;
            let compatible = revision.is_none_or(|(floor, backfill)| {
                from >= floor || backfill.is_some_and(|start| start >= floor)
            });
            let readings = if compatible && end <= watermark {
                let from = revision.map_or(from, |(floor, _)| from.max(floor));
                window_scope_readings(check, scopes, slo, slices, from, end).unwrap_or_default()
            } else {
                Vec::new()
            };
            (end * SECOND, readings)
        })
        .collect()
}

fn window_scope_readings(
    check: &Check,
    scopes: &[SampleScope],
    slo: &Slo,
    slices: &SloSlices,
    from: i64,
    end: i64,
) -> Option<Vec<Reading>> {
    let rollup = window_view(slo, String::new(), slices.get("")?, from, end)?;
    let groups = slices
        .iter()
        .filter(|(key, _)| !key.is_empty())
        .filter_map(|(key, group)| window_view(slo, key.clone(), group, from, end))
        .collect::<Vec<_>>();
    Some(slo_scope_readings(check, scopes, slo, &rollup, &groups))
}

fn window_view(
    slo: &Slo,
    key: String,
    slices: &BTreeMap<i64, (f64, f64)>,
    from: i64,
    end: i64,
) -> Option<SloStatusView> {
    slices.range(..end).next()?;
    let (good, total, covered) = slices
        .range(from..end)
        .fold((0.0, 0.0, 0i64), |(good, total, count), (_, row)| {
            (good + row.0, total + row.1, count + 1)
        });
    Some(slo_window_view(
        slo,
        key,
        (Some(good), Some(total), Some(covered)),
        get_config().slo.min_coverage,
        Some(end),
    ))
}

#[cfg(test)]
mod tests {
    use config::meta::alerts::{incident_fields::OnsetDirection, recovery::Verdict};
    use serde_json::json;

    use super::*;
    use crate::alerts::incidents::mitigations::signals::{reading_from_series, sql_baseline_rows};

    #[test]
    fn autoresolve_baseline_keeps_only_latest_eligible_positive_scope_values() {
        let scopes =
            [Some("zero"), Some("negative"), Some("late"), None].map(|region| SampleScope {
                region: region.map(str::to_owned),
                baseline_volume: None,
                alert_threshold: 10.0,
                recover_threshold: 5.0,
                measure: Measure::value("value".into(), None, "value"),
            });
        let reading = |value| Reading {
            verdict: Verdict::Pass,
            value: Some(value),
            volume_pct: None,
            verification_blocked: false,
        };
        let samples = [
            vec![
                reading(0.0),
                reading(-2.0),
                Reading::without_values(Verdict::LowTraffic),
                reading(8.0),
            ],
            vec![reading(5.0), reading(6.0), reading(7.0), reading(9.0)],
        ];
        assert_eq!(
            baseline_values(&scopes, samples),
            PreFixValues::from([(String::new(), 8.0), ("late".into(), 7.0)]),
        );
    }

    #[test]
    fn autoresolve_baseline_grid_excludes_trigger_and_older_samples() {
        let window = baseline_window(120 * SECOND, 30);
        assert_eq!(
            window.grid(30).collect::<Vec<_>>(),
            [90 * SECOND, 60 * SECOND]
        );
    }

    #[test]
    fn gaps_b5_recovery_pre_fix_uses_checking_trace_reducer() {
        let window = CaptureWindow::incident_history(MINUTE, 18 * MINUTE);
        let settings = RecoverySettings {
            grid_secs: 15,
            held_interval_secs: 300,
            ..recovery_settings()
        };
        let points: Vec<_> = window.grid(settings.grid_secs).take(MAX_POINTS).collect();
        assert_eq!(points.len(), 20);
        assert_eq!(points[0], window.cutoff - 15 * SECOND);
        assert_eq!(points[19], window.cutoff - 5 * MINUTE);
        assert!(window.grid(settings.grid_secs).all(|ts| ts >= 8 * MINUTE));
        let scope = SampleScope {
            region: Some("eu".into()),
            baseline_volume: Some(10.0),
            alert_threshold: 20.0,
            recover_threshold: 10.0,
            measure: Measure::ratio("regional errors".into(), "regional spans".into()),
        };
        let check = Check {
            comparator: "gt".into(),
            volume_floor_pct: 50,
            ..Default::default()
        };
        let ts = points[0];
        let trailing = (ts - settings.window_secs * SECOND, ts);
        let target = empty_target(StreamType::Traces);
        let reading = |errors: f64, total: f64| {
            let input = vec![
                json!({"zo_onset_at": ts - MINUTE, "zo_onset_value": 9, "zo_is_volume": false}),
                json!({"zo_onset_at": ts - MINUTE, "zo_onset_value": 10, "zo_is_volume": true}),
                json!({"zo_onset_at": ts - SECOND, "zo_onset_value": errors, "zo_is_volume": false}),
                json!({"zo_onset_at": ts - SECOND, "zo_onset_value": total, "zo_is_volume": true}),
            ];
            let series = sql_baseline_rows(input, &scope.measure, OnsetDirection::Up);
            PreFixSample::of_reading(
                ts,
                reading_from_series(&check, &scope, trailing, &target, &series),
            )
            .value
        };
        assert_eq!(reading(3.0, 10.0), Some(30.0));
        assert_eq!(reading(0.0, 10.0), Some(0.0));
        assert_eq!(reading(0.0, 1.0), None);
    }

    #[test]
    fn gaps_b5_recovery_pre_fix_uses_trailing_slo_sli_and_coverage() {
        let slo: Slo = serde_json::from_value(json!({
            "id": "slo", "org": "org", "name": "Availability", "description": "",
            "target": 99.9, "window_secs": 120, "slice_interval_secs": 60,
            "sli_type": "alert", "config": {"alert_id": "source"}
        }))
        .unwrap();
        let scope = SampleScope {
            region: Some("eu".into()),
            baseline_volume: None,
            alert_threshold: 99.0,
            recover_threshold: 99.5,
            measure: Measure::ratio("good".into(), "total".into()),
        };
        let check = Check {
            comparator: "lt".into(),
            ..Default::default()
        };
        let region = crate::slo::query::group_key(&["region".into()], &[Some("eu".into())]);
        let mut slices = SloSlices::new();
        for (group, counts) in [
            ("", [(60, 100), (120, 91), (180, 90)]),
            (region.as_str(), [(60, 90), (120, 0), (180, 0)]),
        ] {
            for (start, good) in counts {
                add_slice(
                    &mut slices,
                    &json!({
                        "group_key": group, "slice_start": start, "good": good, "total": 100,
                    }),
                )
                .unwrap();
            }
        }
        let window = CaptureWindow::incident_history(180 * SECOND, 360 * SECOND + 1);
        let ends = slo_ends(&slo, window, 30);
        assert_eq!(ends, [180, 240, 300, 360]);
        let points = slo_scope_points(
            &check,
            &[scope],
            &slo,
            &slices,
            &ends,
            300,
            Some((60, None)),
        );
        let samples = aggregate_slo_samples(&check, points);
        let wire = serde_json::to_value(samples).unwrap();
        assert_eq!(
            wire,
            json!([
                {"ts": 180 * SECOND, "value": 45.0},
                {"ts": 240 * SECOND, "value": 0.0},
                {"ts": 300 * SECOND, "value": null},
                {"ts": 360 * SECOND, "value": null},
            ])
        );
    }
}

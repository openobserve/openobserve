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

//! F1 and F2: the gNMI port-state reads behind the network devices of the map. A read that fails,
//! times out, warns or passes a bound leaves its devices unknown.

use std::{future::Future, time::Duration};

use config::meta::promql::value::{InstantValue, RangeValue};
use o2_enterprise::enterprise::alerts::incident_map::{
    fabric::{DeviceKeys, WiringRow},
    fabric_health::{Dark, DownRuns, SERIES_MAX, STEP_MICROS},
    fabric_layer::FabricFacts,
    fabric_reads::{
        Asks, FirstPart, ROWS_MAX, Reads, Seeds, assemble, parse_identity, parse_wiring, pieces,
        q_dark, q_down, q_identity, q_wiring_around, q_wiring_naming,
    },
    reads::{Budget, FabricLookup, ReadScope, Reader},
};
use promql_service::search::CallerKind;

use super::reads::{complete, series_bytes, take};
use crate::traces::service_graph::v4::read::{instant_fetched, range_fetched_as};

/// What F1's first part read, and how many rows it kept.
pub(super) struct FirstRead {
    part: FirstPart,
    rows: usize,
}

/// The facts of F1 and F2, and the notes for what they could not read.
pub(super) type FabricRead = (FabricFacts, Vec<&'static str>);

/// Stage 2's F1: identity rows of the devices the seeds name, and the wiring rows around them.
pub(super) async fn read_fabric_first<I, Fut>(instant: &I, lookup: &FabricLookup) -> FirstRead
where
    I: Fn(String, i64) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, String>>,
{
    let seeds = &lookup.seeds.values;
    let (start, end) = lookup.window;
    let secs = (end - start) / 1_000_000;
    let identity = async {
        let query = q_identity(seeds, secs)?;
        instant(query, end).await
    };
    let wiring = async {
        let query = q_wiring_around(seeds, secs)?;
        instant(query, end).await
    };
    let (identity, wiring) = tokio::join!(identity, wiring);
    let complete = [&identity, &wiring]
        .iter()
        .all(|r| r.as_ref().is_ok_and(|rows| rows.len() <= ROWS_MAX));
    let identity = dropped("first identity", identity).unwrap_or_default();
    let wiring = dropped("first wiring", wiring).unwrap_or_default();
    FirstRead {
        rows: identity.len() + wiring.len(),
        part: FirstPart {
            identity: parse_identity(&identity),
            wiring: parse_wiring(&wiring),
            complete: complete && identity.len() + wiring.len() <= ROWS_MAX,
        },
    }
}

/// Stage 3's F1 second part and F2, then the facts of everything read.
pub(super) async fn read_fabric_rest<I, R, IFut, RFut>(
    (instant, range): (&I, &R),
    lookup: &FabricLookup,
    (first, reader): (FirstRead, Reader),
) -> FabricRead
where
    I: Fn(String, i64) -> IFut,
    IFut: Future<Output = Result<Vec<InstantValue>, String>>,
    R: Fn(String, (i64, i64, i64)) -> RFut,
    RFut: Future<Output = Result<Vec<RangeValue>, String>>,
{
    let FirstRead { part, rows } = first;
    if part.complete && part.identity.is_empty() && part.wiring.is_empty() {
        return nothing_found(&lookup.seeds, part);
    }
    let asks = Asks::of(&part, &lookup.seeds);
    // The linker leaves every target unresolved after an incomplete or cut read, so it reads no
    // more.
    if reader == Reader::Linker && (!part.complete || asks.cut) {
        let reads = Reads {
            first: part,
            asks,
            second: None,
            faults: None,
        };
        return assemble(&lookup.seeds, reads);
    }
    let names = asks.f2_names(&lookup.seeds);
    // An incomplete first part makes `assemble` drop every fault, so they are not read.
    let faults = async {
        match part.complete {
            true => read_faults((instant, range), lookup.window, &names).await,
            false => None,
        }
    };
    let second = async {
        match rows > ROWS_MAX {
            true => None,
            false => read_second(instant, lookup, (&asks, rows)).await,
        }
    };
    let (second, faults) = tokio::join!(second, faults);
    let reads = Reads {
        first: part,
        asks,
        second,
        faults,
    };
    assemble(&lookup.seeds, reads)
}

/// The first part found no device: nothing more is read, and the facts are whole and empty.
fn nothing_found(seeds: &Seeds, first: FirstPart) -> FabricRead {
    let reads = Reads {
        first,
        asks: Asks::default(),
        second: Some((Vec::new(), Vec::new())),
        faults: Some((DownRuns::default(), Dark::default())),
    };
    assemble(seeds, reads)
}

/// One instant read of the scope's reader; a warning or a spent budget fails it.
pub(super) async fn run_instant(
    (scope, budget): (&ReadScope<'_>, &Budget),
    query: String,
    at: i64,
) -> Result<Vec<InstantValue>, String> {
    let secs = scope.reader.search_timeout_secs();
    let read = instant_fetched(scope.org, &query, (at, caller_of(scope.reader)), secs);
    let fetched = bounded(secs, read).await?;
    complete("fabric read", &fetched.warnings)?;
    let bytes = fetched.value.iter().map(|r| series_bytes(&r.labels)).sum();
    take("fabric read", budget, bytes)?;
    Ok(fetched.value)
}

/// One range read of the scope's reader.
pub(super) async fn run_range(
    (scope, budget): (&ReadScope<'_>, &Budget),
    query: String,
    range: (i64, i64, i64),
) -> Result<Vec<RangeValue>, String> {
    let secs = scope.reader.search_timeout_secs();
    let read = range_fetched_as(scope.org, &query, range, (caller_of(scope.reader), secs));
    let fetched = bounded(secs, read).await?;
    complete("fabric read", &fetched.warnings)?;
    let sample = std::mem::size_of::<i64>() * 2;
    let bytes = fetched
        .value
        .iter()
        .map(|r| series_bytes(&r.labels) + r.samples.len() * sample)
        .sum();
    take("fabric read", budget, bytes)?;
    Ok(fetched.value)
}

/// The linker's fabric reads have a budget of their own; a request's share the request's.
pub(super) fn fabric_budget<'a>(scope: &ReadScope<'a>, own: &'a Budget) -> &'a Budget {
    match scope.reader {
        Reader::Linker => own,
        Reader::Request => scope.budget,
    }
}

/// The identity rows of the neighbours, and the wiring rows that name the devices cabled to a seed.
async fn read_second<I, Fut>(
    instant: &I,
    lookup: &FabricLookup,
    (asks, rows_before): (&Asks, usize),
) -> Option<(Vec<DeviceKeys>, Vec<WiringRow>)>
where
    I: Fn(String, i64) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, String>>,
{
    let (start, end) = lookup.window;
    let secs = (end - start) / 1_000_000;
    let identity = async {
        if asks.neighbours.is_empty() {
            return Ok(Vec::new());
        }
        instant(q_identity(&asks.neighbours, secs)?, end).await
    };
    let wiring = async {
        let names = asks.second_wiring_names();
        if names.is_empty() {
            return Ok(Vec::new());
        }
        instant(q_wiring_naming(&names, secs)?, end).await
    };
    let (identity, wiring) = tokio::join!(identity, wiring);
    let (identity, wiring) = (
        dropped("second identity", identity).ok()?,
        dropped("second wiring", wiring).ok()?,
    );
    if rows_before + identity.len() + wiring.len() > ROWS_MAX {
        return None;
    }
    Some((parse_identity(&identity), parse_wiring(&wiring)))
}

/// F2: the down steps hour by hour, reduced to runs as they come, and the dark series; `None`
/// when a read failed or passed a bound.
async fn read_faults<I, R, IFut, RFut>(
    (instant, range): (&I, &R),
    (start, end): (i64, i64),
    names: &[String],
) -> Option<(DownRuns, Dark)>
where
    I: Fn(String, i64) -> IFut,
    IFut: Future<Output = Result<Vec<InstantValue>, String>>,
    R: Fn(String, (i64, i64, i64)) -> RFut,
    RFut: Future<Output = Result<Vec<RangeValue>, String>>,
{
    if names.is_empty() {
        return Some((DownRuns::default(), Dark::default()));
    }
    let dark = async {
        let query = dropped("dark", q_dark(names, SERIES_MAX, (end - start) / 1_000_000))?;
        let rows = dropped("dark", instant(query, end).await)?;
        (rows.len() <= SERIES_MAX)
            .then(|| Dark::from_rows(&rows))
            .ok_or(())
    };
    let down = async {
        let query = dropped("down", q_down(names, SERIES_MAX))?;
        let mut runs = DownRuns::default();
        for (from, to) in pieces((start, end)) {
            let rows = dropped(
                "down piece",
                range(query.clone(), (from, to, STEP_MICROS)).await,
            )?;
            runs.add_piece(&rows);
            if rows.len() > SERIES_MAX || runs.is_cut() {
                return Err(());
            }
        }
        Ok(runs)
    };
    let (dark, runs) = tokio::try_join!(dark, down).ok()?;
    Some((runs, dark))
}

/// A read's error, logged once with the read's name; the read is incomplete without it.
fn dropped<T>(read: &str, result: Result<T, String>) -> Result<T, ()> {
    result.map_err(|e| log::warn!("[INCIDENT_MAP] fabric {read} read dropped: {e}"))
}

fn caller_of(reader: Reader) -> CallerKind {
    match reader {
        Reader::Request => CallerKind::Interactive,
        Reader::Linker => CallerKind::Background,
    }
}

async fn bounded<T>(
    secs: i64,
    read: impl Future<Output = Result<T, anyhow::Error>>,
) -> Result<T, String> {
    match tokio::time::timeout(Duration::from_secs(secs as u64), read).await {
        Ok(read) => read.map_err(|e| format!("fabric read: {e}")),
        Err(_) => Err("fabric read: timed out".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use config::meta::{
        alerts::incident_links::InfraState,
        promql::value::{Label, Labels, Sample},
    };
    use o2_enterprise::enterprise::alerts::incident_map::{
        fabric::{DeviceKeys, WiringRow},
        fabric_health::faults,
        fabric_reads::NAMES_MAX,
        reads::Budget,
    };

    use super::*;

    const HOUR: i64 = 3_600 * 1_000_000;
    const END: i64 = 1_000 * HOUR;

    fn labels(pairs: &[(&str, &str)]) -> Labels {
        pairs
            .iter()
            .map(|(k, v)| Arc::new(Label::new(*k, *v)))
            .collect()
    }

    fn instant(pairs: &[(&str, &str)], value: f64) -> InstantValue {
        InstantValue {
            labels: labels(pairs),
            sample: Sample::new(END, value),
        }
    }

    fn lookup(seeds: &[&str], window: (i64, i64)) -> FabricLookup {
        FabricLookup {
            seeds: Seeds {
                values: seeds.iter().map(|s| s.to_string()).collect(),
                cut: false,
                ..Default::default()
            },
            window,
        }
    }

    type Asked = Arc<Mutex<Vec<String>>>;

    /// An instant runner that answers identity, wiring and dark queries from fixed rows.
    fn instants(
        asked: &Asked,
        rows: Vec<(&'static str, Vec<InstantValue>)>,
    ) -> impl Fn(String, i64) -> std::future::Ready<Result<Vec<InstantValue>, String>> {
        let asked = asked.clone();
        let rows = Arc::new(rows);
        move |query: String, at: i64| {
            asked.lock().unwrap().push(format!("{at}:{query}"));
            let pick = |key: &str| {
                rows.iter()
                    .find(|(k, _)| *k == key)
                    .map(|(_, r)| r.clone())
                    .unwrap_or_default()
            };
            let found = match query.contains("min_over_time") {
                true => pick("min_over_time"),
                false => match query.contains("neighbor_")
                    && query.contains("count by (chassis_id, hostname, source, name")
                {
                    true => pick("wiring"),
                    false => pick("identity"),
                },
            };
            std::future::ready(Ok(found))
        }
    }

    fn device_rows() -> Vec<(&'static str, Vec<InstantValue>)> {
        let leaf = [
            ("chassis_id", "aa:1"),
            ("hostname", "leaf-1"),
            ("source", "10.0.0.1"),
        ];
        let spine = [
            ("chassis_id", "bb:1"),
            ("hostname", "spine-1"),
            ("source", "10.0.1.1"),
        ];
        let port = |device: &[(&str, &str); 3], name: &str, far: &str| {
            let mut pairs = device.to_vec();
            pairs.extend([("name", name), ("neighbor_system_name", far)]);
            instant(&pairs, 1.0)
        };
        vec![
            ("wiring", vec![port(&leaf, "e1", "spine-1")]),
            ("identity", vec![instant(&leaf, 1.0), instant(&spine, 1.0)]),
        ]
    }

    type Ranged = std::future::Ready<Result<Vec<RangeValue>, String>>;

    fn no_range() -> impl Fn(String, (i64, i64, i64)) -> Ranged {
        |_: String, _: (i64, i64, i64)| std::future::ready(Ok(Vec::new()))
    }

    fn range_of(pairs: &[(&str, &str)], samples: &[(i64, f64)]) -> RangeValue {
        RangeValue {
            labels: labels(pairs),
            samples: samples.iter().map(|(at, v)| Sample::new(*at, *v)).collect(),
            exemplars: None,
            time_window: None,
        }
    }

    #[tokio::test]
    async fn a_whole_read_gives_devices_cables_and_no_note() {
        let asked = Asked::default();
        let instant = instants(&asked, device_rows());
        let look = lookup(&["leaf-1"], (END - HOUR, END));
        let first = read_fabric_first(&instant, &look).await;
        assert!(first.part.complete);
        let (facts, notes) =
            read_fabric_rest((&instant, &no_range()), &look, (first, Reader::Request)).await;
        assert!(notes.is_empty(), "{notes:?}");
        assert!(facts.complete);
        assert_eq!(facts.wiring.devices().len(), 2);
        assert_eq!(facts.wiring.cables().count(), 1);
        assert_eq!(facts.health.devices["aa:1"].state, InfraState::Ok);
        let queries = asked.lock().unwrap().clone();
        assert!(queries[0].starts_with(&format!("{END}:limitk(10001, count by (chassis_id")));
        let dark = queries
            .iter()
            .find(|q| q.contains("min_over_time"))
            .unwrap();
        assert!(dark.starts_with(&format!("{END}:")) && dark.contains("offset 3600s"));
    }

    #[tokio::test]
    async fn six_hours_are_read_in_six_pieces_and_a_fault_across_a_piece_boundary_is_one() {
        let window = (END - 6 * HOUR, END);
        let pieces_seen = Arc::new(Mutex::new(Vec::new()));
        let seen = pieces_seen.clone();
        let boundary = END - 3 * HOUR;
        let series = [
            ("hostname", "leaf-1"),
            ("source", "10.0.0.1"),
            ("name", "e1"),
            ("neighbor_system_name", "spine-1"),
        ];
        let range = move |_: String, (from, to, step): (i64, i64, i64)| {
            seen.lock().unwrap().push((from, to, step));
            let steps = [boundary - STEP_MICROS, boundary, boundary + STEP_MICROS];
            let at: Vec<(i64, f64)> = steps
                .iter()
                .filter(|s| (from..=to).contains(s))
                .map(|s| (*s, (*s / 1_000_000) as f64))
                .collect();
            std::future::ready(Ok(vec![range_of(&series, &at)]))
        };
        let asked = Asked::default();
        let instant = instants(&asked, vec![]);
        let names = vec!["leaf-1".to_string()];
        let (runs, dark) = read_faults((&instant, &range), window, &names)
            .await
            .expect("a whole read");
        assert_eq!(pieces_seen.lock().unwrap().len(), 6);
        assert!(
            pieces_seen
                .lock()
                .unwrap()
                .iter()
                .all(|(_, _, s)| *s == 60_000_000)
        );
        let found = faults(runs, &dark);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].runs.len(), 1);
        assert_eq!(found[0].runs[0].first, boundary - STEP_MICROS);
        assert_eq!(found[0].runs[0].last, boundary + STEP_MICROS);
        let queries = asked.lock().unwrap().clone();
        assert!(
            queries
                .iter()
                .any(|q| q.starts_with(&format!("{}:", window.1)) && q.contains("min_over_time"))
        );
    }

    #[tokio::test]
    async fn distinct_series_past_five_thousand_across_pieces_make_f2_incomplete_with_its_note() {
        let call = Arc::new(Mutex::new(0usize));
        let counter = call.clone();
        let range = move |_: String, _: (i64, i64, i64)| {
            let mut n = counter.lock().unwrap();
            let from = *n * 3_000;
            *n += 1;
            let rows = (from..from + 3_000)
                .map(|k| {
                    range_of(
                        &[("hostname", &format!("sw-{k}")), ("name", "e1")],
                        &[(END, 1.0)],
                    )
                })
                .collect();
            std::future::ready(Ok(rows))
        };
        let asked = Asked::default();
        let instant = instants(&asked, device_rows());
        let look = lookup(&["leaf-1"], (END - 2 * HOUR, END));
        let first = read_fabric_first(&instant, &look).await;
        let (facts, notes) =
            read_fabric_rest((&instant, &range), &look, (first, Reader::Request)).await;
        assert_eq!(notes, ["infra:fabric_partial"]);
        assert!(!facts.complete);
        assert!(
            facts
                .health
                .devices
                .values()
                .all(|d| d.state == InfraState::Unknown)
        );
    }

    #[tokio::test]
    async fn an_incomplete_first_part_skips_the_fault_reads_and_stays_partial() {
        let failing =
            |_: String, _: i64| std::future::ready(Err::<Vec<InstantValue>, _>("boom".to_string()));
        let asked_ranges = Arc::new(Mutex::new(0usize));
        let counter = asked_ranges.clone();
        let range = move |_: String, _: (i64, i64, i64)| {
            *counter.lock().unwrap() += 1;
            std::future::ready(Ok(Vec::new()))
        };
        let look = lookup(&["leaf-1"], (END - 6 * HOUR, END));
        let first = read_fabric_first(&failing, &look).await;
        let (facts, notes) =
            read_fabric_rest((&failing, &range), &look, (first, Reader::Request)).await;
        assert_eq!(*asked_ranges.lock().unwrap(), 0);
        assert_eq!(notes, ["infra:fabric_partial"]);
        assert!(!facts.complete);
    }

    #[tokio::test]
    async fn a_first_part_past_the_row_cap_skips_the_second_part_and_the_faults() {
        let many: Vec<InstantValue> = (0..=ROWS_MAX)
            .map(|n| instant(&[("hostname", &format!("sw-{n}"))], 1.0))
            .collect();
        let asked = Asked::default();
        let big = instants(&asked, vec![("identity", many)]);
        let ranged = Arc::new(Mutex::new(0usize));
        let counter = ranged.clone();
        let range = move |_: String, _: (i64, i64, i64)| {
            *counter.lock().unwrap() += 1;
            std::future::ready(Ok(Vec::new()))
        };
        let look = lookup(&["leaf-1"], (END - HOUR, END));
        let first = read_fabric_first(&big, &look).await;
        let before = asked.lock().unwrap().len();
        let (facts, notes) =
            read_fabric_rest((&big, &range), &look, (first, Reader::Request)).await;
        assert_eq!(asked.lock().unwrap().len(), before);
        assert_eq!(*ranged.lock().unwrap(), 0);
        assert_eq!(notes, ["infra:fabric_partial"]);
        assert!(!facts.complete);
    }

    /// A leaf whose ports name more attached servers than the name cap allows.
    fn too_many_neighbours() -> Vec<(&'static str, Vec<InstantValue>)> {
        let leaf = [
            ("chassis_id", "aa:1"),
            ("hostname", "leaf-1"),
            ("source", "10.0.0.1"),
        ];
        let ports = (0..NAMES_MAX + 50)
            .map(|n| {
                let (port, far) = (format!("p{n}"), format!("server-{n}"));
                let mut pairs = leaf.to_vec();
                pairs.extend([
                    ("name", port.as_str()),
                    ("neighbor_system_name", far.as_str()),
                ]);
                instant(&pairs, 1.0)
            })
            .collect();
        vec![("wiring", ports), ("identity", vec![instant(&leaf, 1.0)])]
    }

    #[tokio::test]
    async fn a_linker_read_past_the_name_cap_reads_nothing_more_and_stays_unresolved() {
        for (reader, reads_more) in [(Reader::Linker, false), (Reader::Request, true)] {
            let asked = Asked::default();
            let instant = instants(&asked, too_many_neighbours());
            let ranged = Arc::new(Mutex::new(0usize));
            let counter = ranged.clone();
            let range = move |_: String, _: (i64, i64, i64)| {
                *counter.lock().unwrap() += 1;
                std::future::ready(Ok(Vec::new()))
            };
            let look = lookup(&["leaf-1"], (END - 6 * HOUR, END));
            let first = read_fabric_first(&instant, &look).await;
            let before = asked.lock().unwrap().len();
            let (facts, notes) = read_fabric_rest((&instant, &range), &look, (first, reader)).await;
            let after = asked.lock().unwrap().len();
            assert_eq!(
                after > before || *ranged.lock().unwrap() > 0,
                reads_more,
                "{reader:?}"
            );
            if reader == Reader::Linker {
                assert!(!facts.complete && notes.contains(&"infra:fabric_cut"));
            }
        }
    }

    #[tokio::test]
    async fn a_first_part_that_found_nothing_reads_nothing_more() {
        let asked = Asked::default();
        let none = instants(&asked, vec![]);
        let ranged = Arc::new(Mutex::new(0usize));
        let counter = ranged.clone();
        let range = move |_: String, _: (i64, i64, i64)| {
            *counter.lock().unwrap() += 1;
            std::future::ready(Ok(Vec::new()))
        };
        let mut look = lookup(&["web-1"], (END - 6 * HOUR, END));
        let first = read_fabric_first(&none, &look).await;
        let before = asked.lock().unwrap().len();
        let (facts, notes) =
            read_fabric_rest((&none, &range), &look, (first, Reader::Request)).await;
        assert_eq!(asked.lock().unwrap().len(), before);
        assert_eq!(*ranged.lock().unwrap(), 0);
        assert!(facts.complete && notes.is_empty());
        look.seeds.cut = true;
        let first = read_fabric_first(&none, &look).await;
        let (_, notes) = read_fabric_rest((&none, &range), &look, (first, Reader::Request)).await;
        assert_eq!(notes, ["infra:fabric_cut"]);
    }

    #[tokio::test]
    async fn a_failed_dark_read_stops_the_down_pieces() {
        let ranged = Arc::new(Mutex::new(0usize));
        let counter = ranged.clone();
        let range = move |_: String, _: (i64, i64, i64)| {
            *counter.lock().unwrap() += 1;
            std::future::ready(Ok(Vec::new()))
        };
        let failing =
            |_: String, _: i64| std::future::ready(Err::<Vec<InstantValue>, _>("boom".to_string()));
        let names = vec!["leaf-1".to_string()];
        let read = read_faults((&failing, &range), (END - 6 * HOUR, END), &names).await;
        assert!(read.is_none());
        assert!(*ranged.lock().unwrap() < 6);
    }

    #[tokio::test]
    async fn a_failed_read_or_one_past_the_row_cap_is_incomplete_not_empty() {
        let failing =
            |_: String, _: i64| std::future::ready(Err::<Vec<InstantValue>, _>("boom".to_string()));
        let look = lookup(&["leaf-1"], (END - HOUR, END));
        let first = read_fabric_first(&failing, &look).await;
        assert!(!first.part.complete);
        let (_, notes) =
            read_fabric_rest((&failing, &no_range()), &look, (first, Reader::Request)).await;
        assert_eq!(notes, ["infra:fabric_partial"]);
        let many: Vec<InstantValue> = (0..=ROWS_MAX)
            .map(|n| instant(&[("hostname", &format!("sw-{n}"))], 1.0))
            .collect();
        let asked = Asked::default();
        let big = instants(&asked, vec![("identity", many)]);
        assert!(!read_fabric_first(&big, &look).await.part.complete);
    }

    #[tokio::test]
    async fn the_runner_charges_the_budget_and_fails_a_read_past_it() {
        let budget = Budget::default();
        assert!(take("fabric read", &budget, 1024).is_ok());
        assert!(take("fabric read", &budget, usize::MAX).is_err());
        assert!(budget.is_spent());
        assert!(complete("fabric read", &[]).is_ok());
        assert!(complete("fabric read", &["a querier did not answer".to_string()]).is_err());
        assert_eq!(caller_of(Reader::Request), CallerKind::Interactive);
        assert_eq!(caller_of(Reader::Linker), CallerKind::Background);
    }

    #[test]
    fn the_linkers_fabric_reads_have_a_sixteen_megabyte_budget_of_their_own() {
        const MB: usize = 1024 * 1024;
        let streams: Vec<String> = Vec::new();
        let (limiter, rows) = (tokio::sync::Semaphore::new(1), Default::default());
        for (reader, together) in [(Reader::Linker, true), (Reader::Request, false)] {
            let (shared, own) = (Budget::default(), Budget::default());
            let scope = ReadScope {
                org: "acme",
                trace_streams: &streams,
                windows: o2_enterprise::enterprise::alerts::incident_map::reads::Windows::of((
                    0, HOUR,
                )),
                allowed: o2_enterprise::enterprise::alerts::incident_map::reads::Allowed {
                    traces: false,
                    host_metrics: false,
                    kubernetes: false,
                    flows: false,
                    fabric: true,
                },
                budget: &shared,
                limiter: &limiter,
                rows: &rows,
                subject: None,
                reader,
            };
            assert!(scope.budget.take(10 * MB));
            assert_eq!(
                take("fabric read", fabric_budget(&scope, &own), 10 * MB).is_ok(),
                together
            );
        }
    }

    /// The two F2 expressions run against the PromQL engine over gNMI-shaped series.
    mod engine {
        use std::time::{Duration, UNIX_EPOCH};

        use config::meta::{
            promql::{
                HASH_LABEL, NAME_LABEL, VALUE_LABEL,
                value::{LabelsExt, QueryContext, Value},
            },
            search::ScanStats,
        };
        use datafusion::{
            arrow::{
                array::{Float64Array, Int64Array, RecordBatch, StringArray, UInt64Array},
                datatypes::{DataType, Field, Schema},
            },
            datasource::MemTable,
            prelude::SessionContext,
        };
        use promql::{ScanContext, TableProvider, exec::PromqlContext};
        use promql_parser::parser::EvalStmt;

        use super::*;

        const T0: i64 = 1_700_000_000_000_000;
        const MINUTE: i64 = 60_000_000;
        const LABELS: [&str; 7] = [
            "chassis_id",
            "hostname",
            "source",
            "name",
            "neighbor_system_name",
            "neighbor_chassis_id",
            "neighbor_port_id",
        ];

        /// One sample of a series: `(sample time, value)`.
        type Sampled = (i64, f64);

        struct Series {
            metric: &'static str,
            labels: [&'static str; 7],
            samples: Vec<Sampled>,
        }

        fn series(
            metric: &'static str,
            port: &'static str,
            far: &'static str,
            samples: Vec<Sampled>,
        ) -> Series {
            Series {
                metric,
                labels: ["", "Leaf-1", "10.0.0.1", port, far, "", ""],
                samples,
            }
        }

        fn schema() -> Arc<Schema> {
            let mut fields = vec![
                Field::new(config::TIMESTAMP_COL_NAME, DataType::Int64, false),
                Field::new(HASH_LABEL, DataType::UInt64, false),
                Field::new(VALUE_LABEL, DataType::Float64, false),
            ];
            fields.extend(LABELS.map(|l| Field::new(l, DataType::Utf8, true)));
            fields.push(Field::new(NAME_LABEL, DataType::Utf8, true));
            Arc::new(Schema::new(fields))
        }

        struct Gnmi(SessionContext);

        /// The engine caches labels by series hash, so these stay clear of other tests' hashes.
        static NEXT_HASH: std::sync::atomic::AtomicU64 =
            std::sync::atomic::AtomicU64::new(0xFAB0_0000_0000_0000);

        impl Gnmi {
            fn of(all: &[Series]) -> Self {
                let ctx = SessionContext::new();
                let hashes: Vec<u64> = all
                    .iter()
                    .map(|_| NEXT_HASH.fetch_add(1, std::sync::atomic::Ordering::SeqCst))
                    .collect();
                for metric in [OPER, ADMIN] {
                    let mine: Vec<(u64, &Series)> = all
                        .iter()
                        .enumerate()
                        .filter(|(_, s)| s.metric == metric)
                        .map(|(n, s)| (hashes[n], s))
                        .collect();
                    let rows: Vec<(u64, &Series, Sampled)> = mine
                        .iter()
                        .flat_map(|(hash, s)| s.samples.iter().map(move |at| (*hash, *s, *at)))
                        .collect();
                    let mut columns: Vec<Arc<dyn datafusion::arrow::array::Array>> = vec![
                        Arc::new(Int64Array::from_iter_values(rows.iter().map(|r| r.2.0))),
                        Arc::new(UInt64Array::from_iter_values(rows.iter().map(|r| r.0))),
                        Arc::new(Float64Array::from_iter_values(rows.iter().map(|r| r.2.1))),
                    ];
                    for label in 0..LABELS.len() {
                        columns.push(Arc::new(StringArray::from_iter(
                            rows.iter()
                                .map(|r| Some(r.1.labels[label]).filter(|v| !v.is_empty())),
                        )));
                    }
                    columns.push(Arc::new(StringArray::from_iter_values(
                        rows.iter().map(|_| metric),
                    )));
                    let batch = RecordBatch::try_new(schema(), columns).unwrap();
                    let table = MemTable::try_new(schema(), vec![vec![batch]]).unwrap();
                    ctx.register_table(metric, Arc::new(table)).unwrap();
                }
                Self(ctx)
            }
        }

        const OPER: &str =
            o2_enterprise::enterprise::alerts::incident_map::fabric_reads::OPER_STREAM;
        const ADMIN: &str =
            o2_enterprise::enterprise::alerts::incident_map::fabric_reads::ADMIN_STREAM;

        #[async_trait::async_trait]
        impl TableProvider for Gnmi {
            async fn create_context(
                &self,
                _org_id: &str,
                _stream_name: &str,
                _time_range: (i64, i64),
                _matchers: promql_parser::label::Matchers,
                _label_selector: hashbrown::HashSet<String>,
                _filters: &mut [(String, Vec<String>)],
                _streaming: bool,
            ) -> datafusion::error::Result<Vec<ScanContext>> {
                Ok(vec![ScanContext::table(
                    self.0.clone(),
                    schema(),
                    ScanStats::default(),
                    true,
                )])
            }
        }

        fn query_ctx() -> Arc<QueryContext> {
            Arc::new(QueryContext {
                trace_id: "fabric".to_string(),
                org_id: "acme".to_string(),
                query_exemplars: false,
                query_data: false,
                use_cache: false,
                timeout: 30,
                search_event_type: None,
                search_event_context: None,
                regions: vec![],
                clusters: vec![],
                is_super_cluster: false,
            })
        }

        async fn run(data: &[Series], query: &str, (start, end, step): (i64, i64, i64)) -> Value {
            let at = |us: i64| UNIX_EPOCH + Duration::from_micros(us as u64);
            let stmt = EvalStmt {
                expr: promql_parser::parser::parse(query)
                    .unwrap_or_else(|e| panic!("{e}: {query}")),
                start: at(start),
                end: at(end),
                interval: Duration::from_micros(step as u64),
                lookback_delta: Duration::from_secs(300),
            };
            let mut ctx = PromqlContext::new(query_ctx(), Gnmi::of(data), vec![]);
            let (value, ..) = ctx
                .exec("fabric", stmt)
                .await
                .unwrap_or_else(|e| panic!("{e}: {query}"));
            value
        }

        /// A sample every minute for `minutes`, the first at `from`.
        fn every_minute(from: i64, minutes: i64, value: f64) -> Vec<Sampled> {
            (0..minutes).map(|m| (from + m * MINUTE, value)).collect()
        }

        fn matrix(value: Value) -> Vec<RangeValue> {
            match value {
                Value::Matrix(rows) => rows,
                other => panic!("expected a matrix, got {other:?}"),
            }
        }

        fn ports_of(rows: &[RangeValue]) -> Vec<String> {
            let mut ports: Vec<String> = rows.iter().map(|r| r.labels.get_value("name")).collect();
            ports.sort();
            ports
        }

        #[tokio::test]
        async fn down_steps_pair_oper_and_admin_of_the_same_series_and_carry_the_sample_times() {
            let up_and_down = |port: &'static str, far: &'static str, oper: f64, admin: f64| {
                [
                    series(OPER, port, far, every_minute(T0, 6, oper)),
                    series(ADMIN, port, far, every_minute(T0, 6, admin)),
                ]
            };
            let mut data: Vec<Series> = Vec::new();
            data.extend(up_and_down("down", "spine-1", 2.0, 1.0));
            data.extend(up_and_down("lower", "spine-1", 7.0, 1.0));
            data.extend(up_and_down("admin-down", "spine-1", 2.0, 2.0));
            data.extend(up_and_down("admin-testing", "spine-1", 2.0, 3.0));
            data.extend(up_and_down("oper-testing", "spine-1", 3.0, 1.0));
            data.extend(up_and_down("dormant", "spine-1", 5.0, 1.0));
            data.extend(up_and_down("up", "spine-1", 1.0, 1.0));
            // an older label set keeps its admin series; the newer oper series has none of its own
            data.push(series(
                ADMIN,
                "recabled",
                "spine-1",
                every_minute(T0, 6, 1.0),
            ));
            data.push(series(
                OPER,
                "recabled",
                "spine-2",
                every_minute(T0, 6, 2.0),
            ));
            let names = vec!["LEAF-1".to_string()];
            let query = q_down(&names, 5_000).unwrap();
            let rows = matrix(run(&data, &query, (T0, T0 + 5 * MINUTE, MINUTE)).await);
            assert_eq!(ports_of(&rows), ["down", "lower"]);
            let down = rows
                .iter()
                .find(|r| r.labels.get_value("name") == "down")
                .unwrap();
            let times: Vec<f64> = down.samples.iter().map(|s| s.value).collect();
            let expected: Vec<f64> = (0..6)
                .map(|m| ((T0 + m * MINUTE) / 1_000_000) as f64)
                .collect();
            assert_eq!(times, expected);
            assert_eq!(down.samples.len(), 6);
        }

        #[tokio::test]
        async fn a_step_reuses_the_last_sample_so_its_sample_time_repeats() {
            let both = |from_minutes: i64| {
                vec![
                    series(
                        OPER,
                        "e1",
                        "spine-1",
                        vec![(T0 + from_minutes * MINUTE, 2.0)],
                    ),
                    series(
                        ADMIN,
                        "e1",
                        "spine-1",
                        every_minute(T0 - 2 * MINUTE, 9, 1.0),
                    ),
                ]
            };
            let names = vec!["leaf-1".to_string()];
            let query = q_down(&names, 5_000).unwrap();
            let rows = matrix(run(&both(-1), &query, (T0, T0 + 4 * MINUTE, MINUTE)).await);
            let times: Vec<f64> = rows[0].samples.iter().map(|s| s.value).collect();
            assert_eq!(
                times.len(),
                4,
                "the last sample is reused for under five minutes"
            );
            let seen = ((T0 - MINUTE) / 1_000_000) as f64;
            assert!(times.iter().all(|t| *t == seen), "{times:?}");
        }

        #[tokio::test]
        async fn dark_series_have_samples_before_the_window_none_up_and_still_report() {
            let hour_before = T0 - 60 * MINUTE;
            let before = || every_minute(hour_before + MINUTE, 55, 2.0);
            let inside = |from: i64| every_minute(T0 + from * MINUTE, 3, 2.0);
            let dark = series(OPER, "dark", "spine-1", [before(), inside(1)].concat());
            let left = series(OPER, "left", "spine-1", before());
            let mut flapped = [before(), inside(1)].concat();
            flapped.push((hour_before + 20 * MINUTE + 30_000_000, 1.0));
            flapped.sort_by_key(|s| s.0);
            let blip = series(OPER, "blip", "spine-1", flapped);
            let newer = series(OPER, "new", "spine-1", inside(1));
            let mut replacement = series(OPER, "left", "spine-1", inside(2));
            replacement.labels[6] = "other";
            let names = vec!["leaf-1".to_string()];
            let window = 10 * 60;
            let query = q_dark(&names, 5_000, window).unwrap();
            let end = T0 + 10 * MINUTE;
            let data = [dark, left, blip, newer, replacement];
            let value = run(&data, &query, (end, end, MINUTE)).await;
            let Value::Vector(rows) = value else {
                panic!("expected a vector");
            };
            let ports: Vec<String> = rows.iter().map(|r| r.labels.get_value("name")).collect();
            assert_eq!(ports, ["dark"]);
            let dark = Dark::from_rows(&rows);
            let row = |port: &str| WiringRow {
                device: DeviceKeys::new(None, Some("leaf-1"), Some("10.0.0.1")),
                port: port.to_string(),
                neighbour: DeviceKeys::new(None, Some("spine-1"), None),
                series: 1,
            };
            assert!(dark.covers(&row("dark")));
            assert!(!dark.covers(&row("left")));
        }
    }
}

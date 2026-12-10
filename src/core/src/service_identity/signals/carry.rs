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

//! Verdict arm reads carried from one evaluation to the next, so each reads only its new slice.

use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap, VecDeque},
    future::Future,
    mem::size_of,
    sync::{Arc, LazyLock, Mutex, MutexGuard},
};

use config::meta::promql::{
    NAME_LABEL,
    value::{Label, Labels, LabelsExt, RangeValue, Sample, Value},
};
use futures::StreamExt;

use super::{
    BTREE_SLACK,
    metrics::{self, ArmGrid, SeriesIncrease},
};

tokio::task_local! {
    static PASS: RefCell<HashMap<ArmRead, Remembered>>;
    static REBUILD: ();
}

// A selector is read on few grids (a deploy's arm, its mirror, a baseline, by minute or by hour),
// so each holds this many arms at most and a search of one selector's arms is bounded by it.
const ARMS_PER_SELECTOR: usize = 16;
// Whole numbers below 2^53 add exactly in any order, which lets a total grow at either edge.
const EXACT_BELOW: f64 = 9_007_199_254_740_992.0;
// One bucket of the arms table: a selector's key and arm list, and the table's control byte.
const MAP_SLOT: usize = size_of::<((String, String), Vec<Arm>)>() + 1;

static CARRIED: LazyLock<Mutex<Carried>> = LazyLock::new(Default::default);

/// One arm read: a selector of one org over a grid.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ArmRead {
    pub org: String,
    pub selector: String,
    /// The name [`release`] drops the arm by.
    pub scope: String,
    pub grid: ArmGrid,
    pub local: bool,
    /// Only this node's writer feeds the selected series, so its windows tell when they change.
    pub carried: bool,
}

/// Carried arms by org and selector, with each org's writer run; the arm unused longest goes first.
#[derive(Default)]
struct Carried {
    arms: HashMap<(String, String), Vec<Arm>>,
    /// Every held arm's key by its `used` stamp, so counting and evicting never scan the arms.
    order: BTreeMap<u64, (String, String)>,
    runs: HashMap<String, Run>,
    /// The held arms' bytes, their order entries included.
    bytes: usize,
    /// Room the selectors' arm lists hold past their arms.
    spare: usize,
    clock: u64,
}

impl Carried {
    fn tick(&mut self) -> u64 {
        self.clock += 1;
        self.clock
    }

    /// Bytes held: the arms, the lists' spare room and the table.
    fn used(&self) -> usize {
        self.bytes + self.spare + table_bytes(self.arms.capacity())
    }

    fn retain(&mut self, keep: impl Fn(&str, &Arm) -> bool) {
        let (bytes, spare, order) = (&mut self.bytes, &mut self.spare, &mut self.order);
        self.arms.retain(|(org, _), arms| {
            *spare -= spare_of(arms);
            arms.retain(|arm| {
                let kept = keep(org, arm);
                if !kept {
                    *bytes -= arm.bytes;
                    order.remove(&arm.used);
                }
                kept
            });
            arms.shrink_to_fit();
            *spare += spare_of(arms);
            !arms.is_empty()
        });
        self.compact();
    }

    /// Gives the table's room back once it is mostly empty; only then, since a shrink rehashes.
    fn compact(&mut self) {
        if self.arms.len() * 4 < self.arms.capacity() {
            self.arms.shrink_to_fit();
        }
    }

    /// Drops the arm unused longest; false when none is held.
    fn evict(&mut self) -> bool {
        let Some((used, key)) = self.order.first_key_value() else {
            return false;
        };
        let (used, key) = (*used, key.clone());
        self.drop_arm(&key, used);
        true
    }

    fn drop_arm(&mut self, key: &(String, String), used: u64) {
        self.order.remove(&used);
        let Some(arms) = self.arms.get_mut(key) else {
            return;
        };
        self.spare -= spare_of(arms);
        if let Some(i) = arms.iter().position(|arm| arm.used == used) {
            self.bytes -= arms.swap_remove(i).bytes;
        }
        arms.shrink_to_fit();
        self.spare += spare_of(arms);
        if arms.is_empty() {
            self.arms.remove(key);
            self.compact();
        }
    }

    /// The arm `read` continues: the same grid, else one that shares its start, else its end.
    fn take(&mut self, read: &ArmRead) -> Option<Arm> {
        let grid = read.grid;
        let key = (read.org.clone(), read.selector.clone());
        let arms = self.arms.get_mut(&key)?;
        let fits = |arm: &Arm| {
            let held = arm.grid;
            (held.step, held.hourly) == (grid.step, grid.hourly)
                && (held.start == grid.start || held.end == grid.end)
                && held.start >= grid.start
                && held.end <= grid.end
                && (held.start - grid.start) % grid.step.max(1) == 0
        };
        let rank = |arm: &Arm| (arm.grid.start == grid.start, arm.grid.end - arm.grid.start);
        let (i, _) = arms
            .iter()
            .enumerate()
            .filter(|(_, arm)| fits(arm))
            .max_by_key(|(_, arm)| rank(arm))?;
        self.spare -= spare_of(arms);
        let arm = arms.swap_remove(i);
        arms.shrink_to_fit();
        self.spare += spare_of(arms);
        if arms.is_empty() {
            self.arms.remove(&key);
            self.compact();
        }
        self.bytes -= arm.bytes;
        self.order.remove(&arm.used);
        Some(arm)
    }

    /// Keeps `arm` while the run it was read in still stands, within `quota` bytes.
    fn put(&mut self, read: &ArmRead, epoch: u64, mut arm: Arm, quota: usize) {
        arm.bytes = arm.size(read);
        let stands = self.runs.get(&read.org).is_some_and(|r| r.epoch == epoch);
        if !stands || arm.bytes > quota / 4 {
            // The quota shrinks as deploy history grows, so a refused arm still evicts down to it.
            while self.used() > quota && self.evict() {}
            return;
        }
        let key = (read.org.clone(), read.selector.clone());
        let crowded = self
            .arms
            .get(&key)
            .filter(|arms| arms.len() >= ARMS_PER_SELECTOR)
            .and_then(|arms| arms.iter().map(|arm| arm.used).min());
        if let Some(oldest) = crowded {
            self.drop_arm(&key, oldest);
        }
        while self.used() + arm.bytes > quota && self.evict() {}
        arm.used = self.tick();
        self.bytes += arm.bytes;
        self.order.insert(arm.used, key.clone());
        let arms = self.arms.entry(key).or_default();
        self.spare -= spare_of(arms);
        arms.reserve_exact(1);
        arms.push(arm);
        self.spare += spare_of(arms);
        // A new selector can grow the table past the quota.
        while self.used() > quota && self.evict() {}
    }

    /// Drops the org's arms and starts its run after the window ending `from`.
    fn start_run(&mut self, org: &str, from: Option<i64>, unsettled: Option<(i64, i64)>) -> u64 {
        self.retain(|held, _| held != org);
        let epoch = self.tick();
        let run = Run {
            through: from,
            epoch,
            settled: from,
            landing: VecDeque::new(),
            unsettled,
        };
        self.runs.insert(org.to_string(), run);
        epoch
    }
}

/// The windows this node's writer wrote for an org without a break, and when that run began.
struct Run {
    through: Option<i64>,
    epoch: u64,
    /// The newest window end whose samples every search finds.
    settled: Option<i64>,
    /// Ends of the run's delivered windows a search may still miss, oldest first, and when it
    /// stops.
    landing: VecDeque<(i64, i64)>,
    /// The newest window end a send outside this run may still write samples at, and until when.
    unsettled: Option<(i64, i64)>,
}

impl Run {
    /// Moves `settled` past every window searchable by `now`, and ends a send outside that is over.
    fn settle(&mut self, now: i64) {
        self.unsettled = self.unsettled.filter(|(_, until)| *until > now);
        while let Some(&(end, by)) = self.landing.front() {
            if by > now {
                break;
            }
            self.settled = Some(end);
            self.landing.pop_front();
        }
    }
}

/// An arm folded over `grid`, which a later read moves at either edge.
#[derive(Clone)]
struct Arm {
    grid: ArmGrid,
    scope: String,
    latest: i64,
    series: Vec<Series>,
    by_labels: HashMap<u64, usize>,
    used: u64,
    bytes: usize,
}

impl Arm {
    fn build(value: &Value, read: &ArmRead, grid: ArmGrid, latest: i64) -> Option<Self> {
        let mut arm = Self {
            grid,
            scope: read.scope.clone(),
            latest,
            series: Vec::new(),
            by_labels: HashMap::new(),
            used: 0,
            bytes: 0,
        };
        for series in metrics::matrix(value) {
            let labels = series.labels.clone().without_label(NAME_LABEL);
            if arm.find(&labels).ok()?.is_some() {
                return None;
            }
            arm.admit(labels, &series.samples).ok()?;
        }
        Some(arm)
    }

    fn latest_from(&self) -> i64 {
        self.grid.end - self.latest
    }

    /// Bytes the arm holds with its table key, its order entry, its series' labels and steps, and
    /// its label index.
    fn size(&self, read: &ArmRead) -> usize {
        let label = |l: &Arc<Label>| size_of::<Label>() + l.name.capacity() + l.value.capacity();
        let series: usize = self
            .series
            .iter()
            .map(|s| {
                s.tail.capacity() * size_of::<(i64, f64)>()
                    + s.labels.capacity() * size_of::<Arc<Label>>()
                    + s.labels.iter().map(label).sum::<usize>()
            })
            .sum();
        // A hash table keeps one control byte per bucket next to its entries.
        let index = self.by_labels.capacity() * (size_of::<(u64, usize)>() + 1);
        let spine = self.series.capacity() * size_of::<Series>();
        let order = BTREE_SLACK * size_of::<(u64, (String, String))>();
        size_of::<Self>()
            + order
            + 2 * (read.org.len() + read.selector.len())
            + self.scope.capacity()
            + spine
            + index
            + series
    }

    fn find(&self, labels: &Labels) -> Result<Option<usize>, Doubt> {
        match self.by_labels.get(&labels.signature()) {
            Some(i) if self.series[*i].labels == *labels => Ok(Some(*i)),
            Some(_) => Err(Doubt),
            None => Ok(None),
        }
    }

    fn admit(&mut self, labels: Labels, samples: &[Sample]) -> Result<(), Doubt> {
        let Some(first) = samples.first() else {
            return Ok(());
        };
        self.by_labels.insert(labels.signature(), self.series.len());
        self.series.push(Series::new(labels, *first));
        self.fold(self.series.len() - 1, samples, 0.0)
    }

    /// Counts `samples` into series `i` as [`metrics::increases`] does after a sample of `prev`.
    fn fold(&mut self, i: usize, samples: &[Sample], mut prev: f64) -> Result<(), Doubt> {
        let (grid, latest_from) = (self.grid, self.latest_from());
        let series = &mut self.series[i];
        for sample in samples {
            if sample.timestamp > grid.start {
                let increase = metrics::increase(prev, sample.value).max(0.0);
                series.first.get_or_insert((*sample, increase));
                let at = metrics::step_end(grid.start, grid.step, sample.timestamp);
                series.count(at, grid.step, increase, latest_from)?;
            } else {
                series.base = Some(*sample);
            }
            prev = sample.value;
        }
        if let Some(last) = samples.last() {
            series.last = *last;
        }
        Ok(())
    }

    /// Folds a read of `[end - step, new end]`; its first step must repeat every last sample held.
    fn append(&mut self, slice: &Value, end: i64) -> Result<(), Doubt> {
        let through = self.grid.end;
        let due = self.due(|s| s.last.timestamp >= through - self.grid.step);
        self.grid.end = end;
        let mut joined = 0;
        for series in metrics::matrix(slice) {
            let cut = series.samples.partition_point(|p| p.timestamp <= through);
            let (old, new) = series.samples.split_at(cut);
            let labels = series.labels.clone().without_label(NAME_LABEL);
            let Some(i) = self.find(&labels)? else {
                if !old.is_empty() {
                    return Err(Doubt);
                }
                self.admit(labels, new)?;
                continue;
            };
            let last = self.series[i].last;
            if let Some(seen) = old.last() {
                if !same(seen, &last) {
                    return Err(Doubt);
                }
                joined += 1;
            }
            self.fold(i, new, last.value)?;
        }
        let latest_from = self.latest_from();
        for series in &mut self.series {
            series.tail.retain(|(at, _)| *at > latest_from);
        }
        if joined == due { Ok(()) } else { Err(Doubt) }
    }

    /// Folds a read of `[new start - step, start]`; its last step must repeat every base held.
    fn prepend(&mut self, slice: &Value, start: i64) -> Result<(), Doubt> {
        let floor = self.grid.start - self.grid.step;
        let due = self.due(|s| s.base.is_some());
        self.grid.start = start;
        let mut joined = 0;
        for series in metrics::matrix(slice) {
            let labels = series.labels.clone().without_label(NAME_LABEL);
            let seen = series.samples.last().filter(|p| p.timestamp >= floor);
            let Some(i) = self.find(&labels)? else {
                if seen.is_some() {
                    return Err(Doubt);
                }
                self.admit(labels, &series.samples)?;
                continue;
            };
            let held = &mut self.series[i];
            let (base, first, last) = (held.base.take(), held.first.take(), held.last);
            match (seen, base) {
                (Some(seen), Some(base)) if same(seen, &base) => joined += 1,
                (None, None) => {}
                _ => return Err(Doubt),
            }
            self.fold(i, &series.samples, 0.0)?;
            self.series[i].last = last;
            let Some((sample, counted)) = first else {
                continue;
            };
            // A sample now read before the first one must leave what that one added unchanged.
            let rises = |p: &Sample| metrics::increase(p.value, sample.value).max(0.0);
            if series.samples.last().map_or(counted, rises) != counted {
                return Err(Doubt);
            }
            self.series[i].first.get_or_insert((sample, counted));
        }
        if joined == due { Ok(()) } else { Err(Doubt) }
    }

    fn due(&self, edge: impl Fn(&Series) -> bool) -> usize {
        self.series.iter().filter(|s| edge(s)).count()
    }

    fn render(&self) -> Vec<SeriesIncrease> {
        let latest_from = self.latest_from();
        self.series
            .iter()
            .map(|s| SeriesIncrease {
                labels: s.labels.clone(),
                total: s.total,
                latest: s
                    .tail
                    .iter()
                    .filter(|(at, _)| *at > latest_from)
                    .map(|(_, n)| n)
                    .sum(),
                span: s.span,
            })
            .collect()
    }
}

/// One series of a carried arm: its [`SeriesIncrease`] and the samples its edges join on.
#[derive(Clone)]
struct Series {
    labels: Labels,
    total: f64,
    span: Option<(i64, i64)>,
    /// Steps that still count as the arm's last part, oldest first.
    tail: Vec<(i64, f64)>,
    /// The last sample at or before the arm's start, which the first one after it rises from.
    base: Option<Sample>,
    /// The first sample after the arm's start and what it added to `total`.
    first: Option<(Sample, f64)>,
    last: Sample,
}

impl Series {
    fn new(labels: Labels, last: Sample) -> Self {
        Self {
            labels,
            total: 0.0,
            span: None,
            tail: Vec::new(),
            base: None,
            first: None,
            last,
        }
    }

    fn count(&mut self, at: i64, step: i64, increase: f64, latest_from: i64) -> Result<(), Doubt> {
        if increase <= 0.0 {
            return Ok(());
        }
        self.total += increase;
        if increase.fract() != 0.0 || self.total >= EXACT_BELOW {
            return Err(Doubt);
        }
        let moved = (at - step, at);
        self.span = Some(
            self.span
                .map_or(moved, |(a, b)| (a.min(moved.0), b.max(moved.1))),
        );
        if at > latest_from {
            match self.tail.binary_search_by_key(&at, |(t, _)| *t) {
                Ok(i) => self.tail[i].1 += increase,
                Err(i) => self.tail.insert(i, (at, increase)),
            }
        }
        Ok(())
    }
}

/// Why a carried arm cannot move to a new grid; it is then read whole and rebuilt.
struct Doubt;

/// An arm's series as read in this pass, and whether they came from a whole read.
type Remembered = (Arc<Vec<SeriesIncrease>>, bool);

/// Runs one evaluation pass, in which an identical arm read is issued once.
pub async fn pass<T>(work: impl Future<Output = T>) -> T {
    PASS.scope(RefCell::default(), work).await
}

/// Runs reads a stored final answer rests on: each arm is read whole and its carried part rebuilt.
pub async fn rebuilt<T>(work: impl Future<Output = T>) -> T {
    REBUILD.scope((), work).await
}

/// Whether the reads of this task are whole ones, under [`rebuilt`].
pub fn rebuilding() -> bool {
    REBUILD.try_with(|_| ()).is_ok()
}

/// Reads every arm, identical ones once, and returns their series in the order given; carried
/// arms hold at most `quota` bytes.
pub async fn read_arms<F, Fut>(
    arms: &[ArmRead],
    latest: i64,
    now: i64,
    (slots, quota): (usize, usize),
    fetch: F,
) -> anyhow::Result<Vec<Arc<Vec<SeriesIncrease>>>>
where
    F: Fn(Arc<ArmRead>, ArmGrid, bool) -> Fut,
    Fut: Future<Output = anyhow::Result<Value>>,
{
    let mut unique: Vec<Arc<ArmRead>> = Vec::new();
    let mut places: HashMap<&ArmRead, usize> = HashMap::new();
    let order: Vec<usize> = arms
        .iter()
        .map(|arm| {
            *places.entry(arm).or_insert_with(|| {
                unique.push(Arc::new(arm.clone()));
                unique.len() - 1
            })
        })
        .collect();
    let rebuild = rebuilding();
    let mut done: Vec<Option<Arc<Vec<SeriesIncrease>>>> =
        unique.iter().map(|arm| remembered(arm, rebuild)).collect();
    let fetch = &fetch;
    // Collected first: a closure in the stream's type makes the jobs' Send proof higher-ranked.
    let jobs: Vec<_> = unique
        .iter()
        .enumerate()
        .filter(|(i, _)| done[*i].is_none())
        .map(|(i, arm)| async move {
            let read = (latest, now, quota);
            let (series, whole) = read_arm(arm.clone(), read, rebuild, fetch).await?;
            Ok::<_, anyhow::Error>((i, Arc::new(series), whole))
        })
        .collect();
    let mut results = futures::stream::iter(jobs).buffer_unordered(slots.max(1));
    while let Some(result) = results.next().await {
        let (i, series, whole) = result?;
        let _ = PASS.try_with(|pass| {
            pass.borrow_mut()
                .insert(unique[i].as_ref().clone(), (series.clone(), whole))
        });
        done[i] = Some(series);
    }
    order
        .into_iter()
        .map(|i| done[i].clone().ok_or_else(|| anyhow::anyhow!("arm unread")))
        .collect()
}

/// The org's plan found its cursor at the window ending `cursor`. A run that did not end there, or
/// a window planned `again`, starts over: that window's send may still be landing.
pub fn planned(org: &str, cursor: Option<i64>, again: bool, now: i64) {
    let mut carried = carried();
    let held = carried.runs.get(org);
    if !again && held.is_some_and(|run| run.through == cursor) {
        return;
    }
    let unsettled = outside(held, cursor, now);
    carried.start_run(org, cursor, unsettled);
}

/// The writer is about to send the window after `start`; any other window ends the org's run.
/// Returns the run it belongs to, for [`closed`].
pub fn opening(org: &str, start: i64, now: i64) -> u64 {
    let mut carried = carried();
    let held = carried.runs.get(org);
    if let Some(run) = held.filter(|run| run.through == Some(start)) {
        return run.epoch;
    }
    // Without a plan nothing tells who wrote the windows before this one.
    let unsettled = outside(held, Some(start), now);
    carried.start_run(org, Some(start), unsettled)
}

/// Every sample of the window ending `end`, opened in run `epoch`, was delivered at `now`.
pub fn closed(org: &str, epoch: u64, end: i64, now: i64) {
    if let Some(run) = carried().runs.get_mut(org).filter(|run| run.epoch == epoch) {
        run.through = Some(end);
        let by = now.saturating_add(metrics::searchable_delay());
        run.landing.push_back((end, by));
        run.settle(now);
    }
}

/// Drops the arms and writer runs of orgs `keep` refuses.
pub fn forget(keep: impl Fn(&str) -> bool) {
    let mut carried = carried();
    carried.retain(|org, _| keep(org));
    carried.runs.retain(|org, _| keep(org));
}

/// Drops the org's arms read under `scope`.
pub fn release(org: &str, scope: &str) {
    carried().retain(|held, arm| held != org || arm.scope != scope);
}

/// Bytes the carried arms of this node hold.
pub fn used_bytes() -> usize {
    carried().used()
}

/// Bytes the carried arms of this node may hold: what deploy history leaves of their shared quota.
#[cfg(feature = "enterprise")]
pub fn quota() -> usize {
    super::deploys::history_quota().saturating_sub(super::deploys::history_bytes())
}

fn carried() -> MutexGuard<'static, Carried> {
    CARRIED.lock().expect("carried arms")
}

fn spare_of(arms: &Vec<Arm>) -> usize {
    (arms.capacity() - arms.len()) * size_of::<Arm>()
}

// A hash table fills at most 7/8 of its buckets.
fn table_bytes(capacity: usize) -> usize {
    (capacity * 8).div_ceil(7) * MAP_SLOT
}

// A send outside the run started before `now`, so it ends within its limit and is then searchable.
fn outside(held: Option<&Run>, at: Option<i64>, now: i64) -> Option<(i64, i64)> {
    let at = held
        .and_then(|run| run.unsettled)
        .map(|(at, _)| at)
        .max(at)?;
    let quiet = metrics::send_limit() + metrics::searchable_delay();
    Some((at, now.saturating_add(quiet)))
}

/// The samples of `value` after `after` and at or before `through`, as a read of that span has.
fn within(value: &Value, after: i64, through: i64) -> Value {
    let span = |series: &RangeValue| {
        let mut series = series.clone();
        series
            .samples
            .retain(|p| p.timestamp > after && p.timestamp <= through);
        (!series.samples.is_empty()).then_some(series)
    };
    Value::Matrix(metrics::matrix(value).iter().filter_map(span).collect())
}

// A rebuilding read shares only whole reads of the pass, never series moved from a carried arm.
fn remembered(arm: &ArmRead, rebuild: bool) -> Option<Arc<Vec<SeriesIncrease>>> {
    PASS.try_with(|pass| pass.borrow().get(arm).cloned())
        .ok()
        .flatten()
        .filter(|(_, whole)| *whole || !rebuild)
        .map(|(series, _)| series)
}

fn same(a: &Sample, b: &Sample) -> bool {
    a.timestamp == b.timestamp && a.value.to_bits() == b.value.to_bits()
}

/// The run an arm may be carried in and the grid end it may be kept through: every window up to
/// the read's end written here, none it reads open to a send from outside, and kept only searched.
fn run_of(arm: &ArmRead, now: i64) -> Option<(u64, i64)> {
    if !arm.carried {
        return None;
    }
    let grid = arm.grid;
    let mut carried = carried();
    let run = carried.runs.get_mut(&arm.org)?;
    run.settle(now);
    let written = run.through.is_some_and(|through| grid.end <= through);
    // A read takes samples after `start - step`.
    let open = run
        .unsettled
        .is_some_and(|(at, _)| at > grid.start - grid.step);
    let settled = run.settled?;
    let edge = if settled >= grid.end {
        grid.end
    } else {
        grid.start + (settled - grid.start).div_euclid(grid.step.max(1)) * grid.step.max(1)
    };
    (written && !open && edge > grid.start).then_some((run.epoch, edge))
}

/// The arm's series and whether a whole read gave them; `rebuild` never moves a held arm.
async fn read_arm<F, Fut>(
    arm: Arc<ArmRead>,
    (latest, now, quota): (i64, i64, usize),
    rebuild: bool,
    fetch: &F,
) -> anyhow::Result<(Vec<SeriesIncrease>, bool)>
where
    F: Fn(Arc<ArmRead>, ArmGrid, bool) -> Fut,
    Fut: Future<Output = anyhow::Result<Value>>,
{
    let grid = arm.grid;
    let whole = |value: &Value| metrics::increases(value, grid.start, grid.step, grid.end - latest);
    let Some((epoch, edge)) = run_of(&arm, now) else {
        return Ok((whole(&fetch(arm.clone(), grid, false).await?), true));
    };
    let held = carried().take(&arm).filter(|_| !rebuild);
    if let Some(held) = held {
        if let Some((kept, series)) = advance(held, &arm, edge, fetch).await? {
            carried().put(&arm, epoch, kept, quota);
            return Ok((series, false));
        }
        log::info!(
            "[ServiceSignals] org={} arm {}..{} read whole: its carried part did not join",
            arm.org,
            grid.start,
            grid.end
        );
    }
    let value = fetch(arm.clone(), grid, true).await?;
    let kept = ArmGrid { end: edge, ..grid };
    let built = if edge < grid.end {
        Arm::build(&within(&value, i64::MIN, edge), &arm, kept, latest)
    } else {
        Arm::build(&value, &arm, kept, latest)
    };
    if let Some(built) = built {
        carried().put(&arm, epoch, built, quota);
    }
    Ok((whole(&value), true))
}

/// Moves a held arm through `edge` and renders it over the read's grid, reading only past its
/// edges; `None` on any doubt.
async fn advance<F, Fut>(
    mut held: Arm,
    arm: &Arc<ArmRead>,
    edge: i64,
    fetch: &F,
) -> anyhow::Result<Option<(Arm, Vec<SeriesIncrease>)>>
where
    F: Fn(Arc<ArmRead>, ArmGrid, bool) -> Fut,
    Fut: Future<Output = anyhow::Result<Value>>,
{
    let grid = arm.grid;
    let through = held.grid.end;
    let mut slice = None;
    if through < grid.end {
        let from = ArmGrid {
            start: through,
            ..grid
        };
        let read = fetch(arm.clone(), from, true).await?;
        if edge > through && held.append(&within(&read, i64::MIN, edge), edge).is_err() {
            return Ok(None);
        }
        slice = Some(read);
    }
    if grid.start < held.grid.start {
        let to = ArmGrid {
            end: held.grid.start,
            ..grid
        };
        let slice = fetch(arm.clone(), to, true).await?;
        if held.prepend(&slice, grid.start).is_err() {
            return Ok(None);
        }
    }
    let Some(read) = slice.filter(|_| edge < grid.end) else {
        let series = held.render();
        return Ok(Some((held, series)));
    };
    let mut moved = held.clone();
    if moved
        .append(&within(&read, edge - grid.step, grid.end), grid.end)
        .is_err()
    {
        return Ok(None);
    }
    Ok(Some((held, moved.render())))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::{
        super::metrics::engine_tests::{read, written},
        *,
    };

    const W: i64 = 60_000_000;
    const T0: i64 = 1_700_000_040_000_000;
    const LATEST: i64 = 3 * W;
    const METRIC: &str = "_o2_service_requests_total";

    type Samples = Vec<(&'static str, i64, f64)>;

    /// One arm followed over `grids`; `rewrite` changes a stored sample before that tick.
    struct Case {
        name: &'static str,
        samples: Samples,
        step: i64,
        grids: Vec<(i64, i64)>,
        rewrite: Option<(usize, &'static str, i64, f64)>,
        /// The tick whose verdict would be stored as final, read under [`rebuilt`].
        settles: Option<usize>,
        whole_reads: usize,
    }

    /// What the region owner does to an org's windows, as one step of a case.
    #[derive(Clone, Copy)]
    enum Step {
        /// Its plan finds the cursor at window `k`; `true` when that window runs again.
        Plan(i64, bool),
        /// It sends window `k` with this sample and closes it.
        Write(i64, f64),
        /// It sends and closes window `k`, whose sample a search finds only once it lands.
        Sent(i64),
        /// It opens window `k`, whose send never closes.
        Send(i64),
        /// A sample of window `k` lands from a send outside this run.
        Land(i64, f64),
        /// It takes the windows over, which drops every run.
        Claim,
        /// It reads the arm over windows 4 to `k`, at the time `After` names; whole when `true`.
        Read(i64, After, bool),
    }

    /// How long after window `k` ends a [`Step::Read`] runs.
    #[derive(Clone, Copy)]
    enum After {
        Now,
        /// Once a search finds what was sent at the window's end.
        Searched,
        /// Once a send from outside the run that started then is over and searchable.
        Quiet,
    }

    fn t(windows: i64) -> i64 {
        T0 + windows * W
    }

    fn arm(org: &str, grid: ArmGrid, carried: bool) -> ArmRead {
        ArmRead {
            org: org.into(),
            selector: format!("{METRIC}{{}}"),
            scope: "checkout".into(),
            grid,
            local: true,
            carried,
        }
    }

    fn sorted(mut series: Vec<SeriesIncrease>) -> Vec<SeriesIncrease> {
        series.sort_by_key(|s| s.label("series"));
        series
    }

    fn cases() -> Vec<Case> {
        let end_moves = vec![(t(2), t(10)), (t(2), t(11)), (t(2), t(14)), (t(2), t(14))];
        let case = |name, samples: Samples, grids: &[(i64, i64)], whole_reads| Case {
            name,
            samples,
            step: W,
            grids: grids.to_vec(),
            rewrite: None,
            settles: None,
            whole_reads,
        };
        let mut reset_inside = written("a", T0, &[5; 12]);
        reset_inside.extend(written("a", t(13), &[9, 3]));
        let mut reset_on_boundary = written("a", T0, &[5; 10]);
        reset_on_boundary.extend([("a", t(10), 2.0), ("a", t(11), 4.0), ("a", t(12), 1.0)]);
        let mut gap = written("a", T0, &[5; 10]);
        gap.extend([("a", t(13), 80.0), ("a", t(14), 85.0)]);
        let mut mixed = written("steady", T0, &[5; 20]);
        mixed.extend(written("born", t(6), &[7, 11, 13]));
        mixed.extend(written("stopped", T0, &[3; 9]));
        let mut regained = written("a", T0, &[5; 4]);
        regained.extend([("a", t(9), 50.0), ("a", t(10), 55.0)]);
        let hour = 60 * W;
        let h = T0 - T0.rem_euclid(hour);
        let mut hourly = case(
            "whole-hour steps",
            written("a", h - hour, &[5; 300]),
            &[(h, h + hour), (h, h + 3 * hour), (h - hour, h + 3 * hour)],
            1,
        );
        hourly.step = hour;
        let mut rewritten = case(
            "a rewritten window",
            written("a", T0, &[5; 20]),
            &end_moves,
            2,
        );
        rewritten.rewrite = Some((2, "a", t(11), 70.0));
        let mut late_series = case("a late series", written("a", T0, &[5; 20]), &end_moves, 2);
        late_series.rewrite = Some((2, "late", t(11), 4.0));
        // Behind the shared step no join can see the rewrite; only the final check's whole read
        // can.
        let mut rewritten_deep = case(
            "a window rewritten behind the join before a final check",
            written("a", T0, &[5; 20]),
            &end_moves,
            2,
        );
        rewritten_deep.rewrite = Some((2, "a", t(5), 70.0));
        rewritten_deep.settles = Some(2);
        vec![
            case("steady counters", written("a", T0, &[5; 20]), &end_moves, 1),
            case("a reset inside a slice", reset_inside, &end_moves, 1),
            case(
                "a reset on a slice boundary",
                reset_on_boundary,
                &end_moves,
                1,
            ),
            case(
                "a series born mid-arm",
                written("a", t(11), &[7, 11, 13]),
                &end_moves,
                1,
            ),
            case(
                "a series that stops",
                written("a", T0, &[5; 10]),
                &end_moves,
                1,
            ),
            case(
                "a series that stops at the edge",
                written("a", T0, &[5; 11]),
                &end_moves,
                1,
            ),
            case("a gap in samples", gap, &end_moves, 1),
            case(
                "a mirrored arm moving its start",
                mixed.clone(),
                &[(t(10), t(15)), (t(9), t(15)), (t(6), t(15)), (t(4), t(15))],
                1,
            ),
            case(
                "a mirrored arm reaching past a gap",
                regained,
                &[(t(8), t(12)), (t(6), t(12)), (t(2), t(12))],
                2,
            ),
            case(
                "both edges in turn",
                mixed,
                &[(t(8), t(12)), (t(8), t(13)), (t(6), t(13))],
                1,
            ),
            case(
                "a start moving forward",
                written("a", T0, &[5; 20]),
                &[(t(2), t(10)), (t(3), t(11))],
                2,
            ),
            hourly,
            rewritten,
            late_series,
            rewritten_deep,
        ]
    }

    #[tokio::test]
    async fn a_carried_arm_equals_the_whole_read_at_every_tick() {
        for (n, case) in cases().into_iter().enumerate() {
            let org = format!("carry-{n}");
            let run = opening(&org, 0, 0);
            closed(&org, run, i64::MAX, 0);
            let mut samples = case.samples.clone();
            let whole_reads = AtomicUsize::new(0);
            for (tick, (start, end)) in case.grids.iter().enumerate() {
                if let Some((_, series, at, value)) = case.rewrite.filter(|r| r.0 == tick) {
                    samples.retain(|s| (s.0, s.1) != (series, at));
                    samples.push((series, at, value));
                }
                let grid = ArmGrid {
                    start: *start,
                    end: *end,
                    step: case.step,
                    hourly: case.step > W,
                };
                let (samples, whole_reads) = (&samples, &whole_reads);
                let fetch = |_: Arc<ArmRead>, sub: ArmGrid, _: bool| async move {
                    if sub == grid {
                        whole_reads.fetch_add(1, Ordering::SeqCst);
                    }
                    Ok::<_, anyhow::Error>(read(METRIC, samples, sub).await)
                };
                let arms = [arm(&org, grid, true)];
                let reading = read_arms(&arms, LATEST, i64::MAX, (4, usize::MAX), fetch);
                let got = if case.settles == Some(tick) {
                    rebuilt(reading).await.unwrap()
                } else {
                    reading.await.unwrap()
                };
                let want = metrics::increases(
                    &read(METRIC, samples, grid).await,
                    grid.start,
                    grid.step,
                    grid.end - LATEST,
                );
                assert_eq!(
                    sorted(got[0].as_ref().clone()),
                    sorted(want),
                    "{} at tick {tick}",
                    case.name
                );
            }
            assert_eq!(
                whole_reads.load(Ordering::SeqCst),
                case.whole_reads,
                "{}",
                case.name
            );
        }
    }

    #[tokio::test]
    async fn an_arm_is_carried_only_through_windows_this_node_wrote_in_order() {
        let org = "carry-run";
        let samples = written("a", T0, &[5; 20]);
        let whole_reads = AtomicUsize::new(0);
        let read_at = |end: i64| {
            let (samples, whole_reads) = (&samples, &whole_reads);
            async move {
                let grid = ArmGrid {
                    start: t(2),
                    end,
                    step: W,
                    hourly: false,
                };
                let fetch = |_: Arc<ArmRead>, sub: ArmGrid, _: bool| async move {
                    if sub == grid {
                        whole_reads.fetch_add(1, Ordering::SeqCst);
                    }
                    Ok::<_, anyhow::Error>(read(METRIC, samples, sub).await)
                };
                read_arms(
                    &[arm(org, grid, true)],
                    LATEST,
                    i64::MAX,
                    (4, usize::MAX),
                    fetch,
                )
                .await
                .unwrap();
                whole_reads.swap(0, Ordering::SeqCst)
            }
        };
        assert_eq!(read_at(t(8)).await, 1, "no window written here yet");
        let run = opening(org, t(8), t(9));
        closed(org, run, t(9), t(9));
        assert_eq!(read_at(t(9)).await, 1, "the first read of a run");
        let run = opening(org, t(9), t(10));
        closed(org, run, t(10), t(10));
        assert_eq!(read_at(t(10)).await, 0, "the next window in order");
        let settling = pass(async { (read_at(t(10)).await, rebuilt(read_at(t(10))).await) });
        assert_eq!(
            settling.await,
            (0, 1),
            "a final check reads whole what its pass moved by slice"
        );
        assert_eq!(
            read_at(t(10)).await,
            0,
            "and leaves the rebuilt arm carried"
        );
        assert_eq!(read_at(t(11)).await, 1, "past the windows written here");
        let run = opening(org, t(9), t(11));
        closed(org, run, t(10), t(11));
        assert_eq!(read_at(t(10)).await, 1, "a window written again");
        release(org, "checkout");
        assert_eq!(read_at(t(10)).await, 1, "a frozen verdict's arms");
        forget(|held| held != org);
        assert_eq!(read_at(t(10)).await, 1, "the windows moved to another node");
    }

    #[test]
    fn carried_arms_stay_within_their_quota() {
        let mut carried = Carried::default();
        let epoch = carried.start_run("empty", Some(t(10)), None);
        let grid = ArmGrid {
            start: t(2),
            end: t(10),
            step: W,
            hourly: false,
        };
        let read_of = |n: usize| ArmRead {
            selector: format!("{METRIC}{{service=\"s{n:03}\"}}"),
            ..arm("empty", grid, true)
        };
        let empty = || Arm::build(&Value::Matrix(vec![]), &read_of(0), grid, LATEST).unwrap();
        // An arm without series still holds its key, so arms alone fill the quota.
        let one = empty().size(&read_of(0));
        carried.put(&read_of(0), epoch, empty(), 4 * one - 1);
        assert_eq!(
            carried.order.len(),
            0,
            "an arm above a quarter of the quota was kept"
        );
        let quota = 64 * one;
        for n in 0..72 {
            carried.put(&read_of(n), epoch, empty(), quota);
        }
        let held = carried.order.len();
        assert!(held > 16 && held < 64, "{held} arms held");
        assert!(carried.used() <= quota);
        // Deploy history has first claim on the quota the arms fill: its day is kept, and the
        // arms evict under what it leaves at their next insert, even a refused one.
        #[cfg(feature = "enterprise")]
        {
            use super::super::deploys::{history_held, keep};
            let (detect, mut days, mut skipped) = (carried.used(), HashMap::new(), HashMap::new());
            assert_eq!(
                keep((&mut days, &mut skipped), "o", Default::default(), detect),
                0
            );
            let history = history_held(&days, &skipped);
            carried.put(&read_of(72), epoch + 1, empty(), detect - history);
            assert!(history > 0 && carried.used() <= detect - history);
        }
        assert!(
            carried.take(&read_of(0)).is_none(),
            "the oldest arm was kept"
        );
        assert!(
            carried.take(&read_of(71)).is_some(),
            "the newest arm was evicted"
        );
        carried.retain(|_, arm| arm.used % 2 == 0);
        let counted: usize = carried.arms.values().map(Vec::len).sum();
        assert_eq!(
            carried.order.len(),
            counted,
            "the order lost track of the arms"
        );
        assert!(counted > 0 && counted < held - 1);
        // The table and the lists are counted with their spare room, after removals too.
        let recount = |carried: &Carried| {
            carried
                .arms
                .values()
                .flatten()
                .map(|arm| arm.bytes)
                .sum::<usize>()
                + carried.arms.values().map(spare_of).sum::<usize>()
                + table_bytes(carried.arms.capacity())
        };
        assert_eq!(carried.used(), recount(&carried));
        carried.retain(|_, _| false);
        assert_eq!(carried.used(), 0, "an emptied cache keeps no room");
        let mut crowded = Carried::default();
        let epoch = crowded.start_run("empty", Some(t(40)), None);
        for n in 0..ARMS_PER_SELECTOR as i64 + 4 {
            let grid = ArmGrid {
                start: t(n),
                end: t(40),
                step: W,
                hourly: false,
            };
            let read = arm("empty", grid, true);
            let built = Arm::build(&Value::Matrix(vec![]), &read, grid, LATEST).unwrap();
            crowded.put(&read, epoch, built, usize::MAX);
        }
        let starts: Vec<i64> = crowded
            .arms
            .values()
            .flatten()
            .map(|arm| arm.grid.start)
            .collect();
        assert_eq!(starts.len(), ARMS_PER_SELECTOR, "one selector's arms");
        assert_eq!(crowded.order.len(), ARMS_PER_SELECTOR);
        assert_eq!(starts.iter().min(), Some(&t(4)), "its oldest arms went");
    }

    #[tokio::test]
    async fn an_arm_is_read_whole_while_a_send_outside_its_run_can_land() {
        use After::*;
        use Step::*;
        let warm = [
            Plan(2, false),
            Write(3, 15.0),
            Write(4, 20.0),
            Write(5, 25.0),
            Read(5, Searched, true),
        ];
        let cases = [
            (
                "late counts in the next window",
                vec![
                    Write(6, 27.0),
                    Read(6, Searched, false),
                    Plan(6, false),
                    Write(7, 40.0),
                    Read(7, Searched, false),
                ],
            ),
            (
                "a sent window searchable only later, with a restarted counter",
                vec![
                    Sent(6),
                    Write(7, 35.0),
                    Read(7, Now, false),
                    Land(6, 2.0),
                    Write(8, 40.0),
                    Read(8, Now, false),
                    Read(8, Searched, false),
                ],
            ),
            (
                "a lost window",
                vec![
                    Send(6),
                    Claim,
                    Plan(6, false),
                    Write(7, 35.0),
                    Read(7, Now, true),
                ],
            ),
            (
                "a window run again",
                vec![
                    Send(6),
                    Land(6, 30.0),
                    Plan(6, true),
                    Write(6, 30.0),
                    Read(6, Now, true),
                    Write(7, 35.0),
                    Read(7, Now, true),
                ],
            ),
            (
                "a restart after another owner moved the cursor",
                vec![
                    Land(6, 30.0),
                    Plan(6, true),
                    Write(7, 35.0),
                    Read(7, Now, true),
                ],
            ),
            (
                "a claim while the last owner's send lands",
                vec![
                    Claim,
                    Plan(6, false),
                    Write(7, 35.0),
                    Read(7, Now, true),
                    Land(6, 30.0),
                    Read(7, Now, true),
                    Read(7, Quiet, true),
                    Read(7, Quiet, false),
                ],
            ),
        ];
        let searched = metrics::searchable_delay();
        let quiet = metrics::send_limit() + searched;
        for (n, (name, steps)) in cases.into_iter().enumerate() {
            let org = format!("carry-break-{n}");
            let mut samples: Samples = vec![("a", t(1), 5.0), ("a", t(2), 10.0)];
            for (i, step) in warm.iter().chain(&steps).enumerate() {
                let mut land = |k: i64, value: f64| {
                    samples.retain(|s| s.1 != t(k));
                    samples.push(("a", t(k), value));
                };
                let (k, after, whole) = match *step {
                    Plan(k, again) => {
                        planned(&org, Some(t(k)), again, t(k));
                        continue;
                    }
                    Write(k, value) => {
                        let run = opening(&org, t(k - 1), t(k));
                        land(k, value);
                        closed(&org, run, t(k), t(k));
                        continue;
                    }
                    Sent(k) => {
                        let run = opening(&org, t(k - 1), t(k));
                        closed(&org, run, t(k), t(k));
                        continue;
                    }
                    Send(k) => {
                        opening(&org, t(k - 1), t(k));
                        continue;
                    }
                    Land(k, value) => {
                        land(k, value);
                        continue;
                    }
                    Claim => {
                        forget(|held| held != org);
                        continue;
                    }
                    Read(k, after, whole) => (k, after, whole),
                };
                let grid = ArmGrid {
                    start: t(4),
                    end: t(k),
                    step: W,
                    hourly: false,
                };
                let now = t(k)
                    + match after {
                        Now => 0,
                        Searched => searched,
                        Quiet => quiet,
                    };
                let whole_reads = AtomicUsize::new(0);
                let (stored, counted) = (&samples, &whole_reads);
                let fetch = |_: Arc<ArmRead>, sub: ArmGrid, _: bool| async move {
                    if sub == grid {
                        counted.fetch_add(1, Ordering::SeqCst);
                    }
                    Ok::<_, anyhow::Error>(read(METRIC, stored, sub).await)
                };
                let arms = [arm(&org, grid, true)];
                let got = read_arms(&arms, LATEST, now, (4, usize::MAX), fetch).await;
                let want = read(METRIC, stored, grid).await;
                let want = metrics::increases(&want, grid.start, grid.step, grid.end - LATEST);
                let got = got.unwrap()[0].as_ref().clone();
                assert_eq!(sorted(got), sorted(want), "{name} at step {i}");
                let read_whole = whole_reads.load(Ordering::SeqCst) == 1;
                assert_eq!(read_whole, whole, "{name} at step {i}");
            }
        }
    }

    #[tokio::test]
    async fn an_identical_read_of_two_arms_in_a_pass_is_issued_once() {
        let grid = ArmGrid {
            start: t(2),
            end: t(10),
            step: W,
            hourly: false,
        };
        let samples = written("a", T0, &[5; 20]);
        let reads = AtomicUsize::new(0);
        let (samples, reads) = (&samples, &reads);
        let fetch = |_: Arc<ArmRead>, sub: ArmGrid, _: bool| async move {
            reads.fetch_add(1, Ordering::SeqCst);
            Ok::<_, anyhow::Error>(read(METRIC, samples, sub).await)
        };
        let arms = [arm("pass", grid, false), arm("pass", grid, false)];
        pass(async {
            let slots = (4, usize::MAX);
            let both = read_arms(&arms, LATEST, 0, slots, fetch).await.unwrap();
            let again = read_arms(&arms[..1], LATEST, 0, slots, fetch)
                .await
                .unwrap();
            let settling = rebuilt(read_arms(&arms[..1], LATEST, 0, slots, fetch));
            assert_eq!(both[0], both[1]);
            assert_eq!(both[0], again[0]);
            assert_eq!(both[0], settling.await.unwrap()[0]);
        })
        .await;
        assert_eq!(reads.load(Ordering::SeqCst), 1);
    }
}

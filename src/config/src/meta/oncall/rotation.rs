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

//! Rotations — `(rotation, at)` resolves purely; an override beats every layer within a slot.

use chrono::{Datelike, LocalResult, TimeZone, Timelike};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// The name given to a team's first rotation.
///
/// A name, not a keyword: nothing in resolution treats it specially, and a
/// team may rename or delete it.
pub const DEFAULT_ROTATION_NAME: &str = "Primary";

/// The name given to a second rotation, when one is asked for.
///
/// Also just a name. The rotation is ordinary — same roster, same cadence,
/// anchor one shift behind. Nothing links the two; see `Rotation::offset_from`.
pub const SECONDARY_ROTATION_NAME: &str = "Secondary";

/// The longest a rotation's name may be.
pub const MAX_ROTATION_NAME_CHARS: usize = 64;

/// What the single shift rule of a plain rotation is called.
///
/// Not the rotation's own name: `offset_from` clones the primary's rules, so
/// copying it gave a rotation called "Secondary" a rule called "Primary". A
/// rule says when and who, never which position.
pub const DEFAULT_SHIFT_RULE_NAME: &str = "Base";

pub const MICROS_PER_MINUTE: i64 = 60_000_000;
pub const MICROS_PER_HOUR: i64 = 60 * MICROS_PER_MINUTE;
pub const MICROS_PER_DAY: i64 = 24 * MICROS_PER_HOUR;
pub const MICROS_PER_WEEK: i64 = 7 * MICROS_PER_DAY;

/// Minutes in a day — the exclusive upper bound `end_minute` allows.
pub const MINUTES_PER_DAY: u32 = 1440;

/// When a rotation applies, in the schedule's own timezone.
///
/// Local wall time, because that is how people state their hours: "I cover
/// 09:00 to 17:00" means their 09:00, not UTC's.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[schema(as = RotationTimeWindow)]
pub struct TimeWindow {
    /// 0 = Monday … 6 = Sunday. Empty means every day.
    #[serde(default)]
    pub days: Vec<u8>,
    /// Minutes from local midnight, inclusive.
    pub start_minute: u32,
    /// Minutes from local midnight, exclusive.
    ///
    /// May be LESS than `start_minute`, meaning the window wraps midnight (a
    /// 22:00–06:00 night shift).
    pub end_minute: u32,
}

impl TimeWindow {
    pub fn contains(&self, at_micros: i64, tz: chrono_tz::Tz) -> bool {
        let Some(local) = chrono::DateTime::from_timestamp_micros(at_micros)
            .map(|utc| tz.from_utc_datetime(&utc.naive_utc()))
        else {
            return false;
        };
        self.covers_local(
            local.weekday().num_days_from_monday() as u8,
            local.hour() * 60 + local.minute(),
        )
    }

    /// Whether the window covers a wall-clock reading: day of week (0 =
    /// Monday) and minutes past local midnight.
    ///
    /// Split out from [`TimeWindow::contains`] so "do two windows both cover
    /// some minute of the week?" can be asked without inventing instants. The
    /// presets need that to refuse two layers that would be equally in force.
    pub fn covers_local(&self, day: u8, minute: u32) -> bool {
        let in_time = if self.start_minute <= self.end_minute {
            minute >= self.start_minute && minute < self.end_minute
        } else {
            // Wrapped: the window is the two ends of the day joined together.
            minute >= self.start_minute || minute < self.end_minute
        };
        if !in_time {
            return false;
        }
        // A wrapped window's early hours belong to the PREVIOUS day's shift, so judge that day.
        let effective_day = if self.start_minute > self.end_minute && minute < self.end_minute {
            (day + 6) % 7
        } else {
            day
        };
        self.days.is_empty() || self.days.contains(&effective_day)
    }
}

/// One level's rotation within a schedule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ShiftRule {
    /// What this rule is called on the calendar. "APAC business hours",
    /// "Weekend", "Base rotation".
    #[serde(default = "default_rule_name")]
    pub name: String,
    /// Participants in handover order. Emails, because email is the login and
    /// therefore the one identifier every user is guaranteed to have.
    pub members: Vec<String>,
    /// Length of one shift, in microseconds. Must be > 0.
    pub shift_micros: i64,
    /// Instant at which `members[0]`'s first shift begins, in microseconds.
    ///
    /// Shifts before it resolve too — the sequence extends backwards — so an
    /// anchor in the future is not an error.
    ///
    /// This is the whole "secondary" mechanism. Two rotations with the same
    /// roster and anchors one shift apart can never resolve to the same
    /// person, and that is data, not a rule: nothing at resolution time knows
    /// they are related.
    pub anchor_micros: i64,
    /// Higher wins when two rules in the same rotation both apply.
    ///
    /// Explicit rather than positional, so reordering the UI list cannot
    /// silently change who gets paged.
    #[serde(default)]
    pub priority: i32,
    /// When this rule applies. Empty means always — the catch-all every
    /// follow-the-sun setup needs underneath the restricted rules.
    #[serde(default)]
    pub restrictions: Vec<TimeWindow>,
    /// The rule is not in effect before this instant. `None` means "since
    /// forever".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub starts_at: Option<i64>,
    /// The rule stops applying at or after this instant. `None` means "until
    /// further notice".
    ///
    /// How a rule is retired (`architecture/02` §3b). Deleting it instead
    /// would throw away the record of who covered those hours. Exclusive, like
    /// every boundary here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ends_at: Option<i64>,
}

/// The value [`Rotation::source`] carries for a rotation nobody chose.
pub const SOURCE_DEFAULT: &str = "default";

/// Why a shift rule was rejected.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ShiftRuleError {
    NoMembers,
    NonPositiveShift(i64),
    /// A person appears twice in the same rule, which would silently double
    /// their share of the on-call load.
    DuplicateMember(String),
    /// A rule with no name cannot be told apart from another on a calendar,
    /// which is the only place two of them are ever seen together.
    NoName,
    /// A validity window that ends before it starts is in effect at no instant
    /// at all, so the rule would silently never apply.
    EmptyValidityWindow {
        starts_at: i64,
        ends_at: i64,
    },
    /// A restriction's `start_minute`/`end_minute` names a minute past the
    /// end of the day it's allowed to reach.
    RestrictionMinuteOutOfRange {
        field: String,
        got: u32,
        max: u32,
    },
    /// A restriction names a day past Sunday, which matches no local day.
    RestrictionDayOutOfRange {
        field: String,
        got: u8,
    },
    /// Start and end are the same minute, so the restriction covers no instant
    /// at all. This is the trap `end_minute: 0` sets for someone who means
    /// "all day": the rule looks configured but never wins.
    EmptyRestriction {
        field: String,
        minute: u32,
    },
}

impl std::fmt::Display for ShiftRuleError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoMembers => f.write_str("a shift rule must have at least one member"),
            Self::NonPositiveShift(v) => {
                write!(f, "shift length must be positive, got {v} micros")
            }
            Self::DuplicateMember(m) => write!(f, "duplicate member `{m}` in one shift rule"),
            Self::NoName => f.write_str("a shift rule must have a name"),
            Self::EmptyValidityWindow { starts_at, ends_at } => write!(
                f,
                "shift rule ends at {ends_at} but starts at {starts_at}, so it applies at no instant"
            ),
            Self::RestrictionMinuteOutOfRange { field, got, max } => write!(
                f,
                "`{field}` is {got}; minutes past midnight must be between 0 and {max}"
            ),
            Self::RestrictionDayOutOfRange { field, got } => write!(
                f,
                "`{field}` has day {got}; days must be between 0 (Monday) and 6 (Sunday)"
            ),
            Self::EmptyRestriction { field, minute } => write!(
                f,
                "`{field}` starts and ends at minute {minute}, so it would apply at no instant at all"
            ),
        }
    }
}

/// Why a rotation was rejected.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RotationError {
    /// A rotation with no name. Escalation levels point at rotations, and a
    /// page saying "you are on call in ``" tells a woken engineer nothing.
    NoName(String),
    /// A rotation with no shift rules puts nobody on call, ever. It is the one
    /// state that looks configured on a calendar and pages no one.
    NoShiftRules,
    /// One of its rules is bad; the rule says which.
    Rule(ShiftRuleError),
}

impl std::fmt::Display for RotationError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoName(s) if s.trim().is_empty() => {
                f.write_str("a rotation must have a name — a level pages it by name")
            }
            Self::NoName(s) => write!(
                f,
                "rotation name `{s}` is longer than the {MAX_ROTATION_NAME_CHARS} characters a name may have"
            ),
            Self::NoShiftRules => f.write_str(
                "a rotation with no shift rules puts nobody on call; give it at least one",
            ),
            Self::Rule(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for RotationError {}

impl ShiftRule {
    /// A weekly rule handing over at `anchor_micros`.
    pub fn weekly(name: impl Into<String>, members: Vec<String>, anchor_micros: i64) -> Self {
        Self {
            name: name.into(),
            members,
            shift_micros: MICROS_PER_WEEK,
            anchor_micros,
            priority: 0,
            restrictions: Vec::new(),
            starts_at: None,
            ends_at: None,
        }
    }

    /// The same rule, shifted `shifts` handovers earlier on `tz`'s wall clock.
    ///
    /// The whole "secondary" mechanism, and deliberately a plain constructor
    /// the resolver knows nothing about. If somebody edits one side, the two
    /// drift and `config-risks` reports it — no hidden rule keeps them in step.
    pub fn offset_from(other: &ShiftRule, shifts: i64, tz: chrono_tz::Tz) -> Self {
        Self {
            anchor_micros: other.offset_anchor(shifts, tz),
            ..other.clone()
        }
    }

    /// Whether the layer is live at `at`, ignoring its restrictions.
    ///
    /// Separate from [`Rotation::applies_at`]: the validity window says whether
    /// the layer exists at all, the restrictions say which hours it covers.
    pub fn in_effect_at(&self, at_micros: i64) -> bool {
        self.starts_at.is_none_or(|s| at_micros >= s) && self.ends_at.is_none_or(|e| at_micros < e)
    }

    /// Whether this rotation is in force at `at`.
    ///
    /// Windows are ORed — "weekday mornings or weekend afternoons" is two
    /// windows and either matching is enough. A layer outside its validity
    /// window is never in force, whatever its restrictions say.
    pub fn applies_at(&self, at_micros: i64, tz: chrono_tz::Tz) -> bool {
        self.in_effect_at(at_micros)
            && (self.restrictions.is_empty()
                || self.restrictions.iter().any(|w| w.contains(at_micros, tz)))
    }

    pub fn validate(&self) -> Result<(), ShiftRuleError> {
        if self.name.trim().is_empty() {
            return Err(ShiftRuleError::NoName);
        }
        if self.members.is_empty() {
            return Err(ShiftRuleError::NoMembers);
        }
        if self.shift_micros <= 0 {
            return Err(ShiftRuleError::NonPositiveShift(self.shift_micros));
        }
        let mut seen = std::collections::HashSet::with_capacity(self.members.len());
        for m in &self.members {
            if !seen.insert(m.to_ascii_lowercase()) {
                return Err(ShiftRuleError::DuplicateMember(m.clone()));
            }
        }
        if let (Some(starts_at), Some(ends_at)) = (self.starts_at, self.ends_at)
            && ends_at <= starts_at
        {
            return Err(ShiftRuleError::EmptyValidityWindow { starts_at, ends_at });
        }
        for (index, window) in self.restrictions.iter().enumerate() {
            if let Some(&got) = window.days.iter().find(|&&d| d > 6) {
                return Err(ShiftRuleError::RestrictionDayOutOfRange {
                    field: format!("restrictions[{index}].days"),
                    got,
                });
            }
            if window.start_minute >= MINUTES_PER_DAY {
                return Err(ShiftRuleError::RestrictionMinuteOutOfRange {
                    field: format!("restrictions[{index}].start_minute"),
                    got: window.start_minute,
                    max: MINUTES_PER_DAY - 1,
                });
            }
            if window.end_minute > MINUTES_PER_DAY {
                return Err(ShiftRuleError::RestrictionMinuteOutOfRange {
                    field: format!("restrictions[{index}].end_minute"),
                    got: window.end_minute,
                    max: MINUTES_PER_DAY,
                });
            }
            if window.start_minute == window.end_minute {
                return Err(ShiftRuleError::EmptyRestriction {
                    field: format!("restrictions[{index}]"),
                    minute: window.start_minute,
                });
            }
        }
        Ok(())
    }

    /// Instant of handover number `index`, counted from the anchor. `index`
    /// may be negative: the sequence extends backwards.
    ///
    /// A handover is a wall-clock fact — "Mondays at 09:00" — so it is computed
    /// in the local calendar and converted back to an instant.
    fn boundary(&self, index: i64, tz: chrono_tz::Tz) -> Option<i64> {
        let local_anchor = to_local_micros(self.anchor_micros, tz)?;
        let offset = index.checked_mul(self.shift_micros)?;
        from_local_micros(local_anchor.checked_add(offset)?, tz)
    }

    /// Handover `-shifts` on the local clock; an out-of-calendar anchor keeps the fixed step.
    fn offset_anchor(&self, shifts: i64, tz: chrono_tz::Tz) -> i64 {
        shifts
            .checked_neg()
            .and_then(|index| self.boundary(index, tz))
            .unwrap_or_else(|| {
                self.anchor_micros
                    .saturating_sub(shifts.saturating_mul(self.shift_micros))
            })
    }

    /// Zero-based index of the shift containing `at`.
    ///
    /// Counted in local wall time, not elapsed micros: a 09:00 handover must
    /// stay at 09:00 for the people living it, so the shift straddling a DST
    /// transition is 23 or 25 hours long (`architecture/02` §9).
    ///
    /// Floor division, not truncating: truncating maps both −1 and +1 micros
    /// from the anchor to shift 0, putting the same person on two shifts.
    fn shift_index(&self, at: i64, tz: chrono_tz::Tz) -> Option<i64> {
        let local_at = to_local_micros(at, tz)?;
        let local_anchor = to_local_micros(self.anchor_micros, tz)?;
        let mut index = local_at
            .checked_sub(local_anchor)?
            .div_euclid(self.shift_micros);

        // Local counts are one out across a transition, so settle against boundary instants.
        for _ in 0..MAX_BOUNDARY_CORRECTIONS {
            if self.boundary(index, tz).is_some_and(|b| b > at) {
                index -= 1;
                continue;
            }
            if self.boundary(index + 1, tz).is_some_and(|b| b <= at) {
                index += 1;
                continue;
            }
            break;
        }
        Some(index)
    }

    /// Who holds this level at `at`, or `None` if the rotation is unusable.
    ///
    /// `None` rather than a fallback, so an unstaffed level surfaces as a
    /// coverage gap instead of a silently dropped page.
    pub fn member_at(&self, at: i64, tz: chrono_tz::Tz) -> Option<&str> {
        self.member_offset(at, 0, tz)
    }

    /// The member `offset` handovers after the one on shift at `at`.
    ///
    /// Raw arithmetic, with no absences and no covers. What a "secondary" is
    /// comes from [`Rotation::resolved_secondary_offset`] and is decided by
    /// [`next_on_call_in_slot`], the only caller entitled to decide it.
    pub fn member_offset(&self, at: i64, offset: i64, tz: chrono_tz::Tz) -> Option<&str> {
        if self.validate().is_err() {
            return None;
        }
        let len = self.members.len() as i64;
        let idx = (self.shift_index(at, tz)? + offset).rem_euclid(len);
        self.members.get(idx as usize).map(|s| s.as_str())
    }

    /// The rotation's members in ladder order at `at`: whoever is on shift
    /// first, then the person they hand over to, and so on round the cycle.
    ///
    /// The one place the cycle is unrolled. Everything that picks "the next
    /// available person" walks this list — a second copy of the arithmetic is a
    /// second chance for on-call and secondary to disagree.
    pub fn order_at(&self, at: i64, tz: chrono_tz::Tz) -> Vec<&str> {
        if self.validate().is_err() {
            return Vec::new();
        }
        let Some(index) = self.shift_index(at, tz) else {
            return Vec::new();
        };
        let len = self.members.len() as i64;
        (0..len)
            .filter_map(|offset| {
                self.members
                    .get((index + offset).rem_euclid(len) as usize)
                    .map(String::as_str)
            })
            .collect()
    }

    /// Who holds this rotation at `at`, skipping anybody who is away.
    ///
    /// The shift passes to the next person in handover order who is not away,
    /// and to nobody else. Pure in the rotation, the instant and the absence
    /// windows, so every node agrees.
    ///
    /// Only the away person's turn moves. Re-dealing the whole cycle — the
    /// model a reader first imagines — would make today's answer depend on
    /// every absence ever recorded, so one holiday in October reshuffles
    /// November. Here, marking Ana away changes only the shifts Ana would have
    /// held.
    ///
    /// `None` when everybody is away: a coverage gap, same as an empty
    /// rotation. Bounded by the member count, so it cannot spin on the paging
    /// path.
    pub fn available_member_at(
        &self,
        at: i64,
        tz: chrono_tz::Tz,
        unavailability: &[Unavailability],
    ) -> Option<&str> {
        self.order_at(at, tz)
            .into_iter()
            .find(|m| !is_unavailable(unavailability, m, at))
    }

    /// Instant at which the shift containing `at` began.
    pub fn shift_start(&self, at: i64, tz: chrono_tz::Tz) -> Option<i64> {
        if self.validate().is_err() {
            return None;
        }
        self.boundary(self.shift_index(at, tz)?, tz)
    }

    /// Instant at which the shift containing `at` ends — i.e. the next
    /// handover. Exclusive: the returned instant belongs to the next shift.
    pub fn next_handover(&self, at: i64, tz: chrono_tz::Tz) -> Option<i64> {
        if self.validate().is_err() {
            return None;
        }
        self.boundary(self.shift_index(at, tz)? + 1, tz)
    }

    /// This rule with roster `members`, keeping today's holder and every handover. [pure] [no-fail]
    pub fn with_roster(&self, members: Vec<String>, now: i64, tz: chrono_tz::Tz) -> ShiftRule {
        let key = |m: &str| m.trim().to_ascii_lowercase();
        let wanted: std::collections::HashSet<String> = members.iter().map(|m| key(m)).collect();
        let mut order: Vec<String> = self
            .order_at(now, tz)
            .into_iter()
            .filter(|m| wanted.contains(&key(m)))
            .map(str::to_string)
            .collect();
        let kept: std::collections::HashSet<String> = order.iter().map(|m| key(m)).collect();
        order.extend(members.into_iter().filter(|m| !kept.contains(&key(m))));
        // An unresolvable rule has no holder to keep, so the roster is taken as given.
        let index = match self.validate() {
            Ok(()) => self.shift_index(now, tz),
            Err(_) => None,
        };
        let len = order.len() as i64;
        if len > 0
            && let Some(index) = index
        {
            // Rotated so the anchor's turn arithmetic lands `order[0]` on the shift holding `now`.
            order.rotate_right(index.rem_euclid(len) as usize);
        }
        ShiftRule {
            members: order,
            ..self.clone()
        }
    }
}

/// How many times the local estimate may be walked towards the real boundary.
/// A DST transition moves a boundary by a couple of hours at most; the bound
/// stops a pathological zone spinning here on the paging path.
const MAX_BOUNDARY_CORRECTIONS: u8 = 4;

/// The widest DST gap any zone has used is an hour. Bounded well past that, so
/// a future rule change cannot land a handover in a hole this code refuses to
/// climb out of.
const MAX_GAP_MINUTES: i64 = 180;

/// What the wall clock in `tz` reads at instant `at`, as micros on the local
/// calendar. Subtracting two local readings is what makes a shift 23 or 25
/// hours across a transition instead of always 24.
fn to_local_micros(at: i64, tz: chrono_tz::Tz) -> Option<i64> {
    let utc = chrono::DateTime::from_timestamp_micros(at)?;
    Some(
        tz.from_utc_datetime(&utc.naive_utc())
            .naive_local()
            .and_utc()
            .timestamp_micros(),
    )
}

/// The instant at which the wall clock in `tz` reads `local`.
///
/// Two readings have no single answer, and both are handover times somebody
/// will be woken by:
///
/// - **Fall back.** The clock reads 01:30 twice; the handover is the first. The second would leave
///   the outgoing engineer on an extra hour, and both would hand over twice.
/// - **Spring forward.** The clock never reads 02:30; the handover is 03:00. Skipping it would
///   extend a shift by a whole cycle.
fn from_local_micros(local: i64, tz: chrono_tz::Tz) -> Option<i64> {
    let naive = chrono::DateTime::from_timestamp_micros(local)?.naive_utc();
    match tz.from_local_datetime(&naive) {
        LocalResult::Single(dt) => Some(dt.timestamp_micros()),
        LocalResult::Ambiguous(first, _) => Some(first.timestamp_micros()),
        LocalResult::None => (1..=MAX_GAP_MINUTES).find_map(|minutes| {
            match tz.from_local_datetime(&(naive + chrono::Duration::minutes(minutes))) {
                LocalResult::Single(dt) => Some(dt.timestamp_micros()),
                LocalResult::Ambiguous(first, _) => Some(first.timestamp_micros()),
                LocalResult::None => None,
            }
        }),
    }
}

/// Who one rotation puts on call at an instant.
///
/// One per rotation, and only a rotation produces one — so a position cannot
/// appear here because something derived it rather than because it is staffed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct OnCallPosition {
    /// The rotation's id. What a level of the escalation policy points at.
    pub rotation_id: String,
    /// The rotation's name, for a human reading a page or a calendar.
    pub rotation_name: String,
    /// Which shift rule inside it produced this answer.
    pub rule: String,
    pub user_email: String,
    /// Who takes over at the next handover.
    ///
    /// Display only — nothing pages this. It once doubled as the secondary,
    /// which is how one team got two different people both correctly labelled
    /// "the secondary".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_user_email: Option<String>,
    /// Set when a cover, rather than a shift rule, put this person here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub override_id: Option<String>,
}

pub const OVERRIDE_ROTATION_NAME: &str = "Override";

/// One person taking a bounded slice of somebody else's on-call.
///
/// `architecture/02` §5: absolute ranges, no recurrence, stored in micros. A
/// separate record rather than an edit to the member list, so deleting it
/// restores the computed result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ScheduleOverride {
    pub id: String,
    pub org_id: String,
    pub team_id: String,
    /// Which rotation is being covered.
    ///
    /// A cover stands in for one position. Covering two of them is two covers,
    /// said out loud, rather than one that silently lands the same person in
    /// both.
    pub rotation_id: String,
    /// Who is actually holding the pager for this window.
    pub user_email: String,
    /// Inclusive.
    pub start_at: i64,
    /// Exclusive, so two back-to-back overrides never both cover the instant
    /// between them — the same rule the handover boundary follows.
    pub end_at: i64,
    /// Who is being covered. Optional: "cover tonight" is a real request even
    /// when nobody has worked out whose shift tonight is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub covering_for: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub created_by: String,
    pub created_at: i64,
}

impl ScheduleOverride {
    /// Whether this cover stands over `rotation_id`.
    pub fn is_for(&self, rotation_id: &str) -> bool {
        self.rotation_id == rotation_id
    }

    /// Whether this override is the one in force at `at`.
    pub fn covers(&self, at: i64) -> bool {
        at >= self.start_at && at < self.end_at
    }

    /// Whether the override touches `[from, to)` at all — the predicate the
    /// window list and the resolved grid both filter on.
    pub fn overlaps(&self, from: i64, to: i64) -> bool {
        self.start_at < to && self.end_at > from
    }
}

/// One stretch during which a person is not to be given a shift.
///
/// Org-wide, not per team: being on holiday is a fact about a person, and
/// somebody on two teams is away from both. Per team, the window has to be
/// written twice, and forgetting the second is the exact failure this prevents
/// — a page landing on somebody who is on a beach.
///
/// Absolute micros, like an override. Recurrence is a calendar feature, and a
/// schedule that guesses which Fridays somebody meant guesses wrong at 3am.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Unavailability {
    pub id: String,
    pub org_id: String,
    /// Whose absence. Email, because email is the login.
    pub user_email: String,
    /// Inclusive.
    pub start_at: i64,
    /// Exclusive, matching every other boundary here: the end instant already
    /// belongs to the shift they are back for.
    pub end_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub created_by: String,
    pub created_at: i64,
}

impl Unavailability {
    /// Whether this window is in force at `at`.
    pub fn covers(&self, at: i64) -> bool {
        at >= self.start_at && at < self.end_at
    }

    /// Whether the window touches `[from, to)` at all.
    pub fn overlaps(&self, from: i64, to: i64) -> bool {
        self.start_at < to && self.end_at > from
    }

    pub fn is(&self, user_email: &str) -> bool {
        self.user_email
            .trim()
            .eq_ignore_ascii_case(user_email.trim())
    }
}

/// Whether `user_email` is away at `at`.
///
/// Stated once here so the resolver, the calendar and the edit-time warning
/// cannot disagree about the same window — which is how a screen promises
/// somebody will be skipped while the paging path still reaches them.
pub fn is_unavailable(unavailability: &[Unavailability], user_email: &str, at: i64) -> bool {
    unavailability
        .iter()
        .any(|u| u.covers(at) && u.is(user_email))
}

/// The override in force at `at`, or `None`.
///
/// Overrides may overlap: somebody arranging cover at 2am should not have to
/// work out what the earlier one said. The winner is the one created last —
/// `created_at` descending, `id` descending to break a tie, because two rows
/// can share a microsecond and every node must still agree. Ksuids are
/// monotonic, so the id tiebreak is "created last" too.
///
/// `architecture/02` §5's rule, stated once so nothing else has to decide it.
pub fn covering_override_for<'a>(
    overrides: &'a [ScheduleOverride],
    rotation_id: &str,
    at: i64,
) -> Option<&'a ScheduleOverride> {
    overrides
        .iter()
        .filter(|o| o.covers(at) && o.is_for(rotation_id))
        .max_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.id.cmp(&b.id))
        })
}

pub fn covering_override<'a>(
    overrides: &'a [ScheduleOverride],
    rotation_id: &str,
    at: i64,
) -> Option<&'a ScheduleOverride> {
    covering_override_for(overrides, rotation_id, at)
}

fn default_rule_name() -> String {
    DEFAULT_SHIFT_RULE_NAME.to_string()
}

/// A named position, and the only thing here that puts a person on call.
///
/// Zenduty's *schedule*, incident.io's *rota*. Resolves to exactly one person
/// at any instant — several people on call means several rotations, which is
/// what an escalation level is for.
///
/// A rotation exists because a row exists; delete it and the position is gone.
/// The `slot: String` field it replaced was a name anything could claim, so a
/// position could exist with no roster behind it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Rotation {
    pub id: String,
    /// What an escalation level names it, and what a page calls it.
    /// Renameable — levels store the id, so a typo fix cannot move who is
    /// paged.
    pub name: String,
    /// The stack. Highest priority whose restrictions match at `at` wins, and
    /// exactly one does.
    ///
    /// Follow-the-sun is several rules here, in one rotation. Two rotations
    /// are two people on call; three regional rules are one person across
    /// three timezones' working hours.
    #[serde(default)]
    pub shift_rules: Vec<ShiftRule>,
    /// Where this rotation came from. `Some("default")` marks one the system
    /// staffed when the team was created.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

impl Rotation {
    /// A rotation with one weekly rule — the simple case, and what team
    /// creation writes.
    pub fn weekly(
        id: impl Into<String>,
        name: impl Into<String>,
        members: Vec<String>,
        anchor_micros: i64,
    ) -> Self {
        Self {
            id: id.into(),
            name: name.into(),
            // Named for what it is, not for the position it happens to sit in.
            shift_rules: vec![ShiftRule::weekly(
                DEFAULT_SHIFT_RULE_NAME,
                members,
                anchor_micros,
            )],
            source: None,
        }
    }

    /// The same roster and cadence as `other`, every rule shifted `shifts`
    /// handovers earlier.
    ///
    /// This is what "create a Secondary" means, in full. The result is an
    /// ordinary rotation: no link is stored, nothing at resolution time knows
    /// the two are related, and editing either is allowed. If somebody edits
    /// one roster and not the other, `colliding_rotations` reports the clash
    /// rather than a hidden rule preventing it.
    pub fn offset_from(
        id: impl Into<String>,
        name: impl Into<String>,
        other: &Rotation,
        shifts: i64,
        tz: chrono_tz::Tz,
    ) -> Self {
        Self {
            id: id.into(),
            name: name.into(),
            shift_rules: other
                .shift_rules
                .iter()
                .map(|r| ShiftRule::offset_from(r, shifts, tz))
                .collect(),
            source: other.source.clone(),
        }
    }

    pub fn validate(&self) -> Result<(), RotationError> {
        if self.name.trim().is_empty() || self.name.chars().count() > MAX_ROTATION_NAME_CHARS {
            return Err(RotationError::NoName(self.name.clone()));
        }
        if self.shift_rules.is_empty() {
            return Err(RotationError::NoShiftRules);
        }
        for rule in &self.shift_rules {
            rule.validate().map_err(RotationError::Rule)?;
        }
        Ok(())
    }

    /// The shift rule in force at `at`.
    ///
    /// Only rules inside their validity window count — a retired rule is not a
    /// rule. Then highest priority among those whose restrictions match; ties
    /// break towards the more specific rule (one WITH restrictions beats the
    /// catch-all), then anchor order. Two equally specific rules is a
    /// configuration mistake, but it must still resolve the same everywhere
    /// rather than depending on row order.
    pub fn winning_rule(&self, at: i64, tz: chrono_tz::Tz) -> Option<&ShiftRule> {
        self.shift_rules
            .iter()
            .filter(|r| r.validate().is_ok() && r.applies_at(at, tz))
            .max_by(|a, b| {
                a.priority
                    .cmp(&b.priority)
                    .then_with(|| a.restrictions.len().cmp(&b.restrictions.len()))
                    .then_with(|| b.anchor_micros.cmp(&a.anchor_micros))
            })
    }

    /// Who holds this rotation at `at`.
    ///
    /// A cover outranks every rule, and outranks an absence. Somebody who
    /// claims a window has said they will take it, and the product must not
    /// overrule them because their leave calendar disagrees — the commonest
    /// reason for the two to overlap is that they cut a holiday short to cover.
    ///
    /// `None` is a coverage gap, reported by the sweep, never a dropped page.
    pub fn on_call(
        &self,
        overrides: &[ScheduleOverride],
        unavailability: &[Unavailability],
        at: i64,
        tz: chrono_tz::Tz,
    ) -> Option<String> {
        if let Some(ov) = covering_override_for(overrides, &self.id, at) {
            return Some(ov.user_email.clone());
        }
        self.winning_rule(at, tz)?
            .available_member_at(at, tz, unavailability)
            .map(str::to_string)
    }

    /// Who takes over at the next handover. **Display only** — see
    /// [`OnCallPosition::next_user_email`].
    pub fn next_holder(
        &self,
        unavailability: &[Unavailability],
        at: i64,
        tz: chrono_tz::Tz,
    ) -> Option<String> {
        let rule = self.winning_rule(at, tz)?;
        let next_at = rule.next_handover(at, tz)?;
        rule.available_member_at(next_at, tz, unavailability)
            .map(str::to_string)
    }

    /// Everyone on the rotation's winning rule, on shift or not.
    ///
    /// The covering person is appended when not already on the roster: a
    /// broadcast that leaves out the person holding the pager is not one. The
    /// covered engineer stays for the same reason — they are still on the team.
    ///
    /// The away are removed, which is a different judgement: a cover is a night
    /// off from a shift, an absence is not being there at all. When that empties
    /// the level the ladder advances, and `WholeTeam` below it skips the away
    /// only while someone else is left, so a page still has somewhere to go.
    /// The cover holder is never removed: a cover outranks an absence, as in [`Rotation::on_call`].
    pub fn everyone(
        &self,
        overrides: &[ScheduleOverride],
        unavailability: &[Unavailability],
        at: i64,
        tz: chrono_tz::Tz,
    ) -> Vec<String> {
        let mut out: Vec<String> = self
            .winning_rule(at, tz)
            .map(|r| r.members.clone())
            .unwrap_or_default();
        out.retain(|m| !is_unavailable(unavailability, m, at));
        if let Some(ov) = covering_override_for(overrides, &self.id, at)
            && !out.iter().any(|m| m.eq_ignore_ascii_case(&ov.user_email))
        {
            out.push(ov.user_email.clone());
        }
        out
    }

    /// The rotation's answer at `at`, as the calendar and the page both read it.
    pub fn position_at(
        &self,
        overrides: &[ScheduleOverride],
        unavailability: &[Unavailability],
        at: i64,
        tz: chrono_tz::Tz,
    ) -> Option<OnCallPosition> {
        let cover = covering_override_for(overrides, &self.id, at);
        let rule = self.winning_rule(at, tz);
        let user_email = match cover {
            Some(ov) => ov.user_email.clone(),
            None => rule?
                .available_member_at(at, tz, unavailability)
                .map(str::to_string)?,
        };
        Some(OnCallPosition {
            rotation_id: self.id.clone(),
            rotation_name: self.name.clone(),
            rule: rule
                .map(|r| r.name.clone())
                .unwrap_or_else(|| OVERRIDE_ROTATION_NAME.to_string()),
            user_email,
            next_user_email: self.next_holder(unavailability, at, tz),
            override_id: cover.map(|o| o.id.clone()),
        })
    }
}

/// Who is on call across a team, one entry per rotation.
///
/// A rotation resolving to nobody is absent from the result rather than
/// present-and-empty: that is a coverage gap, and the sweep reports it.
pub fn resolve_on_call(
    rotations: &[Rotation],
    overrides: &[ScheduleOverride],
    unavailability: &[Unavailability],
    at: i64,
    tz: chrono_tz::Tz,
) -> Vec<OnCallPosition> {
    rotations
        .iter()
        .filter(|r| r.validate().is_ok())
        .filter_map(|r| r.position_at(overrides, unavailability, at, tz))
        .collect()
}

/// Every person a team has on call, across every rotation, deduped.
///
/// For the "who would this page reach" reads, not for any level: a level names
/// one rotation.
pub fn everyone_on_call(
    rotations: &[Rotation],
    overrides: &[ScheduleOverride],
    unavailability: &[Unavailability],
    at: i64,
    tz: chrono_tz::Tz,
) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for p in resolve_on_call(rotations, overrides, unavailability, at, tz) {
        if seen.insert(p.user_email.to_ascii_lowercase()) {
            out.push(p.user_email);
        }
    }
    out
}

/// Rotations that resolve to the same person at `at`.
///
/// Two ordinary rotations can collide, so the product says so:
///
/// > ⚠ Ana is on call in both Primary and Secondary from Tue 25 Aug.
///
/// Reporting beats preventing, because it catches every cause — a roster
/// edited on one side, an anchor dragged, a cover placed on both — where a
/// stored link between two rotations would catch only the first.
pub fn colliding_rotations<'a>(
    rotations: &'a [Rotation],
    overrides: &[ScheduleOverride],
    unavailability: &[Unavailability],
    at: i64,
    tz: chrono_tz::Tz,
) -> Vec<(String, Vec<&'a Rotation>)> {
    let mut by_person: Vec<(String, Vec<&Rotation>)> = Vec::new();
    for r in rotations.iter().filter(|r| r.validate().is_ok()) {
        let Some(who) = r.on_call(overrides, unavailability, at, tz) else {
            continue;
        };
        let key = who.to_ascii_lowercase();
        match by_person.iter_mut().find(|(p, _)| *p == key) {
            Some((_, rs)) => rs.push(r),
            None => by_person.push((key, vec![r])),
        }
    }
    by_person.retain(|(_, rs)| rs.len() > 1);
    by_person
}

/// One stretch of time with one answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CoverageSegment {
    /// Which rotation this stretch resolves. A grid is drawn one rotation at a
    /// time — two rows, not one row with two answers in it.
    pub rotation_id: String,
    /// Inclusive.
    pub from: i64,
    /// Exclusive.
    pub to: i64,
    /// `None` is a coverage gap — nobody is on call for this stretch. A
    /// segment rather than a hole in the list, because a gap the caller has to
    /// infer from missing rows is a gap nobody notices.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_email: Option<String>,
    /// The layer that produced the holder, or whose rostered turn a gap leaves unfilled.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rotation: Option<String>,
    /// Set when an override produced the holder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub override_id: Option<String>,
    /// The rule's rostered member here, before absences and covers, when not `user_email`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scheduled_email: Option<String>,
}

impl CoverageSegment {
    pub fn is_gap(&self) -> bool {
        self.user_email.is_none()
    }
}

/// Who holds this rotation's pager at `at`, what put them there, and whom the roster had there.
struct Holder {
    user_email: Option<String>,
    rule: Option<String>,
    override_id: Option<String>,
    scheduled_email: Option<String>,
}

/// Why a window could not be resolved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GridError {
    /// `to` is not after `from`. An empty window is a caller mistake, not an
    /// empty answer, because the usual cause is two swapped parameters.
    InvertedWindow { from: i64, to: i64 },
    /// A caller asking for a year gets an error, not a million rows.
    WindowTooLong { micros: i64, max: i64 },
    /// A schedule shredded finely enough to blow the segment budget — dozens
    /// of restriction windows over a month. Refused rather than truncated: a
    /// truncated schedule looks like a schedule that ends.
    TooManySegments { max: usize },
}

impl std::fmt::Display for GridError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvertedWindow { from, to } => {
                write!(f, "window end {to} is not after its start {from}")
            }
            Self::WindowTooLong { micros, max } => write!(
                f,
                "window of {micros} micros is longer than the {max} micros this endpoint resolves"
            ),
            Self::TooManySegments { max } => write!(
                f,
                "this schedule resolves to more than {max} segments over that window; ask for a shorter one"
            ),
        }
    }
}

impl std::error::Error for GridError {}

/// The longest window the resolver will walk. Thirty-one days covers "this
/// month" and every 7×24 grid the UI draws; a year is a report, not a preview.
pub const MAX_GRID_MICROS: i64 = 31 * MICROS_PER_DAY;

/// The segment budget. A week of hourly restriction edges is under 400, so
/// this is loose enough that no honest schedule meets it.
pub const MAX_GRID_SEGMENTS: usize = 2_000;

/// How many handovers one rotation may contribute before the walk gives up. A
/// minute-long shift over a month would otherwise enumerate 44,640 of them on
/// the way to a `TooManySegments` it could have reached sooner.
const MAX_HANDOVERS_PER_ROTATION: usize = MAX_GRID_SEGMENTS;

/// The resolved holder across `[from, to)`, in order, with no holes.
///
/// Pure: `from` and `to` are passed in, no clock is read, and the same inputs
/// give the same segments on every node.
///
/// The walk steps over candidate boundaries rather than a fixed interval, so a
/// 30-second cover is exact and a quiet week is a few rows rather than 168
/// identical ones. Candidates are every instant the answer could change: a
/// handover, the local-time edge of a restriction window, a layer starting or
/// retiring, or an override beginning or ending. Between two of them the answer
/// is constant, so it is resolved once and equal neighbours are merged.
pub fn resolve_window(
    rotation: &Rotation,
    overrides: &[ScheduleOverride],
    unavailability: &[Unavailability],
    from: i64,
    to: i64,
    tz: chrono_tz::Tz,
) -> Result<Vec<CoverageSegment>, GridError> {
    if to <= from {
        return Err(GridError::InvertedWindow { from, to });
    }
    let span = to.checked_sub(from).unwrap_or(i64::MAX);
    if span > MAX_GRID_MICROS {
        return Err(GridError::WindowTooLong {
            micros: span,
            max: MAX_GRID_MICROS,
        });
    }

    let marks = candidate_boundaries(rotation, overrides, unavailability, from, to, tz);
    let mut segments: Vec<CoverageSegment> = Vec::new();
    for (i, &start) in marks.iter().enumerate() {
        let end = marks.get(i + 1).copied().unwrap_or(to);
        if end <= start {
            continue;
        }
        let Holder {
            user_email,
            rule,
            override_id,
            scheduled_email,
        } = holder_at(rotation, overrides, unavailability, start, tz);
        match segments.last_mut() {
            // Two candidates resolving the same way were not really a boundary, so merge them.
            Some(last)
                if last.user_email == user_email
                    && last.rotation == rule
                    && last.override_id == override_id
                    && last.scheduled_email == scheduled_email =>
            {
                last.to = end;
            }
            _ => {
                if segments.len() >= MAX_GRID_SEGMENTS {
                    return Err(GridError::TooManySegments {
                        max: MAX_GRID_SEGMENTS,
                    });
                }
                segments.push(CoverageSegment {
                    rotation_id: rotation.id.clone(),
                    from: start,
                    to: end,
                    user_email,
                    rotation: rule,
                    override_id,
                    scheduled_email,
                });
            }
        }
    }
    Ok(segments)
}

/// Who holds this rotation's pager at `at`, and what put them there.
///
/// A position with no rule of its own has no holder, which is a gap, which is
/// true.
fn holder_at(
    rotation: &Rotation,
    overrides: &[ScheduleOverride],
    unavailability: &[Unavailability],
    at: i64,
    tz: chrono_tz::Tz,
) -> Holder {
    let winner = rotation.winning_rule(at, tz);
    let rostered = winner.and_then(|r| r.member_at(at, tz)).map(str::to_string);
    let (user_email, override_id) = match covering_override_for(overrides, &rotation.id, at) {
        Some(ov) => (Some(ov.user_email.clone()), Some(ov.id.clone())),
        None => (
            winner
                .and_then(|r| r.available_member_at(at, tz, unavailability))
                .map(str::to_string),
            None,
        ),
    };
    let scheduled_email = rostered.filter(|r| user_email.as_deref() != Some(r.as_str()));
    // An away holder's gap is still the rule's turn, so the turn must keep its rule.
    let rule = if override_id.is_some() || user_email.is_some() || scheduled_email.is_some() {
        winner.map(|r| r.name.clone())
    } else {
        None
    };
    Holder {
        user_email,
        rule,
        override_id,
        scheduled_email,
    }
}

/// Every instant in `[from, to)` at which the answer could change, sorted and
/// deduplicated, always beginning with `from`.
pub(super) fn candidate_boundaries(
    rotation: &Rotation,
    overrides: &[ScheduleOverride],
    unavailability: &[Unavailability],
    from: i64,
    to: i64,
    tz: chrono_tz::Tz,
) -> Vec<i64> {
    let mut marks = vec![from];
    let push = |m: i64, marks: &mut Vec<i64>| {
        if m > from && m < to {
            marks.push(m);
        }
    };

    for ov in overrides {
        if !ov.overlaps(from, to) || !ov.is_for(&rotation.id) {
            continue;
        }
        push(ov.start_at, &mut marks);
        push(ov.end_at, &mut marks);
    }

    // An absence hands the pager over and takes it back, so both edges change the answer.
    for u in unavailability {
        if !u.overlaps(from, to) {
            continue;
        }
        push(u.start_at, &mut marks);
        push(u.end_at, &mut marks);
    }

    for r in &rotation.shift_rules {
        if r.validate().is_err() {
            continue;
        }
        if let Some(s) = r.starts_at {
            push(s, &mut marks);
        }
        if let Some(e) = r.ends_at {
            push(e, &mut marks);
        }
        // Boundaries are monotonic (see `shift_index`), so walking forwards terminates.
        let mut cursor = from;
        for _ in 0..MAX_HANDOVERS_PER_ROTATION {
            let Some(next) = r.next_handover(cursor, tz) else {
                break;
            };
            if next >= to || next <= cursor {
                break;
            }
            marks.push(next);
            cursor = next;
        }
        restriction_boundaries(r, from, to, tz, &mut marks);
    }

    marks.sort_unstable();
    marks.dedup();
    marks
}

/// The local-wall-clock edges of a rotation's restriction windows.
///
/// Computed per local day rather than by stepping in elapsed micros, for the
/// same reason handovers are (§9): a day that gains or loses an hour must
/// still open its 09:00 window at 09:00.
fn restriction_boundaries(
    r: &ShiftRule,
    from: i64,
    to: i64,
    tz: chrono_tz::Tz,
    marks: &mut Vec<i64>,
) {
    if r.restrictions.is_empty() {
        return;
    }
    let Some(local_from) = to_local_micros(from, tz) else {
        return;
    };
    // Start a day early: a window that wraps midnight opens on the previous local day.
    let first_midnight = local_from.div_euclid(MICROS_PER_DAY) * MICROS_PER_DAY - MICROS_PER_DAY;
    // The span is bounded; +3 covers a leading day, a trailing partial day and an offset shift.
    let days = (to - from).div_euclid(MICROS_PER_DAY) + 3;
    for day in 0..days {
        let midnight = first_midnight + day * MICROS_PER_DAY;
        for w in &r.restrictions {
            for minute in [w.start_minute as i64, w.end_minute as i64] {
                if let Some(edge) = from_local_micros(midnight + minute * MICROS_PER_MINUTE, tz)
                    && edge > from
                    && edge < to
                {
                    marks.push(edge);
                }
            }
        }
    }
}

// The resolver already refuses to page an absent person; catching it at edit time is the feature.

/// One shift a rotation's own order would give to somebody who is away.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AwayShift {
    /// Which rotation would hand it over.
    pub rotation_id: String,
    /// Its name, for the sentence a human reads.
    pub rotation: String,
    /// Which shift rule inside it.
    pub rule: String,
    /// Who the handover order names.
    pub user_email: String,
    /// The stretch of their shift that lands inside the absence. Inclusive.
    pub from: i64,
    /// Exclusive.
    pub to: i64,
    /// Who the skip passes it to. `None` means everybody in that rotation is
    /// away for it, which is a coverage gap and is reported as one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub covered_by: Option<String>,
}

/// How many away shifts one look-ahead will report. A rota that trips this many
/// has one problem, not forty, and the caller wants the first few.
pub const MAX_AWAY_SHIFTS: usize = 50;

/// Shifts in `[from, to)` that a rotation would hand to somebody who is away.
///
/// Reported even though the resolver skips them: the resolver says who gets
/// paged tonight, this says the schedule somebody just saved does not mean what
/// they think.
///
/// Only where the layer would actually be in force — a restricted layer that
/// loses the slot hands nobody anything, and warning about it trains people to
/// ignore the warning.
pub fn away_assignments(
    rotations: &[Rotation],
    unavailability: &[Unavailability],
    from: i64,
    to: i64,
    tz: chrono_tz::Tz,
    limit: usize,
) -> Vec<AwayShift> {
    let mut out = Vec::new();
    if to <= from || limit == 0 || unavailability.is_empty() {
        return out;
    }
    for rotation in rotations.iter().filter(|r| r.validate().is_ok()) {
        for r in &rotation.shift_rules {
            if r.validate().is_err() {
                continue;
            }
            let mut cursor = from;
            for _ in 0..MAX_HANDOVERS_PER_ROTATION {
                if cursor >= to || out.len() >= limit {
                    break;
                }
                let Some(shift_end) = r.next_handover(cursor, tz) else {
                    break;
                };
                let (start, end) = (cursor.max(from), shift_end.min(to));
                // Monotonic by construction; the guard stops a pathological zone pinning the loop.
                if shift_end <= cursor {
                    break;
                }
                cursor = shift_end;
                if end <= start {
                    continue;
                }
                let Some(holder) = r.member_at(start, tz) else {
                    continue;
                };
                for u in unavailability
                    .iter()
                    .filter(|u| u.is(holder) && u.overlaps(start, end))
                {
                    let (overlap_from, overlap_to) = (u.start_at.max(start), u.end_at.min(end));
                    // A losing rule hands nobody anything, and false warnings get ignored.
                    if rotation
                        .winning_rule(overlap_from, tz)
                        .is_none_or(|w| w.name != r.name)
                    {
                        continue;
                    }
                    if out.len() >= limit {
                        break;
                    }
                    out.push(AwayShift {
                        rotation_id: rotation.id.clone(),
                        rotation: rotation.name.clone(),
                        rule: r.name.clone(),
                        user_email: holder.to_string(),
                        from: overlap_from,
                        to: overlap_to,
                        covered_by: r
                            .available_member_at(overlap_from, tz, unavailability)
                            .map(str::to_string),
                    });
                }
            }
        }
    }
    // Soonest first, then stable, so two reads of an unchanged schedule agree.
    out.sort_by(|a, b| {
        a.from
            .cmp(&b.from)
            .then_with(|| a.rotation.cmp(&b.rotation))
            .then_with(|| a.rule.cmp(&b.rule))
            .then_with(|| a.user_email.cmp(&b.user_email))
    });
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const ANCHOR: i64 = 1_700_000_000_000_000;
    /// The zone the plain-rotation tests use; DST cases name their own.
    const TZ: chrono_tz::Tz = chrono_tz::UTC;

    /// A bare shift rule. Most of this suite is about the shift maths — index,
    /// handover boundary, DST — which lives on the rule, not the rotation.
    fn weekly(members: &[&str]) -> ShiftRule {
        ShiftRule::weekly(
            "Primary",
            members.iter().map(|s| s.to_string()).collect(),
            ANCHOR,
        )
    }

    /// A rotation with one rule, for the tests that are about a *position*.
    fn rota(id: &str, members: &[&str]) -> Rotation {
        Rotation::weekly(
            id,
            "Primary",
            members.iter().map(|s| s.to_string()).collect(),
            ANCHOR,
        )
    }

    #[test]
    fn test_first_shift_belongs_to_the_first_member() {
        let r = weekly(&["ana@o2.ai", "bob@o2.ai"]);
        assert_eq!(r.member_at(ANCHOR, TZ), Some("ana@o2.ai"));
        assert_eq!(r.member_at(ANCHOR + MICROS_PER_DAY, TZ), Some("ana@o2.ai"));
    }

    /// The handover instant belongs to the INCOMING person. An inclusive upper
    /// bound would leave the outgoing engineer on call one extra microsecond,
    /// and page both of them for the same alert.
    #[test]
    fn test_handover_boundary_is_exclusive() {
        let r = weekly(&["ana@o2.ai", "bob@o2.ai"]);
        assert_eq!(
            r.member_at(ANCHOR + MICROS_PER_WEEK - 1, TZ),
            Some("ana@o2.ai")
        );
        assert_eq!(r.member_at(ANCHOR + MICROS_PER_WEEK, TZ), Some("bob@o2.ai"));
    }

    #[test]
    fn test_rotation_wraps_around() {
        let r = weekly(&["ana@o2.ai", "bob@o2.ai", "cara@o2.ai"]);
        let expected = ["ana@o2.ai", "bob@o2.ai", "cara@o2.ai"];
        for week in 0..9i64 {
            assert_eq!(
                r.member_at(ANCHOR + week * MICROS_PER_WEEK, TZ),
                Some(expected[(week % 3) as usize]),
                "week {week}"
            );
        }
    }

    /// Truncating division would map -1 micros and +1 micros to the same
    /// shift, putting one person on call for two consecutive shifts.
    #[test]
    fn test_instants_before_the_anchor_walk_backwards() {
        let r = weekly(&["ana@o2.ai", "bob@o2.ai"]);
        assert_eq!(r.member_at(ANCHOR - 1, TZ), Some("bob@o2.ai"));
        assert_eq!(r.member_at(ANCHOR - MICROS_PER_WEEK, TZ), Some("bob@o2.ai"));
        assert_eq!(
            r.member_at(ANCHOR - MICROS_PER_WEEK - 1, TZ),
            Some("ana@o2.ai")
        );
    }

    #[test]
    fn test_single_member_is_always_on_call() {
        let r = weekly(&["ana@o2.ai"]);
        for offset in [-MICROS_PER_WEEK, 0, MICROS_PER_DAY, 99 * MICROS_PER_WEEK] {
            assert_eq!(r.member_at(ANCHOR + offset, TZ), Some("ana@o2.ai"));
        }
    }

    #[test]
    fn test_shift_start_and_next_handover_bracket_the_instant() {
        let r = weekly(&["ana@o2.ai", "bob@o2.ai"]);
        let at = ANCHOR + MICROS_PER_WEEK + 3 * MICROS_PER_HOUR;
        let start = r.shift_start(at, TZ).unwrap();
        let end = r.next_handover(at, TZ).unwrap();
        assert_eq!(start, ANCHOR + MICROS_PER_WEEK);
        assert_eq!(end, ANCHOR + 2 * MICROS_PER_WEEK);
        assert!(start <= at && at < end);
    }

    #[test]
    fn test_next_handover_hands_over_to_the_next_member() {
        let r = weekly(&["ana@o2.ai", "bob@o2.ai"]);
        let at = ANCHOR + MICROS_PER_DAY;
        let handover = r.next_handover(at, TZ).unwrap();
        assert_eq!(r.member_at(handover - 1, TZ), Some("ana@o2.ai"));
        assert_eq!(r.member_at(handover, TZ), Some("bob@o2.ai"));
    }

    #[test]
    fn test_arbitrary_shift_lengths_resolve() {
        let r = ShiftRule {
            name: "Primary".into(),
            members: vec!["ana@o2.ai".into(), "bob@o2.ai".into()],
            shift_micros: 8 * MICROS_PER_HOUR,
            anchor_micros: ANCHOR,
            priority: 0,
            restrictions: vec![],
            starts_at: None,
            ends_at: None,
        };
        assert_eq!(r.member_at(ANCHOR, TZ), Some("ana@o2.ai"));
        assert_eq!(
            r.member_at(ANCHOR + 8 * MICROS_PER_HOUR, TZ),
            Some("bob@o2.ai")
        );
        assert_eq!(
            r.member_at(ANCHOR + 16 * MICROS_PER_HOUR, TZ),
            Some("ana@o2.ai")
        );
    }

    #[test]
    fn test_validate_rejects_unusable_rotations() {
        let mut r = weekly(&[]);
        assert_eq!(r.validate(), Err(ShiftRuleError::NoMembers));

        r = weekly(&["ana@o2.ai"]);
        r.shift_micros = 0;
        assert_eq!(r.validate(), Err(ShiftRuleError::NonPositiveShift(0)));
        r.shift_micros = -1;
        assert_eq!(r.validate(), Err(ShiftRuleError::NonPositiveShift(-1)));

        r = weekly(&["ana@o2.ai", "ANA@o2.ai"]);
        assert_eq!(
            r.validate(),
            Err(ShiftRuleError::DuplicateMember("ANA@o2.ai".into())),
            "duplicates must be caught case-insensitively"
        );

        r = weekly(&["ana@o2.ai"]);
        r.name = "  ".into();
        assert_eq!(r.validate(), Err(ShiftRuleError::NoName));
    }

    /// An unusable rotation must resolve to nobody. Falling back to
    /// `members[0]` would page a person the schedule never selected.
    #[test]
    fn test_invalid_rotation_resolves_to_nobody() {
        let empty = weekly(&[]);
        assert_eq!(empty.member_at(ANCHOR, TZ), None);
        assert_eq!(empty.shift_start(ANCHOR, TZ), None);
        assert_eq!(empty.next_handover(ANCHOR, TZ), None);

        let mut zero = weekly(&["ana@o2.ai"]);
        zero.shift_micros = 0;
        assert_eq!(zero.member_at(ANCHOR, TZ), None, "must not divide by zero");
    }

    /// An unusable rotation resolves to nobody, which is visible, rather than
    /// to `members[0]`, which would page someone the schedule never selected.
    #[test]
    fn test_a_broken_rotation_staffs_nobody() {
        let rotations = vec![ShiftRule::weekly("Primary", vec![], ANCHOR)];
        assert!(resolve_on_call(&[of(&rotations)], &[], &[], ANCHOR, chrono_tz::UTC).is_empty());
        assert_eq!(
            on_call_now(&rotations, &[], &[], ANCHOR, chrono_tz::UTC),
            None
        );
        assert_eq!(
            of(&rotations).next_holder(&[], ANCHOR, chrono_tz::UTC),
            None
        );
        assert!(
            of(&rotations)
                .everyone(&[], &[], ANCHOR, chrono_tz::UTC)
                .is_empty()
        );
    }

    #[test]
    fn test_round_trips_through_json() {
        let r = weekly(&["ana@o2.ai", "bob@o2.ai"]);
        let json = serde_json::to_string(&r).unwrap();
        let back: ShiftRule = serde_json::from_str(&json).unwrap();
        assert_eq!(back, r);
    }

    // ── Layers ──────────────────────────────────────────────────────────────

    const IST: chrono_tz::Tz = chrono_tz::Asia::Kolkata;

    /// Micros for a local wall-clock instant in `tz`.
    fn local(tz: chrono_tz::Tz, y: i32, m: u32, d: u32, h: u32, min: u32) -> i64 {
        use chrono::TimeZone;
        tz.with_ymd_and_hms(y, m, d, h, min, 0)
            .unwrap()
            .timestamp_micros()
    }

    fn window(days: &[u8], start: u32, end: u32) -> TimeWindow {
        TimeWindow {
            days: days.to_vec(),
            start_minute: start,
            end_minute: end,
        }
    }

    fn layer(
        name: &str,
        members: &[&str],
        priority: i32,
        restrictions: Vec<TimeWindow>,
    ) -> ShiftRule {
        ShiftRule {
            name: name.to_string(),
            members: members.iter().map(|s| s.to_string()).collect(),
            shift_micros: MICROS_PER_WEEK,
            anchor_micros: ANCHOR,
            priority,
            restrictions,
            starts_at: None,
            ends_at: None,
        }
    }

    /// The id every single-rotation test uses, so a cover and the rotation it
    /// covers agree without each test saying so.
    const R1: &str = "rot_1";

    /// Wrap a stack of rules into one rotation.
    ///
    /// Most of this suite is about how rules combine — priority, restrictions,
    /// validity, DST — and those questions did not change when rotations became
    /// objects. The tests just need a position to ask about.
    fn of(rules: &[ShiftRule]) -> Rotation {
        Rotation {
            id: R1.to_string(),
            name: "Primary".to_string(),
            shift_rules: rules.to_vec(),
            source: None,
        }
    }

    fn on_call_now(
        rules: &[ShiftRule],
        overrides: &[ScheduleOverride],
        unavailability: &[Unavailability],
        at: i64,
        tz: chrono_tz::Tz,
    ) -> Option<String> {
        of(rules).on_call(overrides, unavailability, at, tz)
    }

    fn resolve_grid(
        rules: &[ShiftRule],
        overrides: &[ScheduleOverride],
        unavailability: &[Unavailability],
        from: i64,
        to: i64,
        tz: chrono_tz::Tz,
    ) -> Result<Vec<CoverageSegment>, GridError> {
        resolve_window(&of(rules), overrides, unavailability, from, to, tz)
    }

    /// 2026-08-10 is a Monday; 2026-08-15 a Saturday.
    #[test]
    fn test_window_matches_local_days_and_hours() {
        let weekday_office = window(&[0, 1, 2, 3, 4], 9 * 60, 17 * 60);
        assert!(weekday_office.contains(local(IST, 2026, 8, 10, 10, 0), IST));
        assert!(!weekday_office.contains(local(IST, 2026, 8, 10, 8, 59), IST));
        assert!(
            !weekday_office.contains(local(IST, 2026, 8, 10, 17, 0), IST),
            "end is exclusive"
        );
        assert!(
            !weekday_office.contains(local(IST, 2026, 8, 15, 10, 0), IST),
            "Saturday"
        );
    }

    /// The window is local wall time, so the same instant matches or not
    /// depending on the schedule's zone — the entire point of follow-the-sun.
    #[test]
    fn test_window_is_evaluated_in_the_schedules_timezone() {
        let office = window(&[], 9 * 60, 17 * 60);
        let at = local(IST, 2026, 8, 10, 10, 0); // 10:00 IST == 04:30 UTC
        assert!(office.contains(at, IST));
        assert!(!office.contains(at, chrono_tz::UTC));
    }

    /// A 22:00–06:00 night shift is one window, not two. Splitting it would
    /// make the common case the awkward one.
    #[test]
    fn test_window_can_wrap_midnight() {
        let night = window(&[], 22 * 60, 6 * 60);
        assert!(night.contains(local(IST, 2026, 8, 10, 23, 30), IST));
        assert!(night.contains(local(IST, 2026, 8, 11, 2, 0), IST));
        assert!(!night.contains(local(IST, 2026, 8, 11, 7, 0), IST));
    }

    /// The early-morning half of a wrapped window belongs to the PREVIOUS
    /// day's shift: somebody covering "Friday nights" is still on at 02:00 on
    /// Saturday.
    #[test]
    fn test_wrapped_window_counts_the_shifts_starting_day() {
        let friday_night = window(&[4], 22 * 60, 6 * 60);
        assert!(
            friday_night.contains(local(IST, 2026, 8, 14, 23, 0), IST),
            "Fri 23:00"
        );
        assert!(
            friday_night.contains(local(IST, 2026, 8, 15, 2, 0), IST),
            "Sat 02:00 is Fri's shift"
        );
        assert!(
            !friday_night.contains(local(IST, 2026, 8, 15, 23, 0), IST),
            "Sat 23:00 is not"
        );
    }

    #[test]
    fn test_a_rotation_with_no_restrictions_always_applies() {
        let r = weekly(&["ana@o2.ai"]);
        assert!(r.applies_at(local(IST, 2026, 8, 15, 3, 0), IST));
    }

    /// Follow-the-sun: a restricted layer covers its hours, and the
    /// unrestricted catch-all covers everything nobody claimed.
    #[test]
    fn test_restricted_layer_wins_inside_its_window_and_yields_outside() {
        let rotations = vec![
            layer("Primary", &["catchall@o2.ai"], 0, vec![]),
            layer(
                "Primary",
                &["india@o2.ai"],
                10,
                vec![window(&[0, 1, 2, 3, 4], 9 * 60, 17 * 60)],
            ),
        ];
        let office = local(IST, 2026, 8, 10, 11, 0);
        let night = local(IST, 2026, 8, 10, 23, 0);

        assert_eq!(
            on_call_now(&rotations, &[], &[], office, IST).unwrap(),
            "india@o2.ai"
        );
        assert_eq!(
            on_call_now(&rotations, &[], &[], night, IST).unwrap(),
            "catchall@o2.ai"
        );
    }

    /// Three restricted layers over one catch-all, which is what
    /// follow-the-sun actually is.
    #[test]
    fn test_three_region_follow_the_sun() {
        let rotations = vec![
            layer("Primary", &["catchall@o2.ai"], 0, vec![]),
            layer(
                "Primary",
                &["apac@o2.ai"],
                10,
                vec![window(&[], 6 * 60, 14 * 60)],
            ),
            layer(
                "Primary",
                &["emea@o2.ai"],
                10,
                vec![window(&[], 14 * 60, 22 * 60)],
            ),
            layer(
                "Primary",
                &["amer@o2.ai"],
                10,
                vec![window(&[], 22 * 60, 6 * 60)],
            ),
        ];
        for (hour, expected) in [
            (8, "apac@o2.ai"),
            (16, "emea@o2.ai"),
            (23, "amer@o2.ai"),
            (3, "amer@o2.ai"),
        ] {
            let at = local(IST, 2026, 8, 10, hour, 0);
            assert_eq!(
                on_call_now(&rotations, &[], &[], at, IST).unwrap(),
                expected,
                "hour {hour}"
            );
        }
    }

    /// Priority is explicit, not positional: reordering the list must not
    /// change who is paged.
    #[test]
    fn test_priority_decides_not_list_order() {
        let low = layer("Primary", &["low@o2.ai"], 1, vec![window(&[], 0, 1440)]);
        let high = layer("Primary", &["high@o2.ai"], 5, vec![window(&[], 0, 1440)]);
        let at = local(IST, 2026, 8, 10, 12, 0);

        let forward = on_call_now(&[low.clone(), high.clone()], &[], &[], at, IST);
        let reverse = on_call_now(&[high, low], &[], &[], at, IST);
        assert_eq!(forward.as_deref(), Some("high@o2.ai"));
        assert_eq!(forward, reverse);
    }

    /// At equal priority the more specific rotation wins, so a catch-all
    /// never shadows a layer somebody deliberately restricted.
    #[test]
    fn test_a_restricted_layer_beats_the_catch_all_at_equal_priority() {
        let rotations = vec![
            layer("Primary", &["catchall@o2.ai"], 0, vec![]),
            layer(
                "Primary",
                &["office@o2.ai"],
                0,
                vec![window(&[], 9 * 60, 17 * 60)],
            ),
        ];
        assert_eq!(
            on_call_now(&rotations, &[], &[], local(IST, 2026, 8, 10, 12, 0), IST).unwrap(),
            "office@o2.ai"
        );
    }

    /// Restrictions are ORed: "weekday mornings or weekend afternoons" is two
    /// windows and matching either is enough.
    #[test]
    fn test_multiple_windows_are_ored() {
        let r = layer(
            "Primary",
            &["ana@o2.ai"],
            0,
            vec![
                window(&[0, 1, 2, 3, 4], 9 * 60, 12 * 60),
                window(&[5, 6], 13 * 60, 18 * 60),
            ],
        );
        assert!(
            r.applies_at(local(IST, 2026, 8, 10, 10, 0), IST),
            "weekday morning"
        );
        assert!(
            r.applies_at(local(IST, 2026, 8, 15, 14, 0), IST),
            "weekend afternoon"
        );
        assert!(
            !r.applies_at(local(IST, 2026, 8, 10, 14, 0), IST),
            "weekday afternoon"
        );
    }

    /// A level whose every layer is out of window is a coverage gap, not a
    /// silent fallback to somebody else's rotation.
    #[test]
    fn test_a_level_with_no_applicable_layer_is_absent() {
        let rotations = vec![layer(
            "Primary",
            &["office@o2.ai"],
            0,
            vec![window(&[0, 1, 2, 3, 4], 9 * 60, 17 * 60)],
        )];
        let saturday = local(IST, 2026, 8, 15, 12, 0);
        assert!(on_call_now(&rotations, &[], &[], saturday, IST).is_none());
        assert!(resolve_on_call(&[of(&rotations)], &[], &[], saturday, IST).is_empty());
    }

    /// DST: New York moves its clock, and a 09:00-local window must stay at
    /// 09:00 local on both sides rather than drifting by an hour in UTC.
    #[test]
    fn test_window_follows_local_time_across_dst() {
        let ny = chrono_tz::America::New_York;
        let office = window(&[], 9 * 60, 17 * 60);
        // 2026-03-08 is the US spring-forward date.
        assert!(
            office.contains(local(ny, 2026, 3, 7, 10, 0), ny),
            "before DST"
        );
        assert!(
            office.contains(local(ny, 2026, 3, 9, 10, 0), ny),
            "after DST"
        );
        assert!(!office.contains(local(ny, 2026, 3, 9, 8, 0), ny));
    }

    #[test]
    fn test_layer_round_trips_through_json() {
        let r = layer(
            "Primary",
            &["ana@o2.ai"],
            7,
            vec![window(&[0, 4], 540, 1020)],
        );
        let back: ShiftRule = serde_json::from_str(&serde_json::to_string(&r).unwrap()).unwrap();
        assert_eq!(back, r);
    }

    // §9: a handover is anchored to local wall-clock, so elapsed micros move it by an hour.

    const NY: chrono_tz::Tz = chrono_tz::America::New_York;
    /// US spring forward: 2026-03-08, 02:00 → 03:00 local.
    /// US fall back: 2026-11-01, 02:00 → 01:00 local.
    const HOUR: i64 = MICROS_PER_HOUR;

    fn daily(members: &[&str], anchor: i64) -> ShiftRule {
        ShiftRule {
            name: "On-call rotation".into(),
            members: members.iter().map(|s| s.to_string()).collect(),
            shift_micros: MICROS_PER_DAY,
            anchor_micros: anchor,
            priority: 0,
            restrictions: vec![],
            starts_at: None,
            ends_at: None,
        }
    }

    /// The handover keeps its local hour, so the week containing the
    /// spring-forward Sunday is 167 hours rather than 168.
    #[test]
    fn test_a_weekly_handover_keeps_its_local_hour_across_spring_forward() {
        let anchor = local(NY, 2026, 3, 2, 9, 0);
        let r = ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into(), "bob@o2.ai".into()],
            anchor,
        );

        let handover = r.next_handover(anchor + HOUR, NY).unwrap();
        assert_eq!(
            handover,
            local(NY, 2026, 3, 9, 9, 0),
            "the Monday handover must still be at 09:00 local, not 08:00"
        );
        assert_eq!(
            handover - anchor,
            167 * HOUR,
            "the week that loses an hour is 167 hours long"
        );
        assert_eq!(r.member_at(handover - 1, NY), Some("ana@o2.ai"));
        assert_eq!(r.member_at(handover, NY), Some("bob@o2.ai"));
    }

    /// The mirror case: the week containing the fall-back Sunday is 169 hours,
    /// and the handover is still at 09:00 local.
    #[test]
    fn test_a_weekly_handover_keeps_its_local_hour_across_fall_back() {
        let anchor = local(NY, 2026, 10, 26, 9, 0);
        let r = ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into(), "bob@o2.ai".into()],
            anchor,
        );

        let handover = r.next_handover(anchor + HOUR, NY).unwrap();
        assert_eq!(
            handover,
            local(NY, 2026, 11, 2, 9, 0),
            "the Monday handover must still be at 09:00 local, not 10:00"
        );
        assert_eq!(
            handover - anchor,
            169 * HOUR,
            "the week that gains an hour is 169 hours long"
        );
        assert_eq!(r.member_at(handover - 1, NY), Some("ana@o2.ai"));
        assert_eq!(r.member_at(handover, NY), Some("bob@o2.ai"));
    }

    /// A 02:30 handover on the spring-forward morning names a time the clock
    /// never reads. It happens at 03:00 — skipping it would hand somebody an
    /// extra day of on-call.
    #[test]
    fn test_a_handover_inside_the_skipped_hour_fires_when_the_clock_reaches_it() {
        let anchor = local(NY, 2026, 3, 5, 2, 30);
        let r = daily(&["ana@o2.ai", "bob@o2.ai", "cara@o2.ai"], anchor);

        // The shift begun on the 7th ends on the 8th, at the first instant the clock exists again.
        let at = local(NY, 2026, 3, 7, 12, 0);
        let handover = r.next_handover(at, NY).unwrap();
        assert_eq!(handover, local(NY, 2026, 3, 8, 3, 0));
        assert_eq!(
            handover - r.shift_start(at, NY).unwrap(),
            23 * HOUR + 30 * MICROS_PER_MINUTE,
            "the shift across the gap is half an hour short of a day"
        );

        let before = r.member_at(handover - 1, NY).unwrap().to_string();
        assert_ne!(
            r.member_at(handover, NY).unwrap(),
            before,
            "the handover must still happen exactly once, at that instant"
        );
    }

    /// A 01:30 handover on the fall-back morning names a time the clock reads
    /// twice. It happens at the first, once — handing over again an hour later
    /// would page the outgoing engineer for somebody else's shift.
    #[test]
    fn test_a_handover_inside_the_repeated_hour_happens_only_once() {
        let anchor = local(NY, 2026, 10, 30, 1, 30);
        let r = daily(&["ana@o2.ai", "bob@o2.ai", "cara@o2.ai"], anchor);

        let at = local(NY, 2026, 10, 31, 12, 0);
        let handover = r.next_handover(at, NY).unwrap();
        // 01:30 EDT, the first time the clock reads it.
        assert_eq!(handover, anchor + 2 * MICROS_PER_DAY);

        let incoming = r.member_at(handover, NY).unwrap().to_string();
        // The local clock goes backwards through the repeated hour; the person on call must not.
        for minutes in 0..120i64 {
            assert_eq!(
                r.member_at(handover + minutes * MICROS_PER_MINUTE, NY),
                Some(incoming.as_str()),
                "{minutes} minutes after the handover the rotation stepped back"
            );
        }
        assert_eq!(
            r.next_handover(handover, NY).unwrap() - handover,
            25 * HOUR,
            "the day that gains an hour is 25 hours long"
        );
    }

    /// Shift boundaries must keep advancing while the local clock repeats
    /// itself, or a page lands on whoever the reversal happens to select.
    #[test]
    fn test_shift_boundaries_are_monotonic_through_both_transitions() {
        for (anchor, from, hours) in [
            (
                local(NY, 2026, 3, 5, 2, 30),
                local(NY, 2026, 3, 6, 0, 0),
                96,
            ),
            (
                local(NY, 2026, 10, 30, 1, 30),
                local(NY, 2026, 10, 31, 0, 0),
                96,
            ),
        ] {
            let r = daily(&["ana@o2.ai", "bob@o2.ai", "cara@o2.ai"], anchor);
            let mut last_start = i64::MIN;
            for hour in 0..hours {
                let at = from + hour * HOUR;
                let start = r.shift_start(at, NY).unwrap();
                let end = r.next_handover(at, NY).unwrap();
                assert!(start <= at && at < end, "hour {hour} is outside its shift");
                assert!(
                    start >= last_start,
                    "hour {hour} moved a boundary backwards"
                );
                last_start = start;
            }
        }
    }

    /// Old schedules carry neither field; they must load as unrestricted
    /// rather than failing to parse.
    #[test]
    fn test_a_rotation_without_layer_fields_still_parses() {
        let json = r#"{"members":["ana@o2.ai"],"shift_micros":604800000000,"anchor_micros":0}"#;
        let r: ShiftRule = serde_json::from_str(json).unwrap();
        assert_eq!(r.priority, 0);
        assert!(r.restrictions.is_empty());
        assert!(r.starts_at.is_none() && r.ends_at.is_none());
        assert!(r.applies_at(ANCHOR, IST));
    }

    // §3b: without a validity window, winding a layer down deletes who covered those hours.

    fn retirable(name: &str, member: &str, priority: i32) -> ShiftRule {
        ShiftRule {
            name: name.into(),
            members: vec![member.into()],
            shift_micros: MICROS_PER_WEEK,
            anchor_micros: ANCHOR,
            priority,
            restrictions: vec![],
            starts_at: None,
            ends_at: None,
        }
    }

    #[test]
    fn test_a_layer_outside_its_validity_window_does_not_apply() {
        let mut r = retirable("Weekends", "bob@o2.ai", 0);
        r.starts_at = Some(ANCHOR);
        r.ends_at = Some(ANCHOR + 4 * MICROS_PER_WEEK);

        assert!(!r.in_effect_at(ANCHOR - 1), "before it starts");
        assert!(r.in_effect_at(ANCHOR), "the start instant is inside");
        assert!(r.in_effect_at(ANCHOR + 4 * MICROS_PER_WEEK - 1));
        assert!(
            !r.in_effect_at(ANCHOR + 4 * MICROS_PER_WEEK),
            "the end instant already belongs to whatever takes over"
        );
        // And the restriction check agrees, which is what the resolver reads.
        assert!(!r.applies_at(ANCHOR - 1, TZ));
        assert!(r.applies_at(ANCHOR, TZ));
    }

    #[test]
    fn test_an_open_ended_validity_window_is_always_in_effect() {
        let r = retirable("Base", "ana@o2.ai", 0);
        for at in [i64::MIN / 2, 0, ANCHOR, i64::MAX / 2] {
            assert!(r.in_effect_at(at), "{at}");
        }
    }

    /// The point of the field: a retired layer stops paging and the layer
    /// underneath takes the hours back. Retiring must not be a coverage gap in
    /// disguise.
    #[test]
    fn test_retiring_a_layer_hands_its_hours_back_to_the_one_underneath() {
        let retired_at = ANCHOR + 4 * MICROS_PER_WEEK;
        let mut weekend = retirable("Weekends", "bob@o2.ai", 10);
        weekend.ends_at = Some(retired_at);
        let rotations = vec![retirable("Base", "ana@o2.ai", 0), weekend];

        assert_eq!(
            on_call_now(&rotations, &[], &[], retired_at - 1, TZ).as_deref(),
            Some("bob@o2.ai")
        );
        assert_eq!(
            on_call_now(&rotations, &[], &[], retired_at, TZ).as_deref(),
            Some("ana@o2.ai"),
            "the base layer takes the hours back the moment the top one retires"
        );
    }

    /// Precedence is unchanged by the new field: the highest priority still
    /// wins among the layers that are actually live.
    #[test]
    fn test_validity_windows_do_not_disturb_priority() {
        let mut early = retirable("Early", "early@o2.ai", 5);
        early.ends_at = Some(ANCHOR + MICROS_PER_WEEK);
        let mut late = retirable("Late", "late@o2.ai", 5);
        late.starts_at = Some(ANCHOR + MICROS_PER_WEEK);
        let rotations = vec![retirable("Base", "base@o2.ai", 0), early, late];

        for (at, expected) in [
            (ANCHOR, "early@o2.ai"),
            (ANCHOR + MICROS_PER_WEEK, "late@o2.ai"),
        ] {
            assert_eq!(
                on_call_now(&rotations, &[], &[], at, TZ).as_deref(),
                Some(expected)
            );
        }
    }

    /// Both layers retired and nothing underneath: a coverage gap, surfaced,
    /// not a silent fallback to whoever used to be on the retired layer.
    #[test]
    fn test_a_schedule_of_only_retired_layers_staffs_nobody() {
        let mut r = retirable("Old", "ana@o2.ai", 0);
        r.ends_at = Some(ANCHOR);
        assert_eq!(on_call_now(&[r], &[], &[], ANCHOR, TZ), None);
    }

    #[test]
    fn test_a_validity_window_that_ends_before_it_starts_is_refused() {
        let mut r = retirable("Impossible", "ana@o2.ai", 0);
        r.starts_at = Some(ANCHOR);
        r.ends_at = Some(ANCHOR);
        assert_eq!(
            r.validate(),
            Err(ShiftRuleError::EmptyValidityWindow {
                starts_at: ANCHOR,
                ends_at: ANCHOR
            }),
            "a zero-length window applies at no instant, so it is a mistake"
        );
        r.ends_at = Some(ANCHOR - 1);
        assert!(r.validate().is_err());
        // One-sided bounds are ordinary.
        r.ends_at = None;
        r.validate().unwrap();
        r.starts_at = None;
        r.ends_at = Some(ANCHOR);
        r.validate().unwrap();
    }

    /// `end_minute: 0` is the trap for somebody who means "all day":
    /// `covers_local` reads `start == end` as zero minutes, not 1440, so the
    /// layer would save, look configured, and never win. Refused up front.
    #[test]
    fn test_a_restriction_with_equal_start_and_end_minute_is_refused() {
        let mut r = weekly(&["ana@o2.ai"]);
        r.restrictions = vec![TimeWindow {
            days: vec![],
            start_minute: 0,
            end_minute: 0,
        }];
        assert_eq!(
            r.validate(),
            Err(ShiftRuleError::EmptyRestriction {
                field: "restrictions[0]".into(),
                minute: 0,
            })
        );

        // The correct way to say "all day" is start 0, end 1440.
        r.restrictions[0].end_minute = MINUTES_PER_DAY;
        r.validate().unwrap();
    }

    #[test]
    fn test_a_restriction_minute_past_the_end_of_day_is_refused() {
        let mut r = weekly(&["ana@o2.ai"]);
        r.restrictions = vec![TimeWindow {
            days: vec![],
            start_minute: 0,
            end_minute: MINUTES_PER_DAY + 1,
        }];
        assert_eq!(
            r.validate(),
            Err(ShiftRuleError::RestrictionMinuteOutOfRange {
                field: "restrictions[0].end_minute".into(),
                got: MINUTES_PER_DAY + 1,
                max: MINUTES_PER_DAY,
            })
        );

        r.restrictions[0].end_minute = MINUTES_PER_DAY;
        r.restrictions[0].start_minute = MINUTES_PER_DAY;
        assert_eq!(
            r.validate(),
            Err(ShiftRuleError::RestrictionMinuteOutOfRange {
                field: "restrictions[0].start_minute".into(),
                got: MINUTES_PER_DAY,
                max: MINUTES_PER_DAY - 1,
            })
        );
    }

    #[test]
    fn test_validity_window_round_trips_and_is_omitted_when_absent() {
        let plain = retirable("Base", "ana@o2.ai", 0);
        let json = serde_json::to_string(&plain).unwrap();
        assert!(
            !json.contains("starts_at"),
            "absent bounds add no noise: {json}"
        );
        assert_eq!(serde_json::from_str::<ShiftRule>(&json).unwrap(), plain);

        let mut bounded = plain.clone();
        bounded.starts_at = Some(1);
        bounded.ends_at = Some(2);
        let back: ShiftRule =
            serde_json::from_str(&serde_json::to_string(&bounded).unwrap()).unwrap();
        assert_eq!(back, bounded);
    }

    // ── Overrides / cover requests (§5) ─────────────────────────────────────

    fn cover(id: &str, user: &str, start: i64, end: i64, created_at: i64) -> ScheduleOverride {
        ScheduleOverride {
            id: id.into(),
            rotation_id: R1.into(),
            org_id: "default".into(),
            team_id: "team_1".into(),
            user_email: user.into(),
            start_at: start,
            end_at: end,
            covering_for: None,
            reason: None,
            created_by: "ana@o2.ai".into(),
            created_at,
        }
    }

    #[test]
    fn test_an_override_bound_is_inclusive_at_the_start_and_exclusive_at_the_end() {
        let o = cover("ov_1", "bob@o2.ai", 100, 200, 1);
        assert!(!o.covers(99));
        assert!(o.covers(100));
        assert!(o.covers(199));
        assert!(!o.covers(200), "back-to-back covers must not both apply");
    }

    /// §5 step 1: an override beats every layer, including one set to the
    /// highest priority in the schedule. That is what makes a cover the last
    /// word, and why it needs no approval workflow.
    #[test]
    fn test_an_override_beats_every_layer() {
        let mut top = retirable("Top", "top@o2.ai", i32::MAX);
        top.restrictions = vec![window(&[], 0, 1440)];
        let rotations = vec![retirable("Base", "base@o2.ai", 0), top];
        let overrides = vec![cover(
            "ov_1",
            "cover@o2.ai",
            ANCHOR,
            ANCHOR + MICROS_PER_DAY,
            1,
        )];

        assert_eq!(
            on_call_now(&rotations, &overrides, &[], ANCHOR, TZ).as_deref(),
            Some("cover@o2.ai")
        );
        // Outside the window the layers are untouched: an override never mutates the rotation.
        assert_eq!(
            on_call_now(&rotations, &overrides, &[], ANCHOR + MICROS_PER_DAY, TZ).as_deref(),
            Some("top@o2.ai")
        );
    }

    /// An override standing over hours no layer covers is still coverage. This
    /// is the "cover tonight" case for a schedule with a weekday-only layer.
    #[test]
    fn test_an_override_can_stand_over_a_coverage_gap() {
        let rotations = vec![layer(
            "Office hours",
            &["office@o2.ai"],
            0,
            vec![window(&[0, 1, 2, 3, 4], 9 * 60, 17 * 60)],
        )];
        let saturday = local(IST, 2026, 8, 15, 12, 0);
        let overrides = vec![cover("ov_1", "sam@o2.ai", saturday - 1, saturday + 1, 1)];

        assert_eq!(
            on_call_now(&rotations, &overrides, &[], saturday, IST).as_deref(),
            Some("sam@o2.ai")
        );
        let slots = resolve_on_call(&[of(&rotations)], &overrides, &[], saturday, IST);
        assert_eq!(slots.len(), 1);
        assert_eq!(slots[0].override_id.as_deref(), Some("ov_1"));
        assert_eq!(
            slots[0].rule, OVERRIDE_ROTATION_NAME,
            "no layer was displaced, so the slot says so"
        );
    }

    /// The overlap rule from `covering_override`: latest `created_at` wins,
    /// `id` breaks a tie. Deterministic on every node and explainable in one
    /// sentence — which is why there is no approval workflow.
    #[test]
    fn test_the_latest_created_override_wins_the_overlap() {
        let first = cover("ov_a", "first@o2.ai", 0, 1000, 10);
        let second = cover("ov_b", "second@o2.ai", 500, 1500, 20);

        // Before the second one starts, the first still holds.
        assert_eq!(
            covering_override(&[first.clone(), second.clone()], R1, 400)
                .unwrap()
                .user_email,
            "first@o2.ai"
        );
        // In the overlap, the one created later.
        for order in [
            vec![first.clone(), second.clone()],
            vec![second.clone(), first.clone()],
        ] {
            assert_eq!(
                covering_override(&order, R1, 700).unwrap().user_email,
                "second@o2.ai",
                "list order must not decide the winner"
            );
        }
        // After the first ends, only the second is left.
        assert_eq!(
            covering_override(&[first, second], R1, 1200)
                .unwrap()
                .user_email,
            "second@o2.ai"
        );
    }

    /// Two rows can share a microsecond — a bulk create, or a coarse clock.
    /// The answer still has to be the same on every node, so the id decides.
    #[test]
    fn test_overrides_created_in_the_same_microsecond_still_resolve_deterministically() {
        let a = cover("ov_a", "a@o2.ai", 0, 1000, 50);
        let b = cover("ov_b", "b@o2.ai", 0, 1000, 50);
        assert_eq!(
            covering_override(&[a.clone(), b.clone()], R1, 10)
                .unwrap()
                .id,
            "ov_b"
        );
        assert_eq!(covering_override(&[b, a], R1, 10).unwrap().id, "ov_b");
    }

    /// Deleting the override restores the computed result — §5. Nothing about
    /// the rotation was changed while it stood.
    #[test]
    fn test_removing_an_override_restores_the_rotation() {
        let rotations = vec![ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into(), "bob@o2.ai".into()],
            ANCHOR,
        )];
        let overrides = vec![cover(
            "ov_1",
            "cara@o2.ai",
            ANCHOR,
            ANCHOR + MICROS_PER_DAY,
            1,
        )];
        assert_eq!(
            on_call_now(&rotations, &overrides, &[], ANCHOR, TZ).as_deref(),
            Some("cara@o2.ai")
        );
        assert_eq!(
            on_call_now(&rotations, &[], &[], ANCHOR, TZ).as_deref(),
            Some("ana@o2.ai")
        );
    }

    /// A cover from 18:00 to 09:00 next morning is the commonest one there is,
    /// and it must mean the same wall-clock hours in both zones a distributed
    /// team reads it in. Stored in absolute micros, so it does.
    #[test]
    fn test_a_cover_spanning_midnight_means_the_same_hours_in_every_zone() {
        let ny = chrono_tz::America::New_York;
        let start = local(IST, 2026, 8, 10, 18, 0);
        let end = local(IST, 2026, 8, 11, 9, 0);
        let rotations = vec![ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into()],
            ANCHOR,
        )];
        let overrides = vec![cover("ov_1", "sam@o2.ai", start, end, 1)];

        for tz in [IST, ny, chrono_tz::UTC] {
            assert_eq!(
                on_call_now(&rotations, &overrides, &[], start, tz).as_deref(),
                Some("sam@o2.ai"),
                "{tz}"
            );
            assert_eq!(
                on_call_now(
                    &rotations,
                    &overrides,
                    &[],
                    local(IST, 2026, 8, 11, 2, 0),
                    tz
                )
                .as_deref(),
                Some("sam@o2.ai"),
                "{tz} across local midnight"
            );
            assert_eq!(
                on_call_now(&rotations, &overrides, &[], end, tz).as_deref(),
                Some("ana@o2.ai"),
                "{tz} after it ends"
            );
        }
    }

    /// A partial-day cover is exact to the microsecond, not rounded to a
    /// shift. "Take my afternoon" is the whole point of §5's one interaction.
    #[test]
    fn test_a_partial_day_cover_takes_exactly_its_hours() {
        let rotations = vec![ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into()],
            ANCHOR,
        )];
        let start = local(IST, 2026, 8, 10, 13, 0);
        let end = local(IST, 2026, 8, 10, 17, 30);
        let overrides = vec![cover("ov_1", "sam@o2.ai", start, end, 1)];

        for (at, expected) in [
            (start - 1, "ana@o2.ai"),
            (start, "sam@o2.ai"),
            (end - 1, "sam@o2.ai"),
            (end, "ana@o2.ai"),
        ] {
            assert_eq!(
                on_call_now(&rotations, &overrides, &[], at, IST).as_deref(),
                Some(expected)
            );
        }
    }

    // §9: overrides are absolute instants; re-deriving bounds in local time hands an hour back.

    /// A cover across the spring-forward. The clock skips an hour; the cover
    /// stays continuous and is an hour shorter in wall time than it looks —
    /// which is what an absolute range means.
    #[test]
    fn test_a_cover_spanning_the_spring_forward_is_continuous() {
        let rotations = vec![ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into(), "bob@o2.ai".into()],
            local(NY, 2026, 3, 2, 9, 0),
        )];
        // 2026-03-08 02:00 → 03:00 local.
        let start = local(NY, 2026, 3, 7, 20, 0);
        let end = local(NY, 2026, 3, 8, 12, 0);
        let overrides = vec![cover("ov_1", "sam@o2.ai", start, end, 1)];

        assert_eq!(
            end - start,
            15 * HOUR,
            "the night that loses an hour is 15 real hours from 20:00 to 12:00"
        );
        // Every hour of it, including the two either side of the hole.
        let mut at = start;
        while at < end {
            assert_eq!(
                on_call_now(&rotations, &overrides, &[], at, NY).as_deref(),
                Some("sam@o2.ai"),
                "{at} fell out of the cover"
            );
            at += HOUR;
        }
        assert_eq!(
            on_call_now(&rotations, &overrides, &[], end, NY).as_deref(),
            Some("ana@o2.ai")
        );
    }

    /// The mirror: a cover across the fall-back. The repeated hour is inside it
    /// exactly once as far as the pager is concerned.
    #[test]
    fn test_a_cover_spanning_the_fall_back_holds_through_the_repeated_hour() {
        let rotations = vec![ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into(), "bob@o2.ai".into()],
            local(NY, 2026, 10, 26, 9, 0),
        )];
        // 2026-11-01 02:00 → 01:00 local.
        let start = local(NY, 2026, 10, 31, 20, 0);
        let end = local(NY, 2026, 11, 1, 12, 0);
        let overrides = vec![cover("ov_1", "sam@o2.ai", start, end, 1)];

        assert_eq!(end - start, 17 * HOUR, "the night that gains an hour");
        for minutes in 0..(17 * 60) {
            let at = start + minutes * MICROS_PER_MINUTE;
            assert_eq!(
                on_call_now(&rotations, &overrides, &[], at, NY).as_deref(),
                Some("sam@o2.ai"),
                "minute {minutes} fell out of the cover"
            );
        }
        assert_eq!(
            on_call_now(&rotations, &overrides, &[], end, NY).as_deref(),
            Some("ana@o2.ai")
        );
    }

    /// A cover whose end lands inside the hour the clock never reads. It is an
    /// absolute instant, so it ends there — the hole in the local calendar is
    /// not a hole in the timeline.
    #[test]
    fn test_a_cover_ending_inside_the_skipped_hour_still_ends() {
        let rotations = vec![ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into()],
            local(NY, 2026, 3, 2, 9, 0),
        )];
        // 02:30 EST on the spring-forward morning is the first instant after the jump: 03:30 EDT.
        let skipped = local(NY, 2026, 3, 8, 1, 30) + HOUR;
        let overrides = vec![cover("ov_1", "sam@o2.ai", skipped - HOUR, skipped, 1)];

        assert_eq!(
            on_call_now(&rotations, &overrides, &[], skipped - 1, NY).as_deref(),
            Some("sam@o2.ai")
        );
        assert_eq!(
            on_call_now(&rotations, &overrides, &[], skipped, NY).as_deref(),
            Some("ana@o2.ai")
        );
    }

    /// A handover inside the skipped hour with a cover over it: the cover wins
    /// on both sides, and the handover underneath still happens once when the
    /// cover lifts.
    #[test]
    fn test_a_cover_over_a_handover_in_the_skipped_hour() {
        let anchor = local(NY, 2026, 3, 5, 2, 30);
        let rotations = vec![daily(&["ana@o2.ai", "bob@o2.ai", "cara@o2.ai"], anchor)];
        // The handover the clock cannot read: it fires at 03:00 on the 8th.
        let handover = rotations[0]
            .next_handover(local(NY, 2026, 3, 7, 12, 0), NY)
            .unwrap();
        assert_eq!(handover, local(NY, 2026, 3, 8, 3, 0));

        let overrides = vec![cover(
            "ov_1",
            "sam@o2.ai",
            handover - HOUR,
            handover + HOUR,
            1,
        )];
        for at in [handover - HOUR, handover - 1, handover, handover + HOUR - 1] {
            assert_eq!(
                on_call_now(&rotations, &overrides, &[], at, NY).as_deref(),
                Some("sam@o2.ai"),
                "{at}"
            );
        }
        // The rotation underneath handed over once, at the instant the clock reached it.
        assert_ne!(
            on_call_now(&rotations, &[], &[], handover - 1, NY),
            on_call_now(&rotations, &[], &[], handover, NY)
        );
        assert_eq!(
            on_call_now(&rotations, &overrides, &[], handover + HOUR, NY),
            on_call_now(&rotations, &[], &[], handover + HOUR, NY),
            "when the cover lifts, the rotation's own answer comes back"
        );
    }

    #[test]
    fn test_an_override_round_trips_through_json() {
        let mut o = cover("ov_1", "sam@o2.ai", 100, 200, 5);
        let json = serde_json::to_string(&o).unwrap();
        assert!(!json.contains("covering_for"), "absent fields add no noise");
        assert_eq!(serde_json::from_str::<ScheduleOverride>(&json).unwrap(), o);

        o.covering_for = Some("ana@o2.ai".into());
        o.reason = Some("dentist".into());
        let back: ScheduleOverride =
            serde_json::from_str(&serde_json::to_string(&o).unwrap()).unwrap();
        assert_eq!(back, o);
    }

    // ── The resolved schedule (§3b) ─────────────────────────────────────────

    /// The segments must tile the window exactly: no holes, no overlaps,
    /// starting at `from` and ending at `to`. Everything else the grid says is
    /// worthless if this is not true.
    fn assert_tiles(segments: &[CoverageSegment], from: i64, to: i64) {
        assert!(
            !segments.is_empty(),
            "a window always resolves to something"
        );
        assert_eq!(segments[0].from, from);
        assert_eq!(segments[segments.len() - 1].to, to);
        for pair in segments.windows(2) {
            assert_eq!(pair[0].to, pair[1].from, "segments must be contiguous");
        }
        for s in segments {
            assert!(s.from < s.to, "a segment must have width");
        }
    }

    #[test]
    fn test_a_quiet_week_resolves_to_one_segment() {
        let rotations = vec![ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into(), "bob@o2.ai".into()],
            ANCHOR,
        )];
        let (from, to) = (ANCHOR, ANCHOR + MICROS_PER_WEEK);
        let segments = resolve_grid(&rotations, &[], &[], from, to, TZ).unwrap();

        assert_tiles(&segments, from, to);
        assert_eq!(
            segments.len(),
            1,
            "one shift, one row — not 168 identical ones"
        );
        assert_eq!(segments[0].user_email.as_deref(), Some("ana@o2.ai"));
        assert_eq!(segments[0].rotation.as_deref(), Some("On-call rotation"));
    }

    #[test]
    fn test_the_grid_breaks_at_every_handover() {
        let rotations = vec![ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into(), "bob@o2.ai".into()],
            ANCHOR,
        )];
        let (from, to) = (ANCHOR, ANCHOR + 3 * MICROS_PER_WEEK);
        let segments = resolve_grid(&rotations, &[], &[], from, to, TZ).unwrap();

        assert_tiles(&segments, from, to);
        assert_eq!(
            segments
                .iter()
                .map(|s| s.user_email.clone().unwrap())
                .collect::<Vec<_>>(),
            vec!["ana@o2.ai", "bob@o2.ai", "ana@o2.ai"]
        );
        assert_eq!(segments[1].from, ANCHOR + MICROS_PER_WEEK);
    }

    /// §3b: a gap is a segment, not a missing row. A caller that has to infer
    /// a hole from what is absent never notices it.
    #[test]
    fn test_coverage_gaps_are_marked_not_omitted() {
        let rotations = vec![layer(
            "Office hours",
            &["office@o2.ai"],
            0,
            vec![window(&[0, 1, 2, 3, 4], 9 * 60, 17 * 60)],
        )];
        let from = local(IST, 2026, 8, 10, 0, 0); // Monday 00:00
        let to = from + MICROS_PER_DAY;
        let segments = resolve_grid(&rotations, &[], &[], from, to, IST).unwrap();

        assert_tiles(&segments, from, to);
        assert_eq!(segments.len(), 3, "gap, office hours, gap");
        assert!(segments[0].is_gap());
        assert_eq!(segments[1].user_email.as_deref(), Some("office@o2.ai"));
        assert_eq!(segments[1].from, local(IST, 2026, 8, 10, 9, 0));
        assert_eq!(segments[1].to, local(IST, 2026, 8, 10, 17, 0));
        assert!(segments[2].is_gap());
    }

    /// The roster's own holder rides along only when somebody else holds the pager.
    #[test]
    fn test_a_segment_names_the_scheduled_member_only_when_someone_else_holds_it() {
        let rotations = vec![ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into(), "bob@o2.ai".into()],
            ANCHOR,
        )];
        let (from, to) = (ANCHOR, ANCHOR + MICROS_PER_DAY);
        let cases = [
            ("plain", vec![], vec![], Some("ana@o2.ai"), None),
            (
                "absence stand-in",
                vec![],
                vec![away("ana@o2.ai", from, to)],
                Some("bob@o2.ai"),
                Some("ana@o2.ai"),
            ),
            (
                "cover",
                vec![cover("ov_1", "sam@o2.ai", from, to, 1)],
                vec![],
                Some("sam@o2.ai"),
                Some("ana@o2.ai"),
            ),
            (
                "everyone away",
                vec![],
                vec![away("ana@o2.ai", from, to), away("bob@o2.ai", from, to)],
                None,
                Some("ana@o2.ai"),
            ),
        ];
        for (name, overrides, absences, holder, scheduled) in cases {
            let segments = resolve_grid(&rotations, &overrides, &absences, from, to, TZ).unwrap();
            assert_eq!(segments.len(), 1, "{name}");
            assert_eq!(segments[0].user_email.as_deref(), holder, "{name}");
            assert_eq!(segments[0].scheduled_email.as_deref(), scheduled, "{name}");
            assert_eq!(
                segments[0].rotation.as_deref(),
                Some("On-call rotation"),
                "{name}"
            );
        }
    }

    /// The grid is the resolved schedule, so a cover appears in it as a cover
    /// — marked, and splitting the shift it took a slice out of.
    #[test]
    fn test_an_override_splits_the_segment_it_covers() {
        let rotations = vec![ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into()],
            ANCHOR,
        )];
        let (from, to) = (ANCHOR, ANCHOR + MICROS_PER_DAY);
        let overrides = vec![cover(
            "ov_1",
            "sam@o2.ai",
            ANCHOR + 6 * MICROS_PER_HOUR,
            ANCHOR + 9 * MICROS_PER_HOUR,
            1,
        )];
        let segments = resolve_grid(&rotations, &overrides, &[], from, to, TZ).unwrap();

        assert_tiles(&segments, from, to);
        assert_eq!(segments.len(), 3);
        assert_eq!(segments[1].user_email.as_deref(), Some("sam@o2.ai"));
        assert_eq!(segments[1].override_id.as_deref(), Some("ov_1"));
        assert_eq!(
            segments[1].rotation.as_deref(),
            Some("On-call rotation"),
            "the grid says which layer the cover displaced"
        );
        assert_eq!(segments[0].override_id, None);
        assert_eq!(segments[2].user_email.as_deref(), Some("ana@o2.ai"));
    }

    /// A retired layer shows up in the grid as the moment its hours went back
    /// to the layer underneath.
    #[test]
    fn test_the_grid_shows_a_layer_retiring() {
        let retired_at = ANCHOR + 2 * MICROS_PER_DAY;
        let mut weekend = retirable("Weekends", "bob@o2.ai", 10);
        weekend.ends_at = Some(retired_at);
        let rotations = vec![retirable("Base", "ana@o2.ai", 0), weekend];
        let (from, to) = (ANCHOR, ANCHOR + 4 * MICROS_PER_DAY);

        let segments = resolve_grid(&rotations, &[], &[], from, to, TZ).unwrap();
        assert_tiles(&segments, from, to);
        assert_eq!(segments.len(), 2);
        assert_eq!(segments[0].rotation.as_deref(), Some("Weekends"));
        assert_eq!(segments[1].from, retired_at);
        assert_eq!(segments[1].rotation.as_deref(), Some("Base"));
    }

    /// Follow-the-sun resolved: three restricted layers and a catch-all, over a
    /// day, read as the handover sequence a human would draw.
    #[test]
    fn test_the_grid_resolves_follow_the_sun_without_the_layer_maths() {
        let rotations = vec![
            layer("Catch-all", &["catchall@o2.ai"], 0, vec![]),
            layer(
                "APAC",
                &["apac@o2.ai"],
                10,
                vec![window(&[], 6 * 60, 14 * 60)],
            ),
            layer(
                "EMEA",
                &["emea@o2.ai"],
                10,
                vec![window(&[], 14 * 60, 22 * 60)],
            ),
        ];
        let from = local(IST, 2026, 8, 10, 0, 0);
        let to = from + MICROS_PER_DAY;
        let segments = resolve_grid(&rotations, &[], &[], from, to, IST).unwrap();

        assert_tiles(&segments, from, to);
        assert_eq!(
            segments
                .iter()
                .map(|s| s.user_email.clone().unwrap())
                .collect::<Vec<_>>(),
            vec![
                "catchall@o2.ai",
                "apac@o2.ai",
                "emea@o2.ai",
                "catchall@o2.ai"
            ]
        );
        assert_eq!(segments[1].from, local(IST, 2026, 8, 10, 6, 0));
        assert_eq!(segments[2].from, local(IST, 2026, 8, 10, 14, 0));
        assert_eq!(segments[3].from, local(IST, 2026, 8, 10, 22, 0));
    }

    /// A restriction window is wall-clock, so the grid over a DST weekend has
    /// to keep opening it at 09:00 local rather than drifting an hour.
    #[test]
    fn test_the_grid_keeps_restriction_edges_on_local_time_across_dst() {
        let rotations = vec![layer(
            "Office hours",
            &["office@o2.ai"],
            0,
            vec![window(&[], 9 * 60, 17 * 60)],
        )];
        let from = local(NY, 2026, 3, 7, 0, 0);
        let to = local(NY, 2026, 3, 10, 0, 0);
        let segments = resolve_grid(&rotations, &[], &[], from, to, NY).unwrap();

        assert_tiles(&segments, from, to);
        let opens: Vec<i64> = segments
            .iter()
            .filter(|s| !s.is_gap())
            .map(|s| s.from)
            .collect();
        assert_eq!(
            opens,
            vec![
                local(NY, 2026, 3, 7, 9, 0),
                local(NY, 2026, 3, 8, 9, 0),
                local(NY, 2026, 3, 9, 9, 0),
            ],
            "09:00 local on all three days, including the one that lost an hour"
        );
    }

    /// A caller asking for a year gets an error, not a million rows.
    #[test]
    fn test_the_window_is_bounded() {
        let rotations = vec![ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into()],
            ANCHOR,
        )];
        let err = resolve_grid(
            &rotations,
            &[],
            &[],
            ANCHOR,
            ANCHOR + 365 * MICROS_PER_DAY,
            TZ,
        )
        .unwrap_err();
        assert!(
            matches!(err, GridError::WindowTooLong { .. }),
            "a year must be refused: {err}"
        );
        assert!(err.to_string().contains(&MAX_GRID_MICROS.to_string()));

        // The bound itself is usable.
        resolve_grid(&rotations, &[], &[], ANCHOR, ANCHOR + MAX_GRID_MICROS, TZ).unwrap();
        // And an inverted window is a caller mistake, not an empty answer.
        assert!(matches!(
            resolve_grid(&rotations, &[], &[], ANCHOR, ANCHOR, TZ).unwrap_err(),
            GridError::InvertedWindow { .. }
        ));
    }

    /// The segment budget, so a pathological schedule cannot return a
    /// truncated grid that looks like a schedule which ends.
    #[test]
    fn test_a_schedule_that_shreds_the_window_is_refused_rather_than_truncated() {
        let mut r = ShiftRule::weekly(
            "Flapping",
            vec!["ana@o2.ai".into(), "bob@o2.ai".into()],
            ANCHOR,
        );
        // A one-minute shift over a month is far past any honest schedule.
        r.shift_micros = MICROS_PER_MINUTE;
        let err = resolve_grid(&[r], &[], &[], ANCHOR, ANCHOR + MAX_GRID_MICROS, TZ).unwrap_err();
        assert!(
            matches!(err, GridError::TooManySegments { .. }),
            "expected a segment-budget refusal, got {err}"
        );
    }

    /// The mirror: a rotation that hands over constantly but always to the same
    /// person is one row, because the ANSWER never changes. Merging is what
    /// keeps the honest cases small.
    #[test]
    fn test_a_one_person_rotation_is_one_segment_however_often_it_hands_over() {
        let mut r = ShiftRule::weekly("Solo", vec!["ana@o2.ai".into()], ANCHOR);
        r.shift_micros = MICROS_PER_MINUTE;
        let segments = resolve_grid(&[r], &[], &[], ANCHOR, ANCHOR + MICROS_PER_DAY, TZ).unwrap();
        assert_eq!(segments.len(), 1);
    }

    /// Overlapping covers in the grid follow the same rule as at a point:
    /// latest created wins, and the grid shows the handover between them.
    #[test]
    fn test_the_grid_applies_the_overlap_rule() {
        let rotations = vec![ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into()],
            ANCHOR,
        )];
        let overrides = vec![
            cover("ov_a", "first@o2.ai", ANCHOR + 1000, ANCHOR + 5000, 10),
            cover("ov_b", "second@o2.ai", ANCHOR + 3000, ANCHOR + 7000, 20),
        ];
        let (from, to) = (ANCHOR, ANCHOR + 10_000);
        let segments = resolve_grid(&rotations, &overrides, &[], from, to, TZ).unwrap();

        assert_tiles(&segments, from, to);
        assert_eq!(
            segments
                .iter()
                .map(|s| (s.from, s.user_email.clone().unwrap()))
                .collect::<Vec<_>>(),
            vec![
                (ANCHOR, "ana@o2.ai".to_string()),
                (ANCHOR + 1000, "first@o2.ai".to_string()),
                (ANCHOR + 3000, "second@o2.ai".to_string()),
                (ANCHOR + 7000, "ana@o2.ai".to_string()),
            ],
            "the later cover takes the overlap from 3000, not from 5000"
        );
    }

    /// An override that starts before the window and ends after it covers the
    /// whole of it, without contributing boundaries outside it.
    #[test]
    fn test_an_override_enclosing_the_whole_window_splits_only_at_the_handover_beneath() {
        let rotations = vec![ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into(), "bob@o2.ai".into()],
            ANCHOR,
        )];
        let (from, to) = (ANCHOR, ANCHOR + 2 * MICROS_PER_WEEK);
        let overrides = vec![cover(
            "ov_1",
            "sam@o2.ai",
            from - MICROS_PER_DAY,
            to + MICROS_PER_DAY,
            1,
        )];
        let segments = resolve_grid(&rotations, &overrides, &[], from, to, TZ).unwrap();

        assert_tiles(&segments, from, to);
        // The handover underneath splits the cover, because whose turn it covers changes there.
        assert_eq!(
            segments
                .iter()
                .map(|s| (s.user_email.as_deref(), s.scheduled_email.as_deref()))
                .collect::<Vec<_>>(),
            vec![
                (Some("sam@o2.ai"), Some("ana@o2.ai")),
                (Some("sam@o2.ai"), Some("bob@o2.ai")),
            ]
        );
    }

    // GAP 1: two slots answer at once without interfering, and a pre-slots schedule is unchanged.

    // ── Unavailability (GAP 2) ──────────────────────────────────────────────

    // ── Rotations as positions (02 §0) ──────────────────────────────────────

    /// The secondary mechanism in one test: same roster, same cadence, anchor
    /// one shift back. No field links them and nothing at resolution time knows
    /// they are related — which is why this is allowed to be a default.
    #[test]
    fn test_an_offset_rotation_is_never_the_person_already_on_call() {
        let primary = rota("rot_p", &["ana@o2.ai", "bob@o2.ai", "cara@o2.ai"]);
        let secondary = Rotation::offset_from("rot_s", "Secondary", &primary, 1, TZ);

        for week in 0..9i64 {
            let at = ANCHOR + week * MICROS_PER_WEEK;
            let p = primary.on_call(&[], &[], at, TZ).unwrap();
            let s = secondary.on_call(&[], &[], at, TZ).unwrap();
            assert_ne!(p, s, "week {week}: one pager, two positions");
        }

        // And the pairing is the one the calendar already shows.
        assert_eq!(
            primary.on_call(&[], &[], ANCHOR, TZ).as_deref(),
            Some("ana@o2.ai")
        );
        assert_eq!(
            secondary.on_call(&[], &[], ANCHOR, TZ).as_deref(),
            Some("bob@o2.ai")
        );
    }

    /// A rotation and its rules are named for different things, so the default
    /// rule must not borrow the rotation's name.
    ///
    /// It did: `Rotation::weekly` copied it and `offset_from` clones rules, so
    /// the shipped default produced a rotation called "Secondary" whose only
    /// rule was called "Primary".
    #[test]
    fn test_the_default_rule_is_not_named_after_its_rotation() {
        let primary = rota("rot_p", &["ana@o2.ai", "bob@o2.ai"]);
        assert_eq!(primary.name, "Primary");
        assert_eq!(primary.shift_rules[0].name, DEFAULT_SHIFT_RULE_NAME);

        let secondary = Rotation::offset_from("rot_s", "Secondary", &primary, 1, TZ);
        assert_eq!(secondary.name, "Secondary");
        assert_eq!(
            secondary.shift_rules[0].name, DEFAULT_SHIFT_RULE_NAME,
            "a Secondary rotation must not contain a rule called Primary"
        );
        // And the position each one reports is its own.
        let at = ANCHOR;
        assert_eq!(
            primary.position_at(&[], &[], at, TZ).unwrap().rotation_name,
            "Primary"
        );
        assert_eq!(
            secondary
                .position_at(&[], &[], at, TZ)
                .unwrap()
                .rotation_name,
            "Secondary"
        );
    }

    /// A one-person roster cannot have a distinct secondary, and offsetting it
    /// must not pretend otherwise.
    #[test]
    fn test_a_one_person_roster_collides_with_its_own_offset() {
        let primary = rota("rot_p", &["ana@o2.ai"]);
        let secondary = Rotation::offset_from("rot_s", "Secondary", &primary, 1, TZ);
        let rotations = [primary, secondary];
        let found = colliding_rotations(&rotations, &[], &[], ANCHOR, TZ);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].0, "ana@o2.ai");
        assert_eq!(found[0].1.len(), 2, "both positions name the same person");
    }

    /// Drift is *reported*, not prevented — the whole argument for having no
    /// stored link between the two rotations.
    #[test]
    fn test_a_roster_edited_on_one_side_only_is_reported_as_a_collision() {
        let primary = rota("rot_p", &["ana@o2.ai", "bob@o2.ai"]);
        let mut secondary = Rotation::offset_from("rot_s", "Secondary", &primary, 1, TZ);
        // Somebody adds cara to the secondary and forgets the primary.
        secondary.shift_rules[0].members =
            vec!["ana@o2.ai".into(), "bob@o2.ai".into(), "cara@o2.ai".into()];

        let rotations = [primary, secondary];
        let collided: Vec<i64> = (0..6i64)
            .map(|w| ANCHOR + w * MICROS_PER_WEEK)
            .filter(|at| !colliding_rotations(&rotations, &[], &[], *at, TZ).is_empty())
            .collect();
        assert!(
            !collided.is_empty(),
            "a one-sided roster edit must surface, not silently double-page"
        );
    }

    /// Two ordinary rotations, resolved at the same instant, to two people.
    /// This is what "a second position" now means.
    #[test]
    fn test_two_rotations_resolve_independently() {
        let primary = rota("rot_p", &["ana@o2.ai", "bob@o2.ai"]);
        let dba = Rotation::weekly(
            "rot_dba",
            "Database",
            vec!["eve@o2.ai".into(), "fay@o2.ai".into()],
            ANCHOR,
        );
        let positions = resolve_on_call(&[primary, dba], &[], &[], ANCHOR, TZ);
        assert_eq!(positions.len(), 2);
        assert_eq!(positions[0].rotation_id, "rot_p");
        assert_eq!(positions[0].user_email, "ana@o2.ai");
        assert_eq!(positions[1].rotation_id, "rot_dba");
        assert_eq!(positions[1].user_email, "eve@o2.ai");
    }

    /// A cover stands over one position. It used to be able to claim a slot
    /// nothing staffed — the same mistake as the derived secondary: a position
    /// existing because something other than a rotation asked for it.
    #[test]
    fn test_a_cover_only_stands_over_the_rotation_it_names() {
        let primary = rota("rot_p", &["ana@o2.ai", "bob@o2.ai"]);
        let secondary = Rotation::offset_from("rot_s", "Secondary", &primary, 1, TZ);
        let ov = ScheduleOverride {
            rotation_id: "rot_p".into(),
            ..cover("ov_1", "sam@o2.ai", ANCHOR, ANCHOR + 1_000, 1)
        };
        assert_eq!(
            primary
                .on_call(std::slice::from_ref(&ov), &[], ANCHOR, TZ)
                .as_deref(),
            Some("sam@o2.ai")
        );
        assert_eq!(
            secondary.on_call(&[ov], &[], ANCHOR, TZ).as_deref(),
            Some("bob@o2.ai"),
            "the other position is untouched"
        );
    }

    /// A rotation with no rules is refused rather than stored as a position
    /// that pages nobody — the one state that looks configured and is not.
    #[test]
    fn test_a_rotation_with_no_shift_rules_is_refused() {
        let empty = Rotation {
            id: "rot_p".into(),
            name: "Primary".into(),
            shift_rules: vec![],
            source: None,
        };
        assert_eq!(empty.validate(), Err(RotationError::NoShiftRules));
        assert!(resolve_on_call(&[empty], &[], &[], ANCHOR, TZ).is_empty());
    }

    /// Levels page by id, so a rename cannot move who is woken.
    #[test]
    fn test_renaming_a_rotation_does_not_move_who_it_resolves() {
        let mut r = rota("rot_p", &["ana@o2.ai", "bob@o2.ai"]);
        let before = r.on_call(&[], &[], ANCHOR, TZ);
        r.name = "Front line".into();
        assert_eq!(r.id, "rot_p");
        assert_eq!(r.on_call(&[], &[], ANCHOR, TZ), before);
    }

    fn away(user: &str, start: i64, end: i64) -> Unavailability {
        Unavailability {
            id: format!("un_{user}_{start}"),
            org_id: "default".into(),
            user_email: user.into(),
            start_at: start,
            end_at: end,
            reason: Some("annual leave".into()),
            created_by: user.into(),
            created_at: 1,
        }
    }

    /// The headline: Ana is away for the week the rotation would give her, so
    /// it passes to the next person and nobody is woken on a beach.
    #[test]
    fn test_an_away_member_is_skipped_and_the_shift_passes_along() {
        let rotations = vec![ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into(), "bob@o2.ai".into(), "cara@o2.ai".into()],
            ANCHOR,
        )];
        let unavailability = vec![away("ana@o2.ai", ANCHOR, ANCHOR + MICROS_PER_WEEK)];

        assert_eq!(
            on_call_now(&rotations, &[], &unavailability, ANCHOR, TZ).as_deref(),
            Some("bob@o2.ai"),
            "the shift passes to the next eligible member"
        );
        // This asks who holds the next shift, so two weeks running for bob is a fact, not a bug.
        assert_eq!(
            of(&rotations)
                .next_holder(&unavailability, ANCHOR, TZ)
                .as_deref(),
            Some("bob@o2.ai"),
        );

        // Nobody else's turn moved, which is what makes this safe to recompute at any instant.
        assert_eq!(
            on_call_now(
                &rotations,
                &[],
                &unavailability,
                ANCHOR + MICROS_PER_WEEK,
                TZ
            )
            .as_deref(),
            Some("bob@o2.ai")
        );
        assert_eq!(
            on_call_now(
                &rotations,
                &[],
                &unavailability,
                ANCHOR + 2 * MICROS_PER_WEEK,
                TZ
            )
            .as_deref(),
            Some("cara@o2.ai")
        );
    }

    /// The skip wraps: away at the end of the order hands back to the top, and
    /// consecutive absences are walked through rather than stopping at the
    /// first.
    #[test]
    fn test_the_skip_wraps_round_the_cycle() {
        let rotations = vec![ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into(), "bob@o2.ai".into(), "cara@o2.ai".into()],
            ANCHOR,
        )];
        // Cara's week, and Cara and Ana are both away, so it wraps past the list end onto Bob.
        let at = ANCHOR + 2 * MICROS_PER_WEEK;
        let unavailability = vec![
            away("cara@o2.ai", at, at + MICROS_PER_WEEK),
            away("ana@o2.ai", at, at + MICROS_PER_WEEK),
        ];
        assert_eq!(
            on_call_now(&rotations, &[], &unavailability, at, TZ).as_deref(),
            Some("bob@o2.ai")
        );
        // "Up next" is answered at the next handover, by which point both absences have ended.
        assert_eq!(
            of(&rotations)
                .next_holder(&unavailability, at, TZ)
                .as_deref(),
            Some("ana@o2.ai"),
        );
    }

    /// Everybody away is a coverage gap — the same answer an empty rotation
    /// gives, from the same sweep. Never a loop, never a panic, and never the
    /// away person.
    #[test]
    fn test_everybody_away_degrades_to_a_coverage_gap() {
        let rotations = vec![ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into(), "bob@o2.ai".into()],
            ANCHOR,
        )];
        let unavailability = vec![
            away("ana@o2.ai", ANCHOR, ANCHOR + MICROS_PER_WEEK),
            away("bob@o2.ai", ANCHOR, ANCHOR + MICROS_PER_WEEK),
        ];

        assert_eq!(
            on_call_now(&rotations, &[], &unavailability, ANCHOR, TZ),
            None
        );
        // "Up next" is asked at the next handover; the gap is *now*, which the grid below reports.
        assert_eq!(
            of(&rotations)
                .next_holder(&unavailability, ANCHOR, TZ)
                .as_deref(),
            Some("bob@o2.ai")
        );
        assert!(resolve_on_call(&[of(&rotations)], &[], &unavailability, ANCHOR, TZ).is_empty());
        assert!(
            of(&rotations)
                .everyone(&[], &unavailability, ANCHOR, TZ)
                .is_empty()
        );

        // And the grid says so out loud rather than leaving a hole in the list.
        let segments = resolve_grid(
            &rotations,
            &[],
            &unavailability,
            ANCHOR,
            ANCHOR + MICROS_PER_WEEK,
            TZ,
        )
        .unwrap();
        assert_tiles(&segments, ANCHOR, ANCHOR + MICROS_PER_WEEK);
        assert!(segments.iter().all(|s| s.is_gap()), "{segments:?}");
    }

    /// Claiming a window is a statement of intent. The commonest reason for a
    /// cover to overlap somebody's own leave is that they cut it short to take
    /// the shift.
    #[test]
    fn test_an_override_outranks_an_absence() {
        let rotations = vec![ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into(), "bob@o2.ai".into()],
            ANCHOR,
        )];
        let overrides = vec![cover(
            "ov_1",
            "sam@o2.ai",
            ANCHOR,
            ANCHOR + MICROS_PER_DAY,
            1,
        )];
        // Sam is on record as away for exactly the window Sam just claimed.
        let unavailability = vec![away("sam@o2.ai", ANCHOR, ANCHOR + MICROS_PER_WEEK)];

        assert_eq!(
            on_call_now(&rotations, &overrides, &unavailability, ANCHOR, TZ).as_deref(),
            Some("sam@o2.ai")
        );
        assert_eq!(
            resolve_on_call(&[of(&rotations)], &overrides, &unavailability, ANCHOR, TZ)[0]
                .user_email,
            "sam@o2.ai"
        );
        // The layer underneath is still skipped normally once the cover ends.
        let after = ANCHOR + MICROS_PER_DAY;
        let unavailability = vec![away("ana@o2.ai", ANCHOR, ANCHOR + MICROS_PER_WEEK)];
        assert_eq!(
            on_call_now(&rotations, &overrides, &unavailability, after, TZ).as_deref(),
            Some("bob@o2.ai")
        );
    }

    /// The cover holder is paged despite their absence; an absent roster member is not.
    #[test]
    fn test_everyone_keeps_an_absent_cover_holder() {
        let rotation = of(&[ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into(), "bob@o2.ai".into()],
            ANCHOR,
        )]);
        let end = ANCHOR + MICROS_PER_DAY;
        let cases: [(&str, &[Unavailability], &[&str]); 3] = [
            (
                "sam@o2.ai",
                &[
                    away("sam@o2.ai", ANCHOR, end),
                    away("bob@o2.ai", ANCHOR, end),
                ],
                &["ana@o2.ai", "sam@o2.ai"],
            ),
            (
                "ana@o2.ai",
                &[away("ana@o2.ai", ANCHOR, end)],
                &["bob@o2.ai", "ana@o2.ai"],
            ),
            ("ana@o2.ai", &[], &["ana@o2.ai", "bob@o2.ai"]),
        ];
        for (holder, unavailability, expected) in cases {
            let overrides = vec![cover("ov_1", holder, ANCHOR, end, 1)];
            assert_eq!(
                rotation.everyone(&overrides, unavailability, ANCHOR, TZ),
                expected,
                "{holder} covering, away: {unavailability:?}"
            );
        }
    }

    /// Determinism, which the whole skip rule stands on. Two properties.
    ///
    /// Repeatability: the same inputs give the same answer however the absence
    /// rows are ordered — they arrive from a database with no promised order,
    /// and depending on it would page a different person on each node.
    ///
    /// Stability: adding one person's absence changes only the shifts that
    /// person would have held. Every other stretch is byte-identical.
    #[test]
    fn test_the_skip_is_deterministic_and_does_not_reshuffle_the_grid() {
        let rotations = vec![ShiftRule::weekly(
            "On-call rotation",
            vec![
                "ana@o2.ai".into(),
                "bob@o2.ai".into(),
                "cara@o2.ai".into(),
                "dev@o2.ai".into(),
            ],
            ANCHOR,
        )];
        let (from, to) = (ANCHOR, ANCHOR + 4 * MICROS_PER_WEEK);
        let before = resolve_grid(&rotations, &[], &[], from, to, TZ).unwrap();

        // Cara is away for her own week — the third one — and for nothing else.
        let cara_week = ANCHOR + 2 * MICROS_PER_WEEK;
        let unavailability = vec![
            away("cara@o2.ai", cara_week, cara_week + MICROS_PER_WEEK),
            // A second window, for somebody whose shift it never touches.
            away("dev@o2.ai", ANCHOR, ANCHOR + MICROS_PER_DAY),
        ];

        // Repeatable: ten reads, and a reversed row order, all agree.
        let first = resolve_grid(&rotations, &[], &unavailability, from, to, TZ).unwrap();
        for _ in 0..10 {
            assert_eq!(
                resolve_grid(&rotations, &[], &unavailability, from, to, TZ).unwrap(),
                first
            );
        }
        let reversed: Vec<_> = unavailability.iter().rev().cloned().collect();
        assert_eq!(
            resolve_grid(&rotations, &[], &reversed, from, to, TZ).unwrap(),
            first,
            "the answer must not depend on the order the rows came back in"
        );

        // Stable: only Cara's week changed hands, to the next person rather than re-dealing.
        let holder_at = |segments: &[CoverageSegment], at: i64| -> Option<String> {
            segments
                .iter()
                .find(|s| at >= s.from && at < s.to)
                .and_then(|s| s.user_email.clone())
        };
        for week in 0..4i64 {
            let at = ANCHOR + week * MICROS_PER_WEEK + MICROS_PER_DAY;
            let (was, now) = (holder_at(&before, at), holder_at(&first, at));
            if week == 2 {
                assert_eq!(was.as_deref(), Some("cara@o2.ai"));
                assert_eq!(
                    now.as_deref(),
                    Some("dev@o2.ai"),
                    "passed to the next along"
                );
            } else {
                assert_eq!(was, now, "week {week} must not move");
            }
        }
    }

    /// An absence starting mid-shift hands the pager over and takes it back,
    /// so both edges are boundaries the grid has to show.
    #[test]
    fn test_an_absence_inside_a_shift_splits_the_segment() {
        let rotations = vec![ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into(), "bob@o2.ai".into()],
            ANCHOR,
        )];
        let (start, end) = (ANCHOR + 2 * MICROS_PER_DAY, ANCHOR + 4 * MICROS_PER_DAY);
        let unavailability = vec![away("ana@o2.ai", start, end)];
        let segments = resolve_grid(
            &rotations,
            &[],
            &unavailability,
            ANCHOR,
            ANCHOR + MICROS_PER_WEEK,
            TZ,
        )
        .unwrap();

        assert_tiles(&segments, ANCHOR, ANCHOR + MICROS_PER_WEEK);
        assert_eq!(segments.len(), 3);
        assert_eq!(segments[0].user_email.as_deref(), Some("ana@o2.ai"));
        assert_eq!(segments[1].user_email.as_deref(), Some("bob@o2.ai"));
        assert_eq!((segments[1].from, segments[1].to), (start, end));
        assert_eq!(segments[2].user_email.as_deref(), Some("ana@o2.ai"));
    }

    /// A skip across a spring-forward week. The handover is a wall-clock fact,
    /// the absence is an absolute window, and the two together must not lose or
    /// duplicate an hour of cover.
    #[test]
    fn test_a_skip_across_a_dst_week_keeps_the_wall_clock_handover() {
        // US spring forward is 2026-03-08. Hand over Sundays at 09:00 local.
        let anchor = local(NY, 2026, 3, 1, 9, 0);
        let rotations = vec![ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into(), "bob@o2.ai".into(), "cara@o2.ai".into()],
            anchor,
        )];
        // Bob holds the week containing the transition and is away for it all, so Cara takes it.
        let bob_week = local(NY, 2026, 3, 8, 9, 0);
        let unavailability = vec![away("bob@o2.ai", bob_week, local(NY, 2026, 3, 15, 9, 0))];

        assert_eq!(
            on_call_now(&rotations, &[], &[], bob_week, NY).as_deref(),
            Some("bob@o2.ai"),
            "precondition: it is bob's week"
        );
        // Handover lands exactly at 09:00 local on both sides of the jump.
        assert_eq!(
            on_call_now(&rotations, &[], &unavailability, bob_week - 1, NY).as_deref(),
            Some("ana@o2.ai")
        );
        assert_eq!(
            on_call_now(&rotations, &[], &unavailability, bob_week, NY).as_deref(),
            Some("cara@o2.ai")
        );
        // Through the transition itself, hour by hour, the answer is stable.
        for hour in 0..(24 * 7) {
            let at = bob_week + hour * MICROS_PER_HOUR;
            if at >= local(NY, 2026, 3, 15, 9, 0) {
                break;
            }
            assert_eq!(
                on_call_now(&rotations, &[], &unavailability, at, NY).as_deref(),
                Some("cara@o2.ai"),
                "hour {hour} of a 167-hour week"
            );
        }
        // And the following week is Cara's own, unmoved by the skip.
        assert_eq!(
            on_call_now(
                &rotations,
                &[],
                &unavailability,
                local(NY, 2026, 3, 15, 9, 0),
                NY
            )
            .as_deref(),
            Some("cara@o2.ai")
        );
    }

    /// The edit-time warning: the rota would hand Ana a week she is away for.
    /// The resolver would skip it, which is why it has to be said out loud —
    /// otherwise the first anybody hears of it is a different name on the
    /// calendar.
    #[test]
    fn test_away_assignments_name_the_shift_the_rota_would_hand_over() {
        let rotations = vec![ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into(), "bob@o2.ai".into(), "cara@o2.ai".into()],
            ANCHOR,
        )];
        // Ana's next turn is three weeks out; she is away across it.
        let ana_week = ANCHOR + 3 * MICROS_PER_WEEK;
        let unavailability = vec![away(
            "ana@o2.ai",
            ana_week - MICROS_PER_DAY,
            ana_week + 2 * MICROS_PER_DAY,
        )];

        let found = away_assignments(
            &[of(&rotations)],
            &unavailability,
            ANCHOR,
            ANCHOR + 4 * MICROS_PER_WEEK,
            TZ,
            MAX_AWAY_SHIFTS,
        );
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].user_email, "ana@o2.ai");
        assert_eq!(found[0].rotation, "Primary", "the position");
        assert_eq!(found[0].rule, "On-call rotation", "the rule inside it");
        assert_eq!(found[0].rotation_id, R1);
        assert_eq!(
            (found[0].from, found[0].to),
            (ana_week, ana_week + 2 * MICROS_PER_DAY),
            "reported for the overlap, not for the whole shift"
        );
        assert_eq!(
            found[0].covered_by.as_deref(),
            Some("bob@o2.ai"),
            "and it says who actually ends up with it"
        );

        // Nothing to say when nobody is away, and nothing about a week outside the horizon.
        assert!(
            away_assignments(
                &[of(&rotations)],
                &[],
                ANCHOR,
                ANCHOR + MICROS_PER_WEEK,
                TZ,
                50
            )
            .is_empty()
        );
        assert!(
            away_assignments(
                &[of(&rotations)],
                &unavailability,
                ANCHOR,
                ANCHOR + MICROS_PER_WEEK,
                TZ,
                50
            )
            .is_empty()
        );
    }

    /// When everybody in the rotation is away for a shift, the warning says
    /// nobody picks it up — which is the coverage gap, named at edit time.
    #[test]
    fn test_an_away_assignment_with_no_taker_says_so() {
        let rotations = vec![ShiftRule::weekly(
            "On-call rotation",
            vec!["ana@o2.ai".into(), "bob@o2.ai".into()],
            ANCHOR,
        )];
        let unavailability = vec![
            away("ana@o2.ai", ANCHOR, ANCHOR + MICROS_PER_WEEK),
            away("bob@o2.ai", ANCHOR, ANCHOR + MICROS_PER_WEEK),
        ];
        let found = away_assignments(
            &[of(&rotations)],
            &unavailability,
            ANCHOR,
            ANCHOR + MICROS_PER_WEEK,
            TZ,
            MAX_AWAY_SHIFTS,
        );
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].covered_by, None);
    }

    /// Absences are per person and per instant, and the comparison is
    /// case-insensitive because a rotation written by hand may not be
    /// lowercased.
    #[test]
    fn test_is_unavailable_is_bounded_and_case_insensitive() {
        let windows = vec![away("ana@o2.ai", 100, 200)];
        assert!(is_unavailable(&windows, "ana@o2.ai", 100));
        assert!(is_unavailable(&windows, "ANA@o2.ai", 150));
        assert!(
            !is_unavailable(&windows, "ana@o2.ai", 200),
            "the end is exclusive"
        );
        assert!(!is_unavailable(&windows, "ana@o2.ai", 99));
        assert!(!is_unavailable(&windows, "bob@o2.ai", 150));
    }

    // ── The offset composed with an absence ─────────────────────────────────

    /// Editing a roster never moves who holds it now, and every handover stays where it was.
    #[test]
    fn test_with_roster_keeps_the_holder_and_the_handover_grid() {
        // (case, roster before, now, roster asked for, turn order expected from now)
        type Case<'a> = (&'a str, &'a [&'a str], i64, &'a [&'a str], &'a [&'a str]);

        let before_first = ANCHOR - MICROS_PER_DAY;
        // Shift index 4 of three people: `b` holds, `c` is next.
        let mid = ANCHOR + 4 * MICROS_PER_WEEK + MICROS_PER_DAY;
        let abc: &[&str] = &["a", "b", "c"];
        let cases: &[Case] = &[
            (
                "add before the first handover",
                abc,
                before_first,
                &["a", "b", "c", "d"],
                &["c", "a", "b", "d"],
            ),
            (
                "add mid-rotation",
                abc,
                mid,
                &["a", "b", "c", "d"],
                &["b", "c", "a", "d"],
            ),
            ("remove the holder", abc, mid, &["a", "c"], &["c", "a"]),
            ("remove the next person", abc, mid, &["a", "b"], &["b", "a"]),
            ("remove somebody else", abc, mid, &["b", "c"], &["b", "c"]),
            (
                "add to a single person",
                &["a"],
                mid,
                &["a", "b"],
                &["a", "b"],
            ),
            (
                "remove down to a single person",
                &["a", "b"],
                mid,
                &["b"],
                &["b"],
            ),
        ];
        for (case, before, now, members, expected) in cases {
            let rule = weekly(before);
            let after = rule.with_roster(members.iter().map(|m| m.to_string()).collect(), *now, TZ);
            assert_eq!(
                after.order_at(*now, TZ),
                expected.to_vec(),
                "{case}: turn order from now"
            );
            let next = rule.next_handover(*now, TZ).unwrap();
            assert_eq!(
                after.shift_start(*now, TZ),
                rule.shift_start(*now, TZ),
                "{case}"
            );
            assert_eq!(after.next_handover(*now, TZ), Some(next), "{case}");
            assert_eq!(
                after.next_handover(next, TZ),
                rule.next_handover(next, TZ),
                "{case}"
            );
        }
    }

    /// The cases `web/src/utils/oncall.spec.ts` also runs, so preview and save cannot drift.
    #[test]
    fn test_with_roster_matches_the_shared_parity_cases() {
        #[derive(serde::Deserialize)]
        struct Case {
            case: String,
            timezone: String,
            members: Vec<String>,
            shift_micros: i64,
            anchor_micros: i64,
            now_micros: i64,
            new_members: Vec<String>,
            expected: Vec<String>,
        }
        let cases: Vec<Case> = serde_json::from_str(include_str!("roster_parity.json")).unwrap();
        for c in cases {
            let rule = ShiftRule {
                shift_micros: c.shift_micros,
                ..ShiftRule::weekly("Base", c.members, c.anchor_micros)
            };
            let tz: chrono_tz::Tz = c.timezone.parse().unwrap();
            assert_eq!(
                rule.with_roster(c.new_members, c.now_micros, tz).members,
                c.expected,
                "{}",
                c.case
            );
        }
    }

    /// The holder, next holder and handovers `web/src/utils/oncall.spec.ts` also checks.
    #[test]
    fn test_shift_maths_matches_the_shared_parity_cases() {
        #[derive(serde::Deserialize)]
        struct Case {
            case: String,
            timezone: String,
            members: Vec<String>,
            shift_micros: i64,
            anchor_micros: i64,
            at_micros: i64,
            holder: String,
            next_holder: String,
            shift_start: i64,
            next_handover: i64,
            secondary_anchor: i64,
            secondary_next_handover: i64,
        }
        let cases: Vec<Case> = serde_json::from_str(include_str!("shift_parity.json")).unwrap();
        for c in cases {
            let rule = ShiftRule {
                shift_micros: c.shift_micros,
                ..ShiftRule::weekly("Base", c.members, c.anchor_micros)
            };
            let tz: chrono_tz::Tz = c.timezone.parse().unwrap();
            let at = c.at_micros;
            assert_eq!(
                rule.member_at(at, tz),
                Some(c.holder.as_str()),
                "{}",
                c.case
            );
            assert_eq!(
                rule.member_offset(at, 1, tz),
                Some(c.next_holder.as_str()),
                "{}",
                c.case
            );
            assert_eq!(rule.shift_start(at, tz), Some(c.shift_start), "{}", c.case);
            assert_eq!(
                rule.next_handover(at, tz),
                Some(c.next_handover),
                "{}",
                c.case
            );
            // One shift earlier on the team's clock, so it hands over at the Primary's anchor.
            let secondary = ShiftRule::offset_from(&rule, 1, tz);
            assert_eq!(secondary.anchor_micros, c.secondary_anchor, "{}", c.case);
            assert_eq!(
                secondary.next_handover(c.secondary_anchor, tz),
                Some(c.secondary_next_handover),
                "{}",
                c.case
            );
        }
    }
}

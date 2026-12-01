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

//! Teams and schedules — an on-call team is not an RBAC group, or a role change could rewrite it.

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::rotation::{
    AwayShift, CoverageSegment, DEFAULT_ROTATION_NAME, GridError, MAX_AWAY_SHIFTS, MINUTES_PER_DAY,
    OnCallPosition, Rotation, ScheduleOverride, ShiftRule, Unavailability, away_assignments,
    candidate_boundaries, colliding_rotations, everyone_on_call, resolve_on_call, resolve_window,
};

/// A group of people who can be paged together.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Team {
    pub id: String,
    pub org_id: String,
    pub name: String,
    /// IANA name, used to render schedules in the team's own working hours.
    /// Stored, not interpreted — resolution is in absolute micros.
    pub timezone: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Alert Destination names this team is talked to on — the room the record
    /// is posted to, as opposed to the people the ladder wakes.
    ///
    /// `None` means never set and falls back to
    /// `EscalationPolicy::destinations`, so stored policies keep working;
    /// `Some([])` means deliberately no channel. Precedence lives in
    /// `config::meta::oncall::policy::team_channel`.
    ///
    /// On the team rather than the policy because a team's room is not a
    /// property of its ladder — you want it without editing a rung — and a
    /// whole-row super-cluster snapshot built from `Team` would otherwise have
    /// to carry a column it cannot see.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_destinations: Option<Vec<String>>,
    /// Slack Enterprise Grid id of the team's room, if any; matched with `slack_workspace_id`
    /// by the Slack app's team rule (D45).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slack_enterprise_id: Option<String>,
    /// Slack team id of the team's room, set by `/o2 oncall here` (RO-1).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slack_workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slack_channel_id: Option<String>,
    /// Display only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slack_channel_name: Option<String>,
    /// The team's webhook destination that posts to the same Slack room.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slack_same_room_destination: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl Team {
    pub fn tz(&self) -> chrono_tz::Tz {
        self.timezone.parse().unwrap_or(chrono_tz::UTC)
    }
}

/// Membership — a flat list of who is on the team.
///
/// Deliberately carries no level. Which rung somebody covers is a property of
/// the rotation (`Schedule.rotations`): a person is on the team, and the
/// schedule says when they are primary, secondary, or neither. A level here
/// would force one row per level per person and split one fact across two
/// places.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TeamMember {
    pub id: String,
    pub team_id: String,
    pub user_email: String,
}

/// A team's rotations, one per staffed level.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Schedule {
    pub id: String,
    pub org_id: String,
    pub team_id: String,
    pub timezone: String,
    pub rotations: Vec<Rotation>,
    /// Covers in force over this schedule.
    ///
    /// Carried on the schedule rather than fetched at each call site because
    /// every resolution has to see them. An override the page path forgets to
    /// load is worse than no override feature at all: the engineer who arranged
    /// cover stops watching, and the page still goes to them.
    ///
    /// Stored in `oncall_overrides`, not in the schedule row — they have their
    /// own lifecycle and audit trail.
    #[serde(default)]
    pub overrides: Vec<ScheduleOverride>,
    /// Absences in force over this schedule, for the people on its rotations.
    ///
    /// Carried here for the same reason as the covers, against the same
    /// failure: a path that loads the schedule and forgets the absences gets a
    /// plausible answer that pages somebody on a beach. Stored org-wide in
    /// `oncall_unavailability` and narrowed to this schedule's members by the
    /// loader.
    #[serde(default)]
    pub unavailability: Vec<Unavailability>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Where a newly added team member belongs on the team's rotations.
///
/// Membership and the rotation are two facts — being on the team, and being in
/// the handover order — and they have to stay in step. The seeding path only
/// ran for a team's first members, so anybody added afterwards was on the team
/// and on no rotation: the default ladder's `NextOnCall` rung resolved to
/// nobody, and the second rung of every page went nowhere.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MemberPlacement {
    /// They are already in the handover order. Nothing to write.
    AlreadyOnRotation,
    /// Appended to the team's single rotation, at the end of the order.
    /// `rotations` is what to store.
    Appended {
        rotation: String,
        rotations: Vec<Rotation>,
    },
    /// The team has no rotation yet. Building one needs an anchor, which needs
    /// a clock, so the caller does it.
    NoRotationYet,
    /// The team runs several rotations — layers, follow-the-sun, a weekend
    /// shift. Which one a new person covers is a real scheduling decision, and
    /// guessing would put somebody on call for hours they never agreed to.
    NeedsManualPlacement,
}

/// Decide where `user_email` goes when they join a team that already has
/// rotations.
///
/// A team with exactly one unrestricted rotation is still on the shipped
/// default shape, so appending to the end of the handover order is unambiguous
/// and is what somebody adding a person means. The moment there are layers or
/// restrictions, placement stops being obvious and stops being automatic.
pub fn place_member(
    rotations: &[Rotation],
    user_email: &str,
    now: i64,
    tz: chrono_tz::Tz,
) -> MemberPlacement {
    let email = user_email.trim().to_ascii_lowercase();
    let names = |r: &Rotation| {
        r.shift_rules.iter().any(|s| {
            s.members
                .iter()
                .any(|m| m.trim().to_ascii_lowercase() == email)
        })
    };
    if rotations.iter().any(names) {
        return MemberPlacement::AlreadyOnRotation;
    }
    // All rotations, not just the first: a Primary/Secondary pair that drifts collides.
    let simple = |r: &Rotation| matches!(r.shift_rules.as_slice(), [only] if only.restrictions.is_empty() && only.priority == 0);
    match rotations {
        [] => MemberPlacement::NoRotationYet,
        _ if rotations.iter().all(simple) => {
            let rules: Vec<&ShiftRule> = rotations
                .iter()
                .filter_map(|r| r.shift_rules.first())
                .collect();
            let joined = |r: &ShiftRule| {
                let mut members = r.members.clone();
                members.push(email.clone());
                members
            };
            let appended: Vec<Rotation> = rotations
                .iter()
                .map(|r| {
                    let mut next = r.clone();
                    if let Some(rule) = next.shift_rules.first_mut() {
                        *rule = with_roster_paired(rule, &rules, &joined, now, tz);
                    }
                    next
                })
                .collect();
            MemberPlacement::Appended {
                rotations: appended,
                rotation: rotations
                    .iter()
                    .map(|r| r.name.clone())
                    .collect::<Vec<_>>()
                    .join(", "),
            }
        }
        _ => MemberPlacement::NeedsManualPlacement,
    }
}

/// What taking one person off a team did to its rotations. Carries the coverage
/// consequences rather than just the new list: the only thing worse than a
/// rotation with nobody on it is one nobody was told about.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemberRemoval {
    /// The rotations as they now stand, ready to be stored.
    pub rotations: Vec<Rotation>,
    /// Rotations this person was the last member of. Each one is a shift that
    /// now has nobody on it.
    pub emptied_rotations: Vec<String>,
    /// Whether anything actually changed. `false` means they were on the team
    /// but on no rotation, and the schedule does not need rewriting.
    pub changed: bool,
    /// The team is left with no rotation at all, so a page for it would reach
    /// nobody.
    pub leaves_no_rotation: bool,
}

impl MemberRemoval {
    /// One line an operator can be shown, or `None` when coverage is intact.
    pub fn coverage_warning(&self) -> Option<String> {
        if self.emptied_rotations.is_empty() {
            return None;
        }
        let names = self.emptied_rotations.join(", ");
        Some(if self.leaves_no_rotation {
            format!(
                "removing this member emptied the last rotation ({names}); the team now pages nobody"
            )
        } else {
            format!("removing this member emptied the rotation(s) {names}, which now staff nobody")
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TeamError {
    EmptyName,
    /// Two shift rules of one rotation in force at once that the precedence cannot order.
    AmbiguousRotations {
        rotation: String,
        first: String,
        second: String,
    },
    InvalidRotation(super::rotation::RotationError),
    /// Two rotations sharing an id. A level points at one, so the policy would
    /// be ambiguous about which position it pages.
    DuplicateRotationId(String),
}

/// How many instants one coverage sweep will probe for a single schedule.
///
/// A week of hourly steps is 168; the rest is headroom for a team running
/// several layers. A stop, not a target: hitting it means the walk gave up, and
/// giving up reports no gap rather than a false one.
const MAX_COVERAGE_PROBES: usize = 2_000;

/// Words in a one-bit-per-minute mask of the local week.
const WEEK_MASK_WORDS: usize = (7 * MINUTES_PER_DAY as usize).div_ceil(64);

type WeekMask = [u64; WEEK_MASK_WORDS];

impl Schedule {
    /// The schedule's timezone, or UTC if it names one this build cannot
    /// resolve. Restrictions are expressed in local wall time, so an
    /// unparseable zone must not silently drop every restricted layer.
    pub fn tz(&self) -> chrono_tz::Tz {
        self.timezone.parse().unwrap_or(chrono_tz::UTC)
    }

    /// This team's rotations, in stored order.
    ///
    /// Replaced `slots()`, which reported names from three sources — rotations
    /// that staffed a slot, rotations that declared they derived one, and an
    /// implicit append. Two of the three produced positions with no roster.
    pub fn rotation_names(&self) -> Vec<String> {
        self.rotations
            .iter()
            .filter(|r| r.validate().is_ok())
            .map(|r| r.name.clone())
            .collect()
    }

    /// A rotation by id. What a level of the escalation policy resolves with.
    pub fn rotation(&self, rotation_id: &str) -> Option<&Rotation> {
        self.rotations.iter().find(|r| r.id == rotation_id)
    }

    /// Whether this team staffs more than one position.
    pub fn has_several_rotations(&self) -> bool {
        self.rotations
            .iter()
            .filter(|r| r.validate().is_ok())
            .count()
            > 1
    }

    /// The rotation a team's first level pages when nothing says otherwise: the
    /// one named [`DEFAULT_ROTATION_NAME`], or the first that validates.
    ///
    /// A fallback for reads, not a resolution rule. Levels store an id; this
    /// exists so a screen with nothing selected yet has something to show.
    pub fn primary_rotation(&self) -> Option<&Rotation> {
        self.rotations
            .iter()
            .filter(|r| r.validate().is_ok())
            .find(|r| r.name.eq_ignore_ascii_case(DEFAULT_ROTATION_NAME))
            .or_else(|| self.rotations.iter().find(|r| r.validate().is_ok()))
    }

    /// Everyone on call at `at`, one entry per rotation.
    pub fn on_call_at(&self, at: i64) -> Vec<OnCallPosition> {
        resolve_on_call(
            &self.rotations,
            &self.overrides,
            &self.unavailability,
            at,
            self.tz(),
        )
    }

    /// The person on call at `at` in one rotation.
    pub fn on_call_in(&self, rotation_id: &str, at: i64) -> Option<String> {
        self.rotation(rotation_id)?
            .on_call(&self.overrides, &self.unavailability, at, self.tz())
    }

    /// Everyone on one rotation at `at`, on shift or not.
    pub fn everyone_in(&self, rotation_id: &str, at: i64) -> Vec<String> {
        self.rotation(rotation_id)
            .map(|r| r.everyone(&self.overrides, &self.unavailability, at, self.tz()))
            .unwrap_or_default()
    }

    /// Everybody this team currently has on call, across every rotation.
    pub fn everyone_on_call(&self, at: i64) -> Vec<String> {
        everyone_on_call(
            &self.rotations,
            &self.overrides,
            &self.unavailability,
            at,
            self.tz(),
        )
    }

    /// Rotations that resolve to the same person at `at` — one pager, two
    /// positions. Reported, not prevented; see [`colliding_rotations`].
    pub fn collisions_at(&self, at: i64) -> Vec<(String, Vec<&Rotation>)> {
        colliding_rotations(
            &self.rotations,
            &self.overrides,
            &self.unavailability,
            at,
            self.tz(),
        )
    }

    /// One rotation's resolved schedule across `[from, to)` — §3b's "final
    /// schedule", which is what a human reads instead of the rule maths.
    pub fn resolved_window(
        &self,
        rotation_id: &str,
        from: i64,
        to: i64,
    ) -> Result<Vec<CoverageSegment>, GridError> {
        let Some(rotation) = self.rotation(rotation_id) else {
            return Ok(Vec::new());
        };
        resolve_window(
            rotation,
            &self.overrides,
            &self.unavailability,
            from,
            to,
            self.tz(),
        )
    }

    /// Shifts in `[from, to)` this schedule would hand to somebody who is away.
    /// The edit-time half of unavailability: the resolver skips them, and this
    /// says so before anybody finds out from the calendar.
    pub fn away_assignments(&self, from: i64, to: i64) -> Vec<AwayShift> {
        away_assignments(
            &self.rotations,
            &self.unavailability,
            from,
            to,
            self.tz(),
            MAX_AWAY_SHIFTS,
        )
    }

    /// Whether a page would reach anybody at all.
    ///
    /// The primary rotation is the question, because that is what the first
    /// level of every shipped ladder pages: a team whose secondary is staffed
    /// and whose primary is not still wakes nobody. An unstaffed rotation
    /// further down is its own risk, so adding a rotation can never turn a
    /// covered team into an uncovered one.
    pub fn is_staffed(&self, at: i64) -> bool {
        self.primary_rotation()
            .and_then(|r| r.on_call(&self.overrides, &self.unavailability, at, self.tz()))
            .is_some()
    }

    /// Rotations that resolve to nobody at `at`, ignoring the primary — which
    /// [`Schedule::is_staffed`] already answers for.
    pub fn unstaffed_rotations(&self, at: i64) -> Vec<String> {
        let primary = self.primary_rotation().map(|r| r.id.clone());
        self.rotations
            .iter()
            .filter(|r| r.validate().is_ok())
            .filter(|r| Some(&r.id) != primary.as_ref())
            .filter(|r| {
                r.on_call(&self.overrides, &self.unavailability, at, self.tz())
                    .is_none()
            })
            .map(|r| r.name.clone())
            .collect()
    }

    /// The first instant in `[from, from + horizon)` at which this schedule
    /// pages nobody, or `None` when the window is covered (02 §8).
    ///
    /// Walked in shift-sized steps: the primary's answer only changes at its
    /// resolver's candidate boundaries, so stepping to the next one finds every
    /// gap a fixed cadence would while asking far fewer questions. `max_step` bounds the
    /// stride, because a rotation with no handover ahead would otherwise be
    /// sampled once and declared covered for a week.
    ///
    /// Pure and given `from`, so the sweep that calls it every fifteen minutes
    /// is testable without waiting a week for a gap.
    pub fn first_coverage_gap(&self, from: i64, horizon: i64, max_step: i64) -> Option<i64> {
        let until = from.saturating_add(horizon);
        let step = max_step.max(1);
        let edges = self
            .primary_rotation()
            .map(|r| {
                candidate_boundaries(
                    r,
                    &self.overrides,
                    &self.unavailability,
                    from,
                    until,
                    self.tz(),
                )
            })
            .unwrap_or_default();
        let mut at = from;
        // A rotation answering "next handover is one microsecond away" must not spin the sweep.
        let mut visits = 0;
        while at < until && visits < MAX_COVERAGE_PROBES {
            visits += 1;
            if !self.is_staffed(at) {
                return Some(at);
            }
            let capped = at.saturating_add(step);
            let next_edge = edges.get(edges.partition_point(|&e| e <= at)).copied();
            at = next_edge.map_or(capped, |next| next.min(capped));
        }
        None
    }

    /// The soonest handover across every rotation, or `None` if unstaffed.
    pub fn next_handover(&self, at: i64) -> Option<i64> {
        let tz = self.tz();
        self.rotations
            .iter()
            .filter_map(|r| r.winning_rule(at, tz))
            .filter_map(|r| r.next_handover(at, tz))
            .min()
    }

    /// Whether this schedule still mentions somebody anywhere — on a rotation,
    /// holding a cover, or as an absence window.
    ///
    /// The offboarding invariant, as a question the schedule answers about
    /// itself. The three places are separately stored and separately deleted:
    /// taking a leaver off the rotations while their cover survives leaves them
    /// on call, because an override outranks every layer. Asking "is this
    /// person anywhere in here" does not have to be updated when a fourth place
    /// to hide is added.
    pub fn names_member(&self, user_email: &str) -> bool {
        let email = user_email.trim().to_ascii_lowercase();
        let is = |m: &str| m.trim().to_ascii_lowercase() == email;
        self.rotations.iter().any(|r| {
            r.shift_rules
                .iter()
                .any(|s| s.members.iter().any(|m| is(m)))
        }) || self.overrides.iter().any(|o| is(&o.user_email))
            || self.unavailability.iter().any(|u| is(&u.user_email))
    }

    pub fn without_member(&self, user_email: &str, now: i64) -> MemberRemoval {
        let email = user_email.trim().to_ascii_lowercase();
        let mut rotations = Vec::with_capacity(self.rotations.len());
        let mut emptied_rotations = Vec::new();
        let mut changed = false;
        let rules: Vec<&ShiftRule> = self
            .rotations
            .iter()
            .flat_map(|r| r.shift_rules.iter())
            .collect();
        let without = |r: &ShiftRule| -> Vec<String> {
            r.members
                .iter()
                .filter(|m| m.trim().to_ascii_lowercase() != email)
                .cloned()
                .collect()
        };

        for rotation in &self.rotations {
            let mut kept_rules = Vec::with_capacity(rotation.shift_rules.len());
            for rule in &rotation.shift_rules {
                let kept = without(rule);
                if kept.len() != rule.members.len() {
                    changed = true;
                }
                // A rule nobody is on fails validation; dropping it beats failing the next edit.
                if kept.is_empty() {
                    continue;
                }
                // A rule this person is not on is not theirs to reorder.
                if kept.len() == rule.members.len() {
                    kept_rules.push(rule.clone());
                    continue;
                }
                kept_rules.push(with_roster_paired(rule, &rules, &without, now, self.tz()));
            }
            if kept_rules.is_empty() {
                emptied_rotations.push(rotation.name.clone());
                continue;
            }
            rotations.push(Rotation {
                shift_rules: kept_rules,
                ..rotation.clone()
            });
        }

        MemberRemoval {
            leaves_no_rotation: changed && rotations.is_empty(),
            rotations,
            emptied_rotations,
            changed,
        }
    }

    pub fn validate(&self) -> Result<(), TeamError> {
        let mut seen_ids = std::collections::HashSet::new();
        for rotation in &self.rotations {
            rotation.validate().map_err(TeamError::InvalidRotation)?;
            // Levels point at an id, so two rotations sharing one leave a policy ambiguous.
            if !seen_ids.insert(rotation.id.trim().to_ascii_lowercase()) {
                return Err(TeamError::DuplicateRotationId(rotation.id.clone()));
            }
            // Different rotations never compete, so only rules inside one can tie.
            let masks: Vec<WeekMask> = rotation.shift_rules.iter().map(week_mask).collect();
            let rules: Vec<_> = rotation.shift_rules.iter().zip(&masks).collect();
            for (i, &first) in rules.iter().enumerate() {
                if let Some(&(second, _)) = rules[i + 1..]
                    .iter()
                    .find(|&&second| rules_tie(first, second))
                {
                    return Err(TeamError::AmbiguousRotations {
                        rotation: rotation.name.clone(),
                        first: first.0.name.clone(),
                        second: second.name.clone(),
                    });
                }
            }
        }
        Ok(())
    }
}

impl Team {
    pub fn validate(&self) -> Result<(), TeamError> {
        if self.name.trim().is_empty() {
            return Err(TeamError::EmptyName);
        }
        Ok(())
    }
}

impl std::fmt::Display for TeamError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::EmptyName => f.write_str("team name cannot be empty"),
            Self::AmbiguousRotations {
                rotation,
                first,
                second,
            } => write!(
                f,
                "in rotation `{rotation}`, the shift rules `{first}` and `{second}` can apply at the same time and neither outranks the other; give one a higher priority"
            ),
            Self::InvalidRotation(e) => write!(f, "invalid rotation: {e}"),
            Self::DuplicateRotationId(id) => write!(
                f,
                "two rotations share the id `{id}`, so a level naming it would be ambiguous"
            ),
        }
    }
}

impl std::error::Error for TeamError {}

/// Whether two rules of one rotation (with week masks) can both be in force unranked (S3). [pure]
fn rules_tie(a: (&ShiftRule, &WeekMask), b: (&ShiftRule, &WeekMask)) -> bool {
    let ((a, a_minutes), (b, b_minutes)) = (a, b);
    if a.priority == b.priority && a.restrictions == b.restrictions {
        return true;
    }
    a.priority == b.priority
        && a.restrictions.len() == b.restrictions.len()
        && a.anchor_micros == b.anchor_micros
        && validity_overlaps(a, b)
        && a_minutes.iter().zip(b_minutes).any(|(x, y)| x & y != 0)
}

/// Whether the two rules' validity windows intersect; an open bound is unbounded. [pure]
fn validity_overlaps(a: &ShiftRule, b: &ShiftRule) -> bool {
    let start = [a.starts_at, b.starts_at].into_iter().flatten().max();
    let end = [a.ends_at, b.ends_at].into_iter().flatten().min();
    start.unwrap_or(i64::MIN) < end.unwrap_or(i64::MAX)
}

/// One bit per local-week minute the rule's restrictions cover; none covers every minute. [pure]
fn week_mask(r: &ShiftRule) -> WeekMask {
    let mut mask = [0u64; WEEK_MASK_WORDS];
    for bit in 0..7 * MINUTES_PER_DAY {
        let (day, minute) = ((bit / MINUTES_PER_DAY) as u8, bit % MINUTES_PER_DAY);
        if r.restrictions.is_empty() || r.restrictions.iter().any(|w| w.covers_local(day, minute)) {
            mask[bit as usize / 64] |= 1 << (bit % 64);
        }
    }
    mask
}

/// The rule `rule` runs exactly one shift behind: same people in the same order, same turn length.
fn pair_leader<'a>(
    rule: &ShiftRule,
    rules: &[&'a ShiftRule],
    tz: chrono_tz::Tz,
) -> Option<&'a ShiftRule> {
    let people = |r: &ShiftRule| -> Vec<String> {
        r.members
            .iter()
            .map(|m| m.trim().to_ascii_lowercase())
            .collect()
    };
    rules.iter().copied().find(|leader| {
        // Secondaries stored before the local-clock offset sit one fixed shift back.
        let behind = ShiftRule::offset_from(leader, 1, tz).anchor_micros == rule.anchor_micros
            || leader.anchor_micros.checked_sub(rule.shift_micros) == Some(rule.anchor_micros);
        leader.shift_micros == rule.shift_micros && behind && people(leader) == people(rule)
    })
}

/// `rule` with new people: a pair's follower copies its leader's order, others keep their holder.
fn with_roster_paired(
    rule: &ShiftRule,
    rules: &[&ShiftRule],
    members_of: &dyn Fn(&ShiftRule) -> Vec<String>,
    now: i64,
    tz: chrono_tz::Tz,
) -> ShiftRule {
    let mut leader = None;
    // Bounded by the rule count, so a chain of rotations one shift apart leads from its first.
    for _ in 0..rules.len() {
        match pair_leader(leader.unwrap_or(rule), rules, tz) {
            Some(next) => leader = Some(next),
            None => break,
        }
    }
    match leader {
        Some(leader) => ShiftRule {
            members: leader.with_roster(members_of(leader), now, tz).members,
            ..rule.clone()
        },
        None => rule.with_roster(members_of(rule), now, tz),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        super::rotation::{MICROS_PER_WEEK, RotationError, TimeWindow},
        *,
    };

    const ANCHOR: i64 = 1_700_000_000_000_000;

    fn schedule(rotations: Vec<Rotation>) -> Schedule {
        Schedule {
            id: "sch_1".into(),
            org_id: "default".into(),
            team_id: "team_1".into(),
            timezone: "Asia/Kolkata".into(),
            rotations,
            overrides: Vec::new(),
            unavailability: Vec::new(),
            created_at: 0,
            updated_at: 0,
        }
    }

    /// One rotation, one rule. `name` doubles as the id, so a test that talks
    /// about "Primary" can also cover it without inventing a second string.
    fn weekly(name: &str, members: &[&str]) -> Rotation {
        Rotation::weekly(
            name,
            name,
            members.iter().map(|s| s.to_string()).collect(),
            ANCHOR,
        )
    }

    /// A bare rule, for the tests that stack several inside one rotation.
    fn rule(name: &str, members: &[&str]) -> ShiftRule {
        ShiftRule::weekly(
            name,
            members.iter().map(|s| s.to_string()).collect(),
            ANCHOR,
        )
    }

    /// One rotation holding several rules — follow-the-sun, in other words.
    fn layered(id: &str, rules: Vec<ShiftRule>) -> Rotation {
        Rotation {
            id: id.into(),
            name: id.into(),
            shift_rules: rules,
            source: None,
        }
    }

    fn team(name: &str) -> Team {
        Team {
            id: "team_1".into(),
            org_id: "default".into(),
            name: name.into(),
            timezone: "UTC".into(),
            description: None,
            // Never set, as every team created before the field reads: the policy's list stands.
            channel_destinations: None,
            slack_enterprise_id: None,
            slack_workspace_id: None,
            slack_channel_id: None,
            slack_channel_name: None,
            slack_same_room_destination: None,
            created_at: 0,
            updated_at: 0,
        }
    }

    #[test]
    fn test_on_call_resolves_the_rotation_in_force() {
        let s = schedule(vec![weekly("Primary", &["ana@o2.ai", "bob@o2.ai"])]);

        let positions = s.on_call_at(ANCHOR);
        // **One** position from one rotation: a second position is a second rotation.
        assert_eq!(positions.len(), 1);
        assert_eq!(positions[0].rotation_name, "Primary");
        assert_eq!(positions[0].user_email, "ana@o2.ai");
        // Still reported, but as the calendar's "up next" — nothing pages it.
        assert_eq!(positions[0].next_user_email.as_deref(), Some("bob@o2.ai"));

        let next_week = s.on_call_at(ANCHOR + MICROS_PER_WEEK);
        assert_eq!(next_week[0].user_email, "bob@o2.ai");
    }

    /// The only coverage question left: would a page reach anybody at all.
    /// There are no longer six slots to leave empty and warn about forever.
    #[test]
    fn test_a_schedule_with_no_usable_rotation_is_unstaffed() {
        let empty = schedule(vec![]);
        assert!(!empty.is_staffed(ANCHOR));
        assert_eq!(empty.on_call_in("Primary", ANCHOR), None);

        let broken = schedule(vec![weekly("Primary", &[])]);
        assert!(!broken.is_staffed(ANCHOR));
    }

    #[test]
    fn test_next_handover_is_the_soonest_across_rotations() {
        let mut fast = weekly("Secondary", &["cara@o2.ai", "dev@o2.ai"]);
        fast.shift_rules[0].shift_micros = MICROS_PER_WEEK / 7;
        let s = schedule(vec![weekly("Primary", &["ana@o2.ai", "bob@o2.ai"]), fast]);
        assert_eq!(
            s.next_handover(ANCHOR),
            Some(ANCHOR + MICROS_PER_WEEK / 7),
            "the daily rotation hands over before the weekly one"
        );
    }

    #[test]
    fn test_next_handover_is_none_without_usable_rotations() {
        assert_eq!(schedule(vec![]).next_handover(ANCHOR), None);
        assert_eq!(
            schedule(vec![weekly("Primary", &[])]).next_handover(ANCHOR),
            None
        );
    }

    #[test]
    fn test_validate_rejects_two_equally_applicable_rotations() {
        // Same priority and (empty) restrictions in one rotation: no rule wins the shift.
        let s = schedule(vec![layered(
            "Primary",
            vec![rule("Day", &["ana@o2.ai"]), rule("Night", &["bob@o2.ai"])],
        )]);
        assert_eq!(
            s.validate(),
            Err(TeamError::AmbiguousRotations {
                rotation: "Primary".into(),
                first: "Day".into(),
                second: "Night".into(),
            })
        );
    }

    /// Spec S3: rules tied on priority, window count and anchor are refused only if they overlap.
    #[test]
    fn test_validate_rejects_tied_rules_that_overlap() {
        let window = |start_minute, end_minute| {
            vec![TimeWindow {
                days: Vec::new(),
                start_minute,
                end_minute,
            }]
        };
        let mut all_day = rule("All day", &["ana@o2.ai"]);
        all_day.restrictions = window(0, 1440);
        let mut early = rule("Early", &["bob@o2.ai"]);
        early.restrictions = window(180, 300);
        let mut early_later = early.clone();
        early_later.starts_at = Some(ANCHOR + MICROS_PER_WEEK);
        let mut all_day_earlier = all_day.clone();
        all_day_earlier.ends_at = Some(ANCHOR + MICROS_PER_WEEK);
        let mut late = rule("Late", &["bob@o2.ai"]);
        late.restrictions = window(300, 1440);
        let mut dawn = rule("Dawn", &["bob@o2.ai"]);
        dawn.restrictions = window(0, 300);
        let mut early_moved = early.clone();
        early_moved.anchor_micros += 1;

        let refused = Err(TeamError::AmbiguousRotations {
            rotation: "Primary".into(),
            first: "All day".into(),
            second: "Early".into(),
        });
        let cases = [
            ("overlapping windows", vec![all_day.clone(), early], refused),
            ("disjoint windows", vec![dawn, late], Ok(())),
            (
                "disjoint validity",
                vec![all_day_earlier, early_later],
                Ok(()),
            ),
            ("different anchor", vec![all_day, early_moved], Ok(())),
        ];
        for (name, rules, expected) in cases {
            let s = schedule(vec![layered("Primary", rules)]);
            assert_eq!(s.validate(), expected, "{name}");
        }
    }

    /// Follow-the-sun regions tie on every key but never share a minute.
    #[test]
    fn test_validate_accepts_a_follow_the_sun_preset() {
        let region = |name: &str, member: &str, start_minute, end_minute| {
            super::super::preset::RegionGroup {
                name: name.into(),
                members: vec![member.into()],
                start_minute,
                end_minute,
            }
        };
        let spec = super::super::preset::PresetSpec::FollowTheSun {
            groups: vec![
                region("APAC", "naoto@o2.ai", 0, 8 * 60),
                region("EMEA", "lars@o2.ai", 8 * 60, 16 * 60),
                region("AMER", "john@o2.ai", 16 * 60, 1440),
            ],
            catch_all: None,
        };
        let rules = super::super::preset::build(&spec, ANCHOR, MICROS_PER_WEEK).unwrap();
        assert_eq!(schedule(vec![layered("Primary", rules)]).validate(), Ok(()));
    }

    /// Every pair of 400 tied, disjoint rules is compared without a week-long minute scan each.
    #[test]
    fn test_validate_stays_fast_for_many_tied_rules() {
        let rules = (0..400u32)
            .map(|i| {
                let mut r = rule(&format!("Slot {i}"), &["ana@o2.ai"]);
                r.restrictions = vec![TimeWindow {
                    days: Vec::new(),
                    start_minute: i * 3,
                    end_minute: i * 3 + 3,
                }];
                r
            })
            .collect();
        let s = schedule(vec![layered("Primary", rules)]);
        let started = std::time::Instant::now();
        assert_eq!(s.validate(), Ok(()));
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }

    /// The same two rules in two rotations are not ambiguous — they are two
    /// positions, and both being on call at once is the point. Under slots the
    /// two shapes were distinguished by a string; a rotation makes them
    /// different objects, so the check moves inside one.
    #[test]
    fn test_two_rotations_covering_the_same_hours_are_not_ambiguous() {
        let s = schedule(vec![
            weekly("Primary", &["ana@o2.ai"]),
            weekly("Secondary", &["bob@o2.ai"]),
        ]);
        assert_eq!(s.validate(), Ok(()));
        assert_eq!(s.on_call_at(ANCHOR).len(), 2, "two positions, two answers");
    }

    #[test]
    fn test_validate_propagates_rotation_errors() {
        let s = schedule(vec![weekly("Primary", &[])]);
        assert_eq!(
            s.validate(),
            Err(TeamError::InvalidRotation(RotationError::Rule(
                super::super::rotation::ShiftRuleError::NoMembers
            )))
        );
    }

    /// A day past Sunday matches no local day, so the rule would save and never apply.
    #[test]
    fn test_validate_refuses_a_restriction_day_outside_the_week() {
        for (days, refused) in [(vec![200], true), (vec![7], true), (vec![0, 6], false)] {
            let mut rotation = weekly("Primary", &["ana@o2.ai"]);
            rotation.shift_rules[0].restrictions = vec![TimeWindow {
                days: days.clone(),
                start_minute: 0,
                end_minute: MINUTES_PER_DAY,
            }];
            let verdict = schedule(vec![rotation]).validate();
            assert_eq!(verdict.is_err(), refused, "{days:?}: {verdict:?}");
            if let Err(e) = verdict {
                assert!(e.to_string().contains("0 (Monday) and 6 (Sunday)"), "{e}");
            }
        }
    }

    #[test]
    fn test_validate_accepts_a_partially_staffed_team() {
        let s = schedule(vec![weekly("Primary", &["ana@o2.ai"])]);
        s.validate().unwrap();
    }

    /// The bug this prevents: only a team's first members ever reached its
    /// rotation, so a team built one person at a time ended up with a
    /// one-person rotation. `NextOnCall` then resolved to nobody.
    #[test]
    fn test_a_member_added_later_joins_the_existing_rotation() {
        let rotations = vec![weekly("On-call rotation", &["ana@o2.ai"])];
        let placement = place_member(&rotations, "  BOB@o2.ai ", ANCHOR, chrono_tz::UTC);

        let MemberPlacement::Appended {
            rotation,
            rotations,
        } = placement
        else {
            panic!("a later member must still reach the rotation");
        };
        assert_eq!(rotation, "On-call rotation");
        assert_eq!(
            rotations[0].shift_rules[0].members,
            vec!["ana@o2.ai".to_string(), "bob@o2.ai".to_string()],
            "appended at the end of the handover order, lowercased"
        );

        // And the ladder's second rung now reaches somebody.
        let s = Schedule {
            rotations,
            ..schedule(vec![])
        };
        assert_eq!(
            s.on_call_in("On-call rotation", ANCHOR).as_deref(),
            Some("ana@o2.ai")
        );
        assert_eq!(
            s.rotation("On-call rotation")
                .unwrap()
                .next_holder(&s.unavailability, ANCHOR, s.tz())
                .as_deref(),
            Some("bob@o2.ai")
        );
    }

    /// Adding somebody twice must not put them on the rotation twice — a
    /// duplicate fails `Rotation::validate` and would double their share of the
    /// on-call load.
    #[test]
    fn test_adding_a_member_who_is_already_on_the_rotation_changes_nothing() {
        let rotations = vec![weekly("On-call rotation", &["ana@o2.ai", "bob@o2.ai"])];
        assert_eq!(
            place_member(&rotations, "BOB@o2.ai", ANCHOR, chrono_tz::UTC),
            MemberPlacement::AlreadyOnRotation
        );
    }

    /// A team running layers has made a real scheduling decision. Appending a
    /// new person to whichever rotation happened to be first could put them on
    /// call for a weekend they never agreed to.
    #[test]
    fn test_a_hand_edited_schedule_is_not_rewritten_behind_the_operators_back() {
        let mut weekend = weekly("Weekends", &["bob@o2.ai"]);
        weekend.shift_rules[0].priority = 10;
        let layered = vec![weekly("Weekdays", &["ana@o2.ai"]), weekend];
        assert_eq!(
            place_member(&layered, "cara@o2.ai", ANCHOR, chrono_tz::UTC),
            MemberPlacement::NeedsManualPlacement
        );

        // A single rotation with restriction windows is equally deliberate.
        let mut restricted = weekly("Office hours", &["ana@o2.ai"]);
        restricted.shift_rules[0].restrictions = vec![super::super::rotation::TimeWindow {
            days: vec![0, 1, 2, 3, 4],
            start_minute: 9 * 60,
            end_minute: 17 * 60,
        }];
        assert_eq!(
            place_member(&[restricted], "cara@o2.ai", ANCHOR, chrono_tz::UTC),
            MemberPlacement::NeedsManualPlacement
        );
    }

    /// A team whose last rotation was emptied by a removal has nowhere to
    /// append to; building one needs an anchor, so the caller does it.
    #[test]
    fn test_a_team_with_no_rotation_yet_asks_the_caller_to_seed_one() {
        assert_eq!(
            place_member(&[], "ana@o2.ai", ANCHOR, chrono_tz::UTC),
            MemberPlacement::NoRotationYet
        );
    }

    /// The bug this prevents: removing somebody from the team deleted the
    /// membership row and left the rotations untouched, so a departed engineer
    /// kept getting woken by a schedule nobody remembered they were on.
    #[test]
    fn test_removing_a_member_takes_them_off_the_rotation() {
        let s = schedule(vec![weekly(
            "On-call rotation",
            &["ana@o2.ai", "bob@o2.ai", "cara@o2.ai"],
        )]);
        let removal = s.without_member("bob@o2.ai", ANCHOR);

        assert!(removal.changed);
        assert_eq!(
            removal.rotations[0].shift_rules[0].members,
            vec!["ana@o2.ai".to_string(), "cara@o2.ai".to_string()]
        );
        assert!(removal.emptied_rotations.is_empty());
        assert!(!removal.leaves_no_rotation);

        // And they are on call at no instant afterwards.
        let after = Schedule {
            rotations: removal.rotations,
            ..s
        };
        for week in 0..6i64 {
            assert_ne!(
                after
                    .on_call_in("Primary", ANCHOR + week * MICROS_PER_WEEK)
                    .as_deref(),
                Some("bob@o2.ai"),
                "week {week}"
            );
        }
    }

    /// Being on two layers is a scheduling choice, not two different people:
    /// leaving them on one of them would still page them.
    #[test]
    fn test_removing_a_member_clears_every_layer_they_appear_on() {
        let mut weekday = weekly("Weekdays", &["ana@o2.ai", "bob@o2.ai"]);
        weekday.shift_rules[0].priority = 10;
        let s = schedule(vec![
            weekly("Catch-all", &["bob@o2.ai", "cara@o2.ai"]),
            weekday,
        ]);
        let removal = s.without_member("bob@o2.ai", ANCHOR);

        assert_eq!(removal.rotations.len(), 2);
        for rotation in &removal.rotations {
            assert!(
                !rotation
                    .shift_rules
                    .iter()
                    .any(|s| s.members.iter().any(|m| m == "bob@o2.ai")),
                "{} still carries the removed member",
                rotation.name
            );
        }
    }

    /// A rotation whose last member leaves is a shift with nobody on it. It is
    /// dropped rather than stored empty — an empty rotation fails validation, so
    /// the next schedule edit would be refused for a reason nobody could see —
    /// and the emptying is reported so it can be said out loud.
    #[test]
    fn test_emptying_a_rotation_is_reported_not_stored() {
        let s = schedule(vec![weekly("Catch-all", &["ana@o2.ai"]), {
            let mut r = weekly("Weekends", &["bob@o2.ai"]);
            r.shift_rules[0].priority = 10;
            r
        }]);
        let removal = s.without_member("bob@o2.ai", ANCHOR);

        assert_eq!(removal.rotations.len(), 1, "the empty rotation is dropped");
        assert_eq!(removal.emptied_rotations, vec!["Weekends".to_string()]);
        assert!(!removal.leaves_no_rotation, "the catch-all still staffs");
        assert!(
            removal.coverage_warning().unwrap().contains("Weekends"),
            "the operator has to be told which shift lost its cover"
        );

        let after = Schedule {
            rotations: removal.rotations,
            ..s
        };
        after.validate().unwrap();
    }

    /// The worst case: the person leaving was the whole rotation. The team now
    /// pages nobody, which must be stated rather than discovered at 3am.
    #[test]
    fn test_removing_the_last_person_leaves_a_named_coverage_gap() {
        let s = schedule(vec![weekly("On-call rotation", &["ana@o2.ai"])]);
        let removal = s.without_member("ANA@o2.ai", ANCHOR);

        assert!(removal.changed, "matching is case-insensitive");
        assert!(removal.rotations.is_empty());
        assert!(removal.leaves_no_rotation);
        assert_eq!(
            removal.emptied_rotations,
            vec!["On-call rotation".to_string()]
        );
        assert!(removal.coverage_warning().unwrap().contains("pages nobody"));

        let after = Schedule {
            rotations: removal.rotations,
            ..s
        };
        assert!(!after.is_staffed(ANCHOR));
    }

    /// Somebody on the team but on no rotation costs no write: reporting a
    /// change would rewrite the schedule for nothing and bump its `updated_at`
    /// every time a name is tidied up.
    #[test]
    fn test_removing_somebody_who_was_never_on_a_rotation_changes_nothing() {
        let s = schedule(vec![weekly("On-call rotation", &["ana@o2.ai"])]);
        let removal = s.without_member("newcomer@o2.ai", ANCHOR);

        assert!(!removal.changed);
        assert!(!removal.leaves_no_rotation);
        assert_eq!(removal.rotations, s.rotations);
        assert_eq!(removal.coverage_warning(), None);
    }

    /// Before the first handover the last person is on, so an appended newcomer went on call.
    #[test]
    fn test_a_member_added_before_the_first_handover_is_not_put_on_call() {
        let now = ANCHOR - 24 * 60 * 60 * 1_000_000;
        let rotations = vec![weekly("Primary", &["ana@o2.ai", "bob@o2.ai"])];
        let MemberPlacement::Appended { rotations, .. } =
            place_member(&rotations, "cara@o2.ai", now, chrono_tz::Asia::Kolkata)
        else {
            panic!("a single plain rotation takes the newcomer");
        };
        let s = schedule(rotations);
        assert_eq!(
            s.rotation("Primary").unwrap().shift_rules[0].order_at(now, s.tz()),
            vec!["bob@o2.ai", "ana@o2.ai", "cara@o2.ai"]
        );
    }

    /// Dropping the holder hands the shift to whoever was next, not where the modulo lands.
    #[test]
    fn test_removing_the_holder_hands_the_shift_to_the_next_person() {
        // Shift 4 of three people: bob holds, cara is next.
        let now = ANCHOR + 4 * MICROS_PER_WEEK;
        let s = schedule(vec![weekly(
            "Primary",
            &["ana@o2.ai", "bob@o2.ai", "cara@o2.ai"],
        )]);
        assert_eq!(s.on_call_in("Primary", now).as_deref(), Some("bob@o2.ai"));
        let after = Schedule {
            rotations: s.without_member("bob@o2.ai", now).rotations,
            ..s
        };
        assert_eq!(
            after.on_call_in("Primary", now).as_deref(),
            Some("cara@o2.ai")
        );
    }

    /// A pair one shift apart, marked or not, must never share a person after an edit.
    #[test]
    fn test_a_pair_one_shift_apart_never_shares_a_person_after_an_edit() {
        // Shift 4 of three people: Primary holds bob, the Secondary holds cara.
        let now = ANCHOR + 4 * MICROS_PER_WEEK;
        let people = ["ana@o2.ai", "bob@o2.ai", "cara@o2.ai"];
        // Exactly as the team form saves it: same roster, anchor one shift back, no marker.
        let mut secondary = weekly("Secondary", &people);
        secondary.shift_rules[0].anchor_micros = ANCHOR - MICROS_PER_WEEK;
        for stored in [
            vec![weekly("Primary", &people), secondary.clone()],
            vec![secondary.clone(), weekly("Primary", &people)],
        ] {
            assert_pair_stays_apart(&schedule(stored), now);
        }
    }

    /// Three rotations each one shift apart all follow the first, so nobody holds two at once.
    #[test]
    fn test_a_chain_of_three_rotations_follows_the_first() {
        // Shift 4 of four people: Primary holds ana, Secondary bob, Third cara.
        let now = ANCHOR + 4 * MICROS_PER_WEEK;
        let people = ["ana@o2.ai", "bob@o2.ai", "cara@o2.ai", "dan@o2.ai"];
        // As the team form saves a third staffed rotation: anchor two shifts back.
        let behind = |name: &str, shifts: i64| {
            let mut r = weekly(name, &people);
            r.shift_rules[0].anchor_micros = ANCHOR - shifts * MICROS_PER_WEEK;
            r
        };
        let s = schedule(vec![
            behind("Primary", 0),
            behind("Secondary", 1),
            behind("Third", 2),
        ]);
        let added = match place_member(&s.rotations, "eve@o2.ai", now, s.tz()) {
            MemberPlacement::Appended { rotations, .. } => rotations,
            other => panic!("three plain rotations take the newcomer, got {other:?}"),
        };
        // (case, rotations after, roster size, who the Primary must hold now)
        let cases = [
            (
                "remove the holder",
                s.without_member("ana@o2.ai", now).rotations,
                3,
                "bob@o2.ai",
            ),
            (
                "remove the next person",
                s.without_member("bob@o2.ai", now).rotations,
                3,
                "ana@o2.ai",
            ),
            ("add a member", added, 5, "ana@o2.ai"),
        ];
        for (case, rotations, len, holder) in cases {
            for r in &rotations {
                assert_eq!(
                    r.shift_rules[0].members, rotations[0].shift_rules[0].members,
                    "{case}"
                );
            }
            let after = Schedule {
                rotations,
                ..s.clone()
            };
            assert_eq!(
                after.on_call_in("Primary", now).as_deref(),
                Some(holder),
                "{case}"
            );
            for week in 0..2 * len {
                let at = now + week * MICROS_PER_WEEK;
                let on: Vec<_> = ["Primary", "Secondary", "Third"]
                    .iter()
                    .map(|id| after.on_call_in(id, at))
                    .collect();
                assert!(on.iter().all(Option::is_some), "{case}: week {week}");
                assert!(
                    on[0] != on[1] && on[1] != on[2] && on[0] != on[2],
                    "{case}: week {week}"
                );
            }
        }
    }

    /// A London Secondary one local shift back, or one fixed week back (stored), is a pair.
    #[test]
    fn test_a_pair_across_a_clock_change_is_still_a_pair() {
        // Monday 26 Oct 2026 09:00 GMT, the day after the clocks went back.
        let primary_anchor = 1_793_005_200_000_000;
        let people = ["ana@o2.ai", "bob@o2.ai", "cara@o2.ai"];
        // (case, Secondary anchor): 19 Oct 09:00 BST, and the old 19 Oct 10:00 BST.
        let cases = [
            ("local one shift earlier", 1_792_396_800_000_000),
            ("fixed week earlier", primary_anchor - MICROS_PER_WEEK),
        ];
        for (case, secondary_anchor) in cases {
            let mut primary = weekly("Primary", &people);
            primary.shift_rules[0].anchor_micros = primary_anchor;
            let mut secondary = weekly("Secondary", &people);
            secondary.shift_rules[0].anchor_micros = secondary_anchor;
            let s = Schedule {
                timezone: "Europe/London".into(),
                ..schedule(vec![primary, secondary])
            };
            let now = primary_anchor + 4 * MICROS_PER_WEEK;
            let added = match place_member(&s.rotations, "dan@o2.ai", now, s.tz()) {
                MemberPlacement::Appended { rotations, .. } => rotations,
                other => panic!("{case}: a default pair takes the newcomer, got {other:?}"),
            };
            assert_eq!(
                added[1].shift_rules[0].members, added[0].shift_rules[0].members,
                "{case}"
            );
        }
    }

    /// Same people in a different order is not a pair, so each rule keeps its own holder.
    #[test]
    fn test_a_hand_built_reordered_rotation_stays_independent() {
        let now = ANCHOR + 4 * MICROS_PER_WEEK;
        let s = schedule(vec![
            weekly("Primary", &["ana@o2.ai", "bob@o2.ai", "cara@o2.ai"]),
            weekly("Other", &["bob@o2.ai", "cara@o2.ai", "ana@o2.ai"]),
        ]);
        let added = match place_member(&s.rotations, "dan@o2.ai", now, s.tz()) {
            MemberPlacement::Appended { rotations, .. } => rotations,
            other => panic!("two plain rotations take the newcomer, got {other:?}"),
        };
        let removed = s.without_member("cara@o2.ai", now).rotations;
        let edit = |members: &[String], change: &dyn Fn(&mut Vec<String>)| {
            let mut next = members.to_vec();
            change(&mut next);
            next
        };
        for (i, before) in s.rotations.iter().enumerate() {
            let rule = &before.shift_rules[0];
            let alone_added = rule.with_roster(
                edit(&rule.members, &|m| m.push("dan@o2.ai".into())),
                now,
                s.tz(),
            );
            let alone_removed = rule.with_roster(
                edit(&rule.members, &|m| m.retain(|x| x != "cara@o2.ai")),
                now,
                s.tz(),
            );
            assert_eq!(added[i].shift_rules[0], alone_added, "add: {}", before.name);
            assert_eq!(
                removed[i].shift_rules[0], alone_removed,
                "remove: {}",
                before.name
            );
        }
    }

    /// A rule the removed person is not on is left exactly as it was.
    #[test]
    fn test_a_rule_without_the_removed_person_is_untouched() {
        let now = ANCHOR + 4 * MICROS_PER_WEEK;
        let s = schedule(vec![
            weekly("Primary", &["ana@o2.ai", "bob@o2.ai", "cara@o2.ai"]),
            weekly("Other", &["bob@o2.ai", "cara@o2.ai", "ana@o2.ai"]),
            weekly("Night", &["dan@o2.ai", "eve@o2.ai"]),
        ]);
        let after = s.without_member("dan@o2.ai", now).rotations;
        assert_eq!(after[0], s.rotations[0]);
        assert_eq!(after[1], s.rotations[1]);
    }

    fn assert_pair_stays_apart(s: &Schedule, now: i64) {
        let tz = s.tz();
        let added = match place_member(&s.rotations, "dan@o2.ai", now, tz) {
            MemberPlacement::Appended { rotations, .. } => rotations,
            other => panic!("a default pair takes the newcomer, got {other:?}"),
        };
        // (case, rotations after, roster size, who the Primary must hold now)
        let cases = [
            (
                "remove the holder",
                s.without_member("bob@o2.ai", now).rotations,
                2,
                "cara@o2.ai",
            ),
            (
                "remove the next person",
                s.without_member("cara@o2.ai", now).rotations,
                2,
                "bob@o2.ai",
            ),
            ("add a member", added, 4, "bob@o2.ai"),
        ];
        for (case, rotations, len, holder) in cases {
            let after = Schedule {
                rotations,
                ..s.clone()
            };
            assert_eq!(
                after.on_call_in("Primary", now).as_deref(),
                Some(holder),
                "{case}"
            );
            for week in 0..2 * len {
                let at = now + week * MICROS_PER_WEEK;
                let (first, second) = (
                    after.on_call_in("Primary", at),
                    after.on_call_in("Secondary", at),
                );
                assert!(first.is_some(), "{case}: week {week}");
                assert_ne!(first, second, "{case}: week {week}");
            }
        }
    }

    // Every `Schedule` accessor faces the same cover: one caller missing it pages the excused.
    fn covered(rotations: Vec<Rotation>, o: super::super::rotation::ScheduleOverride) -> Schedule {
        Schedule {
            overrides: vec![o],
            ..schedule(rotations)
        }
    }

    fn a_cover(user: &str, start: i64, end: i64) -> super::super::rotation::ScheduleOverride {
        super::super::rotation::ScheduleOverride {
            rotation_id: "On-call rotation".into(),
            id: "ov_1".into(),
            org_id: "default".into(),
            team_id: "team_1".into(),
            user_email: user.into(),
            start_at: start,
            end_at: end,
            covering_for: None,
            reason: None,
            created_by: "ana@o2.ai".into(),
            created_at: 1,
        }
    }

    #[test]
    fn test_every_schedule_accessor_honours_an_override() {
        let s = covered(
            vec![weekly("On-call rotation", &["ana@o2.ai", "bob@o2.ai"])],
            a_cover("sam@o2.ai", ANCHOR, ANCHOR + MICROS_PER_WEEK / 7),
        );

        assert_eq!(
            s.on_call_in("On-call rotation", ANCHOR),
            Some("sam@o2.ai".into())
        );
        assert_eq!(s.on_call_at(ANCHOR)[0].user_email, "sam@o2.ai");
        assert_eq!(
            s.on_call_at(ANCHOR)[0].override_id.as_deref(),
            Some("ov_1"),
            "a page has to be able to say why somebody off the roster got it"
        );
        assert_eq!(
            s.rotation("On-call rotation")
                .unwrap()
                .next_holder(&s.unavailability, ANCHOR, s.tz()),
            Some("bob@o2.ai".into()),
            "the roster's own handover order is untouched"
        );
        assert!(
            s.everyone_in("On-call rotation", ANCHOR)
                .contains(&"sam@o2.ai".to_string())
        );
        assert!(s.is_staffed(ANCHOR));
    }

    /// A schedule with nobody rostered but a cover standing over it is staffed.
    /// Reporting a coverage gap would send an operator hunting for a hole
    /// somebody already filled.
    #[test]
    fn test_a_cover_over_an_unstaffed_schedule_counts_as_coverage() {
        // A retired rule resolves to nobody, and cover is checked first, so it staffs the hole.
        let mut retired = weekly("On-call rotation", &["ana@o2.ai"]);
        retired.shift_rules[0].ends_at = Some(ANCHOR);
        let s = covered(vec![retired], a_cover("sam@o2.ai", ANCHOR, ANCHOR + 1_000));

        assert!(s.is_staffed(ANCHOR));
        assert_eq!(
            s.on_call_in("On-call rotation", ANCHOR),
            Some("sam@o2.ai".into())
        );
        assert!(
            !s.is_staffed(ANCHOR + 1_000),
            "and unstaffed again after it"
        );
    }

    /// A cover naming a rotation the team does not have staffs nothing.
    ///
    /// It used to conjure the position — the same class of thing as the derived
    /// secondary: a position existing because something other than a rotation
    /// asked for it. An orphaned cover is now inert, and the team reads as
    /// unstaffed, which is true.
    #[test]
    fn test_a_cover_naming_no_rotation_staffs_nothing() {
        let s = covered(vec![], a_cover("sam@o2.ai", ANCHOR, ANCHOR + 1_000));
        assert!(!s.is_staffed(ANCHOR));
        assert!(s.on_call_at(ANCHOR).is_empty());
    }

    /// §3b's final schedule, off the schedule the UI already holds.
    #[test]
    fn test_the_resolved_window_comes_off_the_schedule() {
        let s = covered(
            vec![weekly("On-call rotation", &["ana@o2.ai"])],
            a_cover("sam@o2.ai", ANCHOR + 1_000, ANCHOR + 2_000),
        );
        let segments = s
            .resolved_window("On-call rotation", ANCHOR, ANCHOR + 3_000)
            .unwrap();
        assert_eq!(segments.len(), 3);
        assert_eq!(segments[1].user_email.as_deref(), Some("sam@o2.ai"));
        assert!(
            s.resolved_window("On-call rotation", ANCHOR + 1, ANCHOR)
                .is_err()
        );
    }

    /// Old rows carry no overrides array; they must load as "no covers"
    /// rather than failing to parse.
    #[test]
    fn test_a_schedule_without_overrides_still_parses() {
        let json = r#"{"id":"s","org_id":"o","team_id":"t","timezone":"UTC",
            "rotations":[],"created_at":0,"updated_at":0}"#;
        let s: Schedule = serde_json::from_str(json).unwrap();
        assert!(s.overrides.is_empty());
    }

    #[test]
    fn test_team_name_must_not_be_blank() {
        assert_eq!(team("  ").validate(), Err(TeamError::EmptyName));
        assert_eq!(team("").validate(), Err(TeamError::EmptyName));
        team("Platform").validate().unwrap();
    }

    #[test]
    fn test_optional_description_is_omitted_when_absent() {
        let t = team("Platform");
        let json = serde_json::to_string(&t).unwrap();
        assert!(!json.contains("description"));
        assert_eq!(serde_json::from_str::<Team>(&json).unwrap(), t);
    }

    #[test]
    fn test_schedule_round_trips_through_json() {
        let s = schedule(vec![
            weekly("Primary", &["ana@o2.ai", "bob@o2.ai"]),
            weekly("Secondary", &["cara@o2.ai"]),
        ]);
        let back: Schedule = serde_json::from_str(&serde_json::to_string(&s).unwrap()).unwrap();
        assert_eq!(back, s);
    }

    // ── The coverage sweep (02 §8) ──────────────────────────────────────────

    const HOUR: i64 = super::super::rotation::MICROS_PER_HOUR;
    const WEEK: i64 = MICROS_PER_WEEK;

    /// §8: "a page that never reaches a human is the worst failure this system
    /// has". A team with nobody on any rotation is in that state, and the sweep
    /// has to say so from the first instant it looks at.
    #[test]
    fn test_a_team_with_no_rotation_is_a_gap_from_the_first_instant() {
        let s = schedule(vec![]);
        assert_eq!(s.first_coverage_gap(ANCHOR, WEEK, HOUR), Some(ANCHOR));
    }

    /// The normal case, and the one the sweep must not cry wolf about: one
    /// always-on rotation covers every instant of the coming week.
    #[test]
    fn test_a_staffed_rotation_has_no_gap_in_the_coming_week() {
        let s = schedule(vec![weekly(
            "On-call rotation",
            &["ana@o2.ai", "bob@o2.ai"],
        )]);
        assert_eq!(s.first_coverage_gap(ANCHOR, WEEK, HOUR), None);
    }

    /// The gap §8 says the computed model can still produce: a restricted layer
    /// with nothing underneath it. Weekdays 09:00–17:00 covers the working day
    /// and nobody outside it, so the sweep must find the first uncovered hour
    /// rather than sampling one instant inside the shift.
    #[test]
    fn test_a_restricted_layer_with_nothing_underneath_it_is_found() {
        let mut business = weekly("Business hours", &["ana@o2.ai"]);
        business.shift_rules[0].restrictions = vec![TimeWindow {
            days: vec![0, 1, 2, 3, 4],
            start_minute: 9 * 60,
            end_minute: 17 * 60,
        }];
        let s = schedule(vec![business]);

        let gap = s
            .first_coverage_gap(ANCHOR, WEEK, HOUR)
            .expect("nights and weekends reach nobody");
        assert!((ANCHOR..ANCHOR + WEEK).contains(&gap));
        assert!(
            !s.is_staffed(gap),
            "the instant reported has to be a real gap"
        );
    }

    /// The stride is a bound, not the cadence: a rotation that never hands over
    /// must still be probed across the window rather than sampled once and
    /// declared covered.
    #[test]
    fn test_the_walk_is_bounded_and_terminates_on_a_covered_window() {
        let s = schedule(vec![weekly("On-call rotation", &["ana@o2.ai"])]);
        // A stride of zero would be an infinite loop; it is clamped to one.
        assert_eq!(s.first_coverage_gap(ANCHOR, 10, 0), None);
        // A window that is over before it starts asks nothing.
        assert_eq!(s.first_coverage_gap(ANCHOR, 0, HOUR), None);
    }

    /// A gap shorter than the stride opens at an absence start or a cover end.
    #[test]
    fn test_a_gap_shorter_than_the_stride_is_found() {
        let minute = HOUR / 60;
        let gone = ANCHOR + 5 * HOUR + 5 * minute;
        let back = gone + 50 * minute;
        let cases = [
            ("absence start", Vec::new(), gone),
            (
                "cover end",
                vec![a_cover("sam@o2.ai", ANCHOR + 4 * HOUR, gone + 15 * minute)],
                gone + 15 * minute,
            ),
        ];
        for (name, overrides, expected) in cases {
            let s = Schedule {
                overrides,
                unavailability: vec![an_absence("ana@o2.ai", gone, back)],
                ..schedule(vec![weekly("On-call rotation", &["ana@o2.ai"])])
            };
            assert_eq!(
                s.first_coverage_gap(ANCHOR, WEEK, HOUR),
                Some(expected),
                "{name}"
            );
        }
    }

    /// A gap can also open where a restriction window closes onto an absent catch-all.
    #[test]
    fn test_a_gap_at_a_restriction_edge_is_found() {
        let minute = HOUR / 60;
        let midnight = 1_700_006_400_000_000;
        let mut office = rule("Office", &["off@o2.ai"]);
        office.priority = 1;
        office.restrictions = vec![TimeWindow {
            days: Vec::new(),
            start_minute: 9 * 60,
            end_minute: 17 * 60 + 15,
        }];
        let away_from = midnight + 16 * HOUR + 50 * minute;
        let s = Schedule {
            timezone: "UTC".into(),
            unavailability: vec![an_absence("cat@o2.ai", away_from, away_from + 40 * minute)],
            ..schedule(vec![layered(
                "On-call rotation",
                vec![rule("Catch-all", &["cat@o2.ai"]), office],
            )])
        };
        assert_eq!(
            s.first_coverage_gap(midnight, WEEK, HOUR),
            Some(midnight + 17 * HOUR + 15 * minute)
        );
    }

    // ── Slots and unavailability on the schedule ────────────────────────────

    /// The schedule carries absences for the same reason it carries covers: a
    /// resolution path that forgets them pages somebody on a beach.
    #[test]
    fn test_the_schedule_skips_an_away_member_and_warns_about_it() {
        let ana_week = ANCHOR;
        let s = Schedule {
            rotations: vec![weekly("On-call rotation", &["ana@o2.ai", "bob@o2.ai"])],
            unavailability: vec![super::super::rotation::Unavailability {
                id: "un_1".into(),
                org_id: "default".into(),
                user_email: "ana@o2.ai".into(),
                start_at: ana_week,
                end_at: ana_week + MICROS_PER_WEEK,
                reason: None,
                created_by: "ana@o2.ai".into(),
                created_at: 1,
            }],
            ..schedule(vec![])
        };

        assert_eq!(
            s.on_call_in("On-call rotation", ANCHOR).as_deref(),
            Some("bob@o2.ai")
        );
        assert_eq!(
            s.everyone_in("On-call rotation", ANCHOR),
            vec!["bob@o2.ai".to_string()]
        );

        let warnings = s.away_assignments(ANCHOR, ANCHOR + 2 * MICROS_PER_WEEK);
        assert_eq!(warnings.len(), 1);
        assert_eq!(warnings[0].user_email, "ana@o2.ai");
        assert_eq!(warnings[0].covered_by.as_deref(), Some("bob@o2.ai"));
    }

    // ── Offboarding: the leaver is gone from everywhere (G6) ────────────────

    fn an_absence(user: &str, start: i64, end: i64) -> super::super::rotation::Unavailability {
        super::super::rotation::Unavailability {
            id: format!("un_{user}"),
            org_id: "default".into(),
            user_email: user.into(),
            start_at: start,
            end_at: end,
            reason: None,
            created_by: user.into(),
            created_at: 1,
        }
    }

    /// A schedule with the leaver in all three places somebody can hide: on
    /// two rotations in two slots, holding a future cover, and down as away.
    fn schedule_with_a_leaver() -> Schedule {
        Schedule {
            rotations: vec![
                weekly(
                    "On-call rotation",
                    &["ana@o2.ai", "leaver@o2.ai", "bob@o2.ai"],
                ),
                weekly("Seniors", &["leaver@o2.ai", "eve@o2.ai"]),
            ],
            overrides: vec![a_cover(
                "leaver@o2.ai",
                ANCHOR + MICROS_PER_WEEK,
                ANCHOR + 2 * MICROS_PER_WEEK,
            )],
            unavailability: vec![an_absence(
                "leaver@o2.ai",
                ANCHOR + 3 * MICROS_PER_WEEK,
                ANCHOR + 4 * MICROS_PER_WEEK,
            )],
            ..schedule(vec![])
        }
    }

    /// The state offboarding leaves behind: rotations rewritten, cover
    /// deleted, absence deleted.
    fn schedule_after_offboarding() -> Schedule {
        let before = schedule_with_a_leaver();
        Schedule {
            rotations: before.without_member("leaver@o2.ai", ANCHOR).rotations,
            overrides: Vec::new(),
            unavailability: Vec::new(),
            ..before
        }
    }

    /// Before: they are on a rotation, on a cover and on an absence, and the
    /// schedule says so. The "after" test is worth nothing without this.
    #[test]
    fn test_a_leaver_is_named_by_the_schedule_before_they_are_offboarded() {
        let before = schedule_with_a_leaver();
        assert!(before.names_member("leaver@o2.ai"));
        assert!(before.names_member("LEAVER@o2.ai"), "case-insensitively");
        assert_eq!(
            before.on_call_in("On-call rotation", ANCHOR + MICROS_PER_WEEK),
            Some("leaver@o2.ai".into()),
            "their cover puts them on call whatever the rotation says"
        );
    }

    /// After: gone from all three, and from every answer the schedule gives at
    /// any instant in the cycle, in every slot.
    #[test]
    fn test_a_leaver_is_named_nowhere_after_offboarding() {
        let after = schedule_after_offboarding();
        assert!(!after.names_member("leaver@o2.ai"));

        for week in 0..8i64 {
            let at = ANCHOR + week * MICROS_PER_WEEK;
            for rotation in ["On-call rotation", "Seniors"] {
                assert_ne!(
                    after.on_call_in(rotation, at).as_deref(),
                    Some("leaver@o2.ai"),
                    "week {week}, rotation {rotation}"
                );
                assert_ne!(
                    after
                        .rotation(rotation)
                        .and_then(|r| r.next_holder(&after.unavailability, at, after.tz()))
                        .as_deref(),
                    Some("leaver@o2.ai"),
                    "week {week}, rotation {rotation}"
                );
                assert!(
                    !after
                        .everyone_in(rotation, at)
                        .iter()
                        .any(|m| m == "leaver@o2.ai"),
                    "week {week}, rotation {rotation}: not even in the broadcast"
                );
            }
        }
    }

    /// The cover is the second door into the same bug and has to be shut
    /// separately: an override outranks every layer, so taking somebody off the
    /// rotation while their cover survives leaves them on call.
    #[test]
    fn test_dropping_the_rotations_alone_would_leave_the_leaver_on_call() {
        let before = schedule_with_a_leaver();
        let rotations_only = Schedule {
            rotations: before.without_member("leaver@o2.ai", ANCHOR).rotations,
            ..before
        };
        assert_eq!(
            rotations_only.on_call_in("On-call rotation", ANCHOR + MICROS_PER_WEEK),
            Some("leaver@o2.ai".into()),
            "still on call, through the cover — which is why offboarding drops covers too"
        );
        assert!(rotations_only.names_member("leaver@o2.ai"));
    }

    /// Being the only person on a rotation is a coverage gap, and it has to be
    /// reported rather than becoming a silently empty team.
    #[test]
    fn test_offboarding_the_only_member_reports_a_gap_rather_than_going_quiet() {
        let s = Schedule {
            rotations: vec![weekly("On-call rotation", &["leaver@o2.ai"])],
            ..schedule(vec![])
        };
        let removal = s.without_member("leaver@o2.ai", ANCHOR);

        assert!(removal.changed);
        assert_eq!(
            removal.emptied_rotations,
            vec!["On-call rotation".to_string()]
        );
        assert!(removal.leaves_no_rotation);
        assert!(
            removal
                .coverage_warning()
                .expect("an emptied team must warn")
                .contains("pages nobody")
        );

        let after = Schedule {
            rotations: removal.rotations,
            ..s
        };
        assert_eq!(after.on_call_in("Primary", ANCHOR), None);
        assert!(!after.is_staffed(ANCHOR));
    }

    /// Mid-shift: the pager moves to the next person immediately and
    /// deterministically, rather than staying with somebody who has left.
    #[test]
    fn test_offboarding_somebody_mid_shift_hands_the_pager_straight_on() {
        let s = Schedule {
            rotations: vec![weekly(
                "On-call rotation",
                &["leaver@o2.ai", "ana@o2.ai", "bob@o2.ai"],
            )],
            ..schedule(vec![])
        };
        let mid_shift = ANCHOR + MICROS_PER_WEEK / 2;
        assert_eq!(
            s.on_call_in("On-call rotation", mid_shift),
            Some("leaver@o2.ai".into())
        );

        let after = Schedule {
            rotations: s.without_member("leaver@o2.ai", ANCHOR).rotations,
            ..s
        };
        assert_eq!(
            after.on_call_in("On-call rotation", mid_shift),
            Some("ana@o2.ai".into()),
            "the shift passes at once; nobody is left holding a pager they cannot answer"
        );
        assert!(after.is_staffed(mid_shift));
    }
}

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

//! A team's escalation policy, stored as JSON.

use std::{sync::OnceLock, time::Duration};

use config::{
    ider,
    meta::oncall::{EscalationPolicy, PriorityRung},
    utils::time::now_micros,
};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, EntityTrait, QueryFilter, QueryOrder, QuerySelect, Set,
};

use super::{entity::oncall_policies, ttl_cache::TtlCache};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors,
};

/// The team's escalation policy, for the paging path (`06` §3).
///
/// Read on every tick of every open record — the rungs, the channels, the L0
/// block and the repeat settings all come off this row, and a P1 climbing its
/// ladder reads it once a rung.
///
/// `06` §6 budgets five minutes of staleness, with the consequence stated as
/// "previous wait times applied for one escalation". The mildest of the four: a
/// late policy edit delays or hurries one rung, and cannot change whether
/// anybody is paged, because an empty ladder is never what it degrades to.
///
/// Backs [`get_or_create_cached`] only. The policy screen reads
/// [`get_or_create`].
static POLICY_CACHE: TtlCache<EscalationPolicy> = TtlCache::new(POLICY_CACHE_TTL);

/// Whether push is on, set by the enterprise build; unset means off.
static PUSH_GATE: OnceLock<fn() -> bool> = OnceLock::new();

const POLICY_CACHE_TTL: Duration = Duration::from_secs(60);

fn policy_cache_key(org_id: &str, team_id: &str) -> String {
    format!("{org_id}/{team_id}")
}

/// Drops one team's policy. Called by the coordinator watcher and by the write
/// paths.
pub fn invalidate_cache(org_id: &str, team_id: &str) {
    POLICY_CACHE.remove(&policy_cache_key(org_id, team_id));
}

/// Drops every policy an org holds, for when the org itself is deleted.
pub fn invalidate_org(org_id: &str) {
    let prefix = format!("{org_id}/");
    POLICY_CACHE.retain(|key| !key.starts_with(&prefix));
}

pub(super) async fn invalidate_and_publish(org_id: &str, team_id: &str) {
    invalidate_cache(org_id, team_id);
    if let Err(e) = crate::coordinator::oncall::emit_policy_changed(org_id, team_id).await {
        log::error!("[oncall] emit policy cache event failed for {org_id}/{team_id}: {e}");
    }
}

/// A policy whose rungs will not parse falls back to the shipped defaults rather
/// than to nothing.
///
/// The opposite choice from schedules, deliberately. An unstaffed schedule pages
/// nobody but is visible as a coverage gap; an empty policy would also page
/// nobody and look like deliberate configuration. The defaults keep the team
/// pageable while the corruption is logged.
fn to_policy(m: oncall_policies::Model) -> EscalationPolicy {
    // A bad destination list costs one transport, not the whole policy.
    let destinations: Vec<String> = serde_json::from_str(&m.destinations).unwrap_or_default();
    // §4's L0 block. An unreadable one falls back to the published defaults; L0 is additive.
    let l0 = match m.l0_json.trim() {
        // The column default, and every row written before it existed: §4's published defaults.
        "" | "{}" => config::meta::oncall::L0Policy::defaults(),
        stored => serde_json::from_str(stored).unwrap_or_else(|e| {
            // Additive, so a corrupt block leaves the team exactly as pageable as it was.
            log::warn!(
                "[ONCALL] policy {} has an unreadable l0 block, using the defaults: {e}",
                m.id
            );
            config::meta::oncall::L0Policy::defaults()
        }),
    };
    let l0 = normalize_legacy_only(l0);
    match serde_json::from_str::<Vec<PriorityRung>>(&m.rungs) {
        Ok(rungs) => EscalationPolicy {
            id: m.id,
            org_id: m.org_id,
            team_id: m.team_id,
            rungs,
            destinations,
            l0,
            template: m.template,
            saved_by_person: m.saved_by_person,
        },
        Err(e) => {
            log::error!(
                "[ONCALL] policy {} has unparseable rungs, falling back to defaults: {e}",
                m.id
            );
            EscalationPolicy {
                saved_by_person: m.saved_by_person,
                ..EscalationPolicy::whole_team_fallback(m.id, m.org_id, m.team_id)
            }
        }
    }
}

/// `only` was legal at P2/P3 before this build's validation tightened; a row
/// written then must still round-trip clean rather than 400 a team's next
/// unrelated save. Read-path only — a fresh write of `only` there is refused
/// by [`config::meta::oncall::L0Policy::validate`].
fn normalize_legacy_only(mut l0: config::meta::oncall::L0Policy) -> config::meta::oncall::L0Policy {
    if l0.mode.p2 == config::meta::oncall::L0Mode::Only {
        l0.mode.p2 = config::meta::oncall::L0Mode::Parallel;
    }
    if l0.mode.p3 == config::meta::oncall::L0Mode::Only {
        l0.mode.p3 = config::meta::oncall::L0Mode::Parallel;
    }
    l0
}

/// Lets the enterprise build report whether push is on; unset, Push stays out. [no-fail]
pub fn set_push_gate(gate: fn() -> bool) {
    let _ = PUSH_GATE.set(gate);
}

/// Reads the team's policy, creating it from the defaults if it has none.
/// Get-or-create rather than plain get, because a team must be pageable the
/// moment it exists — requiring someone to design a policy first is how alerts
/// end up going nowhere.
pub async fn get_or_create(org_id: &str, team_id: &str) -> Result<EscalationPolicy, errors::Error> {
    if let Some(found) = get_by_team(org_id, team_id).await? {
        return Ok(found);
    }
    // The default ladder names the team's own rotations: unstaffed ids page nobody.
    let schedule = super::oncall_schedules::get_by_team(org_id, team_id).await?;
    let rotations: Vec<&config::meta::oncall::Rotation> = schedule
        .as_ref()
        .map(|s| {
            s.rotations
                .iter()
                .filter(|r| r.validate().is_ok())
                .collect()
        })
        .unwrap_or_default();
    let defaults = match rotations.first() {
        Some(primary) => EscalationPolicy::default_for_team(
            ider::ksuid(),
            org_id,
            team_id,
            primary.id.clone(),
            rotations.get(1).map(|r| r.id.clone()),
            PUSH_GATE.get().is_some_and(|gate| gate()),
        ),
        // A team with no rotations still needs a policy, and only the whole team resolves.
        None => EscalationPolicy::whole_team_fallback(ider::ksuid(), org_id, team_id),
    };
    match insert(&defaults).await {
        Ok(created) => Ok(created),
        // Another node created it between read and write; the unique index makes re-reading safe.
        Err(e) => match get_by_team(org_id, team_id).await? {
            Some(found) => Ok(found),
            None => Err(e),
        },
    }
}

/// The team's policy, served from [`POLICY_CACHE`] when fresh. For the paging
/// path only. Still get-or-create on a miss, for the reason [`get_or_create`]
/// gives.
pub async fn get_or_create_cached(
    org_id: &str,
    team_id: &str,
) -> Result<EscalationPolicy, errors::Error> {
    let key = policy_cache_key(org_id, team_id);
    if let Some(cached) = POLICY_CACHE.get(&key) {
        return Ok(cached);
    }
    let policy = get_or_create(org_id, team_id).await?;
    POLICY_CACHE.insert(key, policy.clone());
    Ok(policy)
}

async fn insert(policy: &EscalationPolicy) -> Result<EscalationPolicy, errors::Error> {
    let client = get_orm_client_rw().await;
    let now = now_micros();
    let model = oncall_policies::ActiveModel {
        id: Set(policy.id.clone()),
        org_id: Set(policy.org_id.clone()),
        team_id: Set(policy.team_id.clone()),
        rungs: Set(serde_json::to_string(&policy.rungs)?),
        destinations: Set(serde_json::to_string(&policy.destinations)?),
        l0_json: Set(serde_json::to_string(&policy.l0)?),
        template: Set(policy.template.clone()),
        saved_by_person: Set(policy.saved_by_person),
        created_at: Set(now),
        updated_at: Set(now),
    };
    Ok(to_policy(model.insert(client).await?))
}

pub async fn get_by_team(
    org_id: &str,
    team_id: &str,
) -> Result<Option<EscalationPolicy>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(oncall_policies::Entity::find()
        .filter(oncall_policies::Column::OrgId.eq(org_id))
        .filter(oncall_policies::Column::TeamId.eq(team_id))
        .one(client)
        .await?
        .map(to_policy))
}

pub async fn update_rungs(
    org_id: &str,
    team_id: &str,
    rungs: &[PriorityRung],
    destinations: Option<&[String]>,
    // `None` means **unchanged**, never reset: this column is the only copy of a team's L0 block.
    l0: Option<&config::meta::oncall::L0Policy>,
) -> Result<Option<EscalationPolicy>, errors::Error> {
    write_policy(org_id, team_id, rungs, destinations, l0, None, false).await
}

/// A person's save (`PUT /policy`): also marks the ladder saved; `Some(None)` clears the template.
pub async fn update_policy(
    org_id: &str,
    team_id: &str,
    rungs: &[PriorityRung],
    destinations: Option<&[String]>,
    l0: Option<&config::meta::oncall::L0Policy>,
    template: Option<Option<&str>>,
) -> Result<Option<EscalationPolicy>, errors::Error> {
    write_policy(org_id, team_id, rungs, destinations, l0, template, true).await
}

/// Sets or clears the team's template override; false when the team has no policy row.
pub async fn set_template(
    org_id: &str,
    team_id: &str,
    template: Option<String>,
) -> Result<bool, errors::Error> {
    let client = get_orm_client_rw().await;
    let res = oncall_policies::Entity::update_many()
        .col_expr(
            oncall_policies::Column::Template,
            sea_orm::sea_query::Expr::value(template),
        )
        .col_expr(
            oncall_policies::Column::UpdatedAt,
            sea_orm::sea_query::Expr::value(now_micros()),
        )
        .filter(oncall_policies::Column::OrgId.eq(org_id))
        .filter(oncall_policies::Column::TeamId.eq(team_id))
        .exec(client)
        .await?;
    invalidate_and_publish(org_id, team_id).await;
    Ok(res.rows_affected > 0)
}

/// `(org, team_id)` of each policy whose template override is `template`; `None` is every org.
pub async fn teams_using_template(
    org_id: Option<&str>,
    template: &str,
) -> Result<Vec<(String, String)>, errors::Error> {
    let client = get_orm_client_ro().await;
    let mut query = oncall_policies::Entity::find()
        .select_only()
        .column(oncall_policies::Column::OrgId)
        .column(oncall_policies::Column::TeamId)
        .filter(oncall_policies::Column::Template.eq(template));
    if let Some(org) = org_id {
        query = query.filter(oncall_policies::Column::OrgId.eq(org));
    }
    Ok(query.into_tuple::<(String, String)>().all(client).await?)
}

/// The template each policy in scope names, one entry per policy, for the template list's usage
/// counts.
pub async fn templates_in_use(org_id: Option<&str>) -> Result<Vec<String>, errors::Error> {
    let client = get_orm_client_ro().await;
    let mut query = oncall_policies::Entity::find()
        .select_only()
        .column(oncall_policies::Column::Template)
        .filter(oncall_policies::Column::Template.is_not_null());
    if let Some(org) = org_id {
        query = query.filter(oncall_policies::Column::OrgId.eq(org));
    }
    Ok(query
        .into_tuple::<Option<String>>()
        .all(client)
        .await?
        .into_iter()
        .flatten()
        .collect())
}

/// Every policy of every org; read once at boot for the upgrade notice.
pub async fn list_all() -> Result<Vec<EscalationPolicy>, errors::Error> {
    let client = get_orm_client_ro().await;
    Ok(oncall_policies::Entity::find()
        .all(client)
        .await?
        .into_iter()
        .map(to_policy)
        .collect())
}

pub async fn list(org_id: &str) -> Result<Vec<EscalationPolicy>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(oncall_policies::Entity::find()
        .filter(oncall_policies::Column::OrgId.eq(org_id))
        .order_by_asc(oncall_policies::Column::Id)
        .all(client)
        .await?
        .into_iter()
        .map(to_policy)
        .collect())
}

pub async fn delete_by_team(org_id: &str, team_id: &str) -> Result<bool, errors::Error> {
    let client = get_orm_client_rw().await;
    let deleted = oncall_policies::Entity::delete_many()
        .filter(oncall_policies::Column::OrgId.eq(org_id))
        .filter(oncall_policies::Column::TeamId.eq(team_id))
        .exec(client)
        .await?
        .rows_affected;
    invalidate_and_publish(org_id, team_id).await;
    Ok(deleted > 0)
}

/// One write, so a concurrent save cannot pair one request's rungs with another's template.
async fn write_policy(
    org_id: &str,
    team_id: &str,
    rungs: &[PriorityRung],
    destinations: Option<&[String]>,
    l0: Option<&config::meta::oncall::L0Policy>,
    template: Option<Option<&str>>,
    saved_by_person: bool,
) -> Result<Option<EscalationPolicy>, errors::Error> {
    let client = get_orm_client_rw().await;
    let Some(existing) = oncall_policies::Entity::find()
        .filter(oncall_policies::Column::OrgId.eq(org_id))
        .filter(oncall_policies::Column::TeamId.eq(team_id))
        .one(client)
        .await?
    else {
        return Ok(None);
    };
    let mut model: oncall_policies::ActiveModel = existing.into();
    model.rungs = Set(serde_json::to_string(rungs)?);
    if let Some(d) = destinations {
        model.destinations = Set(serde_json::to_string(d)?);
    }
    if let Some(l0) = l0 {
        model.l0_json = Set(serde_json::to_string(l0)?);
    }
    if let Some(template) = template {
        model.template = Set(template.map(str::to_string));
    }
    // Only ever set: code-generated writes keep whatever a person's save left.
    if saved_by_person {
        model.saved_by_person = Set(true);
    }
    model.updated_at = Set(now_micros());
    let updated = to_policy(model.update(client).await?);
    invalidate_and_publish(org_id, team_id).await;
    Ok(Some(updated))
}

#[cfg(test)]
mod tests {
    use config::meta::alerts::priority::AlertPriority;

    use super::*;

    fn model(rungs: &str) -> oncall_policies::Model {
        oncall_policies::Model {
            id: "pol_1".into(),
            org_id: "default".into(),
            team_id: "team_1".into(),
            rungs: rungs.into(),
            destinations: "[]".into(),
            // The column default: a team that has never opened the L0 screen.
            l0_json: "{}".into(),
            // The column defaults, 04 §3's own: one pass, then record that nobody answered.
            created_at: 10,
            updated_at: 20,
            template: None,
            saved_by_person: false,
        }
    }

    /// The upgrade contract, at the layer that reads the row: a policy whose
    /// repeat columns hold their defaults must come back as the ladder the
    #[test]
    fn test_rungs_round_trip_through_the_json_column() {
        let defaults = EscalationPolicy::default_for_team(
            "pol_1",
            "default",
            "team_1",
            "rot_primary",
            Some("rot_secondary".into()),
            false,
        );
        let encoded = serde_json::to_string(&defaults.rungs).unwrap();
        let p = to_policy(model(&encoded));
        assert_eq!(p, defaults);
    }

    /// A person's save is read back, so regenerating the ladder knows to keep its channels.
    #[test]
    fn test_the_saved_by_person_marker_is_read_back() {
        let rungs = serde_json::to_string(&Vec::<PriorityRung>::new()).unwrap();
        for saved in [false, true] {
            let stored = oncall_policies::Model {
                saved_by_person: saved,
                ..model(&rungs)
            };
            assert_eq!(to_policy(stored).saved_by_person, saved);
        }
    }

    /// §4's L0 block is a stored column, so a team that edits its triage budget
    /// has to get that budget back. A column written and never read is a knob
    /// that does nothing, and the team who set it has no way to tell.
    #[test]
    fn test_the_l0_block_round_trips_through_its_own_column() {
        let defaults = EscalationPolicy::default_for_team(
            "pol_1",
            "default",
            "team_1",
            "rot_primary",
            Some("rot_secondary".into()),
            false,
        );
        let encoded = serde_json::to_string(&defaults.rungs).unwrap();

        let mut stored = model(&encoded);
        let mut edited = config::meta::oncall::L0Policy::defaults();
        edited.triage_budget_seconds = 45;
        edited.allow_suppress = true;
        stored.l0_json = serde_json::to_string(&edited).unwrap();
        assert_eq!(to_policy(stored).l0, edited);

        // The column default, and every pre-column row: an upgraded team is gated as a fresh one.
        for never_configured in ["{}", ""] {
            let mut stored = model(&encoded);
            stored.l0_json = never_configured.into();
            assert_eq!(
                to_policy(stored).l0,
                config::meta::oncall::L0Policy::defaults(),
                "{never_configured:?}"
            );
        }
        // And a corrupt one leaves the team exactly as pageable as it was.
        let mut stored = model(&encoded);
        stored.l0_json = "{\"mode\":".into();
        assert_eq!(
            to_policy(stored).l0,
            config::meta::oncall::L0Policy::defaults()
        );
    }

    /// I21: `only` was legal at P2/P3 before this build's validation
    /// tightened. A row a team never touched must still read back as a value
    /// `set_policy` accepts on their next unrelated save, not 400 them for a
    /// field they never opened.
    #[test]
    fn test_a_legacy_only_at_p2_or_p3_reads_back_as_parallel() {
        let encoded = serde_json::to_string(
            &EscalationPolicy::default_for_team(
                "pol_1",
                "default",
                "team_1",
                "rot_primary",
                None,
                false,
            )
            .rungs,
        )
        .unwrap();
        let mut stored = model(&encoded);
        stored.l0_json = r#"{"mode":{"P1":"parallel","P2":"only","P3":"only","P4":"only"},
            "triage_budget_seconds":90,"allow_promotion":true,"max_promotion_steps":2,
            "allow_downgrade":true,"allow_suppress":false}"#
            .into();
        let l0 = to_policy(stored).l0;
        assert_eq!(l0.mode.p2, config::meta::oncall::L0Mode::Parallel);
        assert_eq!(l0.mode.p3, config::meta::oncall::L0Mode::Parallel);
        l0.validate().unwrap();
    }

    /// Unlike a schedule, a corrupt policy falls back to the defaults: an empty
    /// policy pages nobody and is indistinguishable from a deliberate one, so
    /// the team would go silently unpageable.
    #[test]
    fn test_unparseable_rungs_fall_back_to_the_defaults() {
        for bad in ["not json", "{}", r#"[{"priority":99}]"#] {
            let p = to_policy(model(bad));
            assert!(
                p.pages_anyone(AlertPriority::P1),
                "`{bad}` must leave the team pageable"
            );
            // The whole-team fallback: the default ladder's ids live in the unreadable row.
            assert_eq!(
                p,
                EscalationPolicy::whole_team_fallback("pol_1", "default", "team_1")
            );
        }
    }

    #[test]
    fn test_rungs_naming_a_newer_channel_keep_the_real_ladder() {
        let mut real = EscalationPolicy::default_for_team(
            "pol_1",
            "default",
            "team_1",
            "rot_primary",
            Some("rot_secondary".into()),
            false,
        );
        let mut stored = serde_json::to_value(&real.rungs).unwrap();
        stored[0]["channels"]
            .as_array_mut()
            .unwrap()
            .push("pager".into());
        let p = to_policy(model(&stored.to_string()));
        real.rungs[0]
            .channels
            .push(config::meta::oncall::Channel::Unknown);
        assert_eq!(p, real);
    }

    /// A policy that genuinely pages nobody is stored as valid JSON and must
    /// be honoured — that is a team's choice, not corruption.
    #[test]
    fn test_an_explicitly_empty_policy_is_honoured() {
        let p = to_policy(model("[]"));
        assert!(p.rungs.is_empty());
        assert!(!p.pages_anyone(AlertPriority::P1));
    }

    #[test]
    fn test_edited_rungs_survive_the_round_trip() {
        let mut edited = EscalationPolicy::default_for_team(
            "pol_1",
            "default",
            "team_1",
            "rot_primary",
            Some("rot_secondary".into()),
            false,
        );
        let idx = edited
            .rungs
            .iter()
            .position(|r| r.priority == AlertPriority::P3)
            .unwrap();
        edited.rungs[idx].steps.clear();
        let encoded = serde_json::to_string(&edited.rungs).unwrap();
        let back = to_policy(model(&encoded));
        assert!(
            !back.pages_anyone(AlertPriority::P3),
            "the team's edit stands"
        );
        assert!(back.pages_anyone(AlertPriority::P1));
    }

    /// A6-R1: a policy stored with the old P1 default reads back unchanged, without Push.
    #[test]
    fn test_a_stored_policy_keeps_its_channels_after_the_default_changed() {
        use config::meta::oncall::Channel;

        let mut stored = EscalationPolicy::default_for_team(
            "pol_1",
            "default",
            "team_1",
            "rot_primary",
            None,
            true,
        );
        let old = vec![Channel::Email, Channel::Sms, Channel::Voice];
        for rung in stored.rungs.iter_mut().filter(|r| !r.channels.is_empty()) {
            rung.channels.retain(|c| *c != Channel::Push);
        }
        let back = to_policy(model(&serde_json::to_string(&stored.rungs).unwrap()));
        assert_eq!(back.rung(AlertPriority::P1).unwrap().channels, old);
        assert_eq!(back.rung(AlertPriority::P2).unwrap().channels, old);
    }

    #[test]
    fn test_invalidate_org_drops_only_that_orgs_policies() {
        let policy = |org: &str| {
            EscalationPolicy::default_for_team("pol_1", org, "team_1", "rot_primary", None, false)
        };
        for org in ["inv_pol_a", "inv_pol_ab"] {
            POLICY_CACHE.insert(policy_cache_key(org, "team_1"), policy(org));
        }
        invalidate_org("inv_pol_a");
        assert!(
            POLICY_CACHE
                .get(&policy_cache_key("inv_pol_a", "team_1"))
                .is_none()
        );
        assert!(
            POLICY_CACHE
                .get(&policy_cache_key("inv_pol_ab", "team_1"))
                .is_some()
        );
        invalidate_org("inv_pol_ab");
    }
}

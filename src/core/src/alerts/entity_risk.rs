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

//! Entity risk on the firing path: one batch of row writes and risk events per evaluation.

use std::collections::BTreeMap;

use config::{
    meta::{
        alerts::{
            alert::Alert,
            risk::{RiskContribution, RiskNotable},
        },
        self_reporting::usage::SIEM_RISK_STREAM,
        stream::{StreamParams, StreamType},
    },
    utils::json::{Map, Value, json},
};
use infra::table::security_entity_risk::{self, Model, RiskWrite};
use o2_enterprise::enterprise::security::{
    cases::{self, Entity},
    investigate::EntityKind,
    risk::{
        self,
        score::{self, Applied, RiskState},
        settings::RiskSettings,
    },
    tuning::TuningSettings,
};

/// Writes that lost to another node are reread and applied again at most this often.
const WRITE_ATTEMPTS: usize = 3;
/// Entities one firing gives points to; the rest of a wide firing adds none.
pub const MAX_RISK_ENTITIES: usize = 50;

/// One detection firing, as risk reads it.
pub struct RiskFiring<'a> {
    pub alert: &'a Alert,
    /// The detection's rule title.
    pub rule: String,
    /// The evaluation time, in microseconds.
    pub fired_at: i64,
    /// The entities the firing names, each once.
    pub entities: Vec<Entity>,
    /// The rows the firing reported, per partition, for the evidence-wide risk factors.
    pub evidence: Vec<&'a [Map<String, Value>]>,
    pub tuning: &'a TuningSettings,
}

/// A notable one firing raised on an entity.
#[derive(Debug, Clone)]
pub struct RaisedNotable {
    pub entity: Entity,
    pub kind: EntityKind,
    pub identity: String,
    /// The `last_notable_at` the write set, so a failed raise can give it back.
    pub at: i64,
    pub notable: RiskNotable,
}

/// A contribution waiting to be stored on one entity.
struct Pending {
    entity: Entity,
    kind: EntityKind,
    identity: String,
    contribution: RiskContribution,
}

/// What storing one contribution left on its entity.
struct Stored {
    pending: Pending,
    state: RiskState,
    notable: Option<RiskNotable>,
}

/// Where [`store_with`] reads and writes risk rows.
trait RiskRows {
    async fn read(
        &mut self,
        pending: &[Pending],
    ) -> Result<BTreeMap<(&'static str, String), Model>, infra::errors::Error>;

    async fn write(
        &mut self,
        writes: &[RiskWrite],
    ) -> Result<Vec<(String, String)>, infra::errors::Error>;
}

/// The org's rows in the meta store.
struct MetaRows<'a> {
    db: &'a sea_orm::DatabaseConnection,
    org_id: &'a str,
}

impl RiskRows for MetaRows<'_> {
    async fn read(
        &mut self,
        pending: &[Pending],
    ) -> Result<BTreeMap<(&'static str, String), Model>, infra::errors::Error> {
        read_rows(self.db, self.org_id, pending).await
    }

    async fn write(
        &mut self,
        writes: &[RiskWrite],
    ) -> Result<Vec<(String, String)>, infra::errors::Error> {
        security_entity_risk::write_batch(self.db, writes).await
    }
}

/// Adds the firing's points to each entity it names; failures are logged, never the firing's.
pub async fn record_firing(firing: RiskFiring<'_>) -> (Vec<RaisedNotable>, RiskSettings) {
    let org_id = firing.alert.org_id.as_str();
    let settings = db::organization::read_org_setting(org_id, |s| s.security_risk)
        .await
        .unwrap_or_else(|e| {
            log::warn!("[SECURITY] risk settings of org {org_id} unreadable, using defaults: {e}");
            Default::default()
        });
    let pending = contributions(&firing);
    if pending.is_empty() {
        return (Vec::new(), settings);
    }
    let (stored, failed) = store(org_id, pending, &settings).await;
    if let Some(e) = failed {
        log::error!(
            "[SECURITY] entity risk of {org_id}/{} not stored for every entity: {e}",
            firing.rule
        );
    }
    let rows: Vec<Value> = stored.iter().map(|s| stream_row(s, &settings)).collect();
    if !rows.is_empty() {
        let stream = StreamParams::new(org_id, SIEM_RISK_STREAM, StreamType::Logs);
        if let Err(e) = crate::self_reporting::ingest_internal_logs(rows, stream).await {
            log::error!("[SECURITY] entity risk events of {org_id} not written: {e}");
        }
    }
    let notables = stored
        .into_iter()
        .filter_map(|s| {
            let notable = s.notable?;
            Some(RaisedNotable {
                at: s.state.last_notable_at?,
                entity: s.pending.entity,
                kind: s.pending.kind,
                identity: s.pending.identity,
                notable,
            })
        })
        .collect();
    (notables, settings)
}

/// Gives a notable back after its case could not be raised, so the next firing may raise it.
pub async fn give_back(org_id: &str, raised: &RaisedNotable) {
    let cleared = security_entity_risk::clear_notable(
        org_id,
        raised.kind.as_str(),
        &raised.identity,
        raised.at,
    );
    if let Err(e) = cleared.await {
        log::error!(
            "[SECURITY] the notable of {org_id}/{} could not be given back: {e}",
            raised.identity
        );
    }
}

/// Deletes cold rows: decayed under 1 with no contribution for 30 days.
pub async fn prune() -> Result<u64, infra::errors::Error> {
    let now = config::utils::time::now_micros();
    let before = now.saturating_sub(score::PRUNE_AFTER_DAYS * 24 * 3_600_000_000);
    let db = infra::db::get_orm_client_rw().await;
    security_entity_risk::prune(db, before, |row| state_of(row).prunable(now)).await
}

/// A stored row as the rules read it; a part that cannot be read starts empty.
pub fn state_of(row: &Model) -> RiskState {
    RiskState {
        score: row.score,
        score_at: row.score_at,
        tactics: serde_json::from_str(&row.tactics).unwrap_or_default(),
        sources: serde_json::from_str(&row.sources).unwrap_or_default(),
        contributions: serde_json::from_str(&row.contributions).unwrap_or_default(),
        last_contribution_at: row.last_contribution_at,
        last_notable_at: row.last_notable_at,
    }
}

/// Each named entity's contribution, with its own privilege factor.
fn contributions(firing: &RiskFiring<'_>) -> Vec<Pending> {
    let alert = firing.alert;
    let attrs = alert.context_attributes.as_ref();
    let level = attrs
        .and_then(|a| a.get("sigma_level"))
        .map(|l| l.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let sql = alert.query_condition.sql.as_deref().unwrap_or_default();
    let shared = risk::RiskInputs {
        privileged_grant_external: firing
            .evidence
            .iter()
            .any(|rows| risk::privileged_grant_external(rows, firing.tuning)),
        intel_match: firing
            .evidence
            .iter()
            .any(|rows| risk::intel_match(sql, rows)),
        ..Default::default()
    };
    let detection = cases::detection_key(attrs, &alert.get_unique_key());
    let tactics = score::tactics(attrs);
    let mut seen = std::collections::HashSet::new();
    firing
        .entities
        .iter()
        .filter_map(|entity| {
            let Some((kind, identity)) = score::store_identity(entity) else {
                log::warn!(
                    "[SECURITY] {} names an entity too long to score: {}…",
                    alert.org_id,
                    entity.value.chars().take(64).collect::<String>()
                );
                return None;
            };
            seen.insert((kind, identity.clone()))
                .then_some((entity, kind, identity))
        })
        .take(MAX_RISK_ENTITIES)
        .map(|(entity, kind, identity)| {
            let inputs = risk::RiskInputs {
                privileged_entity: risk::privileged_entity(entity, firing.tuning),
                ..shared.clone()
            };
            let (points, reasons) = score::points(&level, &inputs);
            Pending {
                entity: entity.clone(),
                kind,
                identity,
                contribution: RiskContribution {
                    detection: detection.clone(),
                    alert_id: alert.get_unique_key(),
                    alert_name: alert.name.clone(),
                    rule: firing.rule.clone(),
                    level: level.clone(),
                    points,
                    at: firing.fired_at,
                    source: alert.stream_name.clone(),
                    tactics: tactics.clone(),
                    reasons,
                },
            }
        })
        .collect()
}

/// Applies and writes every contribution in one transaction, rereading a row another node beat.
async fn store(
    org_id: &str,
    pending: Vec<Pending>,
    settings: &RiskSettings,
) -> (Vec<Stored>, Option<infra::errors::Error>) {
    let rows = MetaRows {
        // The primary: a replica's older version would lose every write.
        db: infra::db::get_orm_client_rw().await,
        org_id,
    };
    store_with(rows, org_id, pending, settings).await
}

/// [`store`] over `rows`; what committed before an error is still returned with it.
async fn store_with(
    mut rows: impl RiskRows,
    org_id: &str,
    mut pending: Vec<Pending>,
    settings: &RiskSettings,
) -> (Vec<Stored>, Option<infra::errors::Error>) {
    let mut done = Vec::new();
    for _ in 0..WRITE_ATTEMPTS {
        if pending.is_empty() {
            break;
        }
        let rows_read = match rows.read(&pending).await {
            Ok(rows) => rows,
            Err(e) => return (done, Some(e)),
        };
        let mut writes = Vec::new();
        let mut applied = Vec::new();
        for p in pending {
            let stored = rows_read.get(&(p.kind.as_str(), p.identity.clone()));
            let mut state = stored.map(state_of).unwrap_or_default();
            let Applied::Counted { notable } = state.apply(&p.contribution, settings) else {
                continue;
            };
            let notable = (!notable.is_empty())
                .then(|| state.notable((p.kind, &p.identity), notable, state.score_at, settings));
            writes.push(RiskWrite {
                row: model_of(org_id, &p, &state, stored.map_or(0, |r| r.version)),
                read_version: stored.map(|r| r.version),
            });
            applied.push(Stored {
                pending: p,
                state,
                notable,
            });
        }
        let lost = match rows.write(&writes).await {
            Ok(lost) => lost,
            Err(e) => return (done, Some(e)),
        };
        let mut retry = Vec::new();
        for stored in applied {
            let key = (
                stored.pending.kind.as_str().to_string(),
                stored.pending.identity.clone(),
            );
            if lost.contains(&key) {
                retry.push(stored.pending);
            } else {
                done.push(stored);
            }
        }
        pending = retry;
    }
    for p in &pending {
        log::warn!(
            "[SECURITY] {org_id}/{} kept losing its risk write; this firing's points are dropped",
            p.identity
        );
    }
    (done, None)
}

/// The stored rows of `pending`, one read per kind.
async fn read_rows<C: sea_orm::ConnectionTrait>(
    db: &C,
    org_id: &str,
    pending: &[Pending],
) -> Result<BTreeMap<(&'static str, String), Model>, infra::errors::Error> {
    let mut by_kind: BTreeMap<&'static str, Vec<String>> = BTreeMap::new();
    for p in pending {
        by_kind
            .entry(p.kind.as_str())
            .or_default()
            .push(p.identity.clone());
    }
    let mut rows = BTreeMap::new();
    for (kind, identities) in by_kind {
        for row in security_entity_risk::get_many_with(db, org_id, kind, &identities).await? {
            rows.insert((kind, row.identity.clone()), row);
        }
    }
    Ok(rows)
}

fn model_of(org_id: &str, p: &Pending, state: &RiskState, version: i64) -> Model {
    let text = |value: Result<String, serde_json::Error>, empty: &str| {
        value.unwrap_or_else(|_| empty.to_string())
    };
    Model {
        org_id: org_id.to_string(),
        entity_kind: p.kind.as_str().to_string(),
        identity: p.identity.clone(),
        score: state.score,
        score_at: state.score_at,
        tactics: text(serde_json::to_string(&state.tactics), "{}"),
        sources: text(serde_json::to_string(&state.sources), "{}"),
        contributions: text(serde_json::to_string(&state.contributions), "[]"),
        last_contribution_at: state.last_contribution_at,
        last_notable_at: state.last_notable_at,
        version,
    }
}

/// One `_o2_siem_risk` row: the contribution, the score it left and the notable it raised.
fn stream_row(stored: &Stored, settings: &RiskSettings) -> Value {
    let c = &stored.pending.contribution;
    let at = c.at.max(stored.state.score_at);
    let rules: Vec<&str> = stored
        .notable
        .iter()
        .flat_map(|n| n.rules.iter().map(|r| r.rule.as_str()))
        .collect();
    json!({
        "_timestamp": c.at,
        "entity_kind": stored.pending.kind.as_str(),
        "entity": stored.pending.identity,
        "entity_display": stored.pending.entity.display,
        "detection": c.detection,
        "alert_id": c.alert_id,
        "alert_name": c.alert_name,
        "rule": c.rule,
        "level": c.level,
        "base_points": score::level_points(&c.level),
        "points": c.points,
        "reasons": c.reasons.join(", "),
        "tactics": c.tactics.join(","),
        "source": c.source,
        "fired_at": c.at,
        "score": (stored.state.score_now(at) * 10.0).round() / 10.0,
        "window_points": stored.state.window_points(at, settings),
        "notable": stored.notable.is_some(),
        "notable_rules": rules.join(","),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn detection(level: &str, tactics: &str) -> Alert {
        let mut alert = Alert::default();
        alert.name = "Mimikatz".to_string();
        alert.org_id = "risk_org".to_string();
        alert.stream_name = "edr".to_string();
        alert.context_attributes = Some(hashbrown::HashMap::from([
            ("siem".to_string(), "true".to_string()),
            ("sigma_id".to_string(), "mimi".to_string()),
            ("sigma_level".to_string(), level.to_string()),
            ("mitre_tactics".to_string(), tactics.to_string()),
        ]));
        alert
    }

    fn named(kind: &str, raw: &str) -> Entity {
        cases::entity_from(kind, raw).unwrap()
    }

    #[test]
    fn test_a_firing_gives_full_points_to_each_entity_it_names_once() {
        let alert = detection("high", "credential-access");
        let tuning = TuningSettings::default();
        let firing = RiskFiring {
            alert: &alert,
            rule: "Mimikatz".to_string(),
            fired_at: 1_000,
            entities: vec![
                named("host", "WIN-FIN-07"),
                named("user", "CORP\\administrator"),
                named("ip", "10.0.0.5"),
                named("host", "win-fin-07"),
            ],
            evidence: Vec::new(),
            tuning: &tuning,
        };
        let pending = contributions(&firing);
        let got: Vec<(&str, &str, u32)> = pending
            .iter()
            .map(|p| (p.kind.as_str(), p.identity.as_str(), p.contribution.points))
            .collect();
        assert_eq!(
            got,
            vec![
                ("host", "win-fin-07", 50),
                ("user", "administrator@corp", 75),
                ("ip", "10.0.0.5", 50),
            ],
            "the admin account carries the privileged factor; the host spelled twice counts once"
        );
        let c = &pending[0].contribution;
        assert_eq!(
            (c.detection.as_str(), c.source.as_str(), c.tactics.clone()),
            ("sigma:mimi", "edr", vec!["credential_access".to_string()])
        );
    }

    /// Reads once, loses b's write, then fails every read.
    struct DownAfterOneRead(usize);

    impl RiskRows for DownAfterOneRead {
        async fn read(
            &mut self,
            _: &[Pending],
        ) -> Result<BTreeMap<(&'static str, String), Model>, infra::errors::Error> {
            self.0 += 1;
            if self.0 == 1 {
                Ok(BTreeMap::new())
            } else {
                Err(infra::errors::Error::Message("the primary is down".into()))
            }
        }

        async fn write(
            &mut self,
            _: &[RiskWrite],
        ) -> Result<Vec<(String, String)>, infra::errors::Error> {
            Ok(vec![("host".to_string(), "b".to_string())])
        }
    }

    #[tokio::test]
    async fn test_a_failed_reread_keeps_the_entities_already_committed() {
        let settings = RiskSettings::default();
        let alert = detection("critical", "execution");
        let tuning = TuningSettings::default();
        let firing = RiskFiring {
            alert: &alert,
            rule: "r".to_string(),
            fired_at: 5_000,
            entities: vec![named("host", "a"), named("host", "b")],
            evidence: Vec::new(),
            tuning: &tuning,
        };
        let (done, failed) =
            store_with(DownAfterOneRead(0), "o", contributions(&firing), &settings).await;
        assert!(failed.is_some());
        let kept: Vec<&str> = done.iter().map(|s| s.pending.identity.as_str()).collect();
        assert_eq!(kept, ["a"], "a committed; only b's reread failed");
    }

    #[test]
    fn test_a_row_round_trips_through_its_stored_columns() {
        let settings = RiskSettings::default();
        let alert = detection("medium", "execution");
        let tuning = TuningSettings::default();
        let firing = RiskFiring {
            alert: &alert,
            rule: "r".to_string(),
            fired_at: 5_000,
            entities: vec![named("host", "h1")],
            evidence: Vec::new(),
            tuning: &tuning,
        };
        let p = contributions(&firing).pop().unwrap();
        let mut state = RiskState::default();
        state.apply(&p.contribution, &settings);
        let row = model_of("o", &p, &state, 3);
        assert_eq!(state_of(&row), state);
        let stored = Stored {
            pending: p,
            state,
            notable: None,
        };
        let event = stream_row(&stored, &settings);
        assert_eq!(event["points"], 30);
        assert_eq!(event["entity"], "h1");
        assert_eq!(event["notable"], false);
        assert_eq!(event["_timestamp"], 5_000);
    }
}

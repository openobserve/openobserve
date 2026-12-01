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

use std::collections::HashSet;

use config::{
    meta::alerts::{
        incidents::{IncidentLink, LinkKind, LinkState},
        merge::MergeRecord,
    },
    utils::time::now_micros,
};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, DatabaseTransaction, DbErr, EntityTrait,
    QueryFilter, QueryOrder, QuerySelect, QueryTrait, Select, Set,
    sea_query::{Alias, Expr, OnConflict},
};
use serde::{Deserialize, Serialize};

use super::entity::{
    alert_incident_alerts, alert_incidents,
    incident_links::{ActiveModel, Column, Entity, Model},
};

const DUPLICATE_WINDOW_US: i64 = 30 * 60 * 1_000_000;
const MAX_CANDIDATES: u64 = 200;

#[derive(Deserialize, Serialize)]
pub(super) struct PersistedMergeRecord {
    #[serde(flatten)]
    pub record: MergeRecord,
    #[serde(default, skip_serializing_if = "MergeMoveState::is_empty")]
    pub move_state: MergeMoveState,
}

#[derive(Default, Deserialize, Serialize)]
pub(super) struct MergeMoveState {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub episodes: Vec<MergeEpisode>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub overlapping_firings: Vec<alert_incident_alerts::Model>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub overlapping_target_recoveries: Vec<(String, i64, Option<i64>)>,
}

impl MergeMoveState {
    fn is_empty(&self) -> bool {
        self.episodes.is_empty()
            && self.overlapping_firings.is_empty()
            && self.overlapping_target_recoveries.is_empty()
    }
}

#[derive(Deserialize, Serialize)]
pub(super) struct MergeEpisode {
    pub alert_id: String,
    pub group_key: String,
    pub episode_id: String,
}

pub async fn insert_suggested_in<C: ConnectionTrait>(
    conn: &C,
    rows: Vec<Model>,
) -> Result<(), DbErr> {
    if rows.is_empty() {
        return Ok(());
    }
    Entity::insert_many(rows.into_iter().map(ActiveModel::from))
        .on_conflict(pair_conflict())
        .exec_without_returning(conn)
        .await?;
    Ok(())
}

pub async fn insert_confirmed_in<C: ConnectionTrait>(
    conn: &C,
    row: IncidentLink,
) -> Result<Option<IncidentLink>, DbErr> {
    let model = ActiveModel::from(Model {
        id: row.id.clone(),
        org_id: row.org_id.clone(),
        incident_id: row.incident_id.clone(),
        related_incident_id: row.related_incident_id.clone(),
        kind: row.kind.as_str().to_owned(),
        score: row.score,
        reasons: "[]".to_owned(),
        merge_record: None,
        source: row.source.clone(),
        state: row.state.as_str().to_owned(),
        created_by: row.created_by.clone(),
        created_at: row.created_at,
        updated_at: row.updated_at,
        deleted_at: None,
    });
    let written = Entity::insert(model)
        .on_conflict(pair_conflict())
        .exec_without_returning(conn)
        .await?;
    Ok((written > 0).then_some(row))
}

pub async fn list_for<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    incident: &str,
) -> Result<Vec<IncidentLink>, DbErr> {
    live_links(org, incident)
        .order_by_desc(Column::CreatedAt)
        .order_by_asc(Column::Id)
        .all(conn)
        .await?
        .into_iter()
        .map(decode)
        .collect()
}

pub async fn list_confirmed_merges<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    page_ids: &[&str],
    merged_source_ids: &[&str],
) -> Result<Vec<IncidentLink>, DbErr> {
    let visible_ids = page_ids.iter().chain(merged_source_ids).copied();
    Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::Kind.eq(LinkKind::MergedInto.as_str()))
        .filter(Column::State.eq(LinkState::Confirmed.as_str()))
        .filter(Column::DeletedAt.is_null())
        .filter(Column::IncidentId.is_in(visible_ids.clone()))
        .filter(Column::RelatedIncidentId.is_in(visible_ids))
        .order_by_desc(Column::CreatedAt)
        .order_by_asc(Column::Id)
        .all(conn)
        .await?
        .into_iter()
        .filter(|row| {
            page_ids.contains(&row.incident_id.as_str())
                || page_ids.contains(&row.related_incident_id.as_str())
        })
        .map(decode)
        .collect()
}

pub async fn list_similarity_for<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    incident: &str,
) -> Result<Vec<IncidentLink>, DbErr> {
    Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::IncidentId.eq(incident))
        .filter(Column::Kind.is_in([LinkKind::Similar.as_str(), LinkKind::Recurrence.as_str()]))
        .filter(Column::State.ne(LinkState::Dismissed.as_str()))
        .filter(Column::DeletedAt.is_null())
        .order_by_desc(Column::Score)
        .order_by_asc(Column::RelatedIncidentId)
        .all(conn)
        .await?
        .into_iter()
        .map(decode)
        .collect()
}

pub async fn similarity_sources_for<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    target: &str,
) -> Result<Vec<String>, DbErr> {
    Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::RelatedIncidentId.eq(target))
        .filter(Column::Kind.is_in([LinkKind::Similar.as_str(), LinkKind::Recurrence.as_str()]))
        .filter(Column::DeletedAt.is_null())
        .select_only()
        .column(Column::IncidentId)
        .distinct()
        .order_by_asc(Column::IncidentId)
        .into_tuple::<String>()
        .all(conn)
        .await
}

pub async fn decided_similarity_for(
    txn: &DatabaseTransaction,
    org: &str,
    incident: &str,
) -> Result<Vec<Model>, DbErr> {
    Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::IncidentId.eq(incident))
        .filter(Column::Kind.is_in([LinkKind::Similar.as_str(), LinkKind::Recurrence.as_str()]))
        .filter(Column::State.is_in([LinkState::Confirmed.as_str(), LinkState::Dismissed.as_str()]))
        .filter(Column::DeletedAt.is_null())
        .all(txn)
        .await
}

pub async fn update_similarity_score_in(
    txn: &DatabaseTransaction,
    row: Model,
) -> Result<(), DbErr> {
    Entity::update_many()
        .filter(Column::Id.eq(row.id))
        .filter(Column::DeletedAt.is_null())
        .col_expr(Column::Score, Expr::value(row.score))
        .col_expr(Column::Reasons, Expr::value(row.reasons))
        .col_expr(Column::UpdatedAt, Expr::value(row.updated_at))
        .exec(txn)
        .await?;
    Ok(())
}

pub async fn refresh_similarity_in(
    txn: &DatabaseTransaction,
    org: &str,
    incident: &str,
    rows: Vec<Model>,
    now: i64,
) -> Result<(), DbErr> {
    for kind in [LinkKind::Similar, LinkKind::Recurrence] {
        let keep = rows
            .iter()
            .filter(|row| row.kind == kind.as_str())
            .map(|row| row.related_incident_id.as_str())
            .collect::<Vec<_>>();
        let mut stale = Entity::update_many()
            .filter(Column::OrgId.eq(org))
            .filter(Column::IncidentId.eq(incident))
            .filter(Column::Kind.eq(kind.as_str()))
            .filter(Column::State.eq(LinkState::Suggested.as_str()))
            .filter(Column::DeletedAt.is_null());
        if !keep.is_empty() {
            stale = stale.filter(Column::RelatedIncidentId.is_not_in(keep));
        }
        stale
            .col_expr(Column::DeletedAt, Expr::value(now))
            .col_expr(Column::UpdatedAt, Expr::value(now))
            .exec(txn)
            .await?;
    }
    if !rows.is_empty() {
        Entity::insert_many(rows.into_iter().map(ActiveModel::from))
            .on_conflict(similarity_conflict())
            .exec_without_returning(txn)
            .await?;
    }
    Ok(())
}

pub async fn get_for<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    incident: &str,
    id: &str,
) -> Result<Option<IncidentLink>, DbErr> {
    live_links(org, incident)
        .filter(Column::Id.eq(id))
        .one(conn)
        .await?
        .map(decode)
        .transpose()
}

pub async fn get_merge_link(
    conn: &impl ConnectionTrait,
    org: &str,
    source: &str,
    target: &str,
) -> Result<Option<Model>, DbErr> {
    merge_link(org, source, target).one(conn).await
}

pub(super) async fn record_merge_in(
    txn: &DatabaseTransaction,
    org: &str,
    source: &str,
    target: &str,
    stored: &PersistedMergeRecord,
) -> Result<(), DbErr> {
    let record = &stored.record;
    let merge_record =
        serde_json::to_string(stored).map_err(|error| DbErr::Custom(error.to_string()))?;
    let model = ActiveModel::from(Model {
        id: config::ider::generate(),
        org_id: org.to_owned(),
        incident_id: source.to_owned(),
        related_incident_id: target.to_owned(),
        kind: LinkKind::MergedInto.as_str().to_owned(),
        score: None,
        reasons: "[]".to_owned(),
        merge_record: Some(merge_record),
        source: "human".to_owned(),
        state: LinkState::Confirmed.as_str().to_owned(),
        created_by: record.actor.clone(),
        created_at: record.at,
        updated_at: record.at,
        deleted_at: None,
    });
    Entity::insert(model)
        .on_conflict(
            OnConflict::columns([Column::IncidentId, Column::RelatedIncidentId, Column::Kind])
                .update_columns([
                    Column::MergeRecord,
                    Column::State,
                    Column::CreatedBy,
                    Column::CreatedAt,
                    Column::UpdatedAt,
                    Column::DeletedAt,
                ])
                .to_owned(),
        )
        .exec_without_returning(txn)
        .await?;
    Ok(())
}

pub(super) async fn undo_merge_in(
    txn: &DatabaseTransaction,
    link: Model,
    at: i64,
) -> Result<(), DbErr> {
    let mut active = ActiveModel::from(link);
    active.state = Set(LinkState::Undone.as_str().to_owned());
    active.updated_at = Set(at);
    active.update(txn).await?;
    Ok(())
}

pub async fn set_state<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    id: &str,
    state: LinkState,
) -> Result<Option<IncidentLink>, DbErr> {
    let allowed = match state {
        LinkState::Confirmed => &["suggested"][..],
        LinkState::Dismissed => &["suggested", "confirmed"][..],
        LinkState::Suggested | LinkState::Undone => return Ok(None),
    };
    let updated = Entity::update_many()
        .filter(Column::OrgId.eq(org))
        .filter(Column::Id.eq(id))
        .filter(Column::DeletedAt.is_null())
        .filter(
            Column::Kind.is_not_in([LinkKind::MergedInto.as_str(), LinkKind::SplitFrom.as_str()]),
        )
        .filter(Column::State.is_in(allowed.iter().copied()))
        .col_expr(Column::State, Expr::value(state.as_str()))
        .col_expr(Column::UpdatedAt, Expr::value(now_micros()))
        .exec_with_returning(conn)
        .await?;
    updated.into_iter().next().map(decode).transpose()
}

pub fn canonical_pair<'a>(
    left: &'a alert_incidents::Model,
    right: &'a alert_incidents::Model,
) -> (&'a alert_incidents::Model, &'a alert_incidents::Model) {
    if (left.created_at, &left.id) > (right.created_at, &right.id) {
        (left, right)
    } else {
        (right, left)
    }
}

pub async fn lock_duplicate_incidents(
    txn: &DatabaseTransaction,
    incident: &alert_incidents::Model,
    possible: Option<&str>,
) -> Result<Vec<alert_incidents::Model>, DbErr> {
    use alert_incidents::Column as Col;
    let opened = incident.first_alert_at;
    let mut window = Col::FirstAlertAt.between(
        opened.saturating_sub(DUPLICATE_WINDOW_US),
        opened.saturating_add(DUPLICATE_WINDOW_US),
    );
    let mut query = open_ops_incidents(&incident.org_id);
    if let Some(possible) = possible {
        let selected = Col::Id.eq(possible);
        window = window.or(selected.clone());
        query = query.order_by_desc(selected);
    }
    let candidates = query
        .filter(Col::Id.ne(&incident.id))
        .filter(Col::Severity.is_in(["P1", "P2", "P3", "P4"]))
        .filter(window)
        .order_by_desc(Col::FirstAlertAt)
        .order_by_asc(Col::Id)
        .limit(MAX_CANDIDATES)
        .select_only()
        .column(Col::Id)
        .into_query();
    // Matching lock order prevents deadlocks with link edits and case reclassification.
    open_ops_incidents(&incident.org_id)
        .filter(Col::Id.eq(&incident.id).or(Col::Id.in_subquery(candidates)))
        .order_by_asc(super::alert_incidents::incident_id_byte_order(txn))
        .lock_shared()
        .all(txn)
        .await
}

pub async fn readable_endpoint_ids<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    ids: &[&str],
    include_cases: bool,
) -> Result<HashSet<String>, DbErr> {
    use alert_incidents::Column as Col;
    let mut query = alert_incidents::Entity::find()
        .filter(Col::OrgId.eq(org))
        .filter(Col::Id.is_in(ids.iter().copied()));
    if !include_cases {
        query = query.filter(Col::SecurityCase.eq(false));
    }
    Ok(query
        .select_only()
        .column(Col::Id)
        .into_tuple::<String>()
        .all(conn)
        .await?
        .into_iter()
        .collect())
}

pub async fn delete_by_org<C: ConnectionTrait>(conn: &C, org: &str) -> Result<(), DbErr> {
    Entity::delete_many()
        .filter(Column::OrgId.eq(org))
        .exec(conn)
        .await?;
    Ok(())
}

fn merge_link(org: &str, source: &str, target: &str) -> Select<Entity> {
    Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::IncidentId.eq(source))
        .filter(Column::RelatedIncidentId.eq(target))
        .filter(Column::Kind.eq(LinkKind::MergedInto.as_str()))
        .filter(Column::DeletedAt.is_null())
}

fn open_ops_incidents(org: &str) -> Select<alert_incidents::Entity> {
    use alert_incidents::Column as Col;
    alert_incidents::Entity::find()
        .filter(Col::OrgId.eq(org))
        .filter(Col::Status.is_in(["open", "acknowledged"]))
        .filter(Col::ArchivedAt.is_null())
        .filter(Col::SecurityCase.eq(false))
        .filter(Col::MergedIntoId.is_null())
}

fn live_links(org: &str, incident: &str) -> Select<Entity> {
    Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::DeletedAt.is_null())
        .filter(
            Column::IncidentId
                .eq(incident)
                .or(Column::RelatedIncidentId.eq(incident)),
        )
}

fn pair_conflict() -> OnConflict {
    OnConflict::columns([Column::IncidentId, Column::RelatedIncidentId, Column::Kind])
        .do_nothing()
        .to_owned()
}

fn similarity_conflict() -> OnConflict {
    let stored = |column| Expr::col((Entity, column));
    let incoming = |column| Expr::col((Alias::new("excluded"), column));
    OnConflict::columns([Column::IncidentId, Column::RelatedIncidentId, Column::Kind])
        .update_columns([
            Column::Score,
            Column::Reasons,
            Column::UpdatedAt,
            Column::DeletedAt,
        ])
        .action_and_where(
            stored(Column::DeletedAt)
                .is_not_null()
                .or(stored(Column::Score).is_null())
                .or(stored(Column::Score).ne(incoming(Column::Score)))
                .or(stored(Column::Reasons).ne(incoming(Column::Reasons))),
        )
        .to_owned()
}

fn public_merge_record(kind: &str, stored: &str) -> Result<serde_json::Value, serde_json::Error> {
    let mut record: serde_json::Value = serde_json::from_str(stored)?;
    if kind == LinkKind::MergedInto.as_str()
        && let Some(record) = record.as_object_mut()
    {
        record.remove("move_state");
    }
    Ok(record)
}

fn decode(row: Model) -> Result<IncidentLink, DbErr> {
    let invalid = |err: serde_json::Error| DbErr::Custom(err.to_string());
    let merge_record = row
        .merge_record
        .as_deref()
        .map(|stored| public_merge_record(&row.kind, stored))
        .transpose()
        .map_err(invalid)?;
    Ok(IncidentLink {
        id: row.id,
        org_id: row.org_id,
        incident_id: row.incident_id,
        related_incident_id: row.related_incident_id,
        kind: serde_json::from_value(serde_json::Value::String(row.kind)).map_err(invalid)?,
        score: row.score,
        reasons: serde_json::from_str(&row.reasons).map_err(invalid)?,
        merge_record,
        source: row.source,
        state: serde_json::from_value(serde_json::Value::String(row.state)).map_err(invalid)?,
        created_by: row.created_by,
        created_at: row.created_at,
        updated_at: row.updated_at,
        deleted_at: row.deleted_at,
    })
}

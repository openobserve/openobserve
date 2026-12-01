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

use config::meta::{
    alerts::{
        housekeeping::HousekeepingKind,
        incident_chat::{ChatProvider, ChatRoomState},
        incidents::IncidentStatus,
    },
    oncall::rotation::MICROS_PER_DAY,
    triggers::{Trigger, TriggerModule},
};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, Condition, ConnectionTrait, DbErr, EntityTrait, JoinType,
    PaginatorTrait, QueryFilter, QueryOrder, QuerySelect, RelationTrait, Select, sea_query::Expr,
};

use super::entity::{
    alert_incidents::Column as IncidentColumn,
    incident_chat_rooms::{ActiveModel, Column, Entity, Model, Relation},
};

pub async fn get(conn: &impl ConnectionTrait, org: &str, id: &str) -> Result<Option<Model>, DbErr> {
    Entity::find_by_id(id)
        .filter(Column::OrgId.eq(org))
        .one(conn)
        .await
}

pub async fn get_by_incident(
    conn: &impl ConnectionTrait,
    org: &str,
    incident: &str,
    provider: ChatProvider,
) -> Result<Option<Model>, DbErr> {
    for_incident(org, incident)
        .filter(Column::Provider.eq(provider.as_str()))
        .one(conn)
        .await
}

pub async fn get_by_channel(
    conn: &impl ConnectionTrait,
    org: &str,
    provider: ChatProvider,
    installation: &str,
    channel: &str,
) -> Result<Option<Model>, DbErr> {
    rooms_in_channel(org, provider, installation, channel)
        .one(conn)
        .await
}

pub async fn get_by_message(
    conn: &impl ConnectionTrait,
    org: &str,
    provider: ChatProvider,
    installation: &str,
    channel: &str,
    message: &str,
) -> Result<Option<Model>, DbErr> {
    rooms_in_channel(org, provider, installation, channel)
        .filter(Column::FactsMessageId.eq(message))
        .filter(Column::FactsMessageId.ne(""))
        .one(conn)
        .await
}

pub async fn list_by_incident(
    conn: &impl ConnectionTrait,
    org: &str,
    incident: &str,
) -> Result<Vec<Model>, DbErr> {
    for_incident(org, incident)
        .order_by_asc(Column::Provider)
        .all(conn)
        .await
}

pub async fn list_visible_by_incident(
    conn: &impl ConnectionTrait,
    org: &str,
    incident: &str,
) -> Result<Vec<Model>, DbErr> {
    for_incident(org, incident)
        .join(JoinType::InnerJoin, Relation::Incident.def())
        .filter(IncidentColumn::OrgId.eq(org))
        .filter(IncidentColumn::SecurityCase.eq(false))
        .filter(Column::State.ne(ChatRoomState::Restricted.as_str()))
        .order_by_asc(Column::Provider)
        .all(conn)
        .await
}

pub async fn insert(conn: &impl ConnectionTrait, room: Model) -> Result<(), DbErr> {
    ActiveModel::from(room).insert(conn).await?;
    Ok(())
}

pub async fn activate(conn: &impl ConnectionTrait, room: Model) -> Result<bool, DbErr> {
    let result = Entity::update_many()
        .col_expr(Column::InstallationId, Expr::value(room.installation_id))
        .col_expr(Column::ChannelId, Expr::value(room.channel_id))
        .col_expr(Column::ChannelName, Expr::value(room.channel_name))
        .col_expr(Column::FactsMessageId, Expr::value(room.facts_message_id))
        .col_expr(Column::State, Expr::value(ChatRoomState::Active.as_str()))
        .col_expr(Column::Failure, Expr::value(Option::<String>::None))
        .col_expr(Column::ArchivedAt, Expr::value(Option::<i64>::None))
        .filter(Column::Id.eq(room.id))
        .filter(Column::State.eq(ChatRoomState::Failed.as_str()))
        .exec(conn)
        .await?;
    Ok(result.rows_affected != 0)
}

pub async fn cas_rendered(conn: &impl ConnectionTrait, id: &str, to_n: i64) -> Result<bool, DbErr> {
    let result = Entity::update_many()
        .col_expr(Column::LastRenderedN, Expr::value(to_n))
        .filter(Column::Id.eq(id))
        .filter(Column::LastRenderedN.lt(to_n))
        .exec(conn)
        .await?;
    Ok(result.rows_affected != 0)
}

pub async fn set_state(
    conn: &impl ConnectionTrait,
    id: &str,
    state: ChatRoomState,
    failure: Option<&str>,
    archived_at: Option<i64>,
) -> Result<(), DbErr> {
    Entity::update_many()
        .col_expr(Column::State, Expr::value(state.as_str()))
        .col_expr(Column::Failure, Expr::value(failure))
        .col_expr(Column::ArchivedAt, Expr::value(archived_at))
        .filter(Column::Id.eq(id))
        .exec(conn)
        .await?;
    Ok(())
}

pub async fn set_channel_name(
    conn: &impl ConnectionTrait,
    id: &str,
    channel_name: &str,
) -> Result<(), DbErr> {
    Entity::update_many()
        .col_expr(Column::ChannelName, Expr::value(channel_name))
        .filter(Column::Id.eq(id))
        .exec(conn)
        .await?;
    Ok(())
}

pub async fn due_archive(
    conn: &impl ConnectionTrait,
    org: &str,
    now: i64,
    archive_days: u8,
    limit: u64,
) -> Result<Vec<Model>, DbErr> {
    Entity::find()
        .filter(Column::Provider.eq(ChatProvider::Slack.as_str()))
        .join(JoinType::InnerJoin, Relation::Incident.def())
        .filter(Column::OrgId.eq(org))
        .filter(IncidentColumn::OrgId.eq(org))
        .filter(Column::ArchivedAt.is_null())
        .filter(Column::ChannelId.ne(""))
        .filter(
            Condition::any()
                .add(Column::State.eq(ChatRoomState::Restricted.as_str()))
                .add(
                    Condition::all()
                        .add(Column::State.eq(ChatRoomState::Active.as_str()))
                        .add(IncidentColumn::SecurityCase.eq(false))
                        .add(
                            Condition::any()
                                .add(IncidentColumn::MergedIntoId.is_not_null())
                                .add(
                                    Condition::all()
                                        .add(
                                            IncidentColumn::Status
                                                .eq(IncidentStatus::Resolved.to_string()),
                                        )
                                        .add(
                                            IncidentColumn::ResolvedAt
                                                .lte(archive_cutoff(now, archive_days)),
                                        ),
                                ),
                        ),
                ),
        )
        .order_by_desc(Column::State)
        .order_by_asc(Column::CreatedAt)
        .order_by_asc(Column::Id)
        .limit(limit)
        .all(conn)
        .await
}

pub async fn count_archived(
    conn: &impl ConnectionTrait,
    org: &str,
    provider: ChatProvider,
) -> Result<u64, DbErr> {
    Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::Provider.eq(provider.as_str()))
        .filter(Column::ArchivedAt.is_not_null())
        .count(conn)
        .await
}

pub async fn arm_archive(conn: &impl ConnectionTrait, org: &str, now: i64) -> Result<(), DbErr> {
    crate::scheduler::push_if_missing_with(
        conn,
        &Trigger {
            org: org.to_owned(),
            module: TriggerModule::IncidentHousekeeping,
            module_key: HousekeepingKind::ChatArchive(org.to_owned()).key(),
            next_run_at: now,
            ..Default::default()
        },
    )
    .await
}

pub async fn delete_by_org(conn: &impl ConnectionTrait, org: &str) -> Result<(), DbErr> {
    Entity::delete_many()
        .filter(Column::OrgId.eq(org))
        .exec(conn)
        .await?;
    Ok(())
}

pub fn archive_cutoff(now: i64, archive_days: u8) -> i64 {
    now.saturating_sub(i64::from(archive_days) * MICROS_PER_DAY)
}

fn for_incident(org: &str, incident: &str) -> Select<Entity> {
    Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::IncidentId.eq(incident))
}

fn rooms_in_channel(
    org: &str,
    provider: ChatProvider,
    installation: &str,
    channel: &str,
) -> Select<Entity> {
    Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::Provider.eq(provider.as_str()))
        .filter(Column::InstallationId.eq(installation))
        .filter(Column::ChannelId.eq(channel))
        .filter(Column::ChannelId.ne(""))
}

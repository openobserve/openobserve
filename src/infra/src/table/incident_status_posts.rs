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

use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, DbErr, EntityTrait, QueryFilter, QueryOrder,
    QuerySelect, Set,
};

use super::entity::{
    incident_activity,
    incident_status_posts::{ActiveModel, Column, Entity, Model},
};

#[derive(Clone, Copy)]
pub struct ActivityPosition<'a> {
    pub id: &'a str,
    pub n: i64,
}

impl ActivityPosition<'_> {
    fn already_applied(self, last_n: i64) -> bool {
        last_n >= self.n
    }
}

pub async fn get(
    conn: &impl ConnectionTrait,
    org: &str,
    incident: &str,
    page: &str,
) -> Result<Option<Model>, DbErr> {
    Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::IncidentId.eq(incident))
        .filter(Column::PageId.eq(page))
        .one(conn)
        .await
}

pub async fn list(
    conn: &impl ConnectionTrait,
    org: &str,
    incident: &str,
) -> Result<Vec<Model>, DbErr> {
    Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::IncidentId.eq(incident))
        .order_by_desc(Column::CreatedAt)
        .order_by_desc(Column::Id)
        .all(conn)
        .await
}

pub async fn get_by_notice(
    conn: &impl ConnectionTrait,
    org: &str,
    notice: &str,
) -> Result<Option<Model>, DbErr> {
    Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::NoticeId.eq(notice))
        .one(conn)
        .await
}

pub async fn insert_with(conn: &impl ConnectionTrait, post: Model) -> Result<(), DbErr> {
    ActiveModel::from(post).insert(conn).await?;
    Ok(())
}

pub async fn set_state_with(conn: &impl ConnectionTrait, post: &Model) -> Result<(), DbErr> {
    ActiveModel {
        id: Set(post.id.clone()),
        state: Set(post.state.clone()),
        resolve_rule: Set(post.resolve_rule.clone()),
        override_reason: Set(post.override_reason.clone()),
        last_activity_id: Set(post.last_activity_id.clone()),
        updated_at: Set(post.updated_at),
        ..Default::default()
    }
    .update(conn)
    .await?;
    Ok(())
}

pub async fn activity_applied(
    conn: &impl ConnectionTrait,
    post: &Model,
    activity: ActivityPosition<'_>,
) -> Result<bool, DbErr> {
    use incident_activity::{Column as C, Entity as Activity};

    let Some(id) = &post.last_activity_id else {
        return Ok(false);
    };
    let n = Activity::find_by_id(id)
        .filter(C::OrgId.eq(&post.org_id))
        .filter(C::IncidentId.eq(&post.incident_id))
        .select_only()
        .column(C::N)
        .into_tuple::<i64>()
        .one(conn)
        .await?
        .ok_or_else(|| DbErr::Custom("Missing incident status page activity watermark".into()))?;
    Ok(activity.already_applied(n))
}

pub async fn latest_activity_id(
    conn: &impl ConnectionTrait,
    org: &str,
    incident: &str,
) -> Result<Option<String>, DbErr> {
    use incident_activity::{Column as C, Entity as Activity};

    Activity::find()
        .filter(C::OrgId.eq(org))
        .filter(C::IncidentId.eq(incident))
        .order_by_desc(C::N)
        .select_only()
        .column(C::Id)
        .into_tuple::<String>()
        .one(conn)
        .await
}

pub async fn delete_by_org(conn: &impl ConnectionTrait, org: &str) -> Result<(), DbErr> {
    Entity::delete_many()
        .filter(Column::OrgId.eq(org))
        .exec(conn)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retry_is_ordered_by_activity_number() {
        let activity = ActivityPosition {
            id: "activity",
            n: 8,
        };
        assert!(!activity.already_applied(7));
        assert!(activity.already_applied(8));
        assert!(activity.already_applied(9));
    }
}

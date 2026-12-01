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

use config::meta::alerts::incident_workflows::MAX_ATTEMPTS;
use sea_orm::{
    ColumnTrait, ConnectionTrait, DatabaseBackend, DbErr, EntityTrait, QueryFilter, QueryOrder,
    QuerySelect, QueryTrait, Statement,
};

use super::entity::{
    incident_workflow_actions::{Column, Entity, Model},
    incident_workflow_runs,
};

#[derive(Clone, Copy)]
pub enum ActionResult<'a> {
    Done(Option<&'a str>),
    Skipped,
    Failure(&'a str),
    AmbiguousFailure(&'a str),
}

pub async fn actions(conn: &impl ConnectionTrait, run_id: &str) -> Result<Vec<Model>, DbErr> {
    Entity::find()
        .filter(Column::RunId.eq(run_id))
        .order_by_asc(Column::Position)
        .all(conn)
        .await
}

pub async fn actions_for_runs(
    conn: &impl ConnectionTrait,
    run_ids: &[&str],
) -> Result<Vec<Model>, DbErr> {
    Entity::find()
        .filter(Column::RunId.is_in(run_ids.iter().copied()))
        .order_by_asc(Column::RunId)
        .order_by_asc(Column::Position)
        .all(conn)
        .await
}

pub async fn next_pending(
    conn: &impl ConnectionTrait,
    run_id: &str,
) -> Result<Option<Model>, DbErr> {
    Entity::find()
        .filter(Column::RunId.eq(run_id))
        .filter(Column::State.eq("pending"))
        .order_by_asc(Column::Position)
        .one(conn)
        .await
}

pub async fn begin_notification(
    conn: &impl ConnectionTrait,
    run: &incident_workflow_runs::Model,
    action: &Model,
    now: i64,
) -> Result<bool, DbErr> {
    let changed = conn
        .execute(Statement::from_sql_and_values(
            DatabaseBackend::Postgres,
            "WITH owned AS (
             SELECT id FROM incident_workflow_runs WHERE id = $1 AND lease_owner = $2
                 AND lease_until >= $3 AND state = 'pending' FOR UPDATE
         )
         UPDATE incident_workflow_actions a SET dispatching = TRUE, updated_at = $3
         FROM owned WHERE a.run_id = owned.id AND a.position = $4
             AND a.attempts = $5 AND a.state = 'pending' AND NOT a.dispatching",
            [
                run.id.as_str().into(),
                run.lease_owner.as_deref().into(),
                now.into(),
                action.position.into(),
                action.attempts.into(),
            ],
        ))
        .await?;
    Ok(changed.rows_affected() == 1)
}

pub async fn mark_action(
    conn: &impl ConnectionTrait,
    run: &incident_workflow_runs::Model,
    action: &Model,
    result: ActionResult<'_>,
    now: i64,
) -> Result<bool, DbErr> {
    let attempts = match result {
        ActionResult::Skipped => action.attempts,
        _ => action.attempts + 1,
    };
    let (state, skipped, error, effect_ref) = match result {
        ActionResult::Done(effect) => ("done", false, None, effect),
        ActionResult::Skipped => ("done", true, None, None),
        ActionResult::Failure(error) if attempts < MAX_ATTEMPTS => {
            ("pending", false, Some(error), None)
        }
        ActionResult::Failure(error) | ActionResult::AmbiguousFailure(error) => {
            ("failed", false, Some(error), None)
        }
    };
    // Lock the run so a concurrent claim cannot replace the owner during the action update.
    let changed = conn
        .execute(Statement::from_sql_and_values(
            DatabaseBackend::Postgres,
            "WITH owned AS (
             SELECT id FROM incident_workflow_runs WHERE id = $1 AND lease_owner = $2
                 AND lease_until >= $3 AND state = 'pending' FOR UPDATE
         )
         UPDATE incident_workflow_actions a SET state = $7, attempts = $6, skipped = $8,
             error = $9, effect_ref = $10, dispatching = FALSE, updated_at = $3
         FROM owned WHERE a.run_id = owned.id AND a.position = $4
             AND a.attempts = $5 AND a.state = 'pending'",
            [
                run.id.as_str().into(),
                run.lease_owner.as_deref().into(),
                now.into(),
                action.position.into(),
                action.attempts.into(),
                attempts.into(),
                state.into(),
                skipped.into(),
                error.into(),
                effect_ref
                    .map(|reference| super::fit(reference, 128))
                    .into(),
            ],
        ))
        .await?;
    Ok(changed.rows_affected() == 1)
}

pub async fn delete_by_org(conn: &impl ConnectionTrait, org: &str) -> Result<(), DbErr> {
    use incident_workflow_runs::{Column as Run, Entity as Runs};

    Entity::delete_many()
        .filter(
            Column::RunId.in_subquery(
                Runs::find()
                    .select_only()
                    .column(Run::Id)
                    .filter(Run::OrgId.eq(org))
                    .into_query(),
            ),
        )
        .exec(conn)
        .await?;
    Ok(())
}

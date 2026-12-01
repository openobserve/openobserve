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

use config::{
    meta::alerts::incidents::{IncidentEvent, IncidentEventType},
    utils::time::now_micros,
};
use sea_orm::{ActiveModelTrait, DatabaseConnection, DbErr, Set, TransactionTrait};

use super::{CaseFence, alert_incidents, get_locked, get_orm_client_rw};
use crate::{errors::Error, table::incident_events};

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("Restore the archived incident before changing its active state")]
pub struct ArchivedIncident;

impl ArchivedIncident {
    pub fn check(row: &alert_incidents::Model) -> Result<(), Error> {
        if row.archived_at.is_some() {
            return Err(Error::OtherError(Self.into()));
        }
        Ok(())
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ArchiveError {
    #[error("Incident not found")]
    NotFound,
    #[error("Only resolved incidents can be archived")]
    NotResolved,
    #[error("Incident is already archived")]
    AlreadyArchived,
    #[error("Incident is not archived")]
    NotArchived,
    #[error(transparent)]
    Store(#[from] Error),
}

impl From<DbErr> for ArchiveError {
    fn from(error: DbErr) -> Self {
        Self::Store(error.into())
    }
}

enum Operation {
    Archive,
    Restore,
}

impl Operation {
    fn apply(
        self,
        row: &mut alert_incidents::ActiveModel,
        now: i64,
        actor: &str,
    ) -> Result<IncidentEventType, ArchiveError> {
        let user_id = actor.to_owned();
        match self {
            Self::Archive => {
                if row.status.as_ref() != "resolved" {
                    return Err(ArchiveError::NotResolved);
                }
                if row.archived_at.as_ref().is_some() {
                    return Err(ArchiveError::AlreadyArchived);
                }
                row.archived_at = Set(Some(now));
                row.archived_by = Set(Some(user_id.clone()));
                Ok(IncidentEventType::Archived { user_id })
            }
            Self::Restore => {
                if row.archived_at.as_ref().is_none() {
                    return Err(ArchiveError::NotArchived);
                }
                row.archived_at = Set(None);
                row.archived_by = Set(None);
                Ok(IncidentEventType::Restored { user_id })
            }
        }
    }
}

pub async fn archive(
    org: &str,
    id: &str,
    actor: &str,
) -> Result<alert_incidents::Model, ArchiveError> {
    change(
        get_orm_client_rw().await,
        org,
        id,
        actor,
        Operation::Archive,
    )
    .await
}

pub async fn restore(
    org: &str,
    id: &str,
    actor: &str,
) -> Result<alert_incidents::Model, ArchiveError> {
    change(
        get_orm_client_rw().await,
        org,
        id,
        actor,
        Operation::Restore,
    )
    .await
}

async fn change(
    db: &DatabaseConnection,
    org: &str,
    id: &str,
    actor: &str,
    operation: Operation,
) -> Result<alert_incidents::Model, ArchiveError> {
    let txn = db.begin().await?;
    let row = get_locked(&txn, org, id)
        .await?
        .ok_or(ArchiveError::NotFound)?;
    CaseFence::check_locked(&row)?;
    let now = now_micros();
    let mut active = row.into();
    let event_type = operation.apply(&mut active, now, actor)?;
    let row = active.update(&txn).await?;
    let event = IncidentEvent {
        timestamp: now,
        seq: 0,
        event_type,
    };
    incident_events::append_in(&txn, org, id, event).await?;
    txn.commit().await?;
    Ok(row)
}

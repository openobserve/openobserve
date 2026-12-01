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

use infra::{
    db::get_orm_client_rw,
    table::entity::{
        incident_action_items, incident_contexts, incident_links, incident_recovery_checks,
        incident_reviews, rca_feedback,
    },
};
use sea_orm::{ColumnTrait, EntityTrait, QueryFilter, TransactionTrait};

macro_rules! purge_tombstones {
    ($txn:expr, $org:expr, $($table:ident),+ $(,)?) => {$(
        $table::Entity::delete_many()
            .filter($table::Column::OrgId.eq($org))
            .filter($table::Column::DeletedAt.is_not_null())
            .exec($txn)
            .await?;
    )+};
}

pub(super) async fn run(org: &str) -> anyhow::Result<()> {
    let txn = get_orm_client_rw().await.begin().await?;
    purge_tombstones!(
        &txn,
        org,
        incident_links,
        incident_reviews,
        incident_action_items,
        rca_feedback,
        incident_contexts,
        incident_recovery_checks,
    );
    txn.commit().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use config::meta::{
        alerts::{
            action_items::ActionItemKind, housekeeping::HousekeepingKind,
            incidents::IncidentSeverity,
        },
        triggers::TriggerModule,
    };
    use infra::{scheduler, table::alert_incidents};
    use o2_enterprise::enterprise::common::config::with_incidents_v2;

    use super::*;
    use crate::alerts::incidents::{
        action_items::{self, CreateRequest},
        housekeeping::{
            self,
            brief_snapshot::tests::{declared, postgres},
        },
    };

    const ACTOR: &str = "responder@example.test";

    #[tokio::test]
    async fn s38_tombstone_purge_is_off_with_v2_and_purges_archived_items_when_enabled() {
        if !postgres().await {
            return;
        }
        let (org, item_id) = with_incidents_v2(true, archived_tombstone()).await;
        let key = HousekeepingKind::TombstonePurge(org.clone()).key();
        let trigger = scheduler::get(&org, TriggerModule::IncidentHousekeeping, &key)
            .await
            .unwrap();

        with_incidents_v2(false, housekeeping::handle(&trigger))
            .await
            .unwrap();
        let db = get_orm_client_rw().await;
        assert!(
            incident_action_items::Entity::find_by_id(&item_id)
                .one(db)
                .await
                .unwrap()
                .is_some()
        );
        assert!(
            scheduler::get(&org, TriggerModule::IncidentHousekeeping, &key)
                .await
                .is_err()
        );

        housekeeping::with_enabled(housekeeping::handle(&trigger))
            .await
            .unwrap();
        assert!(
            incident_action_items::Entity::find_by_id(item_id)
                .one(db)
                .await
                .unwrap()
                .is_none()
        );
    }

    async fn archived_tombstone() -> (String, String) {
        let (org, id) = declared().await;
        let item = action_items::create(
            &org,
            &id,
            ACTOR,
            false,
            CreateRequest {
                title: "Reduce checkout retries".to_owned(),
                detail: None,
                kind: ActionItemKind::Repair,
                priority: IncidentSeverity::P2,
                owner_email: None,
                owner_team_id: None,
                due_at: None,
                service_name: None,
            },
        )
        .await
        .unwrap();
        action_items::delete(&org, &item.id, ACTOR, false, Some(item.updated_at))
            .await
            .unwrap();
        alert_incidents::update_status(&org, &id, "resolved")
            .await
            .unwrap();
        alert_incidents::archive(&org, &id, ACTOR).await.unwrap();
        (org, item.id)
    }
}

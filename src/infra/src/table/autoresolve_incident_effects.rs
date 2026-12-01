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

use config::meta::autoresolve::EffectOutcome;
use sea_orm::{
    ColumnTrait, ConnectionTrait, DbErr, EntityTrait, PaginatorTrait, QueryFilter, Set,
    sea_query::OnConflict,
};

use super::{
    autoresolve_runs::unique_violation,
    entity::autoresolve_incident_effects::{ActiveModel, Column, Entity, Model},
};
use crate::errors::Error;

pub async fn claim_in<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    incident_id: &str,
    effect_key: &str,
    run_id: &str,
    outcome: EffectOutcome,
    now_us: i64,
) -> Result<bool, Error> {
    let row = ActiveModel {
        id: Set(config::ider::uuid()),
        org: Set(org.to_owned()),
        incident_id: Set(incident_id.to_owned()),
        effect_key: Set(effect_key.to_owned()),
        run_id: Set(run_id.to_owned()),
        outcome: Set(outcome.as_str().to_owned()),
        created_at_us: Set(now_us),
    };
    let inserted = Entity::insert(row)
        .on_conflict(
            OnConflict::columns([Column::Org, Column::EffectKey])
                .do_nothing()
                .to_owned(),
        )
        .exec_without_returning(conn)
        .await
        .map_err(unique_violation)?;
    Ok(inserted == 1)
}

pub async fn count_since<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    incident_id: &str,
    outcome: EffectOutcome,
    since_us: i64,
) -> Result<u64, Error> {
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::IncidentId.eq(incident_id))
        .filter(Column::Outcome.eq(outcome.as_str()))
        .filter(Column::CreatedAtUs.gte(since_us))
        .count(conn)
        .await?)
}

pub async fn get_by_key<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    effect_key: &str,
) -> Result<Option<Model>, Error> {
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::EffectKey.eq(effect_key))
        .one(conn)
        .await?)
}

pub async fn delete_by_org<C: ConnectionTrait>(conn: &C, org: &str) -> Result<(), DbErr> {
    Entity::delete_many()
        .filter(Column::Org.eq(org))
        .exec(conn)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use sea_orm::{DatabaseConnection, TransactionTrait};

    use super::*;
    use crate::table::migration::{
        create_autoresolve_incident_effects_for_test, sqlite_and_postgres_for_test,
    };

    #[tokio::test]
    async fn duplicate_claim_preserves_the_first_effect() {
        for db in test_databases("incident_effect_claim").await {
            let txn = db.begin().await.unwrap();
            assert!(
                claim_in(
                    &txn,
                    "org1",
                    "incident1",
                    "effect",
                    "run1",
                    EffectOutcome::Started,
                    10,
                )
                .await
                .unwrap()
            );
            assert!(
                !claim_in(
                    &txn,
                    "org1",
                    "incident1",
                    "effect",
                    "run2",
                    EffectOutcome::SkippedBusy,
                    20,
                )
                .await
                .unwrap()
            );
            txn.commit().await.unwrap();
            let saved = get_by_key(&db, "org1", "effect").await.unwrap().unwrap();
            assert_eq!(saved.run_id, "run1");
            assert_eq!(saved.outcome, EffectOutcome::Started.as_str());
            assert_eq!(saved.created_at_us, 10);
        }
    }

    #[tokio::test]
    async fn count_is_scoped_to_org_incident_outcome_and_time() {
        use EffectOutcome::{SkippedCap, Started};

        for db in test_databases("incident_effect_count").await {
            for (key, incident, outcome, created_at_us) in [
                ("earlier", "incident1", Started, 9),
                ("boundary", "incident1", Started, 10),
                ("later", "incident1", Started, 11),
                ("skipped", "incident1", SkippedCap, 11),
                ("another_incident", "incident2", Started, 11),
            ] {
                assert!(
                    claim_in(&db, "org1", incident, key, "run1", outcome, created_at_us)
                        .await
                        .unwrap()
                );
            }

            assert_eq!(
                count_since(&db, "org1", "incident1", Started, 10)
                    .await
                    .unwrap(),
                2
            );
            assert_eq!(
                count_since(&db, "org1", "incident1", SkippedCap, 10)
                    .await
                    .unwrap(),
                1
            );
            assert_eq!(
                count_since(&db, "org2", "incident1", Started, 10)
                    .await
                    .unwrap(),
                0
            );
        }
    }

    #[tokio::test]
    async fn delete_by_org_preserves_other_orgs() {
        for db in test_databases("incident_effect_delete").await {
            for (org, incident) in [("org1", "incident1"), ("org2", "incident2")] {
                assert!(
                    claim_in(
                        &db,
                        org,
                        incident,
                        "effect",
                        "run1",
                        EffectOutcome::Started,
                        10
                    )
                    .await
                    .unwrap()
                );
            }
            delete_by_org(&db, "org1").await.unwrap();
            assert!(get_by_key(&db, "org1", "effect").await.unwrap().is_none());
            assert!(get_by_key(&db, "org2", "effect").await.unwrap().is_some());
        }
    }

    async fn test_databases(label: &str) -> Vec<DatabaseConnection> {
        let dbs = sqlite_and_postgres_for_test(label).await;
        for db in &dbs {
            db.execute_unprepared("CREATE TABLE alert_incidents (id varchar(27) PRIMARY KEY)")
                .await
                .unwrap();
            create_autoresolve_incident_effects_for_test(db)
                .await
                .unwrap();
            db.execute_unprepared(
                "INSERT INTO alert_incidents (id) VALUES ('incident1'), ('incident2')",
            )
            .await
            .unwrap();
        }
        dbs
    }
}

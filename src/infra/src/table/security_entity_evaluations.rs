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

//! Each evaluation of a SIEM detection that named an entity, so a firing can tell how often and
//! over how long its detection saw that entity. It only counts, so it holds each detection key
//! and entity as a fixed-length digest, never the raw text.

use std::collections::{BTreeSet, HashMap};

use sea_orm::{
    ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QuerySelect, Set, sea_query::OnConflict,
};

use super::entity::security_entity_evaluations::{ActiveModel, Column, Entity};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors,
};

/// One entity's evaluations within a window: how many, and the first and last fire times.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Evaluations {
    pub count: u32,
    pub first: i64,
    pub last: i64,
}

/// Records that the evaluation at `evaluated_at` named each of `entities` (kind, value).
pub async fn record(
    org_id: &str,
    detection_key: &str,
    entities: &[(&str, &str)],
    evaluated_at: i64,
) -> Result<u64, errors::Error> {
    record_with(
        get_orm_client_rw().await,
        org_id,
        detection_key,
        entities,
        evaluated_at,
    )
    .await
}

/// One batched insert; an evaluation already recorded stays one row, so a retry adds nothing.
pub async fn record_with<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    detection_key: &str,
    entities: &[(&str, &str)],
    evaluated_at: i64,
) -> Result<u64, errors::Error> {
    let detection_key = digest(&[detection_key]);
    let rows: Vec<ActiveModel> = entities
        .iter()
        .map(|(kind, value)| ActiveModel {
            org_id: Set(org_id.to_string()),
            detection_key: Set(detection_key.clone()),
            entity_kind: Set(kind.to_string()),
            entity_value: Set(digest(&[kind, value])),
            evaluated_at: Set(evaluated_at),
        })
        .collect();
    if rows.is_empty() {
        return Ok(0);
    }
    let all = [
        Column::OrgId,
        Column::DetectionKey,
        Column::EntityKind,
        Column::EntityValue,
        Column::EvaluatedAt,
    ];
    Ok(Entity::insert_many(rows)
        .on_conflict(OnConflict::columns(all).do_nothing().to_owned())
        .exec_without_returning(db)
        .await?)
}

/// Each of `entities`' evaluations within `[since, until]`, in one grouped read.
pub async fn evaluations(
    org_id: &str,
    detection_key: &str,
    entities: &[(&str, &str)],
    (since, until): (i64, i64),
) -> Result<HashMap<(String, String), Evaluations>, errors::Error> {
    evaluations_with(
        get_orm_client_ro().await,
        org_id,
        detection_key,
        entities,
        (since, until),
    )
    .await
}

pub async fn evaluations_with<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    detection_key: &str,
    entities: &[(&str, &str)],
    (since, until): (i64, i64),
) -> Result<HashMap<(String, String), Evaluations>, errors::Error> {
    if entities.is_empty() {
        return Ok(HashMap::new());
    }
    let named: HashMap<String, (&str, &str)> = entities
        .iter()
        .map(|&(kind, value)| (digest(&[kind, value]), (kind, value)))
        .collect();
    let values: BTreeSet<&str> = named.keys().map(String::as_str).collect();
    let rows: Vec<(String, String, i64, i64, i64)> = Entity::find()
        .select_only()
        .column(Column::EntityKind)
        .column(Column::EntityValue)
        .column_as(Column::EvaluatedAt.count(), "evaluations")
        .column_as(Column::EvaluatedAt.min(), "first")
        .column_as(Column::EvaluatedAt.max(), "last")
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::DetectionKey.eq(digest(&[detection_key])))
        .filter(Column::EntityValue.is_in(values))
        .filter(Column::EvaluatedAt.between(since, until))
        .group_by(Column::EntityKind)
        .group_by(Column::EntityValue)
        .into_tuple()
        .all(db)
        .await?;
    Ok(rows
        .into_iter()
        .filter_map(|(_, held, count, first, last)| {
            let (kind, value) = *named.get(&held)?;
            let count = u32::try_from(count).unwrap_or(u32::MAX);
            Some((
                (kind.to_string(), value.to_string()),
                Evaluations { count, first, last },
            ))
        })
        .collect())
}

/// Whether a detection other than `detection_key` evaluated `entity` within `[since, until]`.
pub async fn another_detection_with<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    detection_key: &str,
    (kind, value): (&str, &str),
    (since, until): (i64, i64),
) -> Result<bool, errors::Error> {
    let other: Option<String> = Entity::find()
        .select_only()
        .column(Column::DetectionKey)
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::EntityKind.eq(kind))
        .filter(Column::EntityValue.eq(digest(&[kind, value])))
        .filter(Column::DetectionKey.ne(digest(&[detection_key])))
        .filter(Column::EvaluatedAt.between(since, until))
        .limit(1)
        .into_tuple()
        .one(db)
        .await?;
    Ok(other.is_some())
}

/// Deletes every evaluation before `before`, in all orgs; idempotent, so every node may run it.
pub async fn prune<C: ConnectionTrait>(db: &C, before: i64) -> Result<u64, errors::Error> {
    Ok(Entity::delete_many()
        .filter(Column::EvaluatedAt.lt(before))
        .exec(db)
        .await?
        .rows_affected)
}

pub async fn delete_by_org(org_id: &str) -> Result<(), errors::Error> {
    Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .exec(get_orm_client_rw().await)
        .await?;
    Ok(())
}

/// SHA-256 hex of `parts`, each prefixed by its length, so no two splits of one text share it.
fn digest(parts: &[&str]) -> String {
    use sha2::{Digest, Sha256};

    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update((part.len() as u64).to_le_bytes());
        hasher.update(part.as_bytes());
    }
    hex::encode(hasher.finalize())
}

#[cfg(test)]
mod tests {
    use sea_orm::{Database, Schema};

    use super::*;

    #[tokio::test]
    async fn another_detection_on_an_entity_is_seen_only_within_the_window() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let table = Schema::new(backend).create_table_from_entity(Entity);
        db.execute(backend.build(&table)).await.unwrap();
        let host = ("host", "win-fin-07");
        for (org, detection, at) in [
            ("o1", "mimikatz", 100),
            ("o1", "lsass", 150),
            ("o2", "x", 100),
        ] {
            record_with(&db, org, detection, &[host], at).await.unwrap();
        }
        // (org, detection asking, entity, window, another detection seen)
        for (org, detection, entity, window, seen) in [
            ("o1", "mimikatz", host, (50, 200), true),
            ("o1", "lsass", host, (50, 200), true),
            ("o1", "mimikatz", host, (120, 200), true),
            ("o1", "lsass", host, (120, 200), false),
            ("o1", "mimikatz", ("user", "win-fin-07"), (0, 200), false),
            ("o1", "shadow", host, (0, 200), true),
            ("o2", "x", host, (0, 200), false),
        ] {
            let got = another_detection_with(&db, org, detection, entity, window).await;
            assert_eq!(
                got.unwrap(),
                seen,
                "{org} {detection} {entity:?} {window:?}"
            );
        }
    }

    #[tokio::test]
    async fn an_entitys_evaluations_count_once_each_within_the_window_until_pruned() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let table = Schema::new(backend).create_table_from_entity(Entity);
        db.execute(backend.build(&table)).await.unwrap();
        let (scanner, user) = (("ip", "203.0.113.4"), ("user", "alice@corp.com"));
        let crossed = ("ip", "alice@corp.com");
        // (org, detection, entities, evaluated at, rows the write adds)
        for (org, detection, entities, at, added) in [
            ("o1", "det-1", vec![scanner, user], 10, 2),
            ("o1", "det-1", vec![scanner, user], 10, 0),
            ("o1", "det-1", vec![crossed], 10, 1),
            ("o1", "det-1", vec![scanner], 20, 1),
            ("o1", "det-1", vec![scanner], 30, 1),
            ("o1", "det-2", vec![scanner], 40, 1),
            ("o2", "det-1", vec![scanner], 40, 1),
        ] {
            let written = record_with(&db, org, detection, &entities, at)
                .await
                .unwrap();
            assert_eq!(written, added, "{org} {detection} {entities:?} at {at}");
        }
        let long = |tail: &str| format!("{}{tail}", "x".repeat(600));
        let (long_a, long_b, long_key) = (long("a"), long("b"), long("key"));
        let posing = digest(&["user", &long_a]);
        // (detection, values, rows the write adds): a long value, or one spelled as another's
        // digest, still counts apart
        for (detection, values, added) in [
            ("det-1", vec![long_a.as_str(), long_b.as_str()], 2),
            ("det-1", vec![long_a.as_str()], 0),
            (long_key.as_str(), vec![long_a.as_str()], 1),
            ("det-1", vec![posing.as_str()], 1),
        ] {
            let entities: Vec<(&str, &str)> = values.iter().map(|v| ("user", *v)).collect();
            let written = record_with(&db, "o1", detection, &entities, 50).await;
            assert_eq!(written.unwrap(), added, "{detection:.8} {}", values.len());
        }
        let raw = [
            scanner.1,
            user.1,
            long_a.as_str(),
            long_key.as_str(),
            "det-1",
        ];
        for row in Entity::find().all(&db).await.unwrap() {
            for held in [&row.detection_key, &row.entity_value] {
                assert_eq!(held.len(), 64, "a fixed-length digest: {held:.16}");
                assert!(
                    !raw.contains(&held.as_str()),
                    "never the raw text: {held:.16}"
                );
            }
        }
        let named = [("user", long_a.as_str()), ("user", posing.as_str())];
        let long_seen = evaluations_with(&db, "o1", "det-1", &named, (0, 100));
        let long_seen = long_seen.await.unwrap();
        let once = Evaluations {
            count: 1,
            first: 50,
            last: 50,
        };
        for value in [&long_a, &posing] {
            let key = ("user".to_string(), value.clone());
            assert_eq!(long_seen.get(&key), Some(&once), "{value:.16}");
        }
        let by_long_key = evaluations_with(&db, "o1", &long_key, &named[..1], (0, 100));
        assert_eq!(by_long_key.await.unwrap().len(), 1);
        let read = |window| {
            let db = &db;
            async move {
                evaluations_with(db, "o1", "det-1", &[scanner, user], window)
                    .await
                    .unwrap()
            }
        };
        let of = |(kind, value): (&str, &str)| (kind.to_string(), value.to_string());
        let all = read((0, 100)).await;
        assert_eq!(
            all.len(),
            2,
            "a kind and a value of different entities match none: {all:?}"
        );
        let counted = |count, first, last| Evaluations { count, first, last };
        assert_eq!(all[&of(scanner)], counted(3, 10, 30));
        assert_eq!(all[&of(user)], counted(1, 10, 10));
        let trailing = read((11, 30)).await;
        assert_eq!(
            trailing[&of(scanner)],
            counted(2, 20, 30),
            "the window drops 10"
        );
        assert!(!trailing.contains_key(&of(user)));

        assert_eq!(prune(&db, 20).await.unwrap(), 3);
        assert_eq!(read((0, 100)).await[&of(scanner)], counted(2, 20, 30));
        assert_eq!(
            prune(&db, 20).await.unwrap(),
            0,
            "a second prune finds nothing"
        );
    }
}

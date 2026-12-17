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

//! This cluster's sign-up at the push relay, at most one row; region-local, never replicated.

use sea_orm::{
    ColumnTrait, Condition, ConnectionTrait, EntityTrait, QueryFilter, Set, TransactionTrait,
    sea_query::{Expr, OnConflict},
};

use super::entity::push_relay_registration::{ActiveModel, Column, Entity, Model};
use crate::{db::get_orm_client_rw, errors};

/// The stored registration; times are Unix microseconds unless the name says otherwise.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Registration {
    pub relay_url: String,
    pub installation_id: String,
    pub registered_at: i64,
    pub instance_key_id: String,
    pub license_id: String,
    pub push_stops_at: Option<i64>,
    pub clock_skew: Option<ClockSkew>,
    /// The relay's minimum protocol revision while it refuses this server's (A11-R5).
    pub relay_min_protocol: Option<u8>,
}

/// The last clock skew the relay reported: when, and the relay clock minus this server's.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, utoipa::ToSchema)]
pub struct ClockSkew {
    /// When the relay reported it, in microseconds.
    pub at: i64,
    pub secs: i64,
}

/// The stored registration, whatever its relay URL. [strong]
pub async fn get() -> Result<Option<Registration>, errors::Error> {
    get_in(get_orm_client_rw().await).await
}

/// Stores `registration` as the only row, deleting rows for other relay URLs. [strong]
pub async fn replace(registration: &Registration) -> Result<(), errors::Error> {
    replace_in(get_orm_client_rw().await, registration).await
}

/// Sets the licence id of the row for `relay_url`; false when unchanged or no such row. [strong]
pub async fn set_license_id(relay_url: &str, license_id: &str) -> Result<bool, errors::Error> {
    set_license_id_in(get_orm_client_rw().await, relay_url, license_id).await
}

/// Sets `push_stops_at` of the row for `relay_url`; false when unchanged or no such row. [strong]
pub async fn set_license_notice(
    relay_url: &str,
    push_stops_at: Option<i64>,
) -> Result<bool, errors::Error> {
    set_license_notice_in(get_orm_client_rw().await, relay_url, push_stops_at).await
}

/// Sets the clock skew of the row for `relay_url`; false when unchanged or no such row. [strong]
pub async fn set_clock_skew(
    relay_url: &str,
    clock_skew: Option<ClockSkew>,
) -> Result<bool, errors::Error> {
    set_clock_skew_in(get_orm_client_rw().await, relay_url, clock_skew).await
}

/// Sets the relay's minimum protocol on `relay_url`'s row; false when unchanged or no row. [strong]
pub async fn set_min_protocol(
    relay_url: &str,
    min_protocol: Option<u8>,
) -> Result<bool, errors::Error> {
    set_min_protocol_in(get_orm_client_rw().await, relay_url, min_protocol).await
}

async fn get_in<C: ConnectionTrait>(conn: &C) -> Result<Option<Registration>, errors::Error> {
    Entity::find()
        .one(conn)
        .await?
        .map(to_registration)
        .transpose()
}

async fn replace_in<C: TransactionTrait>(
    db: &C,
    registration: &Registration,
) -> Result<(), errors::Error> {
    let txn = db.begin().await?;
    Entity::delete_many()
        .filter(Column::RelayUrl.ne(registration.relay_url.as_str()))
        .exec(&txn)
        .await?;
    Entity::insert(to_active(registration))
        .on_conflict(
            OnConflict::column(Column::RelayUrl)
                .update_columns([
                    Column::InstallationId,
                    Column::RegisteredAt,
                    Column::InstanceKeyId,
                    Column::LicenseId,
                    Column::PushStopsAt,
                    Column::ClockSkewAt,
                    Column::ClockSkewSecs,
                    Column::RelayMinProtocol,
                ])
                .to_owned(),
        )
        .exec_without_returning(&txn)
        .await?;
    txn.commit().await?;
    Ok(())
}

async fn set_license_id_in<C: ConnectionTrait>(
    conn: &C,
    relay_url: &str,
    license_id: &str,
) -> Result<bool, errors::Error> {
    let written = Entity::update_many()
        .col_expr(Column::LicenseId, Expr::value(license_id))
        .filter(Column::RelayUrl.eq(relay_url))
        .filter(Column::LicenseId.ne(license_id))
        .exec(conn)
        .await?
        .rows_affected;
    Ok(written > 0)
}

async fn set_license_notice_in<C: ConnectionTrait>(
    conn: &C,
    relay_url: &str,
    push_stops_at: Option<i64>,
) -> Result<bool, errors::Error> {
    let written = Entity::update_many()
        .col_expr(Column::PushStopsAt, Expr::value(push_stops_at))
        .filter(Column::RelayUrl.eq(relay_url))
        .filter(differs(Column::PushStopsAt, push_stops_at))
        .exec(conn)
        .await?
        .rows_affected;
    Ok(written > 0)
}

async fn set_clock_skew_in<C: ConnectionTrait>(
    conn: &C,
    relay_url: &str,
    clock_skew: Option<ClockSkew>,
) -> Result<bool, errors::Error> {
    let at = clock_skew.map(|s| s.at);
    let secs = clock_skew.map(|s| s.secs);
    let written = Entity::update_many()
        .col_expr(Column::ClockSkewAt, Expr::value(at))
        .col_expr(Column::ClockSkewSecs, Expr::value(secs))
        .filter(Column::RelayUrl.eq(relay_url))
        .filter(
            Condition::any()
                .add(differs(Column::ClockSkewAt, at))
                .add(differs(Column::ClockSkewSecs, secs)),
        )
        .exec(conn)
        .await?
        .rows_affected;
    Ok(written > 0)
}

async fn set_min_protocol_in<C: ConnectionTrait>(
    conn: &C,
    relay_url: &str,
    min_protocol: Option<u8>,
) -> Result<bool, errors::Error> {
    let value = min_protocol.map(i16::from);
    let written = Entity::update_many()
        .col_expr(Column::RelayMinProtocol, Expr::value(value))
        .filter(Column::RelayUrl.eq(relay_url))
        .filter(differs(Column::RelayMinProtocol, value.map(i64::from)))
        .exec(conn)
        .await?
        .rows_affected;
    Ok(written > 0)
}

// SQL `<>` is never true against NULL, so a nullable column needs the NULL cases spelled out.
fn differs(column: Column, value: Option<i64>) -> Condition {
    match value {
        Some(v) => Condition::any().add(column.ne(v)).add(column.is_null()),
        None => Condition::all().add(column.is_not_null()),
    }
}

fn to_registration(m: Model) -> Result<Registration, errors::Error> {
    let clock_skew = match (m.clock_skew_at, m.clock_skew_secs) {
        (Some(at), Some(secs)) => Some(ClockSkew { at, secs }),
        (None, None) => None,
        _ => {
            return Err(errors::DbError::SeaORMError(format!(
                "push_relay_registration {}: clock skew half set",
                m.relay_url
            ))
            .into());
        }
    };
    let relay_min_protocol = m
        .relay_min_protocol
        .map(u8::try_from)
        .transpose()
        .map_err(|_| {
            errors::DbError::SeaORMError(format!(
                "push_relay_registration {}: relay_min_protocol out of range",
                m.relay_url
            ))
        })?;
    Ok(Registration {
        relay_url: m.relay_url,
        installation_id: m.installation_id,
        registered_at: m.registered_at,
        instance_key_id: m.instance_key_id,
        license_id: m.license_id,
        push_stops_at: m.push_stops_at,
        clock_skew,
        relay_min_protocol,
    })
}

fn to_active(r: &Registration) -> ActiveModel {
    ActiveModel {
        relay_url: Set(r.relay_url.clone()),
        installation_id: Set(r.installation_id.clone()),
        registered_at: Set(r.registered_at),
        instance_key_id: Set(r.instance_key_id.clone()),
        license_id: Set(r.license_id.clone()),
        push_stops_at: Set(r.push_stops_at),
        clock_skew_at: Set(r.clock_skew.map(|s| s.at)),
        clock_skew_secs: Set(r.clock_skew.map(|s| s.secs)),
        relay_min_protocol: Set(r.relay_min_protocol.map(i16::from)),
    }
}

#[cfg(test)]
mod tests {
    use sea_orm::{
        ConnectOptions, Database, DatabaseConnection, PaginatorTrait, Schema, Statement,
    };

    use super::*;

    const A: &str = "https://push-a.example";
    const B: &str = "https://push-b.example";

    /// One connection, not a pool: two connections to `sqlite::memory:` are two databases.
    async fn db() -> DatabaseConnection {
        let mut opts = ConnectOptions::new("sqlite::memory:".to_string());
        opts.max_connections(1);
        let db = Database::connect(opts).await.unwrap();
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        db.execute(backend.build(&schema.create_table_from_entity(Entity)))
            .await
            .unwrap();
        db
    }

    /// Makes every write that carries a `boom` marker fail inside the database.
    async fn fail_marked_writes(db: &DatabaseConnection) {
        for sql in [
            "CREATE TRIGGER fail_insert BEFORE INSERT ON push_relay_registration \
             WHEN NEW.installation_id = 'boom' BEGIN SELECT RAISE(ABORT, 'boom'); END",
            "CREATE TRIGGER fail_update BEFORE UPDATE ON push_relay_registration \
             WHEN NEW.license_id = 'boom' OR NEW.push_stops_at = -1 OR NEW.clock_skew_secs = -1 \
             OR NEW.relay_min_protocol = 255 BEGIN SELECT RAISE(ABORT, 'boom'); END",
        ] {
            db.execute(Statement::from_string(db.get_database_backend(), sql))
                .await
                .unwrap();
        }
    }

    fn reg(relay_url: &str, installation_id: &str) -> Registration {
        Registration {
            relay_url: relay_url.into(),
            installation_id: installation_id.into(),
            registered_at: 1_000_000,
            instance_key_id: "key_1".into(),
            license_id: "lic_1".into(),
            push_stops_at: None,
            clock_skew: None,
            relay_min_protocol: None,
        }
    }

    async fn stored(db: &DatabaseConnection) -> Registration {
        get_in(db).await.unwrap().unwrap()
    }

    async fn rows(db: &DatabaseConnection) -> u64 {
        Entity::find().count(db).await.unwrap()
    }

    #[tokio::test]
    async fn test_get_is_none_until_a_registration_is_stored() {
        let db = db().await;
        assert_eq!(get_in(&db).await.unwrap(), None);
        replace_in(&db, &reg(A, "inst_a")).await.unwrap();
        assert_eq!(get_in(&db).await.unwrap(), Some(reg(A, "inst_a")));
    }

    #[tokio::test]
    async fn test_replace_for_another_url_deletes_the_old_row() {
        let db = db().await;
        replace_in(&db, &reg(A, "inst_a")).await.unwrap();
        replace_in(&db, &reg(B, "inst_b")).await.unwrap();
        assert_eq!(rows(&db).await, 1);
        assert_eq!(get_in(&db).await.unwrap(), Some(reg(B, "inst_b")));
    }

    #[tokio::test]
    async fn test_replace_of_the_same_url_overwrites_the_one_row() {
        let db = db().await;
        let mut row = reg(A, "inst_a");
        row.push_stops_at = Some(5);
        row.clock_skew = Some(ClockSkew { at: 6, secs: 7 });
        row.relay_min_protocol = Some(2);
        replace_in(&db, &row).await.unwrap();
        replace_in(&db, &row).await.unwrap();
        assert_eq!(rows(&db).await, 1);
        assert_eq!(get_in(&db).await.unwrap(), Some(row));

        let mut again = reg(A, "inst_a");
        again.instance_key_id = "key_2".into();
        again.registered_at = 2_000_000;
        replace_in(&db, &again).await.unwrap();
        assert_eq!(rows(&db).await, 1);
        assert_eq!(get_in(&db).await.unwrap(), Some(again));
    }

    #[tokio::test]
    async fn test_set_license_id_writes_only_a_change_to_the_named_row() {
        let db = db().await;
        replace_in(&db, &reg(A, "inst_a")).await.unwrap();

        assert!(!set_license_id_in(&db, B, "lic_2").await.unwrap());
        assert!(!set_license_id_in(&db, A, "lic_1").await.unwrap());
        assert!(set_license_id_in(&db, A, "lic_2").await.unwrap());
        assert_eq!(stored(&db).await.license_id, "lic_2");
    }

    #[tokio::test]
    async fn test_set_license_notice_writes_only_a_change() {
        let db = db().await;
        replace_in(&db, &reg(A, "inst_a")).await.unwrap();

        assert!(!set_license_notice_in(&db, A, None).await.unwrap());
        assert!(set_license_notice_in(&db, A, Some(9)).await.unwrap());
        assert_eq!(stored(&db).await.push_stops_at, Some(9));
        assert!(!set_license_notice_in(&db, A, Some(9)).await.unwrap());
        assert!(set_license_notice_in(&db, A, Some(10)).await.unwrap());
        assert!(!set_license_notice_in(&db, B, Some(11)).await.unwrap());
        assert!(set_license_notice_in(&db, A, None).await.unwrap());
        assert_eq!(stored(&db).await.push_stops_at, None);
    }

    #[tokio::test]
    async fn test_set_clock_skew_writes_only_a_change() {
        let db = db().await;
        replace_in(&db, &reg(A, "inst_a")).await.unwrap();
        let first = ClockSkew { at: 1, secs: -40 };

        assert!(!set_clock_skew_in(&db, A, None).await.unwrap());
        assert!(set_clock_skew_in(&db, A, Some(first)).await.unwrap());
        assert_eq!(stored(&db).await.clock_skew, Some(first));
        assert!(!set_clock_skew_in(&db, A, Some(first)).await.unwrap());
        let later = ClockSkew { at: 2, secs: -40 };
        assert!(set_clock_skew_in(&db, A, Some(later)).await.unwrap());
        assert_eq!(stored(&db).await.clock_skew, Some(later));
        assert!(!set_clock_skew_in(&db, B, Some(first)).await.unwrap());
        assert!(set_clock_skew_in(&db, A, None).await.unwrap());
        assert_eq!(stored(&db).await.clock_skew, None);
    }

    // A11-R5: the relay's minimum is stored and cleared like the clock skew.
    #[tokio::test]
    async fn test_set_min_protocol_writes_only_a_change() {
        let db = db().await;
        replace_in(&db, &reg(A, "inst_a")).await.unwrap();

        assert!(!set_min_protocol_in(&db, A, None).await.unwrap());
        assert!(set_min_protocol_in(&db, A, Some(2)).await.unwrap());
        assert_eq!(stored(&db).await.relay_min_protocol, Some(2));
        assert!(!set_min_protocol_in(&db, A, Some(2)).await.unwrap());
        assert!(set_min_protocol_in(&db, A, Some(3)).await.unwrap());
        assert!(!set_min_protocol_in(&db, B, Some(4)).await.unwrap());
        assert!(set_min_protocol_in(&db, A, None).await.unwrap());
        assert_eq!(stored(&db).await.relay_min_protocol, None);
    }

    #[tokio::test]
    async fn test_a_failed_replace_keeps_the_previous_row() {
        let db = db().await;
        replace_in(&db, &reg(A, "inst_a")).await.unwrap();
        fail_marked_writes(&db).await;

        assert!(replace_in(&db, &reg(B, "boom")).await.is_err());
        assert_eq!(rows(&db).await, 1);
        assert_eq!(get_in(&db).await.unwrap(), Some(reg(A, "inst_a")));
    }

    #[tokio::test]
    async fn test_failed_setters_keep_the_previous_row() {
        let db = db().await;
        let mut row = reg(A, "inst_a");
        row.push_stops_at = Some(5);
        row.clock_skew = Some(ClockSkew { at: 6, secs: 7 });
        replace_in(&db, &row).await.unwrap();
        fail_marked_writes(&db).await;

        assert!(set_license_id_in(&db, A, "boom").await.is_err());
        assert!(set_license_notice_in(&db, A, Some(-1)).await.is_err());
        let failing = ClockSkew { at: 8, secs: -1 };
        assert!(set_clock_skew_in(&db, A, Some(failing)).await.is_err());
        assert!(set_min_protocol_in(&db, A, Some(255)).await.is_err());
        assert_eq!(get_in(&db).await.unwrap(), Some(row));
    }

    #[tokio::test]
    async fn test_get_fails_on_a_half_set_clock_skew_or_a_missing_table() {
        let db = db().await;
        replace_in(&db, &reg(A, "inst_a")).await.unwrap();
        db.execute(Statement::from_string(
            db.get_database_backend(),
            "UPDATE push_relay_registration SET clock_skew_at = 1",
        ))
        .await
        .unwrap();
        assert!(get_in(&db).await.is_err());

        let empty = Database::connect("sqlite::memory:").await.unwrap();
        assert!(get_in(&empty).await.is_err());
    }

    #[tokio::test]
    async fn test_get_fails_on_a_min_protocol_out_of_range() {
        let db = db().await;
        replace_in(&db, &reg(A, "inst_a")).await.unwrap();
        db.execute(Statement::from_string(
            db.get_database_backend(),
            "UPDATE push_relay_registration SET relay_min_protocol = 256",
        ))
        .await
        .unwrap();
        assert!(get_in(&db).await.is_err());
    }
}

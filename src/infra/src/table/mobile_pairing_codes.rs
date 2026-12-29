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

//! QR pairing codes, stored by hash; each step is a conditional update that a lost race skips.

use config::{
    meta::oncall::pairing::{
        Claim, ENDED_CODE_KEPT_MICROS, MAX_OPEN_CODES, MobileSession, PairingRow,
    },
    utils::json,
};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, Condition, ConnectionTrait, DbBackend, EntityTrait,
    PaginatorTrait, QueryFilter, QueryOrder, QuerySelect, Statement, TransactionTrait,
    sea_query::Expr,
};

use super::entity::mobile_pairing_codes::{self, Column, Entity};
use crate::{db::get_orm_client_rw, errors};

/// Whether a create stored the code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CreateOutcome {
    Created,
    /// Phones have claimed each of the person's open codes, already the maximum (MD-20).
    CapReached,
}

/// Stores `row`, at the cap in place of the person's oldest unused code. [strong]
pub async fn create_capped(row: &PairingRow, now: i64) -> Result<CreateOutcome, errors::Error> {
    create_capped_in(get_orm_client_rw().await, row, now).await
}

pub async fn get_by_hash(code_hash: &str) -> Result<Option<PairingRow>, errors::Error> {
    get_by_hash_in(get_orm_client_rw().await, code_hash).await
}

/// The code `id` when `user_email` created it, else `None`.
pub async fn get_for_owner(
    id: &str,
    user_email: &str,
) -> Result<Option<PairingRow>, errors::Error> {
    get_for_owner_in(get_orm_client_rw().await, id, user_email).await
}

/// Stores the first claim; `false` when the code was claimed, burned or expired first. [strong]
pub async fn claim(
    id: &str,
    claim: &Claim,
    match_number: i16,
    now: i64,
) -> Result<bool, errors::Error> {
    claim_in(get_orm_client_rw().await, id, claim, match_number, now).await
}

/// Approves a claimed code; `false` when it was approved, burned or expired first. [strong]
pub async fn approve(id: &str, now: i64) -> Result<bool, errors::Error> {
    approve_in(get_orm_client_rw().await, id, now).await
}

/// Burns a claimed, unapproved code; `false` when that was no longer its state. [strong]
pub async fn burn(id: &str, now: i64) -> Result<bool, errors::Error> {
    burn_in(get_orm_client_rw().await, id, now).await
}

/// Spends an approved code into `session`; `None` when the code is no longer usable. [strong]
pub async fn spend_into_session(
    code_id: &str,
    session: &MobileSession,
    now: i64,
) -> Result<Option<String>, errors::Error> {
    spend_into_session_in(get_orm_client_rw().await, code_id, session, now).await
}

pub async fn delete_by_org<C: ConnectionTrait>(db: &C, org_id: &str) -> Result<u64, errors::Error> {
    Ok(Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .exec(db)
        .await?
        .rows_affected)
}

async fn create_capped_in<C: TransactionTrait>(
    db: &C,
    row: &PairingRow,
    now: i64,
) -> Result<CreateOutcome, errors::Error> {
    let model = to_model(row)?;
    let cutoff = now - ENDED_CODE_KEPT_MICROS;
    let txn = db.begin().await?;
    if let Some(lock) = create_lock(txn.get_database_backend(), &model.user_email) {
        txn.execute(lock).await?;
    }
    Entity::delete_many()
        .filter(Column::UserEmail.eq(&model.user_email))
        .filter(
            Condition::any()
                .add(Column::ExpiresAt.lt(cutoff))
                .add(Column::BurnedAt.lt(cutoff))
                .add(Column::SpentAt.lt(cutoff)),
        )
        .exec(&txn)
        .await?;
    let mut open = Entity::find()
        .filter(Column::UserEmail.eq(&model.user_email))
        .filter(Column::ExpiresAt.gt(now))
        .filter(Column::BurnedAt.is_null())
        .filter(Column::SpentAt.is_null())
        .count(&txn)
        .await?;
    while open >= MAX_OPEN_CODES && cancel_oldest_unused(&txn, &model.user_email, now).await? {
        open -= 1;
    }
    let outcome = if open >= MAX_OPEN_CODES {
        CreateOutcome::CapReached
    } else {
        mobile_pairing_codes::ActiveModel::from(model)
            .reset_all()
            .insert(&txn)
            .await?;
        CreateOutcome::Created
    };
    txn.commit().await?;
    Ok(outcome)
}

/// Ends the oldest open code no phone has claimed; `false` when there is none.
async fn cancel_oldest_unused<C: ConnectionTrait>(
    conn: &C,
    user_email: &str,
    now: i64,
) -> Result<bool, errors::Error> {
    let unused: Vec<String> = Entity::find()
        .select_only()
        .column(Column::Id)
        .filter(Column::UserEmail.eq(user_email))
        .filter(open_unclaimed(now))
        .order_by_asc(Column::CreatedAt)
        .order_by_asc(Column::Id)
        .into_tuple()
        .all(conn)
        .await?;
    for id in unused {
        // A phone may have claimed it since the read.
        if cancel_unused(conn, &id, now).await? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Ends the code by expiry; `false` when a phone claimed it or it was already over.
async fn cancel_unused<C: ConnectionTrait>(
    conn: &C,
    id: &str,
    now: i64,
) -> Result<bool, errors::Error> {
    // Not burned, which reads as two phones trying it, nor deleted, which reads as still waiting.
    let ended = Entity::update_many()
        .col_expr(Column::ExpiresAt, Expr::value(now))
        .filter(Column::Id.eq(id))
        .filter(open_unclaimed(now))
        .exec(conn)
        .await?;
    Ok(ended.rows_affected == 1)
}

/// A code that still waits for its first phone at `now`.
fn open_unclaimed(now: i64) -> Condition {
    Condition::all()
        .add(Column::ExpiresAt.gt(now))
        .add(Column::BurnedAt.is_null())
        .add(Column::Claim.is_null())
}

/// The lock around a person's code count and insert; SQLite's one writer connection needs none.
fn create_lock(backend: DbBackend, user_email: &str) -> Option<Statement> {
    (backend == DbBackend::Postgres).then(|| {
        Statement::from_sql_and_values(
            DbBackend::Postgres,
            "SELECT pg_advisory_xact_lock(hashtext($1))",
            [format!("mobile_pairing_codes/{user_email}").into()],
        )
    })
}

async fn get_by_hash_in<C: ConnectionTrait>(
    conn: &C,
    code_hash: &str,
) -> Result<Option<PairingRow>, errors::Error> {
    Entity::find()
        .filter(Column::CodeHash.eq(code_hash))
        .one(conn)
        .await?
        .map(to_row)
        .transpose()
}

async fn get_for_owner_in<C: ConnectionTrait>(
    conn: &C,
    id: &str,
    user_email: &str,
) -> Result<Option<PairingRow>, errors::Error> {
    Entity::find_by_id(id)
        .filter(Column::UserEmail.eq(user_email.to_lowercase()))
        .one(conn)
        .await?
        .map(to_row)
        .transpose()
}

async fn claim_in<C: ConnectionTrait>(
    conn: &C,
    id: &str,
    claim: &Claim,
    match_number: i16,
    now: i64,
) -> Result<bool, errors::Error> {
    let stored = Entity::update_many()
        .col_expr(Column::Claim, Expr::value(Some(json::to_string(claim)?)))
        .col_expr(Column::MatchNumber, Expr::value(Some(match_number)))
        .filter(Column::Id.eq(id))
        .filter(Column::Claim.is_null())
        .filter(Column::BurnedAt.is_null())
        .filter(Column::ExpiresAt.gt(now))
        .exec(conn)
        .await?
        .rows_affected;
    Ok(stored == 1)
}

async fn approve_in<C: ConnectionTrait>(
    conn: &C,
    id: &str,
    now: i64,
) -> Result<bool, errors::Error> {
    let approved = Entity::update_many()
        .col_expr(Column::ApprovedAt, Expr::value(Some(now)))
        .filter(Column::Id.eq(id))
        .filter(Column::Claim.is_not_null())
        .filter(Column::ApprovedAt.is_null())
        .filter(Column::BurnedAt.is_null())
        .filter(Column::ExpiresAt.gt(now))
        .exec(conn)
        .await?
        .rows_affected;
    Ok(approved == 1)
}

async fn burn_in<C: ConnectionTrait>(conn: &C, id: &str, now: i64) -> Result<bool, errors::Error> {
    let burned = Entity::update_many()
        .col_expr(Column::BurnedAt, Expr::value(Some(now)))
        .filter(Column::Id.eq(id))
        .filter(Column::Claim.is_not_null())
        .filter(Column::ApprovedAt.is_null())
        .filter(Column::BurnedAt.is_null())
        .exec(conn)
        .await?
        .rows_affected;
    Ok(burned == 1)
}

async fn spend_into_session_in<C: TransactionTrait>(
    db: &C,
    code_id: &str,
    session: &MobileSession,
    now: i64,
) -> Result<Option<String>, errors::Error> {
    let txn = db.begin().await?;
    let earlier = Entity::find_by_id(code_id)
        .one(&txn)
        .await?
        .and_then(|code| code.spent_by_session);
    super::mobile_sessions::purge_ended_in(&txn, &session.user_email, now).await?;
    let session_id = match earlier {
        // A repeat pick-up re-issues only into its live session, so it cannot undo a sign-out.
        Some(earlier) => {
            if !super::mobile_sessions::reissue_live_in(&txn, &earlier, session).await? {
                return Ok(None);
            }
            earlier
        }
        None => super::mobile_sessions::upsert_in(&txn, session).await?,
    };
    let spent = Entity::update_many()
        .col_expr(Column::SpentAt, Expr::value(Some(now)))
        .col_expr(
            Column::SpentBySession,
            Expr::value(Some(session_id.clone())),
        )
        .filter(Column::Id.eq(code_id))
        .filter(Column::ApprovedAt.is_not_null())
        .filter(Column::BurnedAt.is_null())
        .filter(Column::ExpiresAt.gt(now))
        .exec(&txn)
        .await?
        .rows_affected;
    if spent != 1 {
        // Dropping the transaction rolls the session write back.
        return Ok(None);
    }
    txn.commit().await?;
    Ok(Some(session_id))
}

fn to_row(m: mobile_pairing_codes::Model) -> Result<PairingRow, errors::Error> {
    Ok(PairingRow {
        claim: m.claim.as_deref().map(json::from_str).transpose()?,
        id: m.id,
        org_id: m.org_id,
        code_hash: m.code_hash,
        user_email: m.user_email,
        created_at: m.created_at,
        expires_at: m.expires_at,
        match_number: m.match_number,
        approved_at: m.approved_at,
        burned_at: m.burned_at,
        spent_at: m.spent_at,
        spent_by_session: m.spent_by_session,
    })
}

/// The row as stored; the email is lower-cased so one person never splits across rows.
fn to_model(r: &PairingRow) -> Result<mobile_pairing_codes::Model, errors::Error> {
    Ok(mobile_pairing_codes::Model {
        id: r.id.clone(),
        org_id: r.org_id.clone(),
        code_hash: r.code_hash.clone(),
        user_email: r.user_email.to_lowercase(),
        created_at: r.created_at,
        expires_at: r.expires_at,
        claim: r.claim.as_ref().map(json::to_string).transpose()?,
        match_number: r.match_number,
        approved_at: r.approved_at,
        burned_at: r.burned_at,
        spent_at: r.spent_at,
        spent_by_session: r.spent_by_session.clone(),
    })
}

#[cfg(test)]
mod tests {
    use config::meta::oncall::pairing::{
        CODE_TTL_MICROS, ENDED_SESSION_KEPT_MICROS, PairingState, SessionDevice, hash_secret, state,
    };
    use sea_orm::DatabaseConnection;

    use super::*;
    use crate::table::mobile_sessions::{
        get_by_access_hash_in,
        tests::{claim as claim_of, db},
        upsert_in,
    };

    const NOW: i64 = 10_000_000_000;
    const DAY: i64 = 24 * 60 * 60 * 1_000_000;

    fn code(id: &str, email: &str, created_at: i64) -> PairingRow {
        PairingRow {
            id: id.into(),
            org_id: "acme".into(),
            code_hash: format!("h_{id}"),
            user_email: email.into(),
            created_at,
            expires_at: created_at + CODE_TTL_MICROS,
            claim: None,
            match_number: None,
            approved_at: None,
            burned_at: None,
            spent_at: None,
            spent_by_session: None,
        }
    }

    async fn ids(db: &DatabaseConnection) -> Vec<String> {
        let mut ids: Vec<String> = Entity::find()
            .all(db)
            .await
            .unwrap()
            .into_iter()
            .map(|m| m.id)
            .collect();
        ids.sort();
        ids
    }

    async fn put(db: &DatabaseConnection, row: PairingRow) {
        mobile_pairing_codes::ActiveModel::from(to_model(&row).unwrap())
            .reset_all()
            .insert(db)
            .await
            .unwrap();
    }

    async fn read(db: &DatabaseConnection, id: &str) -> PairingRow {
        get_for_owner_in(db, id, "ana@o2.ai")
            .await
            .unwrap()
            .unwrap()
    }

    /// A2a-R2, O2: a fourth open code in any org cancels the oldest unused; ended ones don't count.
    #[tokio::test]
    async fn test_a_fourth_open_code_cancels_the_oldest_unused_one() {
        let db = db().await;
        put(&db, code("old", "ana@o2.ai", NOW - CODE_TTL_MICROS)).await;
        put(
            &db,
            PairingRow {
                burned_at: Some(NOW - 1),
                ..code("burned", "ana@o2.ai", NOW - 1)
            },
        )
        .await;
        put(
            &db,
            PairingRow {
                spent_at: Some(NOW - 1),
                ..code("spent", "ana@o2.ai", NOW - 1)
            },
        )
        .await;
        put(&db, code("other", "bo@o2.ai", NOW - 1)).await;
        for (i, org) in ["acme", "beta", "gamma"].into_iter().enumerate() {
            let row = PairingRow {
                org_id: org.into(),
                ..code(&format!("open_{i}"), "Ana@o2.ai", NOW - 10 + i as i64)
            };
            assert_eq!(
                create_capped_in(&db, &row, NOW).await.unwrap(),
                CreateOutcome::Created
            );
        }

        let claim = claim_of("i_1", "k1");
        assert!(claim_in(&db, "open_0", &claim, 7, NOW).await.unwrap());

        let fourth = code("open_3", "ana@o2.ai", NOW);
        assert_eq!(
            create_capped_in(&db, &fourth, NOW).await.unwrap(),
            CreateOutcome::Created
        );
        let mut states = vec![];
        for id in ["open_0", "open_1", "open_2", "open_3"] {
            states.push(state(&read(&db, id).await, NOW));
        }
        assert_eq!(states[0], PairingState::PendingApproval, "claimed");
        assert_eq!(states[1], PairingState::Expired, "the oldest unused");
        assert_eq!(states[2..], [PairingState::Waiting, PairingState::Waiting]);
        let bo = get_for_owner_in(&db, "other", "bo@o2.ai").await.unwrap();
        assert_eq!(state(&bo.unwrap(), NOW), PairingState::Waiting);
    }

    /// O2: a person already over the limit is brought back to it, not kept one over.
    #[tokio::test]
    async fn test_a_create_never_leaves_more_than_the_limit_open() {
        let db = db().await;
        for i in 0..5 {
            put(&db, code(&format!("open_{i}"), "ana@o2.ai", NOW - 5 + i)).await;
        }

        let next = code("open_5", "ana@o2.ai", NOW);
        assert_eq!(
            create_capped_in(&db, &next, NOW).await.unwrap(),
            CreateOutcome::Created
        );

        let mut open = vec![];
        for id in ids(&db).await {
            if state(&read(&db, &id).await, NOW) == PairingState::Waiting {
                open.push(id);
            }
        }
        assert_eq!(open, ["open_3", "open_4", "open_5"]);
    }

    /// O2: only a code that is still open and unclaimed counts as cancelled.
    #[tokio::test]
    async fn test_cancelling_a_code_that_is_over_changes_nothing() {
        let db = db().await;
        put(&db, code("ended", "ana@o2.ai", NOW - CODE_TTL_MICROS)).await;
        put(&db, code("claimed", "ana@o2.ai", NOW)).await;
        put(&db, code("open", "ana@o2.ai", NOW)).await;
        let claim = claim_of("i_1", "k1");
        assert!(claim_in(&db, "claimed", &claim, 7, NOW).await.unwrap());

        for (id, want) in [("ended", false), ("claimed", false), ("open", true)] {
            let before = read(&db, id).await;
            assert_eq!(cancel_unused(&db, id, NOW).await.unwrap(), want, "{id}");
            assert_eq!(read(&db, id).await != before, want, "{id}");
        }
    }

    /// O2: two creates of one person run one after the other on Postgres.
    #[test]
    fn test_creates_of_one_person_are_serialised_on_postgres() {
        let lock = create_lock(DbBackend::Postgres, "ana@o2.ai").unwrap();
        assert_eq!(lock.sql, "SELECT pg_advisory_xact_lock(hashtext($1))");
        assert_eq!(
            lock.values.unwrap().0,
            [sea_orm::Value::from(
                "mobile_pairing_codes/ana@o2.ai".to_string()
            )]
        );
        assert!(create_lock(DbBackend::Sqlite, "ana@o2.ai").is_none());
        let src = include_str!("mobile_pairing_codes.rs");
        let body = &src[src.find("async fn create_capped_in").unwrap()..];
        assert!(body.find("create_lock(").unwrap() < body.find(".count(&txn)").unwrap());
    }

    /// O2: a claimed code is never cancelled, so three claimed ones refuse the next.
    #[tokio::test]
    async fn test_three_claimed_codes_refuse_the_next() {
        let db = db().await;
        for id in ["open_0", "open_1", "open_2"] {
            put(&db, code(id, "ana@o2.ai", NOW)).await;
            let claim = claim_of("i_1", "k1");
            assert!(claim_in(&db, id, &claim, 7, NOW).await.unwrap());
        }

        let fourth = code("open_3", "ana@o2.ai", NOW);
        assert_eq!(
            create_capped_in(&db, &fourth, NOW).await.unwrap(),
            CreateOutcome::CapReached
        );
        assert_eq!(ids(&db).await, ["open_0", "open_1", "open_2"]);
        let first = read(&db, "open_0").await;
        assert_eq!(state(&first, NOW), PairingState::PendingApproval);
    }

    /// A2a-R2 (Q8): a create purges the caller's codes that ended more than a day ago.
    #[tokio::test]
    async fn test_a_create_purges_the_callers_codes_ended_over_a_day_ago() {
        let db = db().await;
        put(&db, code("expired_old", "ana@o2.ai", NOW - 2 * DAY)).await;
        put(&db, code("expired_recent", "ana@o2.ai", NOW - DAY / 2)).await;
        put(
            &db,
            PairingRow {
                burned_at: Some(NOW - DAY - 1),
                expires_at: NOW + 1,
                ..code("burned_old", "ana@o2.ai", NOW - DAY - 2)
            },
        )
        .await;
        put(&db, code("bo_old", "bo@o2.ai", NOW - 2 * DAY)).await;

        create_capped_in(&db, &code("new", "ana@o2.ai", NOW), NOW)
            .await
            .unwrap();

        assert_eq!(ids(&db).await, vec!["bo_old", "expired_recent", "new"]);
    }

    /// A2a-R3: only the creator finds a code by id.
    #[tokio::test]
    async fn test_get_for_owner_finds_only_the_creators_code() {
        let db = db().await;
        put(&db, code("c_1", "ana@o2.ai", NOW)).await;
        assert!(
            get_for_owner_in(&db, "c_1", "ANA@o2.ai")
                .await
                .unwrap()
                .is_some()
        );
        assert!(
            get_for_owner_in(&db, "c_1", "bo@o2.ai")
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            get_for_owner_in(&db, "c_9", "ana@o2.ai")
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(
            get_by_hash_in(&db, "h_c_1").await.unwrap().unwrap().id,
            "c_1"
        );
    }

    /// A2a-R4: two claims racing on one code leave exactly one stored.
    #[tokio::test]
    async fn test_racing_claims_store_exactly_one() {
        let db = db().await;
        put(&db, code("c_1", "ana@o2.ai", NOW)).await;
        let (one, two) = (claim_of("i_1", "k1"), claim_of("i_2", "k2"));
        let (a, b) = tokio::join!(
            claim_in(&db, "c_1", &one, 11, NOW),
            claim_in(&db, "c_1", &two, 22, NOW),
        );
        assert!(a.unwrap() ^ b.unwrap(), "exactly one claim wins");
        let row = read(&db, "c_1").await;
        let pair = (row.claim.unwrap().device_public_key, row.match_number);
        assert!(
            pair == ("k1".to_string(), Some(11)) || pair == ("k2".to_string(), Some(22)),
            "{pair:?}"
        );
    }

    /// A2a-R4, A2a-R5: each step happens once, and never on an expired or burned code.
    #[tokio::test]
    async fn test_claim_approve_and_burn_are_conditional() {
        let db = db().await;
        put(&db, code("c_1", "ana@o2.ai", NOW)).await;
        assert!(!approve_in(&db, "c_1", NOW).await.unwrap(), "not claimed");
        assert!(!burn_in(&db, "c_1", NOW).await.unwrap(), "not claimed");
        assert!(
            !claim_in(
                &db,
                "c_1",
                &claim_of("i_1", "k1"),
                42,
                NOW + CODE_TTL_MICROS
            )
            .await
            .unwrap(),
            "expired"
        );
        assert!(
            claim_in(&db, "c_1", &claim_of("i_1", "k1"), 42, NOW)
                .await
                .unwrap()
        );
        assert!(approve_in(&db, "c_1", NOW).await.unwrap());
        assert!(
            !approve_in(&db, "c_1", NOW).await.unwrap(),
            "already approved"
        );
        assert!(
            !burn_in(&db, "c_1", NOW).await.unwrap(),
            "approved codes do not burn"
        );

        put(&db, code("c_2", "ana@o2.ai", NOW)).await;
        assert!(
            claim_in(&db, "c_2", &claim_of("i_1", "k1"), 42, NOW)
                .await
                .unwrap()
        );
        assert!(burn_in(&db, "c_2", NOW).await.unwrap());
        assert!(!approve_in(&db, "c_2", NOW).await.unwrap(), "burned");
        assert!(
            !claim_in(&db, "c_2", &claim_of("i_1", "k1"), 42, NOW)
                .await
                .unwrap()
        );
    }

    /// A2a-R6: an approved code spends into a session in one go; tokens' hashes land on the row.
    #[tokio::test]
    async fn test_spend_writes_the_session_and_marks_the_code() {
        let db = db().await;
        put(&db, code("c_1", "ana@o2.ai", NOW)).await;
        claim_in(&db, "c_1", &claim_of("i_1", "k1"), 42, NOW)
            .await
            .unwrap();
        let session = MobileSession::issue(
            "s_1",
            "ana@o2.ai",
            &SessionDevice::from(&claim_of("i_1", "k1")),
            "o2m.a",
            "o2mr.r",
            NOW,
        );
        assert_eq!(
            spend_into_session_in(&db, "c_1", &session, NOW)
                .await
                .unwrap(),
            None,
            "not approved yet"
        );
        assert!(
            get_by_access_hash_in(&db, &hash_secret("o2m.a"))
                .await
                .unwrap()
                .is_none(),
            "a refused spend writes no session"
        );

        approve_in(&db, "c_1", NOW).await.unwrap();
        let sid = spend_into_session_in(&db, "c_1", &session, NOW)
            .await
            .unwrap();

        assert_eq!(sid.as_deref(), Some("s_1"));
        let row = read(&db, "c_1").await;
        assert_eq!(
            (row.spent_at, row.spent_by_session.as_deref()),
            (Some(NOW), Some("s_1"))
        );
        let stored = get_by_access_hash_in(&db, &hash_secret("o2m.a"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.refresh_hash, hash_secret("o2mr.r"));
        assert_eq!(stored.device_public_key, "k1");
    }

    /// A failed session write leaves the code unspent and rolls the purge back.
    #[tokio::test]
    async fn test_a_failed_spend_changes_nothing() {
        let db = db().await;
        let ended = MobileSession {
            revoked_at: Some(NOW - ENDED_SESSION_KEPT_MICROS - DAY),
            ..MobileSession::issue(
                "s_old",
                "ana@o2.ai",
                &SessionDevice::from(&claim_of("i_9", "k9")),
                "o2m.old",
                "o2mr.old",
                NOW,
            )
        };
        upsert_in(&db, &ended).await.unwrap();
        put(
            &db,
            PairingRow {
                claim: Some(claim_of("i_1", "k1")),
                match_number: Some(42),
                approved_at: Some(NOW),
                ..code("c_1", "ana@o2.ai", NOW)
            },
        )
        .await;
        db.execute(sea_orm::Statement::from_string(
            db.get_database_backend(),
            "CREATE TRIGGER fail_spend BEFORE UPDATE ON mobile_pairing_codes \
             BEGIN SELECT RAISE(ABORT, 'forced'); END",
        ))
        .await
        .unwrap();
        let session = MobileSession::issue(
            "s_1",
            "ana@o2.ai",
            &SessionDevice::from(&claim_of("i_1", "k1")),
            "o2m.a",
            "o2mr.r",
            NOW,
        );

        assert!(
            spend_into_session_in(&db, "c_1", &session, NOW)
                .await
                .is_err()
        );

        assert_eq!(read(&db, "c_1").await.spent_at, None);
        assert!(
            get_by_access_hash_in(&db, &hash_secret("o2m.a"))
                .await
                .unwrap()
                .is_none()
        );
        let kept = get_by_access_hash_in(&db, &hash_secret("o2m.old")).await;
        assert!(kept.unwrap().is_some(), "the purge rolled back");
    }

    /// A2a-R9: a repeat pick-up re-issues only while the code's session is live, not once revoked.
    #[tokio::test]
    async fn test_a_repeat_pickup_does_not_revive_a_revoked_session() {
        let db = db().await;
        put(&db, code("c_1", "ana@o2.ai", NOW)).await;
        claim_in(&db, "c_1", &claim_of("i_1", "k1"), 42, NOW)
            .await
            .unwrap();
        approve_in(&db, "c_1", NOW).await.unwrap();
        let issue = |id: &str, access: &str| {
            MobileSession::issue(
                id,
                "ana@o2.ai",
                &SessionDevice::from(&claim_of("i_1", "k1")),
                access,
                &format!("{access}.r"),
                NOW,
            )
        };
        let first = spend_into_session_in(&db, "c_1", &issue("s_1", "o2m.a"), NOW).await;
        assert_eq!(first.unwrap().as_deref(), Some("s_1"));
        let retry = spend_into_session_in(&db, "c_1", &issue("s_2", "o2m.b"), NOW + 1).await;
        assert_eq!(
            retry.unwrap().as_deref(),
            Some("s_1"),
            "a lost answer is picked up again"
        );

        crate::table::mobile_sessions::revoke_install_in(&db, "ana@o2.ai", "i_1", NOW + 2)
            .await
            .unwrap();
        let revived = spend_into_session_in(&db, "c_1", &issue("s_3", "o2m.c"), NOW + 3).await;
        assert_eq!(
            revived.unwrap(),
            None,
            "a signed-out session stays signed out"
        );
        let stored = get_by_access_hash_in(&db, &hash_secret("o2m.b"))
            .await
            .unwrap()
            .expect("the session row");
        assert_eq!(stored.revoked_at, Some(NOW + 2));
    }

    /// A2a-R1: an org delete removes that org's codes only.
    #[tokio::test]
    async fn test_delete_by_org_removes_only_that_orgs_codes() {
        let db = db().await;
        put(&db, code("c_1", "ana@o2.ai", NOW)).await;
        put(
            &db,
            PairingRow {
                org_id: "beta".into(),
                ..code("c_2", "ana@o2.ai", NOW)
            },
        )
        .await;
        assert_eq!(delete_by_org(&db, "acme").await.unwrap(), 1);
        assert_eq!(ids(&db).await, vec!["c_2"]);
    }
}

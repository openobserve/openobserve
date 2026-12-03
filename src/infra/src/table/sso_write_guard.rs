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

//! SSO provisioning writes for one email, held to that email's users row staying external.

use std::{
    future::Future,
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

use config::meta::user::UserRole;
use futures::future::BoxFuture;
use sea_orm::{
    ColumnTrait, ConnectionTrait, DbErr, EntityTrait, QueryFilter, QuerySelect, SqlErr,
    StatementBuilder, TransactionTrait,
    sea_query::{Expr, Func, LockType},
};

use super::{
    entity::users::{Column, Entity, Model},
    users::UserRecord,
};
use crate::{
    db::get_orm_client_rw,
    errors::{DbError, Error},
};

tokio::task_local! {
    static GUARD: Guard;
}

/// OpenFGA deletions of a guarded removal, run inside its transaction before the commit.
pub type Revocation = Box<dyn FnOnce() -> BoxFuture<'static, anyhow::Result<()>> + Send>;

/// Why an SSO sign-in's guarded writes cannot stand.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GuardBroken {
    /// The users row the sign-in checked became native or disappeared while it was provisioning.
    AccountChanged,
    /// A guarded write failed in the meta DB, so not every change the sign-in made committed.
    WriteFailed,
}

/// The users rows whose email equals a sign-in's email ignoring case, read once per sign-in.
#[derive(Clone, Debug, Default)]
pub struct CaseVariants {
    rows: Vec<UserRecord>,
    ids: Vec<String>,
}

impl CaseVariants {
    /// The sign-in's one case-insensitive read, on the writer so a lagging replica cannot omit a
    /// row; a scan, since no index covers lower(email).
    pub async fn read(email: &str) -> Result<Self, Error> {
        let rows = Entity::find()
            .filter(Expr::expr(Func::lower(Expr::col(Column::Email))).eq(email.to_lowercase()))
            .all(get_orm_client_rw().await)
            .await
            .map_err(db_error)?;
        Ok(Self::of(rows))
    }

    /// These rows, `held` and its lowercase spelling, read by exact email on the writer (index).
    pub async fn reread(&self, held: &str) -> Result<Self, Error> {
        rows_spelled(get_orm_client_rw().await, &self.spellings(held), false)
            .await
            .map_err(db_error)
    }

    /// The row a lookup of `email` names: its exact spelling, then lowercase, then any variant.
    pub fn row_for(&self, email: &str) -> Option<&UserRecord> {
        self.index_for(email).map(|index| &self.rows[index])
    }

    /// The id of the row [`Self::row_for`] names: the account, which a replacement does not keep.
    pub fn id_for(&self, email: &str) -> Option<&str> {
        self.index_for(email).map(|index| self.ids[index].as_str())
    }

    /// `Some(is_root)` when a row other than `stored` is native or root.
    pub fn native_besides(&self, stored: &str) -> Option<bool> {
        self.rows
            .iter()
            .filter(|row| row.email != stored && (!row.user_type.is_external() || row.is_root))
            .map(|row| row.is_root)
            .reduce(|a, b| a || b)
    }

    /// Whether `row` is here and external, and no row is native or root.
    pub fn holds(&self, row: &str) -> bool {
        self.rows
            .iter()
            .any(|variant| variant.email == row && variant.user_type.is_external())
            && self
                .rows
                .iter()
                .all(|variant| variant.user_type.is_external() && !variant.is_root)
    }

    fn index_for(&self, email: &str) -> Option<usize> {
        let lowered = email.to_lowercase();
        let position = |spelling: &str| self.rows.iter().position(|row| row.email == spelling);
        position(email)
            .or_else(|| position(&lowered))
            .or_else(|| (!self.rows.is_empty()).then_some(0))
    }

    fn of(rows: Vec<Model>) -> Self {
        Self {
            ids: rows.iter().map(|row| row.id.clone()).collect(),
            rows: rows.into_iter().map(UserRecord::from).collect(),
        }
    }

    /// The read's rows, `held`, and its lowercase spelling: every native-creating path but root
    /// stores emails lowercase, so a native variant created after the read has that spelling.
    fn spellings(&self, held: &str) -> Vec<String> {
        let mut spellings: Vec<String> = self.rows.iter().map(|row| row.email.clone()).collect();
        for spelling in [held.to_string(), held.to_lowercase()] {
            if !spellings.contains(&spelling) {
                spellings.push(spelling);
            }
        }
        spellings
    }
}

struct Guard {
    email: String,
    spellings: Vec<String>,
    id: Mutex<Option<String>>,
    lost: AtomicBool,
    failed: AtomicBool,
    revocation: Mutex<Option<Revocation>>,
}

/// Runs `fut` so each users/org_users write it makes for `email` locks and touches only the row
/// spelled `email`, and only while it is external. [weak: writes made before it changed stay]
pub async fn while_external<F: std::future::Future>(
    email: &str,
    variants: &CaseVariants,
    fut: F,
) -> Result<F::Output, GuardBroken> {
    while_external_as(email, variants, fut)
        .await
        .map(|(out, _)| out)
}

/// As [`while_external`], also returning the id of the account it held: the row read at the start,
/// or the one `fut` created; its later writes refuse any other.
pub async fn while_external_as<F: std::future::Future>(
    email: &str,
    variants: &CaseVariants,
    fut: F,
) -> Result<(F::Output, Option<String>), GuardBroken> {
    let guard = Guard {
        email: email.to_string(),
        spellings: variants.spellings(email),
        id: Mutex::new(variants.id_for(email).map(str::to_string)),
        lost: AtomicBool::new(false),
        failed: AtomicBool::new(false),
        revocation: Mutex::new(None),
    };
    GUARD
        .scope(guard, async {
            let out = fut.await;
            GUARD.with(|guard| {
                if guard.lost.load(Ordering::SeqCst) {
                    Err(GuardBroken::AccountChanged)
                } else if guard.failed.load(Ordering::SeqCst) {
                    Err(GuardBroken::WriteFailed)
                } else {
                    Ok((out, lock(&guard.id).clone()))
                }
            })
        })
        .await
}

/// Runs `removal`, a guarded write, so `revoke` runs in its transaction after the delete and before
/// the commit, while the lock still shows the account; dropped when the write never gets there.
pub async fn revoke_before_commit<F: Future>(revoke: Revocation, removal: F) -> F::Output {
    let _ = GUARD.try_with(|guard| *lock(&guard.revocation) = Some(revoke));
    let out = removal.await;
    let _ = GUARD.try_with(|guard| lock(&guard.revocation).take());
    out
}

/// Runs `f` with the memberships of the users row `email`, in a transaction holding its lock, only
/// while that row is still the account `id`, external, with no native or root variant.
pub async fn while_account_locked<T, F, Fut>(
    email: &str,
    variants: &CaseVariants,
    id: &str,
    f: F,
) -> Result<Option<T>, Error>
where
    F: FnOnce(Vec<(String, UserRole)>) -> Fut,
    Fut: Future<Output = T>,
{
    let txn = get_orm_client_rw().await.begin().await.map_err(db_error)?;
    let locked = rows_spelled(&txn, &variants.spellings(email), true)
        .await
        .map_err(db_error)?;
    if !locked.holds(email) || locked.id_for(email) != Some(id) {
        txn.rollback().await.map_err(db_error)?;
        return Ok(None);
    }
    let memberships = super::org_users::list_roles_of_row_on(&txn, email)
        .await
        .map_err(db_error)?;
    let out = f(memberships).await;
    txn.commit().await.map_err(db_error)?;
    Ok(Some(out))
}

/// Whether this task runs inside [`while_external`] for `email`, so its writes for it are guarded.
pub fn is_held(email: &str) -> bool {
    held_row(email).is_some()
}

/// The email of the users row this task holds writes for `email` to, if any.
pub(crate) fn held_row(email: &str) -> Option<String> {
    GUARD
        .try_with(|guard| {
            // The same comparison as `CaseVariants::read`, so a non-ASCII spelling is held too.
            (guard.email.to_lowercase() == email.to_lowercase()).then(|| guard.email.clone())
        })
        .ok()
        .flatten()
}

/// Runs `stmt`, a write to the held users row `row` only, in one transaction after
/// [`lock_external`]; a failure before the write marks the scope lost.
pub(crate) async fn exec_locked<S: StatementBuilder>(row: &str, stmt: &S) -> Result<u64, DbErr> {
    let txn = get_orm_client_rw()
        .await
        .begin()
        .await
        .inspect_err(|_| mark_lost())?;
    if !lock_external(&txn, row).await? {
        txn.rollback().await?;
        return Err(lost(row));
    }
    let backend = txn.get_database_backend();
    match txn.execute(backend.build(stmt)).await {
        Ok(result) => {
            if let Err(e) = run_revocation().await {
                let _ = txn.rollback().await;
                note_failure(&e);
                return Err(e);
            }
            // A failed commit may or may not have landed, so the scope cannot stand.
            txn.commit().await.inspect_err(note_failure)?;
            Ok(result.rows_affected())
        }
        Err(e) => {
            // A Postgres statement error aborts the transaction; the caller sees that error.
            let _ = txn.rollback().await;
            note_failure(&e);
            Err(e)
        }
    }
}

/// Locks the sign-in's case variants of `row` by exact spelling, in `txn`, and says whether `row`
/// is still the checked account, external, with none native or root. SQLite has one writer.
pub(crate) async fn lock_external<C: ConnectionTrait>(txn: &C, row: &str) -> Result<bool, DbErr> {
    let (spellings, id) = GUARD
        .try_with(|guard| (guard.spellings.clone(), lock(&guard.id).clone()))
        .unwrap_or_else(|_| (vec![row.to_string()], None));
    let locked = rows_spelled(txn, &spellings, true)
        .await
        .inspect_err(|_| mark_lost())?;
    let held = locked.holds(row) && id.is_none_or(|id| locked.id_for(row) == Some(id.as_str()));
    if !held {
        mark_lost();
    }
    Ok(held)
}

/// Records `id` as the account a sign-in holds `email` to, when it created that row itself.
pub(crate) fn note_created(email: &str, id: &str) {
    let _ = GUARD.try_with(|guard| {
        let mut held = lock(&guard.id);
        if guard.email == email && held.is_none() {
            *held = Some(id.to_string());
        }
    });
}

/// Runs `stmt`, a write outside any sign-in to the memberships of `email`, under the users row lock
/// a sign-in's OpenFGA sync holds, so it never commits between that sync's read and its writes.
pub(crate) async fn exec_any_spelling_locked<S: StatementBuilder>(
    email: &str,
    stmt: &S,
) -> Result<u64, DbErr> {
    let txn = get_orm_client_rw().await.begin().await?;
    lock_any_spelling(&txn, &[email.to_string()]).await?;
    let backend = txn.get_database_backend();
    let result = txn.execute(backend.build(stmt)).await?;
    txn.commit().await?;
    Ok(result.rows_affected())
}

/// Locks, in `txn`, the users row of each of `emails`: its exact or lowercase spelling, else any
/// row equal to it ignoring case.
pub(crate) async fn lock_any_spelling<C: ConnectionTrait>(
    txn: &C,
    emails: &[String],
) -> Result<(), DbErr> {
    let lowered: Vec<String> = emails.iter().map(|email| email.to_lowercase()).collect();
    // Through the unique email index: a lower() scan of the whole table costs ~210 ms at 1M rows.
    let spellings = emails.iter().cloned().chain(lowered.iter().cloned());
    let exact = Entity::find()
        .filter(Column::Email.is_in(spellings))
        .lock(LockType::Update)
        .all(txn)
        .await?;
    let unmatched: Vec<String> = lowered
        .into_iter()
        .filter(|email| {
            !exact
                .iter()
                .any(|row| row.email.eq_ignore_ascii_case(email))
        })
        .collect();
    if unmatched.is_empty() {
        return Ok(());
    }
    Entity::find()
        .filter(Expr::expr(Func::lower(Expr::col(Column::Email))).is_in(unmatched))
        .lock(LockType::Update)
        .all(txn)
        .await
        .map(|_| ())
}

/// Runs the revocation [`revoke_before_commit`] set for this guarded removal, if any.
pub(crate) async fn run_revocation() -> Result<(), DbErr> {
    let Some(revoke) = GUARD
        .try_with(|guard| lock(&guard.revocation).take())
        .ok()
        .flatten()
    else {
        return Ok(());
    };
    revoke()
        .await
        .map_err(|e| DbErr::Custom(format!("revoking the removed membership's tuples: {e}")))
}

/// The error a write returns when its users row is no longer external.
pub(crate) fn lost(email: &str) -> DbErr {
    DbErr::Custom(format!("{email} is no longer an external user"))
}

/// Marks the scope failed for a write error other than a duplicate row, which callers treat as
/// already applied.
pub(crate) fn note_failure(e: &DbErr) {
    if !matches!(e.sql_err(), Some(SqlErr::UniqueConstraintViolation(_))) {
        let _ = GUARD.try_with(|guard| guard.failed.store(true, Ordering::SeqCst));
    }
}

fn mark_lost() {
    let _ = GUARD.try_with(|guard| guard.lost.store(true, Ordering::SeqCst));
}

fn lock<T>(slot: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    slot.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn db_error(e: DbErr) -> Error {
    Error::DbError(DbError::SeaORMError(e.to_string()))
}

async fn rows_spelled<C: ConnectionTrait>(
    conn: &C,
    spellings: &[String],
    lock: bool,
) -> Result<CaseVariants, DbErr> {
    let mut query = Entity::find().filter(Column::Email.is_in(spellings.iter().cloned()));
    if lock {
        query = query.lock(LockType::Update);
    }
    Ok(CaseVariants::of(query.all(conn).await?))
}

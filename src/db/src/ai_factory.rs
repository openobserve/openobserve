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

//! AI Factory rollup offsets: one named microsecond offset per org, kept in the meta store.

use infra::{
    dist_lock,
    errors::{DbError, Error},
};

use crate as db;

fn mk_key(org_id: &str, name: &str) -> String {
    format!("/ai_factory/offsets/{org_id}/{name}")
}

/// The stored offset; a missing key is a fresh rollup and reads as 0, any other error propagates
/// so a read failure never looks like a fresh start.
pub async fn get_offset(org_id: &str, name: &str) -> Result<i64, anyhow::Error> {
    match db::get(&mk_key(org_id, name)).await {
        Ok(ret) => Ok(String::from_utf8_lossy(&ret).trim().parse().unwrap_or(0)),
        Err(Error::DbError(DbError::KeyNotExists(_))) => Ok(0),
        Err(e) => Err(e.into()),
    }
}

/// Moves the offset only if it still holds `expected`; false when another node moved it first.
/// There is no compare-and-set underneath, so the re-read and the write share one lock.
pub async fn compare_and_set_offset(
    org_id: &str,
    name: &str,
    expected: i64,
    next: i64,
) -> Result<bool, anyhow::Error> {
    let key = mk_key(org_id, name);
    let locker = dist_lock::lock(&key, 0).await?;
    let result = match get_offset(org_id, name).await {
        Ok(current) if current != expected => Ok(false),
        Ok(_) => db::put(&key, next.to_string().into(), db::NO_NEED_WATCH, None)
            .await
            .map(|_| true)
            .map_err(anyhow::Error::from),
        Err(e) => Err(e),
    };
    dist_lock::unlock(&locker).await?;
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_are_per_org_and_name_under_the_cleanup_prefix() {
        assert_eq!(
            mk_key("default", "minute"),
            "/ai_factory/offsets/default/minute"
        );
        assert!(mk_key("t1", "jobs").starts_with("/ai_factory/offsets/t1/"));
        assert!(!mk_key("t10", "jobs").starts_with("/ai_factory/offsets/t1/"));
    }
}

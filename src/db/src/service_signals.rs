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

use bytes::Bytes;

use crate::service_graph::{missing_as_none, parse_v4_offset};

/// How far the processor reached. This key and the next one are also the claim lock keys.
pub const OFFSET_KEY: &str = "/service_signals/offset";
/// When the resync of the identity tables last ran.
pub const RESYNC_KEY: &str = "/service_signals/resync_offset";

/// Value is `<micros>;<node_uuid>`; a missing key is unset, any other read error propagates.
pub async fn get_offset(key: &str) -> Result<(i64, String), anyhow::Error> {
    offset_from_read(infra::db::get_db().await.get(key).await)
}

/// For the claim, as a replica can miss the claim another node has just written.
pub async fn get_offset_primary(key: &str) -> Result<(i64, String), anyhow::Error> {
    offset_from_read(infra::db::get_db().await.get_primary(key).await)
}

pub async fn set_offset(key: &str, offset: i64, node: &str) -> Result<(), anyhow::Error> {
    let val = format!("{offset};{node}");
    Ok(infra::db::get_db()
        .await
        .put(key, val.into(), infra::db::NO_NEED_WATCH, None)
        .await?)
}

/// One cursor per org, so a light org never waits behind a heavy org's backlog.
pub async fn get_org_offset(org: &str) -> Result<Option<i64>, anyhow::Error> {
    let stored = infra::db::get_db()
        .await
        .get_if_exists(&org_offset_key(org))
        .await?;
    stored
        .map(|value| Ok(String::from_utf8_lossy(&value).parse::<i64>()?))
        .transpose()
}

pub async fn set_org_offset(org: &str, offset: i64) -> Result<(), anyhow::Error> {
    Ok(infra::db::get_db()
        .await
        .put(
            &org_offset_key(org),
            offset.to_string().into(),
            infra::db::NO_NEED_WATCH,
            None,
        )
        .await?)
}

/// How far the org's rollup reached; an org without its own cursor still follows the shared one.
pub async fn rolled_offset(org: &str) -> Result<i64, anyhow::Error> {
    match get_org_offset(org).await? {
        Some(offset) => Ok(offset),
        None => Ok(get_offset(OFFSET_KEY).await?.0),
    }
}

fn org_offset_key(org: &str) -> String {
    format!("/service_signals/org_offset/{org}")
}

/// A failed read must not look like a fresh install, which would jump the cursor to the present.
fn offset_from_read(ret: infra::errors::Result<Bytes>) -> Result<(i64, String), anyhow::Error> {
    Ok(match missing_as_none(ret)? {
        Some(value) => parse_v4_offset(&String::from_utf8_lossy(&value)),
        None => (0, String::new()),
    })
}

#[cfg(test)]
mod tests {
    use infra::errors::{DbError, Error};

    use super::*;

    #[test]
    fn test_offset_from_read_missing_key_is_unset() {
        let missing = Err(Error::DbError(DbError::KeyNotExists(
            OFFSET_KEY.to_string(),
        )));
        assert_eq!(offset_from_read(missing).unwrap(), (0, String::new()));
    }

    #[test]
    fn test_offset_from_read_existing_cursor() {
        let stored = Ok(Bytes::from("1700000000000000;node-a"));
        assert_eq!(
            offset_from_read(stored).unwrap(),
            (1_700_000_000_000_000, "node-a".to_string())
        );
        let no_node = Ok(Bytes::from("1700000000000000;"));
        assert_eq!(
            offset_from_read(no_node).unwrap(),
            (1_700_000_000_000_000, String::new())
        );
    }

    #[test]
    fn test_offset_from_read_db_error_is_not_a_fresh_install() {
        let failed = Err(Error::DbError(DbError::DBOperError(
            "pool timed out".to_string(),
            OFFSET_KEY.to_string(),
        )));
        assert!(offset_from_read(failed).is_err());
    }
}

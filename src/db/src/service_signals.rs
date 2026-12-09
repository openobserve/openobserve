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

use std::collections::HashMap;

use bytes::Bytes;

use crate::service_graph::{missing_as_none, parse_v4_offset};

/// Also the claim lock key.
pub const OFFSET_KEY: &str = "/service_signals/offset";
/// The first window start rolled up from pushed ingest counts; set once, never moved.
pub const CUTOVER_KEY: &str = "/service_signals/cutover";
/// Per ingester uuid: when it started counting at ingest.
pub const STAGE_SINCE_PREFIX: &str = "/service_signals/stage_since/";
/// One record per owner commit and region: the batch ids written windows took, by window end.
pub const TAKEN_PREFIX: &str = "/service_signals/taken/";

/// Value is `<micros>;<node_uuid>`; a missing key is unset, any other read error propagates.
pub async fn get_offset() -> Result<(i64, String), anyhow::Error> {
    offset_from_read(infra::db::get_db().await.get(OFFSET_KEY).await)
}

pub async fn set_offset(offset: i64, node: &str) -> Result<(), anyhow::Error> {
    let val = format!("{offset};{node}");
    Ok(infra::db::get_db()
        .await
        .put(OFFSET_KEY, val.into(), infra::db::NO_NEED_WATCH, None)
        .await?)
}

pub async fn compare_set_offset(
    expected: (i64, String),
    offset: i64,
    node: &str,
) -> Result<(), anyhow::Error> {
    compare_set_offset_with(infra::db::get_db().await.as_ref(), expected, offset, node).await
}

/// One cursor per org, so a light org never waits behind a heavy org's backlog.
pub async fn get_org_offset(org: &str) -> Result<Option<i64>, anyhow::Error> {
    Ok(get_org_cursor(org).await?.map(|(offset, _)| offset))
}

/// The org's cursor and the takes record attempt it names; an SQL window's names none.
pub async fn get_org_cursor(org: &str) -> Result<Option<(i64, String)>, anyhow::Error> {
    cursor_from(
        infra::db::get_db()
            .await
            .get_with_revision(&org_offset_key(org))
            .await?,
    )
}

/// How far the org's rollup reached; an org without its own cursor still follows the shared one.
pub async fn rolled_offset(org: &str) -> Result<i64, anyhow::Error> {
    match get_org_offset(org).await? {
        Some(offset) => Ok(offset),
        None => Ok(get_offset().await?.0),
    }
}

/// Moves the org's cursor only while it still holds `from`, so one attempt per window counts.
pub async fn advance_org_offset(
    org: &str,
    from: Option<&(i64, String)>,
    to: &(i64, String),
) -> Result<(), anyhow::Error> {
    advance_org_offset_with(infra::db::get_db().await.as_ref(), org, from, to).await
}

pub async fn put_stage_since(node: &str, at: i64) -> Result<(), anyhow::Error> {
    Ok(infra::db::get_db()
        .await
        .put(
            &format!("{STAGE_SINCE_PREFIX}{node}"),
            Bytes::from(at.to_string()),
            infra::db::NO_NEED_WATCH,
            None,
        )
        .await?)
}

/// Every recorded ingester start by node uuid; an unparsable value is skipped.
pub async fn list_stage_since() -> Result<HashMap<String, i64>, anyhow::Error> {
    let rows = infra::db::get_db().await.list(STAGE_SINCE_PREFIX).await?;
    Ok(rows
        .into_iter()
        .filter_map(|(key, value)| {
            let node = key.rsplit('/').next()?.to_string();
            let at = String::from_utf8_lossy(&value).parse().ok()?;
            Some((node, at))
        })
        .collect())
}

pub async fn get_cutover() -> Result<Option<i64>, anyhow::Error> {
    let value = infra::db::get_db()
        .await
        .get_with_revision(CUTOVER_KEY)
        .await?;
    Ok(cursor_from(value)?.map(|(at, _)| at))
}

/// Writes C only while unset and returns the C that stands, so it never moves.
pub async fn put_cutover_once(at: i64) -> Result<i64, anyhow::Error> {
    let store = infra::db::get_db().await;
    if store
        .put_if_revision(CUTOVER_KEY, Bytes::from(at.to_string()), None)
        .await?
    {
        return Ok(at);
    }
    get_cutover()
        .await?
        .ok_or_else(|| anyhow::anyhow!("service signals cutover vanished"))
}

/// Writes one commit of taken batch ids, dated `at` so ingesters list only the newer ones.
pub async fn put_taken(at: i64, owner: &str, record: Bytes) -> Result<(), anyhow::Error> {
    Ok(infra::db::get_db()
        .await
        .put(
            &format!("{TAKEN_PREFIX}{at}/{owner}"),
            record,
            infra::db::NO_NEED_WATCH,
            Some(at),
        )
        .await?)
}

/// The taken records committed at or after `from`; `None` lists every record kept.
pub async fn list_taken(from: Option<i64>) -> Result<Vec<Bytes>, anyhow::Error> {
    let store = infra::db::get_db().await;
    Ok(match from {
        Some(from) => store
            .list_values_by_start_dt(TAKEN_PREFIX, Some((from.max(1), i64::MAX)))
            .await?
            .into_iter()
            .map(|(_, value)| value)
            .collect(),
        None => store.list_values(TAKEN_PREFIX).await?,
    })
}

/// Deletes the taken records committed before `cutoff`.
pub async fn delete_taken_before(cutoff: i64) -> Result<(), anyhow::Error> {
    let store = infra::db::get_db().await;
    for key in store.list_keys(TAKEN_PREFIX).await? {
        let at = key
            .strip_prefix(TAKEN_PREFIX)
            .and_then(|rest| rest.split('/').next())
            .and_then(|at| at.parse::<i64>().ok());
        if at.is_some_and(|at| at < cutoff) {
            store
                .delete_if_exists(&key, false, infra::db::NO_NEED_WATCH)
                .await?;
        }
    }
    Ok(())
}

async fn compare_set_offset_with(
    store: &dyn infra::db::Db,
    expected: (i64, String),
    offset: i64,
    node: &str,
) -> Result<(), anyhow::Error> {
    let current = store.get_with_revision(OFFSET_KEY).await?;
    let actual = current
        .as_ref()
        .map(|(value, _)| parse_v4_offset(&String::from_utf8_lossy(value)))
        .unwrap_or_default();
    anyhow::ensure!(
        actual == expected && offset >= actual.0,
        "service signals offset ownership changed"
    );
    let revision = current.map(|(_, revision)| revision);
    let value = Bytes::from(format!("{offset};{node}"));
    anyhow::ensure!(
        store.put_if_revision(OFFSET_KEY, value, revision).await?,
        "service signals offset ownership changed"
    );
    Ok(())
}

fn org_offset_key(org: &str) -> String {
    format!("/service_signals/org_offset/{org}")
}

async fn advance_org_offset_with(
    store: &dyn infra::db::Db,
    org: &str,
    from: Option<&(i64, String)>,
    to: &(i64, String),
) -> Result<(), anyhow::Error> {
    let key = org_offset_key(org);
    let current = store.get_with_revision(&key).await?;
    anyhow::ensure!(
        cursor_from(current.clone())?.as_ref() == from
            && from.is_none_or(|(offset, _)| to.0 >= *offset),
        "service signals org offset changed"
    );
    let value = match to {
        (offset, attempt) if attempt.is_empty() => offset.to_string(),
        (offset, attempt) => format!("{offset};{attempt}"),
    };
    anyhow::ensure!(
        store
            .put_if_revision(
                &key,
                Bytes::from(value),
                current.map(|(_, revision)| revision)
            )
            .await?,
        "service signals org offset changed"
    );
    Ok(())
}

/// `<micros>` or `<micros>;<attempt>`.
fn cursor_from(value: Option<(Bytes, u64)>) -> Result<Option<(i64, String)>, anyhow::Error> {
    value
        .map(|(value, _)| {
            let value = String::from_utf8_lossy(&value);
            let (offset, attempt) = value.split_once(';').unwrap_or((&value, ""));
            Ok((offset.parse::<i64>()?, attempt.to_string()))
        })
        .transpose()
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

    #[tokio::test]
    async fn stale_owner_cannot_claim_or_regress_offset_after_takeover() {
        use infra::db::{Db, sqlite::SqliteDb};
        infra::db::create_table().await.unwrap();
        let store = SqliteDb::default();
        store
            .put(OFFSET_KEY, Bytes::from("100;old"), false, None)
            .await
            .unwrap();
        compare_set_offset_with(&store, (100, "old".into()), 200, "new")
            .await
            .unwrap();
        for (expected, target) in [
            ((100, "old".into()), 100),
            ((100, "old".into()), 150),
            ((200, "new".into()), 150),
        ] {
            assert!(
                compare_set_offset_with(&store, expected, target, "old")
                    .await
                    .is_err()
            );
            assert_eq!(store.get(OFFSET_KEY).await.unwrap(), Bytes::from("200;new"));
        }
    }

    #[tokio::test]
    async fn org_cursors_advance_independently_by_compare_and_set() {
        use infra::db::{Db, sqlite::SqliteDb};
        infra::db::create_table().await.unwrap();
        let store = SqliteDb::default();
        let (heavy, light) = (
            format!("heavy_{}", config::utils::time::now_micros()),
            format!("light_{}", config::utils::time::now_micros()),
        );
        let cursor = |org: &String| {
            let org = org.clone();
            let store = &store;
            async move {
                cursor_from(
                    store
                        .get_with_revision(&org_offset_key(&org))
                        .await
                        .unwrap(),
                )
                .unwrap()
            }
        };
        assert_eq!(cursor(&heavy).await, None);
        store
            .put(&org_offset_key(&heavy), Bytes::from("100"), false, None)
            .await
            .unwrap();
        let legacy = (100, String::new());
        let (old, new) = ((200, "old-7".to_string()), (200, "new-1".to_string()));
        // The old owner's write failed, so the new owner retakes the window from the same cursor.
        advance_org_offset_with(&store, &heavy, Some(&legacy), &new)
            .await
            .unwrap();
        advance_org_offset_with(&store, &light, None, &(900, String::new()))
            .await
            .unwrap();
        let regress = (50, "new-2".to_string());
        for (from, to) in [(Some(&legacy), &old), (None, &old), (Some(&new), &regress)] {
            assert!(
                advance_org_offset_with(&store, &heavy, from, to)
                    .await
                    .is_err()
            );
        }
        assert_eq!(cursor(&heavy).await, Some(new));
        assert_eq!(cursor(&light).await, Some((900, String::new())));
    }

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

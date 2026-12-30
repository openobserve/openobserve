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

/// Moves the cursor only while it holds `expected`, so a node that lost it cannot write it back.
pub async fn compare_set_offset(
    key: &str,
    expected: (i64, String),
    offset: i64,
    node: &str,
) -> Result<(), anyhow::Error> {
    let store = infra::db::get_db().await;
    let stored = store.get_with_revision_primary(key).await?;
    let actual = stored
        .as_ref()
        .map(|(value, _)| parse_v4_offset(&String::from_utf8_lossy(value)))
        .unwrap_or_default();
    let revision = stored.map(|(_, revision)| revision);
    let value = Bytes::from(format!("{offset};{node}"));
    anyhow::ensure!(
        actual == expected
            && offset >= actual.0
            && store.put_if_revision(key, value, revision).await?,
        "the owner or the offset of {key} changed"
    );
    Ok(())
}

/// One cursor per org, so a light org never waits behind a heavy org's backlog.
pub async fn get_org_offset(org: &str) -> Result<Option<i64>, anyhow::Error> {
    let stored = infra::db::get_db()
        .await
        .get_if_exists(&org_offset_key(org))
        .await?;
    stored.as_ref().map(parse_org_offset).transpose()
}

/// Not `put`, which commits an empty value first: no tick can start while an org has that value.
pub async fn advance_org_offset(org: &str, offset: i64) -> Result<(), anyhow::Error> {
    let key = org_offset_key(org);
    let store = infra::db::get_db().await;
    let stored = store.get_with_revision_primary(&key).await?;
    let actual = stored
        .as_ref()
        .map(|(value, _)| parse_org_offset(value))
        .transpose()?;
    let revision = stored.map(|(_, revision)| revision);
    let value = Bytes::from(offset.to_string());
    anyhow::ensure!(
        actual.is_none_or(|actual| offset >= actual)
            && store.put_if_revision(&key, value, revision).await?,
        "{key} is already past {offset} or changed"
    );
    Ok(())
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

fn parse_org_offset(value: &Bytes) -> Result<i64, anyhow::Error> {
    Ok(String::from_utf8_lossy(value).parse()?)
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
    use std::task::Poll;

    use infra::errors::{DbError, Error};

    use super::*;

    #[tokio::test]
    async fn stale_owner_cannot_claim_or_regress_offset_after_takeover() {
        infra::db::create_table().await.unwrap();
        let key = format!("/service_signals/takeover_{}", config::ider::uuid());
        let owned = |offset: i64, node: &str| (offset, node.to_string());
        compare_set_offset(&key, owned(0, ""), 100, "old")
            .await
            .unwrap();
        compare_set_offset(&key, owned(100, "old"), 200, "new")
            .await
            .unwrap();
        for (expected, target) in [
            (owned(0, ""), 300),
            (owned(100, "old"), 100),
            (owned(100, "old"), 300),
            (owned(200, "new"), 150),
        ] {
            let stale = compare_set_offset(&key, expected, target, "old").await;
            assert!(stale.is_err());
            assert_eq!(get_offset(&key).await.unwrap(), owned(200, "new"));
        }
    }

    #[tokio::test]
    async fn org_offsets_advance_independently_and_never_regress() {
        infra::db::create_table().await.unwrap();
        let [heavy, light] =
            ["heavy", "light"].map(|org| format!("{org}_{}", config::ider::uuid()));
        assert_eq!(get_org_offset(&heavy).await.unwrap(), None);
        advance_org_offset(&heavy, 100).await.unwrap();
        advance_org_offset(&light, 900).await.unwrap();
        advance_org_offset(&light, 900).await.unwrap();
        assert!(advance_org_offset(&heavy, 50).await.is_err());
        assert_eq!(get_org_offset(&heavy).await.unwrap(), Some(100));
        assert_eq!(get_org_offset(&light).await.unwrap(), Some(900));
    }

    #[tokio::test]
    async fn the_next_tick_recovers_from_an_interrupted_first_org_write() {
        infra::db::create_table().await.unwrap();
        let mut finished = false;
        let mut polls = 0;
        // Each round stops the write one step later, until a round lets it finish.
        while !finished {
            let org = format!("interrupted_{}", config::ider::uuid());
            let mut write = Box::pin(advance_org_offset(&org, 100));
            for _ in 0..polls {
                let step = std::future::poll_fn(|cx| Poll::Ready(write.as_mut().poll(cx)));
                finished = step.await.is_ready();
                if finished {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(1)).await;
            }
            drop(write);
            let stored = get_org_offset(&org).await.unwrap();
            assert!(matches!(stored, None | Some(100)), "{polls}: {stored:?}");
            advance_org_offset(&org, 200).await.unwrap();
            assert_eq!(get_org_offset(&org).await.unwrap(), Some(200));
            polls += 1;
        }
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

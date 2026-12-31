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
use infra::cluster::job_owner;

/// How far the processor reached. This key and the next one are also the claim lock keys.
pub const OFFSET_KEY: &str = "/service_signals/offset";
/// When the resync of the identity tables last ran.
pub const RESYNC_KEY: &str = "/service_signals/resync_offset";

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
        None => Ok(job_owner::get(OFFSET_KEY).await?.0),
    }
}

fn org_offset_key(org: &str) -> String {
    format!("/service_signals/org_offset/{org}")
}

fn parse_org_offset(value: &Bytes) -> Result<i64, anyhow::Error> {
    Ok(String::from_utf8_lossy(value).parse()?)
}

#[cfg(test)]
mod tests {
    use std::task::Poll;

    use super::*;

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
}

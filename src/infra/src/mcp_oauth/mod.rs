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

//! MCP OAuth state in the meta KV store. Region-local keys use `need_watch=false`; the values the
//! per-request check reads are cached by `cache`, whose eviction events stay in the cluster.

pub mod cache;
pub mod cleanup;
pub mod code;
pub mod grant;
pub mod key;
pub mod policy;
pub mod refresh;

use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    sync::Arc,
};

use bytes::Bytes;
use config::{get_config, meta::meta_store::MetaStore};
use parking_lot::Mutex;
use sea_orm::{ConnectionTrait, Statement};
use sha2::{Digest, Sha256};

use crate::{
    db::{get_db, get_orm_client_rw, parse_key},
    errors::{Error, Result},
};

pub const KEY_PREFIX: &str = "/mcp_oauth_key/";
pub const GRANT_PREFIX: &str = "/mcp_grant/";
pub const CODE_PREFIX: &str = "/mcp_oauth_code/";
pub const REFRESH_PREFIX: &str = "/mcp_oauth_refresh/";
pub const LEASE_PREFIX: &str = "/mcp_oauth_cleanup_lease/";
pub const POLICY_PREFIX: &str = "/mcp_policy/";
/// Instance-wide policy and the user-wide cut-offs: outside `/mcp_policy/`, so no org id, however
/// it was created, can collide with them.
pub const INSTANCE_POLICY_PREFIX: &str = "/mcp_instance_policy/";
/// The `not_before` entry that cuts off every user of an org.
pub const ALL_USERS: &str = "_all";
const RESERVED_USER_IDS: [&str; 2] = ["me", ALL_USERS];
pub(crate) const HOUR_MICROS: i64 = 3_600_000_000;
pub(crate) const DAY_MICROS: i64 = 24 * HOUR_MICROS;

/// Where a check reads grants and policy: the primary, or this node's event-evicted cache.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reads {
    Primary,
    Cached,
}

/// On NATS the meta KV lives apart from the SQL tables, so no SQL transaction can include it.
pub(crate) fn kv_outside_orm() -> bool {
    MetaStore::from(get_config().common.meta_store.as_str()) == MetaStore::Nats
}

pub fn sha256_hex(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

/// The /24 of an IPv4 address or the /64 of an IPv6 one; a mapped IPv4 address counts as IPv4.
pub fn net_prefix(ip: IpAddr) -> String {
    match ip.to_canonical() {
        IpAddr::V4(v4) => {
            let [a, b, c, _] = v4.octets();
            format!("{}/24", Ipv4Addr::new(a, b, c, 0))
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            format!("{}/64", Ipv6Addr::new(s[0], s[1], s[2], s[3], 0, 0, 0, 0))
        }
    }
}

/// A users-table id usable as a key segment; `me` and `_all` have other meanings in paths.
pub fn valid_user_id(user_id: &str) -> bool {
    valid_segment(user_id) && !RESERVED_USER_IDS.contains(&user_id)
}

pub(crate) fn valid_segment(segment: &str) -> bool {
    !segment.is_empty() && !segment.contains('/')
}

pub(crate) fn require_segment(name: &str, segment: &str) -> Result<()> {
    if valid_segment(segment) {
        Ok(())
    } else {
        Err(Error::Message(format!(
            "[MCP_OAUTH] invalid {name} {segment:?}"
        )))
    }
}

/// Runs `decide` on the current value inside one `get_for_update` and returns its outcome.
/// A `None` write leaves the key untouched.
pub(crate) async fn decide_and_write<T, F>(key: &str, need_watch: bool, decide: F) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce(Option<&[u8]>) -> Result<(T, Option<Bytes>)> + Send + 'static,
{
    if kv_outside_orm() {
        return decide_by_revision(key, decide).await;
    }
    let outcome = Arc::new(Mutex::new(None));
    let slot = outcome.clone();
    get_db()
        .await
        .get_for_update(
            key,
            need_watch,
            None,
            Box::new(move |current| {
                let (result, write) = decide(current.as_deref())?;
                *slot.lock() = Some(result);
                Ok(write.map(|value| (Some(value), None)))
            }),
        )
        .await?;
    let result = outcome.lock().take();
    result.ok_or_else(|| Error::Message(format!("[MCP_OAUTH] no outcome for {key}")))
}

/// NATS `get_for_update` falls back to a prefix read and writes blindly, so a NATS claim writes
/// only at the revision it read; a lost race is an error, never a second success.
pub(crate) async fn decide_by_revision<T, F>(key: &str, decide: F) -> Result<T>
where
    F: FnOnce(Option<&[u8]>) -> Result<(T, Option<Bytes>)>,
{
    let db = get_db().await;
    let current = db.get_with_revision_primary(key).await?;
    let (result, write) = decide(current.as_ref().map(|(value, _)| value.as_ref()))?;
    let revision = current.map(|(_, revision)| revision);
    if let Some(value) = write
        && !db.put_if_revision(key, value, revision).await?
    {
        return Err(Error::Message(
            "[MCP_OAUTH] a concurrent write changed the record; retry".to_string(),
        ));
    }
    Ok(result)
}

/// `read_primary` for keys of one parent, in one query where the store is SQL; absent keys are
/// left out.
pub(crate) async fn read_primary_many(keys: &[String]) -> Result<HashMap<String, Bytes>> {
    let Some((module, parent, _)) = keys.first().map(|key| parse_key(key)) else {
        return Ok(HashMap::new());
    };
    if kv_outside_orm() {
        let read = keys.iter().map(|key| async move {
            let value = read_primary(key).await?;
            Ok::<_, Error>(value.map(|value| (key.clone(), value)))
        });
        let found = futures::future::try_join_all(read).await?;
        return Ok(found.into_iter().flatten().collect());
    }
    let names: Vec<String> = keys.iter().map(|key| parse_key(key).2).collect();
    let marks: Vec<String> = (3..names.len() + 3).map(|n| format!("${n}")).collect();
    let sql = format!(
        "SELECT key2, value FROM meta WHERE module = $1 AND key1 = $2 AND key2 IN ({});",
        marks.join(", ")
    );
    let binds = [module.clone(), parent.clone()].into_iter().chain(names);
    let conn = get_orm_client_rw().await;
    let query = Statement::from_sql_and_values(
        conn.get_database_backend(),
        sql,
        binds.map(sea_orm::Value::from),
    );
    let mut found = HashMap::new();
    for row in conn.query_all(query).await? {
        let key = format!("/{module}/{parent}/{}", row.try_get::<String>("", "key2")?);
        found.insert(key, Bytes::from(row.try_get::<String>("", "value")?));
    }
    Ok(found)
}

/// The value on the primary, as a lagging replica can miss a write this read must see.
pub(crate) async fn read_primary(key: &str) -> Result<Option<Bytes>> {
    let current = get_db().await.get_with_revision_primary(key).await?;
    Ok(current.map(|(value, _)| value))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The revision path NATS claims use, run on the test store: a write that lands between the
    /// read and the write makes the claim fail and stays.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_claim_that_loses_the_race_fails() {
        crate::db::create_table().await.unwrap();
        for stored in [Some("fresh"), None] {
            let key = format!("{CODE_PREFIX}race_{}", config::utils::rand::random_hex(6));
            if let Some(value) = stored {
                get_db()
                    .await
                    .put(&key, value.into(), false, None)
                    .await
                    .unwrap();
            }
            let raced = key.clone();
            let lost = decide_by_revision(&key, move |current| {
                assert_eq!(current, stored.map(str::as_bytes), "{stored:?}");
                tokio::task::block_in_place(|| {
                    let other = async { get_db().await.put(&raced, "B".into(), false, None).await };
                    tokio::runtime::Handle::current().block_on(other)
                })?;
                Ok(((), Some(Bytes::from("A"))))
            })
            .await;
            assert!(lost.is_err(), "{stored:?}: both claims succeeded");
            assert_eq!(read_primary(&key).await.unwrap(), Some("B".into()));
            let won = decide_by_revision(&key, |_| Ok(((), Some(Bytes::from("C"))))).await;
            assert!(won.is_ok(), "{stored:?}: an unraced claim fails");
            assert_eq!(read_primary(&key).await.unwrap(), Some("C".into()));
        }
    }

    #[test]
    fn networks_and_user_ids() {
        for (ip, net) in [
            ("203.0.113.77", "203.0.113.0/24"),
            ("::ffff:203.0.113.77", "203.0.113.0/24"),
            ("2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"),
        ] {
            assert_eq!(net_prefix(ip.parse().unwrap()), net, "{ip}");
        }
        for (user_id, ok) in [
            ("u_01", true),
            ("", false),
            ("a/b", false),
            ("me", false),
            ("_all", false),
        ] {
            assert_eq!(valid_user_id(user_id), ok, "{user_id:?}");
        }
    }
}

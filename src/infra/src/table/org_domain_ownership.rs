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
use config::utils::{rand::generate_random_string, time::now_micros};
use sea_orm::{
    ActiveModelTrait, ActiveValue::Set, ColumnTrait, EntityTrait, IntoActiveModel, QueryFilter,
    QuerySelect, sea_query::Expr,
};
use serde::{Deserialize, Serialize};

use super::entity::{org_domain_ownership::*, prelude::OrgDomainOwnership};
use crate::db::{get_db, get_orm_client_ro, get_orm_client_rw};

// Meta KV, never replicated itself: each region keeps the stamp of its own copy of the row.
const STAMP_PREFIX: &str = "/org_domain_stamp/";
const STAMP_ATTEMPTS: usize = 8;

pub enum OwnershipState {
    Pending = 0,
    Verified = 1,
    Failed = 2,
}
pub struct OwnershipRecord {
    pub org_id: String,
    pub domain: String,
    pub state: OwnershipState,
}

/// An org's domain row's place in its history: every local put or delete bumps it, so every
/// region orders two regions' writes the same way.
#[derive(Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Stamp {
    pub generation: u64,
    #[serde(default)]
    pub region: String,
}

/// What another region applies for an org's domain: its row at `stamp`, `None` once deleted.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Replica {
    pub stamp: Stamp,
    pub row: Option<Model>,
}

/// The stamp of this region's copy; `deleted` is the tombstone an older put loses to.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
struct StampRecord {
    #[serde(flatten)]
    stamp: Stamp,
    #[serde(default)]
    deleted: bool,
}

pub async fn list_active_domain_org_map() -> Result<HashMap<String, String>, anyhow::Error> {
    let client = get_orm_client_ro().await;
    let records = OrgDomainOwnership::find()
        .select_only()
        .column(Column::Domain)
        .column(Column::OrgId)
        .filter(Column::VerificationState.eq(OwnershipState::Verified as i32))
        .into_tuple::<(String, String)>()
        .all(client)
        .await?;
    Ok(records.into_iter().collect())
}

pub async fn get_verified_org_for_domain(domain: &str) -> Result<Option<String>, anyhow::Error> {
    verified_org_in(get_orm_client_ro().await, domain).await
}

/// [`get_verified_org_for_domain`] from the primary, for a read that must see a write a lagging
/// replica may not have yet.
pub async fn get_verified_org_for_domain_primary(
    domain: &str,
) -> Result<Option<String>, anyhow::Error> {
    verified_org_in(get_orm_client_rw().await, domain).await
}

pub async fn get_domains_for_org(org_id: &str) -> Result<Vec<Model>, anyhow::Error> {
    let client = get_orm_client_ro().await;
    let records = OrgDomainOwnership::find()
        .filter(Column::OrgId.eq(org_id))
        .all(client)
        .await?;
    Ok(records)
}

pub async fn save_org_domain_mapping(
    record: OwnershipRecord,
    meta_mapped: bool,
) -> Result<(), anyhow::Error> {
    let client = get_orm_client_rw().await;
    let now = now_micros();
    let token = format!("o2v_{}_{}", record.org_id, generate_random_string(32));

    let m = ActiveModel {
        id: Set(config::ider::generate()),
        org_id: Set(record.org_id),
        domain: Set(record.domain),
        verification_token: Set(token),
        verification_state: Set(record.state as i32),
        verification_failure_reason: Set(None),
        verified_at: Set(None),
        released_at: Set(None),
        last_checked_at: Set(None),
        created_at: Set(now),
        updated_at: Set(now),
        meta_mapped: Set(meta_mapped),
    };
    OrgDomainOwnership::insert(m).exec(client).await?;
    Ok(())
}

pub async fn delete_linked_domain(org_id: &str, domain: &str) -> Result<(), anyhow::Error> {
    let client = get_orm_client_rw().await;
    OrgDomainOwnership::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Domain.eq(domain))
        .exec(client)
        .await?;
    Ok(())
}

pub async fn get_domain_org_record(
    org_id: &str,
    domain: &str,
) -> Result<Option<Model>, anyhow::Error> {
    record_in(get_orm_client_ro().await, org_id, domain).await
}

/// [`get_domain_org_record`] from the primary, for the row a write just made.
pub async fn get_domain_org_record_primary(
    org_id: &str,
    domain: &str,
) -> Result<Option<Model>, anyhow::Error> {
    record_in(get_orm_client_rw().await, org_id, domain).await
}

/// The message another region applies for the org's domain: its row from the primary at this
/// region's stamp.
pub async fn replica(org_id: &str, domain: &str) -> Result<Bytes, anyhow::Error> {
    let stamp = stamp_of(org_id, domain)
        .await?
        .map(|(record, _)| record.stamp);
    let row = get_domain_org_record_primary(org_id, domain).await?;
    let replica = Replica {
        stamp: stamp.unwrap_or_default(),
        row,
    };
    Ok(serde_json::to_vec(&replica)?.into())
}

/// Bumps the stamp before a local put or delete of the org's domain row, past every stamp this
/// region has applied.
pub async fn bump_stamp(
    org_id: &str,
    domain: &str,
    deleted: bool,
    region: &str,
) -> Result<(), anyhow::Error> {
    let key = stamp_key(org_id, domain);
    for _ in 0..STAMP_ATTEMPTS {
        let stored = stamp_of(org_id, domain).await?;
        let generation = stored
            .as_ref()
            .map_or(0, |(record, _)| record.stamp.generation);
        let next = StampRecord {
            stamp: Stamp {
                generation: generation + 1,
                region: region.to_string(),
            },
            deleted,
        };
        let value = Bytes::from(serde_json::to_vec(&next)?);
        let revision = stored.map(|(_, revision)| revision);
        if get_db()
            .await
            .put_if_revision(&key, value, revision)
            .await?
        {
            return Ok(());
        }
    }
    anyhow::bail!("the stamp of {domain} kept changing")
}

/// Applies another region's put or delete of the org's domain row only when its stamp is newer
/// than this region's; at one stamp a delete wins. False when it was older.
pub async fn apply_replica(
    org_id: &str,
    domain: &str,
    incoming: Replica,
) -> Result<bool, anyhow::Error> {
    let stored = stamp_of(org_id, domain).await?;
    let deleted = incoming.row.is_none();
    let newer = |(record, _): &(StampRecord, u64)| {
        incoming.stamp > record.stamp
            || (incoming.stamp == record.stamp && deleted && !record.deleted)
    };
    if stored.as_ref().is_some_and(|stored| !newer(stored)) {
        return Ok(false);
    }
    match incoming.row {
        None => delete_linked_domain(org_id, domain).await?,
        Some(row) => upsert(org_id, domain, row).await?,
    }
    // After the row: a crash between the two leaves the older stamp, so a resend applies again.
    let record = StampRecord {
        stamp: incoming.stamp,
        deleted,
    };
    let value = Bytes::from(serde_json::to_vec(&record)?);
    let revision = stored.map(|(_, revision)| revision);
    if !get_db()
        .await
        .put_if_revision(&stamp_key(org_id, domain), value, revision)
        .await?
    {
        anyhow::bail!("the stamp of {domain} changed while another region's write applied");
    }
    Ok(true)
}

pub async fn save_domain_org_record(model: Model) -> Result<(), anyhow::Error> {
    let client = get_orm_client_rw().await;
    let am = model.clone().into_active_model().reset_all();
    am.update(client).await?;
    Ok(())
}

pub async fn list_all() -> Result<Vec<Model>, anyhow::Error> {
    let client = get_orm_client_ro().await;
    let res = OrgDomainOwnership::find().all(client).await?;
    Ok(res)
}

/// Every org domain this region holds a row or a stamp for; a deleted domain keeps its stamp.
pub async fn list_stamped() -> Result<Vec<(String, String)>, anyhow::Error> {
    let rows = OrgDomainOwnership::find()
        .all(get_orm_client_rw().await)
        .await?;
    let mut found: std::collections::BTreeSet<(String, String)> = rows
        .into_iter()
        .map(|row| (row.org_id, row.domain))
        .collect();
    for key in get_db().await.list_primary(STAMP_PREFIX).await?.into_keys() {
        if let Some((org_id, domain)) = key
            .strip_prefix(STAMP_PREFIX)
            .and_then(|rest| rest.split_once('/'))
        {
            found.insert((org_id.to_string(), domain.to_string()));
        }
    }
    Ok(found.into_iter().collect())
}

pub async fn mark_meta_mapped(org_id: &str, domain: &str) -> Result<(), anyhow::Error> {
    let now = now_micros();
    let client = get_orm_client_rw().await;
    OrgDomainOwnership::update_many()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Domain.eq(domain))
        .col_expr(Column::MetaMapped, Expr::value(true))
        .col_expr(Column::LastCheckedAt, Expr::value(now))
        .col_expr(Column::UpdatedAt, Expr::value(now))
        .col_expr(
            Column::VerificationState,
            Expr::value(OwnershipState::Verified as i32),
        )
        .exec(client)
        .await?;
    Ok(())
}

async fn upsert(org_id: &str, domain: &str, incoming: Model) -> Result<(), anyhow::Error> {
    let client = get_orm_client_rw().await;
    match record_in(client, org_id, domain).await? {
        None => {
            incoming
                .into_active_model()
                .reset_all()
                .insert(client)
                .await?;
        }
        Some(stored) => {
            let row = Model {
                id: stored.id,
                ..incoming
            };
            row.into_active_model().reset_all().update(client).await?;
        }
    }
    Ok(())
}

async fn stamp_of(org_id: &str, domain: &str) -> Result<Option<(StampRecord, u64)>, anyhow::Error> {
    let stored = get_db()
        .await
        .get_with_revision_primary(&stamp_key(org_id, domain))
        .await?;
    let Some((value, revision)) = stored else {
        return Ok(None);
    };
    Ok(Some((serde_json::from_slice(&value)?, revision)))
}

fn stamp_key(org_id: &str, domain: &str) -> String {
    format!("{STAMP_PREFIX}{org_id}/{domain}")
}

async fn record_in(
    client: &sea_orm::DatabaseConnection,
    org_id: &str,
    domain: &str,
) -> Result<Option<Model>, anyhow::Error> {
    Ok(OrgDomainOwnership::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Domain.eq(domain))
        .one(client)
        .await?)
}

async fn verified_org_in(
    client: &sea_orm::DatabaseConnection,
    domain: &str,
) -> Result<Option<String>, anyhow::Error> {
    let record = OrgDomainOwnership::find()
        .select_only()
        .column(Column::OrgId)
        .filter(Column::Domain.eq(domain))
        .filter(Column::VerificationState.eq(OwnershipState::Verified as i32))
        .into_tuple::<(String,)>()
        .one(client)
        .await?;
    Ok(record.map(|v| v.0))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Another region's put or delete applies only when its stamp is newer, so a delayed one
    // never undoes a later write; at one stamp the delete wins.
    #[tokio::test]
    async fn a_delayed_domain_write_never_undoes_a_newer_one() {
        let _ = crate::db::create_table().await;
        let stamp = |generation, region: &str| Stamp {
            generation,
            region: region.to_string(),
        };
        let row = |org: &str, domain: &str| Model {
            id: config::ider::generate(),
            org_id: org.to_string(),
            domain: domain.to_string(),
            verification_token: "t".into(),
            verification_state: OwnershipState::Verified as i32,
            verification_failure_reason: None,
            verified_at: Some(1),
            released_at: None,
            last_checked_at: None,
            created_at: 1,
            updated_at: 1,
            meta_mapped: false,
        };
        // (generation, region, put)
        #[rustfmt::skip]
        let cases = [
            ("a delayed older put after a delete", vec![(1, "a", true), (2, "a", false), (1, "a", true)], false),
            ("a delayed delete after a newer re-create", vec![(1, "a", true), (3, "b", true), (2, "a", false)], true),
            ("a delete and a put of one stamp", vec![(4, "a", true), (4, "a", false), (4, "a", true)], false),
            ("a resend of the applied put", vec![(5, "b", true), (5, "b", true)], true),
        ];
        for (name, writes, present) in cases {
            let (org, domain) = ("o1", format!("d{}.io", now_micros()));
            for (generation, region, put) in writes {
                let incoming = Replica {
                    stamp: stamp(generation, region),
                    row: put.then(|| row(org, &domain)),
                };
                apply_replica(org, &domain, incoming).await.unwrap();
            }
            let stored = get_domain_org_record_primary(org, &domain).await.unwrap();
            assert_eq!(stored.is_some(), present, "{name}");
        }

        let (org, domain) = ("o1", format!("local{}.io", now_micros()));
        let applied = Replica {
            stamp: stamp(7, "b"),
            row: Some(row(org, &domain)),
        };
        assert!(apply_replica(org, &domain, applied.clone()).await.unwrap());
        bump_stamp(org, &domain, true, "a").await.unwrap();
        delete_linked_domain(org, &domain).await.unwrap();
        let sent: Replica = serde_json::from_slice(&replica(org, &domain).await.unwrap()).unwrap();
        assert_eq!(
            (sent.stamp, sent.row),
            (stamp(8, "a"), None),
            "a local delete bumps past it"
        );
        assert!(
            !apply_replica(org, &domain, applied).await.unwrap(),
            "stale after it"
        );
    }
}

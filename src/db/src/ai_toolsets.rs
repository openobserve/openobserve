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

//! Super-cluster replication of AI toolsets: the newest write by `(updated_at, region)` wins in
//! every region, secret values never leave their region, and deletes leave 30-day tombstones.

use infra::{
    errors::Result,
    table::org_ai_toolsets::{
        self as table, Edit, ListFilter, OrgToolset, TOMBSTONE_KEEP_MICROS, Tombstone, edit_locked,
    },
};
use o2_enterprise::enterprise::{
    ai::toolsets::{
        ToolsetKind, push::normalize_tool_name, with_local_secrets, without_secret_values,
    },
    common::config::get_config as get_o2_config,
    super_cluster::queue::AiToolsetMessage,
};

const UPDATE_ATTEMPTS: usize = 3;
/// A row written here has no `origin_region`; at an exact tie it compares as this region.
const LOCAL: &str = "";

/// What a replicated message did to this region's rows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Applied {
    Ignored,
    Created,
    /// A local row was replaced by `region`'s write, which the caller audits.
    Replaced {
        name: String,
        region: String,
    },
    Deleted {
        name: String,
        region: String,
    },
}

/// The message another region gets for `row`, or `None` for a "this region only" row or one of an
/// unknown kind, whose secret values can't be told apart.
pub fn put_message(row: &OrgToolset) -> Option<AiToolsetMessage> {
    if row.region_only {
        return None;
    }
    let kind: ToolsetKind = row.kind.parse().ok()?;
    let data = row
        .data
        .as_deref()
        .and_then(|d| serde_json::from_str(d).ok());
    Some(AiToolsetMessage::Put {
        org: row.org.clone(),
        key: normalize_tool_name(&row.name),
        name: row.name.clone(),
        kind: row.kind.clone(),
        description: row.description.clone(),
        data: without_secret_values(kind, data),
        created_by: row.created_by.clone(),
        created_at: row.created_at,
        updated_at: row.updated_at,
        region: row.origin_region.clone().unwrap_or_else(local_region),
        previous_name: None,
    })
}

/// Publishes a toolset just created or updated here.
pub async fn published_put(row: &OrgToolset) {
    if let Some(msg) = put_message(row) {
        publish(&msg).await;
    }
}

/// Publishes a toolset renamed here from `previous_name`, so other regions rename it in place.
pub async fn published_rename(row: &OrgToolset, previous_name: &str) {
    if let Some(mut msg) = put_message(row) {
        if let AiToolsetMessage::Put {
            previous_name: p, ..
        } = &mut msg
        {
            *p = Some(previous_name.to_string());
        }
        publish(&msg).await;
    }
}

/// Records and publishes the delete of a replicated toolset; off a super cluster nothing is kept.
pub async fn published_delete(row: &OrgToolset, deleted_at: i64) -> Result<()> {
    if !replicating() {
        return Ok(());
    }
    let Some(tombstone) = tombstone_for(row, deleted_at) else {
        return Ok(());
    };
    table::put_tombstone(tombstone.clone()).await?;
    publish(&delete_message(tombstone)).await;
    Ok(())
}

/// The tombstone a delete leaves, or `None` for a row [`put_message`] never sends.
pub fn tombstone_for(row: &OrgToolset, deleted_at: i64) -> Option<Tombstone> {
    let replicated = !row.region_only && has_known_kind(row);
    replicated.then(|| Tombstone {
        org: row.org.clone(),
        key: normalize_tool_name(&row.name),
        deleted_at,
        region: local_region(),
    })
}

/// Republishes the org's replicated toolsets and its deletes of the last 30 days; never deletes
/// anything itself. Returns how many messages went out.
pub async fn resync(org: &str, now: i64) -> Result<usize> {
    if !replicating() {
        return Ok(0);
    }
    let rows = table::list(org, ListFilter::default(), None).await?;
    let tombstones = table::live_tombstones(org, now - TOMBSTONE_KEEP_MICROS).await?;
    let messages: Vec<_> = rows
        .iter()
        .filter_map(put_message)
        .chain(tombstones.into_iter().map(delete_message))
        .collect();
    for msg in &messages {
        publish(msg).await;
    }
    Ok(messages.len())
}

/// Applies another region's write without publishing it again.
pub async fn apply_replicated(msg: AiToolsetMessage) -> Result<Applied> {
    match msg {
        AiToolsetMessage::Put { .. } => apply_put(msg).await,
        AiToolsetMessage::Delete {
            org,
            key,
            deleted_at,
            region,
        } => {
            apply_delete(Tombstone {
                org,
                key,
                deleted_at,
                region,
            })
            .await
        }
    }
}

async fn apply_put(msg: AiToolsetMessage) -> Result<Applied> {
    let AiToolsetMessage::Put {
        org,
        key,
        name,
        kind,
        description,
        data,
        created_by,
        created_at,
        updated_at,
        region,
        previous_name,
    } = msg
    else {
        return Ok(Applied::Ignored);
    };
    let Ok(parsed_kind) = kind.parse::<ToolsetKind>() else {
        return Ok(Applied::Ignored);
    };
    let version = (updated_at, region.as_str());
    if let Some(t) = table::get_tombstone(&org, &key).await?
        && !wins(version, (t.deleted_at, &t.region))
    {
        return Ok(Applied::Ignored);
    }
    for _ in 0..UPDATE_ATTEMPTS {
        let row = match local_row(&org, &key, &name).await? {
            Some(row) => Some(row),
            None => renamed_row(&org, previous_name.as_deref()).await?,
        };
        let Some(row) = row else {
            // The unique name can't be taken over, and a failed insert would be redelivered.
            if table::get_by_name(&org, &name)
                .await?
                .is_some_and(|held| !has_known_kind(&held))
            {
                log::warn!(
                    "[SUPER_CLUSTER:sync] toolset '{name}' of org '{org}' isn't applied here: a \
                     row of an unknown kind has its name"
                );
                return Ok(Applied::Ignored);
            }
            let entry = OrgToolset {
                id: String::new(),
                org: org.clone(),
                name: name.clone(),
                kind: kind.clone(),
                description: description.clone(),
                data: data.as_ref().map(|d| d.to_string()),
                created_by: created_by.clone(),
                created_at,
                updated_at,
                region_only: false,
                origin_region: Some(region.clone()),
                // The switch and health stay in each region; the message carries neither.
                enabled: true,
                status_state: None,
                status_since: None,
                last_error: None,
                last_used_at: None,
            };
            table::add(entry).await?;
            return Ok(Applied::Created);
        };
        if row.region_only || !wins(version, row_version(&row)) {
            return Ok(Applied::Ignored);
        }
        // Judged again under the row lock, as a token refresh changes the row without `updated_at`.
        let applied = edit_locked(&org, &row.id, |locked| {
            if locked.region_only || !wins(version, row_version(locked)) {
                return Edit::Keep(false);
            }
            let stored = locked
                .data
                .as_deref()
                .and_then(|d| serde_json::from_str(d).ok());
            let merged = with_local_secrets(parsed_kind, data.clone(), stored.as_ref());
            Edit::Write(
                Box::new(OrgToolset {
                    name: name.clone(),
                    kind: kind.clone(),
                    description: description.clone(),
                    data: merged.map(|d| d.to_string()),
                    updated_at,
                    origin_region: Some(region.clone()),
                    ..locked.clone()
                }),
                true,
            )
        })
        .await?;
        match applied {
            Some(true) => return Ok(Applied::Replaced { name, region }),
            Some(false) => return Ok(Applied::Ignored),
            None => {}
        }
    }
    Err(infra::errors::Error::Message(format!(
        "toolset '{name}' in org '{org}' kept changing while a replicated write was applied"
    )))
}

async fn apply_delete(tombstone: Tombstone) -> Result<Applied> {
    table::put_tombstone(tombstone.clone()).await?;
    let Some(row) = local_row(&tombstone.org, &tombstone.key, "").await? else {
        return Ok(Applied::Ignored);
    };
    if row.region_only || !wins((tombstone.deleted_at, &tombstone.region), row_version(&row)) {
        return Ok(Applied::Ignored);
    }
    table::remove(&row.org, &row.id).await?;
    Ok(Applied::Deleted {
        name: row.name,
        region: tombstone.region,
    })
}

fn has_known_kind(row: &OrgToolset) -> bool {
    row.kind.parse::<ToolsetKind>().is_ok()
}

/// The org's row for `key`, never one of an unknown kind: the one named `name` when two normalize
/// alike, else the only one.
async fn local_row(org: &str, key: &str, name: &str) -> Result<Option<OrgToolset>> {
    let mut rows: Vec<OrgToolset> = table::list(org, ListFilter::default(), None)
        .await?
        .into_iter()
        .filter(|r| has_known_kind(r) && normalize_tool_name(&r.name) == key)
        .collect();
    if let Some(i) = rows.iter().position(|r| r.name == name) {
        return Ok(Some(rows.swap_remove(i)));
    }
    if rows.len() > 1 {
        log::warn!("[SUPER_CLUSTER:sync] org '{org}' has several toolsets named like '{key}'");
    }
    Ok(rows.pop())
}

/// The known-kind row a rename elsewhere replaced, by its exact old name.
async fn renamed_row(org: &str, previous_name: Option<&str>) -> Result<Option<OrgToolset>> {
    let Some(previous_name) = previous_name else {
        return Ok(None);
    };
    Ok(table::get_by_name(org, previous_name)
        .await?
        .filter(has_known_kind))
}

fn delete_message(t: Tombstone) -> AiToolsetMessage {
    AiToolsetMessage::Delete {
        org: t.org,
        key: t.key,
        deleted_at: t.deleted_at,
        region: t.region,
    }
}

fn row_version(row: &OrgToolset) -> (i64, &str) {
    let region = row.origin_region.as_deref().unwrap_or(LOCAL);
    (row.updated_at, region)
}

/// `a` replaces `b`: a later time, or at the same time the smaller region name.
fn wins(a: (i64, &str), b: (i64, &str)) -> bool {
    let local = local_region();
    let name = |r: &str| {
        if r == LOCAL {
            local.clone()
        } else {
            r.to_string()
        }
    };
    a.0 > b.0 || (a.0 == b.0 && name(a.1) < name(b.1))
}

fn local_region() -> String {
    get_o2_config().super_cluster.region.clone()
}

fn replicating() -> bool {
    get_o2_config().super_cluster.enabled && !config::get_config().common.local_mode
}

async fn publish(msg: &AiToolsetMessage) {
    if !replicating() {
        return;
    }
    if let Err(e) = o2_enterprise::enterprise::super_cluster::queue::ai_toolsets(msg).await {
        log::error!(
            "[SUPER_CLUSTER:sync] failed to publish the toolset write {}: {e}",
            msg.key()
        );
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn row(name: &str, data: &str) -> OrgToolset {
        OrgToolset {
            id: "t1".into(),
            org: "acme".into(),
            name: name.into(),
            kind: "mcp".into(),
            description: None,
            data: Some(data.into()),
            created_by: "u1".into(),
            created_at: 1,
            updated_at: 7,
            region_only: false,
            origin_region: Some("us-1".into()),
            enabled: true,
            status_state: None,
            status_since: None,
            last_error: None,
            last_used_at: None,
        }
    }

    #[test]
    fn the_message_carries_secret_names_only_and_the_row_s_own_region() {
        let r = row(
            "Datadog-Prod",
            r#"{"url":"https://m","headers":{"DD_API_KEY":"s3cret"}}"#,
        );
        let msg = put_message(&r).unwrap();
        assert_eq!(msg.key(), "/ai_toolsets/acme/datadog-prod");
        let AiToolsetMessage::Put { data, region, .. } = &msg else {
            panic!("a put")
        };
        assert_eq!(data.as_ref().unwrap()["headers"]["DD_API_KEY"], "");
        assert_eq!(region, "us-1");
        assert!(!serde_json::to_string(&msg).unwrap().contains("s3cret"));
    }

    #[test]
    fn an_oauth_row_is_sent_with_its_client_and_without_its_secrets() {
        let data = json!({
            "url": "https://m.example/mcp",
            "auth": {
                "type": "oauth_client_credentials",
                "token_url": "https://sso.example.com/token",
                "client_id": "id-1",
                "client_secret": "c-s3cret",
                "scope": "a b",
                "extra_params": {"resource": "e-s3cret"},
                "client_auth": "body"
            }
        });
        let msg = put_message(&row("dt", &data.to_string())).unwrap();
        assert!(!serde_json::to_string(&msg).unwrap().contains("s3cret"));
        let AiToolsetMessage::Put { data: sent, .. } = msg else {
            panic!("a put")
        };
        let mut expected = data["auth"].clone();
        expected["client_secret"] = json!("");
        expected["extra_params"] = json!({"resource": ""});
        assert_eq!(sent.unwrap()["auth"], expected);
    }

    #[tokio::test]
    async fn a_replicated_oauth_edit_keeps_the_local_secret_only_for_the_same_urls() {
        if !meta_store().await {
            return;
        }
        let org = format!("r1_oauth_{}", config::utils::time::now_micros());
        let auth = |token_url: &str, secret: &str| {
            json!({"url": "https://m.example/mcp", "auth": {
                "type": "oauth_client_credentials", "token_url": token_url,
                "client_id": "id-1", "client_secret": secret
            }})
        };
        let home = "https://sso.example.com/token";
        apply_replicated(put(&org, 10, auth(home, "")))
            .await
            .unwrap();
        edit_here(&org, 11, |r| r.data = Some(auth(home, "mine").to_string())).await;
        for (at, token_url, want) in [
            (20, "https://SSO.example.com:443/token", "mine"),
            (30, "https://sso.example.com/v2/token", ""),
        ] {
            apply_replicated(put(&org, at, auth(token_url, "")))
                .await
                .unwrap();
            let data: serde_json::Value =
                serde_json::from_str(&stored(&org).await.unwrap().data.unwrap()).unwrap();
            assert_eq!(data["auth"]["client_secret"], want, "{token_url}");
        }
    }

    fn code_auth(token_url: &str, tokens: bool) -> serde_json::Value {
        let mut auth = json!({
            "type": "oauth_authorization_code",
            "authorize_url": "https://vendor.example.com/authorize",
            "token_url": token_url,
            "client_id": "id-1",
            "client_secret": "c-s3cret",
        });
        if tokens {
            auth["access_token"] = "tok-a".into();
            auth["refresh_token"] = "tok-r".into();
            auth["connected_as"] = "bot".into();
            auth["expires_at"] = 99.into();
            auth["refresh_lease_id"] = "lease".into();
        }
        json!({"url": "https://m.example/mcp", "auth": auth})
    }

    #[test]
    fn a_connected_row_is_sent_without_either_token_and_without_its_connection() {
        let data = code_auth("https://vendor.example.com/token", true);
        let msg = put_message(&row("slack", &data.to_string())).unwrap();
        let text = serde_json::to_string(&msg).unwrap();
        for secret in ["c-s3cret", "tok-a", "tok-r", "bot", "lease"] {
            assert!(!text.contains(secret), "{secret} in {text}");
        }
        let AiToolsetMessage::Put { data: sent, .. } = msg else {
            panic!("a put")
        };
        let auth = &sent.unwrap()["auth"];
        assert_eq!(
            (&auth["access_token"], &auth["refresh_token"]),
            (&json!(""), &json!(""))
        );
    }

    #[tokio::test]
    async fn a_replicated_edit_keeps_local_tokens_for_the_same_connection_and_clears_them_otherwise()
     {
        if !meta_store().await {
            return;
        }
        let org = format!("r1_code_{}", config::utils::time::now_micros());
        let home = "https://vendor.example.com/token";
        apply_replicated(put(&org, 10, code_auth(home, false)))
            .await
            .unwrap();
        edit_here(&org, 11, |r| {
            r.data = Some(code_auth(home, true).to_string())
        })
        .await;
        for (at, token_url, tokens) in [
            (20, home, true),
            (30, "https://vendor.example.com/v2/token", false),
        ] {
            apply_replicated(put(&org, at, code_auth(token_url, false)))
                .await
                .unwrap();
            let data: serde_json::Value =
                serde_json::from_str(&stored(&org).await.unwrap().data.unwrap()).unwrap();
            assert_eq!(
                data["auth"].get("access_token").is_some(),
                tokens,
                "{token_url}"
            );
            assert_eq!(data["auth"]["connected_as"] == "bot", tokens, "{token_url}");
        }
    }

    #[tokio::test]
    async fn a_token_refresh_racing_a_replicated_edit_is_never_lost() {
        if !meta_store().await {
            return;
        }
        let org = format!("r1_refresh_{}", config::utils::time::now_micros());
        let home = "https://vendor.example.com/token";
        apply_replicated(put(&org, 10, code_auth(home, false)))
            .await
            .unwrap();
        edit_here(&org, 11, |r| {
            r.data = Some(code_auth(home, true).to_string())
        })
        .await;
        let id = stored(&org).await.unwrap().id;
        for round in 0..12 {
            let token = format!("tok-round-{round}");
            let refresh = infra::table::org_ai_toolsets::edit_locked(&org, &id, |locked| {
                let mut data: serde_json::Value =
                    serde_json::from_str(locked.data.as_deref().unwrap()).unwrap();
                data["auth"]["access_token"] = token.clone().into();
                Edit::Write(
                    Box::new(OrgToolset {
                        data: Some(data.to_string()),
                        ..locked.clone()
                    }),
                    (),
                )
            });
            let replicated = apply_replicated(put(&org, 20 + round, code_auth(home, false)));
            let (refreshed, applied) = tokio::join!(refresh, replicated);
            refreshed.unwrap();
            applied.unwrap();
            let data: serde_json::Value =
                serde_json::from_str(&stored(&org).await.unwrap().data.unwrap()).unwrap();
            assert_eq!(data["auth"]["access_token"], token, "round {round}");
        }
    }

    #[test]
    fn a_cli_row_is_never_sent() {
        let r = OrgToolset {
            kind: "cli".into(),
            ..row("gh", r#"{"env":{"GH_TOKEN":"s3cret"}}"#)
        };
        assert!(put_message(&r).is_none());
        assert!(tombstone_for(&r, 9).is_none());
    }

    #[tokio::test]
    async fn a_received_cli_row_is_ignored() {
        if !meta_store().await {
            return;
        }
        let org = format!("r1_cli_{}", config::utils::time::now_micros());
        let received = AiToolsetMessage::Put {
            org: org.clone(),
            key: "gh".into(),
            name: "gh".into(),
            kind: "cli".into(),
            description: None,
            data: Some(json!({"command": "gh"})),
            created_by: "u1".into(),
            created_at: 1,
            updated_at: 10,
            region: "zz-1".into(),
            previous_name: None,
        };
        assert_eq!(
            apply_replicated(received).await.unwrap(),
            Applied::Ignored,
            "the kind is not applied"
        );
        assert!(table::list_names(&org).await.unwrap().is_empty());
    }

    #[test]
    fn a_region_only_row_is_never_sent_and_leaves_no_tombstone() {
        let r = OrgToolset {
            region_only: true,
            ..row("x", "{}")
        };
        assert!(put_message(&r).is_none());
        assert!(tombstone_for(&r, 9).is_none());
        let switched_off = OrgToolset {
            region_only: false,
            ..r
        };
        assert!(
            put_message(&switched_off).is_some(),
            "turning the switch off sends the row"
        );
        let t = tombstone_for(&switched_off, 9).unwrap();
        assert_eq!((t.key.as_str(), t.deleted_at), ("x", 9));
    }

    #[tokio::test]
    async fn off_a_super_cluster_a_delete_records_no_tombstone() {
        if !meta_store().await || replicating() {
            return;
        }
        let org = format!("r1_off_{}", config::utils::time::now_micros());
        let r = OrgToolset {
            org: org.clone(),
            ..row("dd", "{}")
        };
        published_delete(&r, 5).await.unwrap();
        assert!(table::get_tombstone(&org, "dd").await.unwrap().is_none());
    }

    /// Needs the meta store CI configures through `ZO_META_STORE`.
    async fn meta_store() -> bool {
        static ONCE: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return false;
        }
        ONCE.get_or_init(|| async {
            infra::db_init().await.expect("meta store");
            infra::table::migrate().await.expect("migrations");
            infra::table::cipher::boot(None).await.expect("cipher");
        })
        .await;
        true
    }

    fn put(org: &str, updated_at: i64, data: serde_json::Value) -> AiToolsetMessage {
        AiToolsetMessage::Put {
            org: org.into(),
            key: "dd".into(),
            name: "dd".into(),
            kind: "mcp".into(),
            description: None,
            data: Some(data),
            created_by: "u1".into(),
            created_at: 1,
            updated_at,
            region: "zz-1".into(),
            previous_name: None,
        }
    }

    fn delete(org: &str, deleted_at: i64) -> AiToolsetMessage {
        AiToolsetMessage::Delete {
            org: org.into(),
            key: "dd".into(),
            deleted_at,
            region: "zz-1".into(),
        }
    }

    async fn stored(org: &str) -> Option<OrgToolset> {
        local_row(org, "dd", "dd").await.unwrap()
    }

    async fn edit_here(org: &str, updated_at: i64, edit: impl FnOnce(&mut OrgToolset)) {
        let mut row = stored(org).await.unwrap();
        let read = row.updated_at;
        edit(&mut row);
        row.updated_at = updated_at;
        row.origin_region = None;
        assert!(table::update_if_unchanged(row, read).await.unwrap());
    }

    #[tokio::test]
    async fn replicated_writes_never_touch_a_row_of_an_unknown_kind() {
        if !meta_store().await {
            return;
        }
        let org = format!("r1_cli_row_{}", config::utils::time::now_micros());
        let cli = |name: &str| OrgToolset {
            id: String::new(),
            org: org.clone(),
            kind: "cli".into(),
            created_at: 0,
            ..row(name, "{}")
        };
        let kinds = || async {
            let rows = table::list(&org, ListFilter::default(), None).await;
            let mut kinds: Vec<_> = rows
                .unwrap()
                .into_iter()
                .map(|r| (r.name, r.kind))
                .collect();
            kinds.sort();
            kinds
        };
        let pair = |name: &str, kind: &str| (name.to_string(), kind.to_string());
        table::add(cli("dd!")).await.unwrap();

        let created = put(&org, 10, json!({"url": "https://a"}));
        assert_eq!(apply_replicated(created).await.unwrap(), Applied::Created);
        assert_eq!(kinds().await, [pair("dd", "mcp"), pair("dd!", "cli")]);
        let deleted = Applied::Deleted {
            name: "dd".into(),
            region: "zz-1".into(),
        };
        assert_eq!(apply_replicated(delete(&org, 20)).await.unwrap(), deleted);
        assert_eq!(kinds().await, [pair("dd!", "cli")]);

        table::add(cli("dd")).await.unwrap();
        for message in [put(&org, 30, json!({"url": "https://a"})), delete(&org, 40)] {
            assert_eq!(apply_replicated(message).await.unwrap(), Applied::Ignored);
        }
        assert_eq!(kinds().await, [pair("dd", "cli"), pair("dd!", "cli")]);
    }

    #[tokio::test]
    async fn replicated_writes_keep_local_secrets_spare_region_only_rows_and_respect_tombstones() {
        if !meta_store().await {
            return;
        }
        let org = format!("r1_{}", config::utils::time::now_micros());
        let first = json!({"url": "https://a", "headers": {"K": ""}});
        assert_eq!(
            apply_replicated(put(&org, 10, first)).await.unwrap(),
            Applied::Created
        );
        edit_here(&org, 11, |r| {
            r.data = Some(r#"{"url":"https://a","headers":{"K":"mine"}}"#.into())
        })
        .await;

        for (at, url, kept) in [(20, "https://A:443/", "mine"), (22, "https://a/v2", "")] {
            let newer = json!({"url": url, "headers": {"K": "", "N": ""}});
            let replaced = apply_replicated(put(&org, at, newer)).await.unwrap();
            assert!(matches!(replaced, Applied::Replaced { .. }), "{replaced:?}");
            let data: serde_json::Value =
                serde_json::from_str(&stored(&org).await.unwrap().data.unwrap()).unwrap();
            assert_eq!(
                data,
                json!({"url": url, "headers": {"K": kept, "N": ""}}),
                "a value is kept only for the URL it was entered for"
            );
        }
        let stale = put(&org, 5, json!({"url": "https://old"}));
        assert_eq!(apply_replicated(stale).await.unwrap(), Applied::Ignored);

        edit_here(&org, 23, |r| r.region_only = true).await;
        assert_eq!(
            apply_replicated(put(&org, 30, json!({}))).await.unwrap(),
            Applied::Ignored
        );
        assert_eq!(
            apply_replicated(delete(&org, 31)).await.unwrap(),
            Applied::Ignored
        );
        edit_here(&org, 32, |r| r.region_only = false).await;

        let gone = apply_replicated(delete(&org, 40)).await.unwrap();
        assert!(matches!(gone, Applied::Deleted { .. }), "{gone:?}");
        assert!(stored(&org).await.is_none());
        let resynced = put(&org, 35, json!({"url": "https://b"}));
        assert_eq!(apply_replicated(resynced).await.unwrap(), Applied::Ignored);
        assert!(
            stored(&org).await.is_none(),
            "a tombstone stops a stale re-sync"
        );
        assert_eq!(
            apply_replicated(put(&org, 50, json!({}))).await.unwrap(),
            Applied::Created
        );
    }

    #[tokio::test]
    async fn a_renamed_put_renames_the_row_of_its_previous_name_in_place() {
        if !meta_store().await {
            return;
        }
        let org = format!("r1_rename_{}", config::utils::time::now_micros());
        let named = |at: i64, raw: &str, previous: Option<&str>| {
            let mut msg = put(&org, at, json!({"url": "https://a", "headers": {"K": ""}}));
            if let AiToolsetMessage::Put {
                key,
                name,
                previous_name,
                ..
            } = &mut msg
            {
                *key = normalize_tool_name(raw);
                *name = raw.to_string();
                *previous_name = previous.map(str::to_string);
            }
            msg
        };
        let legacy = named(10, "DD", None);
        assert_eq!(apply_replicated(legacy).await.unwrap(), Applied::Created);
        let before = table::get_by_name(&org, "DD").await.unwrap().unwrap();
        edit_here(&org, 11, |r| {
            r.data = Some(r#"{"url":"https://a","headers":{"K":"mine"}}"#.into())
        })
        .await;
        let renamed = named(20, "dd-eu", Some("DD"));
        let applied = apply_replicated(renamed).await.unwrap();
        assert!(matches!(applied, Applied::Replaced { .. }), "{applied:?}");
        let rows = table::list(&org, ListFilter::default(), None)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            (rows[0].id.as_str(), rows[0].name.as_str()),
            (before.id.as_str(), "dd-eu")
        );
        let data: serde_json::Value =
            serde_json::from_str(rows[0].data.as_deref().unwrap()).unwrap();
        assert_eq!(data["headers"]["K"], "mine", "the local secret stays");
    }

    #[test]
    fn the_later_write_wins_and_a_tie_goes_to_the_smaller_region() {
        assert!(wins((8, "us-1"), (7, "eu-1")));
        assert!(!wins((6, "aa"), (7, "zz")));
        assert!(wins((7, "eu-1"), (7, "us-1")));
        assert!(!wins((7, "us-1"), (7, "eu-1")));
        assert!(
            !wins((7, "eu-1"), (7, "eu-1")),
            "a redelivered write changes nothing"
        );
    }
}

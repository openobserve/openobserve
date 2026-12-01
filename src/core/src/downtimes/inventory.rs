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

//! The org's items a downtime can cover, with identities read from their definitions.

use std::{
    collections::HashMap,
    str::FromStr,
    sync::{Arc, LazyLock, RwLock},
    time::{Duration, Instant},
};

use config::meta::{
    alerts::alert::Alert,
    correlation::FieldAlias,
    downtimes::{DowntimeTarget, TargetModule},
    folder::Folder,
    slo::{SliConfig, Slo},
    synthetics::ListSyntheticsParams,
};
use infra::table::entity::alert_composites;
use o2_enterprise::enterprise::{
    downtimes::scope::{anomaly_dimensions, composite_dimensions, slo_dimensions},
    oncall::routing::dimensions_for_alert,
};
use svix_ksuid::Ksuid;

use super::matching::{Inventory, Item};

/// Counts and banners read the inventory at most this stale.
const INVENTORY_TTL: Duration = Duration::from_secs(60);

/// `org -> (loaded at, inventory)`.
type InventoryCache = RwLock<HashMap<String, (Instant, Arc<Inventory>)>>;

static INVENTORIES: LazyLock<InventoryCache> = LazyLock::new(Default::default);

/// The inventory of an org, reloaded when older than a minute.
pub async fn cached(org: &str) -> Result<Arc<Inventory>, anyhow::Error> {
    let fresh = INVENTORIES
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .get(org)
        .filter(|(at, _)| at.elapsed() < INVENTORY_TTL)
        .map(|(_, inventory)| inventory.clone());
    if let Some(inventory) = fresh {
        return Ok(inventory);
    }
    let inventory = Arc::new(load(org, &[]).await?);
    INVENTORIES
        .write()
        .unwrap_or_else(|e| e.into_inner())
        .insert(org.to_string(), (Instant::now(), inventory.clone()));
    Ok(inventory)
}

/// The inventory, plus the alerts `targets` name by id that the cache does not hold yet.
pub async fn load(org: &str, targets: &[DowntimeTarget]) -> Result<Inventory, anyhow::Error> {
    let groups = db::system_settings::get_semantic_field_groups(org).await;
    let mut alerts = cached_alerts(org).await;
    let conn = infra::db::get_orm_client_ro().await;
    let slos = infra::table::slos::list(conn, org, None).await?;
    let composites = infra::table::alert_composites::list_by_org(conn, org).await?;
    for id in uncached_alert_ids(&alerts, &composites, targets) {
        if let Some(alert) = db::alerts::alert::get_by_id(conn, org, id).await? {
            alerts.push(alert);
        }
    }
    let mut alert_items = alert_items(&alerts, &slos, &groups);
    alert_items.extend(composites.iter().map(composite_item));
    Ok(Inventory {
        alerts: alert_items,
        anomalies: anomaly_items(org, &groups).await?,
        synthetics: synthetic_items(org).await?,
        slos: slos
            .iter()
            .map(|slo| slo_item(slo, &groups, &alerts))
            .collect(),
    })
}

async fn cached_alerts(org: &str) -> Vec<(Folder, Alert)> {
    let prefix = format!("{org}/");
    common::infra::config::ALERTS
        .read()
        .await
        .iter()
        .filter(|(key, _)| key.starts_with(&prefix))
        .map(|(_, value)| value.clone())
        .collect()
}

/// `ALERTS` fills from watch events, so an alert created just before the request may be absent.
fn uncached_alert_ids(
    alerts: &[(Folder, Alert)],
    composites: &[alert_composites::Model],
    targets: &[DowntimeTarget],
) -> Vec<Ksuid> {
    targets
        .iter()
        .filter(|target| target.module == TargetModule::Alerts)
        .flat_map(|target| &target.ids)
        .filter(|id| {
            !alerts
                .iter()
                .any(|(_, alert)| alert.id.is_some_and(|known| known.to_string() == **id))
                && !composites.iter().any(|composite| composite.id == **id)
        })
        .filter_map(|id| Ksuid::from_str(id).ok())
        .collect()
}

/// An SLO alert runs no query, so it takes the identity of its SLO (WP4 item 3a).
fn alert_items(alerts: &[(Folder, Alert)], slos: &[Slo], groups: &[FieldAlias]) -> Vec<Item> {
    alerts
        .iter()
        .filter_map(|(folder, alert)| {
            let id = alert.id?.to_string();
            let dims = match &alert.query_condition.slo_condition {
                Some(condition) => slos
                    .iter()
                    .find(|slo| slo.id == condition.slo_id)
                    .map(|slo| slo_item(slo, groups, alerts).dims)
                    .unwrap_or_default(),
                None => dimensions_for_alert(groups, &alert.query_condition, &Default::default()),
            };
            Some(Item {
                id,
                name: alert.name.clone(),
                folder_id: folder.folder_id.clone(),
                dims,
                tags: alert.tags.clone(),
                ..Default::default()
            })
        })
        .collect()
}

/// Composites are not in `ALERTS`; their `key:value` tags are their identity, as at run time.
fn composite_item(composite: &alert_composites::Model) -> Item {
    let tags: Vec<String> = composite
        .tags
        .clone()
        .and_then(|value| serde_json::from_value(value).ok())
        .unwrap_or_default();
    Item {
        id: composite.id.clone(),
        name: composite.name.clone(),
        folder_id: composite.folder_id.clone(),
        dims: composite_dimensions(&tags),
        tags,
        ..Default::default()
    }
}

fn slo_item(slo: &Slo, groups: &[FieldAlias], alerts: &[(Folder, Alert)]) -> Item {
    let source = match &slo.definition.sli_config {
        SliConfig::Alert { alert_id } => alerts
            .iter()
            .find(|(_, alert)| alert.id.is_some_and(|id| id.to_string() == *alert_id))
            .map(|(_, alert)| &alert.query_condition),
        _ => None,
    };
    let untagged = Slo {
        tags: vec![],
        ..slo.clone()
    };
    Item {
        id: slo.id.clone(),
        name: slo.name.clone(),
        folder_id: slo.folder_id.clone(),
        dims: slo_dimensions(slo, groups, source),
        tags: slo.tags.clone(),
        measured: slo_dimensions(&untagged, groups, source),
        measured_by: if matches!(slo.definition.sli_config, SliConfig::Alert { .. }) {
            "source_alert"
        } else {
            "query"
        },
        slice_interval_secs: slo.definition.slice_interval_secs,
    }
}

async fn anomaly_items(org: &str, groups: &[FieldAlias]) -> Result<Vec<Item>, anyhow::Error> {
    let conn = infra::db::get_orm_client_ro().await;
    let configs = infra::table::anomaly_detection::config::list_by_org(conn, org).await?;
    let mut slugs: HashMap<String, String> = HashMap::new();
    let mut items = Vec::with_capacity(configs.len());
    for config in configs {
        let folder_id = match slugs.get(&config.folder_id) {
            Some(slug) => slug.clone(),
            None => {
                let slug = infra::table::folders::get_name_by_pk(&config.folder_id)
                    .await?
                    .unwrap_or_else(|| config.folder_id.clone());
                slugs.insert(config.folder_id.clone(), slug.clone());
                slug
            }
        };
        let tags: Vec<String> = config
            .tags
            .and_then(|t| serde_json::from_value(t).ok())
            .unwrap_or_default();
        items.push(Item {
            dims: anomaly_dimensions(
                crate::alerts::downtimes::anomaly_sql(
                    &config.query_mode,
                    config.custom_sql.as_deref(),
                ),
                crate::alerts::downtimes::anomaly_filters(
                    &config.query_mode,
                    config.filters.as_ref(),
                ),
                &tags,
                groups,
            ),
            id: config.anomaly_id,
            name: config.name,
            folder_id,
            tags,
            ..Default::default()
        });
    }
    Ok(items)
}

async fn synthetic_items(org: &str) -> Result<Vec<Item>, anyhow::Error> {
    let checks =
        openobserve_synthetics::service::list_synthetics(org, &ListSyntheticsParams::default())
            .await?
            .checks;
    Ok(checks
        .into_iter()
        .map(|check| Item {
            id: check.id,
            name: check.name,
            folder_id: check.folder_id,
            tags: check.tags,
            ..Default::default()
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use config::meta::downtimes::TargetFolders;
    use svix_ksuid::KsuidLike as _;

    use super::*;
    use crate::downtimes::matching::{Visibility, match_all, to_preview};

    fn composite(id: &str, folder_id: &str, tags: &[&str]) -> alert_composites::Model {
        alert_composites::Model {
            id: id.to_string(),
            org: "acme".to_string(),
            folder_id: folder_id.to_string(),
            name: format!("{id} name"),
            description: None,
            expression: "a AND b".to_string(),
            warning_counts_as_firing: false,
            stale_child_policy: 0,
            destinations: serde_json::json!([]),
            template: None,
            context_attributes: None,
            enabled: true,
            silence_seconds: 0,
            creates_incident: false,
            workflows: serde_json::json!([]),
            priority: None,
            tags: Some(serde_json::json!(tags)),
            owner: None,
            last_edited_by: None,
            updated_at: None,
            evaluation_generation: 0,
            pending_period_sec: 0,
            incident_title_template: None,
        }
    }

    #[test]
    fn a_composite_is_an_alert_item_whose_tags_are_its_identity() {
        let item = composite_item(&composite("c1", "ops", &["service:payments", "critical"]));
        assert_eq!(item.id, "c1");
        assert_eq!(item.folder_id, "ops");
        assert_eq!(item.tags, ["service:payments", "critical"]);
        assert_eq!(item.dims, composite_dimensions(&item.tags));
        assert!(!item.dims.is_empty());
    }

    #[test]
    fn a_composite_named_by_id_is_found_and_previewed_under_its_folder() {
        let inventory = Inventory {
            alerts: vec![composite_item(&composite("c1", "ops", &[]))],
            ..Default::default()
        };
        assert!(inventory.find(TargetModule::Alerts, "c1").is_some());
        let targets = [DowntimeTarget {
            module: TargetModule::Alerts,
            folders: TargetFolders::All,
            tags: vec![],
            ids: vec!["c1".to_string()],
            slo_mode: None,
            incident_mode: Default::default(),
        }];
        let preview = to_preview(
            &match_all(&inventory, None, &targets),
            &Visibility::default(),
        );
        assert_eq!(preview.alerts_total, 1);
        assert_eq!(preview.alerts[0].id, "c1");
        assert_eq!(preview.alerts[0].folder_id, "ops");
    }

    #[test]
    fn only_alert_ids_absent_from_the_cache_and_composites_are_fetched() {
        let cached = Ksuid::new(None, None);
        let fresh = Ksuid::new(None, None);
        let alerts = vec![(
            Folder::default(),
            Alert {
                id: Some(cached),
                ..Default::default()
            },
        )];
        let target = |module, ids: Vec<String>| DowntimeTarget {
            module,
            folders: TargetFolders::All,
            tags: vec![],
            ids,
            slo_mode: None,
            incident_mode: Default::default(),
        };
        let targets = [
            target(
                TargetModule::Alerts,
                vec![
                    cached.to_string(),
                    fresh.to_string(),
                    "c1".to_string(),
                    "not-a-ksuid".to_string(),
                ],
            ),
            target(TargetModule::Slos, vec![Ksuid::new(None, None).to_string()]),
        ];
        let composites = [composite("c1", "ops", &[])];
        assert_eq!(
            uncached_alert_ids(&alerts, &composites, &targets),
            vec![fresh]
        );
    }
}

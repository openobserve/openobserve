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

use std::collections::{BTreeSet, HashMap};

use config::{
    meta::{
        alerts::{incidents::affected_services, reviews::ReviewPolicy},
        destinations::{DestinationType, Module},
        oncall::routing::resolve_owner,
        system_settings::{SettingScope, keys},
    },
    utils::str::is_valid_email,
};
use infra::table::{
    entity::{alert_incidents::Model, destinations as destination_rows},
    oncall_ownership, oncall_teams, system_settings,
};
use sea_orm::{ColumnTrait, DatabaseTransaction, EntityTrait, QueryFilter};
use serde::de::DeserializeOwned;

use super::Error;

pub(super) struct Settings {
    pub policy: ReviewPolicy,
    pub approvers: Vec<String>,
    pub external_recipients: Vec<String>,
}

pub(super) async fn settings(txn: &DatabaseTransaction, org: &str) -> Result<Settings, Error> {
    let policy = setting(txn, org, keys::REVIEW_POLICY).await?;
    let approvers = setting(txn, org, keys::APPROVERS).await?;
    let external_recipients = setting(txn, org, keys::RECIPIENTS).await?;
    Ok(Settings {
        policy,
        approvers,
        external_recipients,
    })
}

pub(super) async fn destinations(
    incident: &Model,
    settings: &Settings,
    recipients: &[String],
) -> Result<Vec<String>, Error> {
    if recipients.is_empty() {
        return Ok(Vec::new());
    }
    let names = allowed_names(incident, &settings.policy).await?;
    let mut destinations = BTreeSet::new();
    for requested in recipients {
        let name = requested.trim();
        if let Some(address) = matching_external(&settings.external_recipients, name) {
            destinations.insert(address.to_owned());
            continue;
        }
        if name.contains('@') || !names.contains(name) {
            return Err(Error::Unprocessable(format!(
                "Recipient is not allowed: {name}"
            )));
        }
        let destination = crate::alerts::destinations::get(&incident.org_id, name)
            .await
            .map_err(|error| anyhow::anyhow!(error))?;
        let permitted = matches!(
            destination.module,
            Module::Alert {
                destination_type: DestinationType::Http(_)
                    | DestinationType::SlackApp(_)
                    | DestinationType::Sns(_),
                ..
            }
        );
        let Some(id) = destination.id.filter(|_| permitted) else {
            return Err(Error::Unprocessable(format!(
                "Recipient is not a channel destination: {name}"
            )));
        };
        destinations.insert(id.to_string());
    }
    Ok(destinations.into_iter().collect())
}

#[cfg(feature = "enterprise")]
pub(in crate::alerts::incidents) async fn external_allowed(
    txn: &DatabaseTransaction,
    org: &str,
    address: &str,
) -> Result<bool, Error> {
    let recipients: Vec<String> = setting(txn, org, keys::RECIPIENTS).await?;
    Ok(matching_external(&recipients, address).is_some())
}

pub(super) async fn delivery_channels(
    txn: &DatabaseTransaction,
    org: &str,
    ids: &[String],
) -> Result<HashMap<String, String>, Error> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = destination_rows::Entity::find()
        .filter(destination_rows::Column::Org.eq(org))
        .filter(destination_rows::Column::Id.is_in(ids.iter().cloned()))
        .filter(destination_rows::Column::Module.eq("alert"))
        .all(txn)
        .await?;
    Ok(rows
        .into_iter()
        .filter_map(|destination| {
            let channel = destination.r#type.get("type")?.as_str()?.to_owned();
            Some((destination.id, channel))
        })
        .collect())
}

fn matching_external<'a>(recipients: &'a [String], requested: &str) -> Option<&'a str> {
    if !is_valid_email(requested) {
        return None;
    }
    recipients
        .iter()
        .find(|address| address.eq_ignore_ascii_case(requested))
        .map(String::as_str)
}

async fn allowed_names(incident: &Model, policy: &ReviewPolicy) -> Result<BTreeSet<String>, Error> {
    let org = &incident.org_id;
    let topology = incident
        .topology_context
        .clone()
        .and_then(|value| serde_json::from_value(value).ok());
    let services = affected_services(&incident.group_values, topology.as_ref());
    let mut teams: BTreeSet<String> = incident.owner_team_id.iter().cloned().collect();
    if !services.is_empty() {
        let rules = oncall_ownership::list_cached(org)
            .await
            .map_err(|error| anyhow::anyhow!(error))?;
        let mut dims: HashMap<_, _> = incident
            .group_values
            .as_object()
            .into_iter()
            .flatten()
            .filter_map(|(key, value)| Some((key.clone(), value.as_str()?.to_owned())))
            .collect();
        for service in services {
            dims.insert("service".into(), service);
            if let Some(owner) = resolve_owner(&rules, &dims) {
                teams.insert(owner.team_id.clone());
            }
        }
    }
    let mut names: BTreeSet<String> = policy.leadership_recipients.iter().cloned().collect();
    for team in teams {
        let channels = oncall_teams::get_channel(org, &team)
            .await
            .map_err(|error| anyhow::anyhow!(error))?;
        names.extend(channels.into_iter().flatten());
    }
    Ok(names)
}

async fn setting<T: DeserializeOwned + Default>(
    txn: &DatabaseTransaction,
    org: &str,
    key: &str,
) -> Result<T, Error> {
    let Some(row) =
        system_settings::get_with(txn, &SettingScope::Org, Some(org), None, key).await?
    else {
        return Ok(T::default());
    };
    Ok(serde_json::from_value(row.setting_value).unwrap_or_default())
}

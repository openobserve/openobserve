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

//! Alerts AutoObserve asks `core` to own, built from ENT's [`AlertDef`]: its self-alerts.

use config::meta::{
    alerts::{
        FrequencyType, Operator, QueryCondition, QueryType, TriggerCondition, alert::Alert,
        lease::AUTOOBSERVE_ACTOR,
    },
    folder::{Folder, FolderType},
    stream::StreamType,
};
use db::folders::FolderError;
use o2_enterprise::enterprise::autoobserve::ports::{AlertDef, Fires};

/// The enabled SQL alert `def` describes, with no owner and no destination.
pub(crate) fn alert_of(def: &AlertDef) -> anyhow::Result<Alert> {
    let stream_type = stream_type(def)?;
    let (operator, threshold) = match def.fires {
        Fires::RowsAtLeast(n) => (Operator::GreaterThanEquals, n),
        Fires::RowsBelow(n) => (Operator::LessThan, n),
    };
    let mut alert = Alert::default();
    alert.name = def.name.clone();
    alert.description = def.description.clone();
    alert.stream_type = stream_type;
    alert.stream_name = def.stream_name.clone();
    alert.enabled = true;
    alert.query_condition = QueryCondition {
        query_type: QueryType::SQL,
        sql: Some(def.sql.clone()),
        ..Default::default()
    };
    // `period` and `silence` are minutes; `frequency` is seconds.
    alert.trigger_condition = TriggerCondition {
        period: (def.period_s / 60).max(1),
        operator,
        threshold,
        frequency: def.frequency_s,
        frequency_type: FrequencyType::Minutes,
        silence: def.silence_s / 60,
        ..Default::default()
    };
    alert.last_edited_by = Some(AUTOOBSERVE_ACTOR.to_string());
    Ok(alert)
}

pub(crate) fn stream_type(def: &AlertDef) -> anyhow::Result<StreamType> {
    Ok(match def.stream_type.as_str() {
        "logs" => StreamType::Logs,
        "metrics" => StreamType::Metrics,
        "traces" => StreamType::Traces,
        other => anyhow::bail!("alert {}: unsupported stream type {other}", def.name),
    })
}

/// The org's alert folder with this display name, found or created like RED insights' folder.
pub(crate) async fn folder(org_id: &str, name: &str, description: &str) -> anyhow::Result<String> {
    match db::folders::get_folder_by_name(org_id, name, FolderType::Alerts).await {
        Ok(folder) => return Ok(folder.folder_id),
        Err(FolderError::NotFound) => {}
        Err(e) => return Err(e.into()),
    }
    let folder = Folder {
        folder_id: String::new(),
        name: name.to_string(),
        description: description.to_string(),
        icon: None,
    };
    match db::folders::save_folder(org_id, folder, FolderType::Alerts, false).await {
        Ok(folder) => Ok(folder.folder_id),
        // Taken by another run, or by a folder that differs only in letter case: reuse it.
        Err(FolderError::FolderNameAlreadyExists) => {
            infra::table::folders::get_by_name_any_case(org_id, name, FolderType::Alerts)
                .await?
                .map(|folder| folder.folder_id)
                .ok_or_else(|| anyhow::anyhow!("folder {name} vanished after a name clash"))
        }
        Err(e) => Err(e.into()),
    }
}

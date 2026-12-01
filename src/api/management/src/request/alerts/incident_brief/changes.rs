// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

use std::collections::BTreeSet;

use common::meta::incidents_v2::incidents_v2_enabled;
use config::meta::alerts::what_changed::{ChangeRow, WhatChanged};
use infra::table::incident_integrations;
use openobserve_core::alerts::what_changed::{
    self, CHANGE_LOOKBACK_US, ChangeScope, ChangeWindow, PreparedRead,
};

use super::{HiddenSection, Onset};

pub(super) async fn prepare(
    org: &str,
    viewer: &str,
    scope: &ChangeScope,
    services: &[String],
    onset: &Onset,
    now: i64,
) -> PreparedRead {
    let window = ChangeWindow {
        start_us: onset.at.saturating_sub(CHANGE_LOOKBACK_US),
        end_us: now,
        onset_us: onset.at,
        evaluation_period_secs: onset.precision_secs.saturating_sub(60),
    };
    what_changed::prepare(org, viewer, window, services, scope).await
}

pub(super) async fn read(
    org: &str,
    prepared: PreparedRead,
    hidden: &mut Vec<HiddenSection>,
    raw_limit: &BTreeSet<String>,
    creators_read: bool,
) -> WhatChanged {
    let mut changes = prepared.read_with_raw_limit(Some(raw_limit)).await;
    fill_creators(org, creators_read, &mut changes.changes).await;
    hidden.extend(
        changes
            .coverage
            .unreadable_streams
            .iter()
            .filter_map(|source| {
                let (stream_type, stream) = source.split_once('/')?;
                Some(HiddenSection {
                    section: "changes",
                    stream_type: stream_type.to_string(),
                    stream: stream.to_string(),
                })
            }),
    );
    changes
}

pub(super) async fn may_read_creators(org: &str, viewer: &str) -> bool {
    incidents_v2_enabled()
        && openobserve_core::auth::check_permissions(
            org,
            org,
            viewer,
            "incident_integrations",
            "LIST",
            None,
            true,
            false,
            false,
        )
        .await
}

pub(super) async fn fill_creators(org: &str, creators_read: bool, changes: &mut [ChangeRow]) {
    if !creators_read || !incidents_v2_enabled() {
        return;
    }
    let ids = changes
        .iter()
        .filter_map(|change| change.integration_id.as_deref())
        .collect::<BTreeSet<_>>();
    if ids.is_empty() {
        return;
    }
    match incident_integrations::change_event_creators(org, ids).await {
        Ok(creators) => {
            for change in changes {
                change.integration_created_by = change
                    .integration_id
                    .as_ref()
                    .and_then(|id| creators.get(id))
                    .cloned();
            }
        }
        Err(error) => log::warn!("[incident brief] {org} change creators: {error}"),
    }
}

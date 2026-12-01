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

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::incident_chat::Facts;

pub const TEAMS_CONNECT_TOKEN_TTL_US: i64 = 15 * 60 * 1_000_000;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct TeamsConversationRef {
    pub service_url: String,
    pub conversation_id: String,
    pub tenant_id: String,
    pub bot_id: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TeamsStatusState {
    NotConfigured,
    ConsentNeeded,
    Connected,
    Disabled,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct TeamsStatus {
    pub state: TeamsStatusState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tenant_id: Option<String>,
    pub bot_app_id: String,
    pub channels: Vec<TeamsChannel>,
    pub package_url: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TeamsChannelState {
    Active,
    Removed,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct TeamsChannel {
    pub team_id: String,
    pub team_name: String,
    pub conversation_name: String,
    pub state: TeamsChannelState,
    pub connected_at: i64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct ConsentStartResponse {
    pub url: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct ConnectRequest {
    pub token: String,
    pub team_id: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct ConnectResponse {
    pub team_id: String,
    pub conversation_name: String,
}

#[derive(Debug, Deserialize)]
pub struct TeamsConsentCallback {
    pub state: String,
    pub tenant: Option<String>,
    pub admin_consent: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug)]
pub struct TeamsApiError {
    pub status: u16,
    pub message: String,
}

#[derive(Debug)]
pub struct TeamsInboundReply {
    pub status: u16,
    pub body: Option<serde_json::Value>,
}

#[derive(Debug)]
pub struct TeamsCardInput<'a> {
    pub org: &'a str,
    pub incident_id: &'a str,
    pub last_rendered_n: i64,
    pub action: TeamsCardAction<'a>,
}

#[derive(Debug)]
pub enum TeamsCardAction<'a> {
    Render {
        facts: &'a Facts,
        owner_team_id: Option<&'a str>,
    },
    Restrict {
        link: &'a str,
    },
}

#[derive(Debug)]
pub enum TeamsCardOutcome {
    Unchanged,
    Created {
        target: TeamsCardTarget,
        activity_id: String,
    },
    Updated,
    Detached {
        target: TeamsCardTarget,
        reason: String,
    },
}

#[derive(Debug)]
pub struct TeamsCardTarget {
    pub installation_id: String,
    pub conversation_id: String,
    pub conversation_name: String,
}

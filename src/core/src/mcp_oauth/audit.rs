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

//! MCP OAuth events that no audited HTTP call carries: an info line always, and an audit record
//! while audit is on. Admin APIs and `/mcp` tool calls name theirs through the audit middleware.

use std::net::IpAddr;

/// The records written, so a test can read them without an audit store.
#[cfg(test)]
pub(crate) static RECORDED: parking_lot::Mutex<Vec<String>> = parking_lot::Mutex::new(Vec::new());

/// The call an event happened on and the status that answers it.
#[derive(Clone, Copy, Debug)]
pub struct Call<'a> {
    pub path: &'a str,
    pub code: u16,
    pub ip: Option<IpAddr>,
    pub user_agent: Option<&'a str>,
}

/// `event org={org} user={user_id} {detail}`, with the answer's status in the log.
pub async fn record(call: Call<'_>, event: &str, org: &str, user_id: &str, detail: &str) {
    let line = line(event, org, user_id, detail);
    log::info!("[MCP_OAUTH] {line} status={}", call.code);
    #[cfg(test)]
    RECORDED.lock().push(format!("{line} {call:?}"));
    #[cfg(feature = "enterprise")]
    write(call, org, user_id, line).await;
}

/// The info line alone, for an event whose audit record the middleware already writes.
pub fn log_only(event: &str, org: &str, user_id: &str, detail: &str) {
    log::info!("[MCP_OAUTH] {}", line(event, org, user_id, detail));
}

/// The admin API's name for one action, which the handler hands the audit middleware.
pub fn grant_revoked(user_id: &str, grant_id: &str, reason: &str) -> String {
    format!("mcp_grant_revoked user={user_id} grant={grant_id} reason={reason}")
}

pub fn grant_narrowed(user_id: &str, grant_id: &str, reason: &str) -> String {
    format!("mcp_grant_narrowed user={user_id} grant={grant_id} access=read reason={reason}")
}

/// An admin's read-only limit on every app of one person, set or lifted.
pub fn person_limited(user_id: &str, on: bool) -> String {
    format!("mcp_person_read_only user={user_id} on={on}")
}

pub fn grants_revoked_all(user_id: Option<&str>) -> String {
    match user_id {
        Some(user_id) => format!("mcp_grants_revoked_all user={user_id}"),
        None => "mcp_grants_revoked_all".to_string(),
    }
}

pub fn policy_changed(from: &str, to: &str) -> String {
    format!("mcp_policy_changed from {from} to {to}")
}

pub fn blocked_domains_changed(added: &[&str], removed: &[&str]) -> String {
    let names = |domains: &[&str]| match domains {
        [] => "none".to_string(),
        domains => domains.join(","),
    };
    format!(
        "mcp_policy_changed blocked_domains added={} removed={}",
        names(added),
        names(removed)
    )
}

pub fn tool_call(tool: &str, grant_key: &str, client_id: &str) -> String {
    let grant = super::grant_parts(grant_key).map_or(grant_key, |(_, _, id)| id);
    format!("mcp_tool_call tool={tool} grant={grant} client={client_id}")
}

pub fn service_account_tool_call(tool: &str, email: &str) -> String {
    format!("mcp_tool_call tool={tool} account={email}")
}

fn line(event: &str, org: &str, user_id: &str, detail: &str) -> String {
    if detail.is_empty() {
        format!("{event} org={org} user={user_id}")
    } else {
        format!("{event} org={org} user={user_id} {detail}")
    }
}

#[cfg(feature = "enterprise")]
async fn write(call: Call<'_>, org: &str, user_id: &str, line: String) {
    use o2_enterprise::enterprise::common::{
        auditor::{AuditMessage, Protocol, ResponseMeta},
        config::get_config,
    };

    if !get_config().common.audit_enabled {
        return;
    }
    // The record names the person; a lookup failure still records the event under the id.
    let user_email = match infra::table::users::find_by_id(user_id).await {
        Ok(Some(user)) => user.email,
        _ => user_id.to_string(),
    };
    audit::audit(AuditMessage {
        login_ip: call.ip.map(|ip| ip.to_string()),
        user_agent: call.user_agent.map(str::to_string),
        user_email,
        org_id: org.to_string(),
        _timestamp: config::utils::time::now_micros(),
        protocol: Protocol::Http,
        response_meta: ResponseMeta {
            http_method: "POST".to_string(),
            http_path: call.path.to_string(),
            http_body: String::new(),
            http_query_params: String::new(),
            http_response_code: call.code,
            error_msg: None,
            trace_id: None,
        },
        delegated: None,
        mobile: None,
        fleet_id: None,
        target: Some(line),
        v2: Default::default(),
    })
    .await;
}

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

//! MCP policy writes. Each one reaches the other regions through the SSO outbox, where it merges
//! by the larger `at`; cut-offs are written even while MCP OAuth is off.

use infra::mcp_oauth::{
    ALL_USERS, grant,
    policy::{self, BLOCKED_DOMAINS_KEY, Switch},
};

use crate::sso_outbox::{Noted, note_in_transaction, write_then_send};

pub async fn put_switch(org: &str, switch: Switch, on: bool, now: i64) -> anyhow::Result<i64> {
    let key = policy::switch_key(org, switch)?;
    write_then_send(&key, || async {
        Ok(policy::put_switch(org, switch, on, now).await?)
    })
    .await
}

pub async fn put_read_only(org: &str, email: &str, on: bool, now: i64) -> anyhow::Result<i64> {
    let key = policy::read_only_key(org, email)?;
    write_then_send(&key, || async {
        Ok(policy::put_read_only(org, email, on, now).await?)
    })
    .await
}

/// `subject` is a user's email, or `_all` for every user in `org`.
pub async fn bump_not_before(org: &str, subject: &str, now: i64) -> anyhow::Result<i64> {
    let key = policy::not_before_key(org, subject)?;
    write_then_send(&key, || async {
        Ok(policy::bump_not_before(org, subject, now).await?)
    })
    .await
}

/// The cut-off of `email` in every org, so revoking a deleted user needs no membership read.
pub async fn revoke_user_everywhere(email: &str, now: i64) -> anyhow::Result<()> {
    let key = policy::user_cut_off_key(email)?;
    write_then_send(&key, || async {
        Ok(policy::bump_user_cut_off(email, now).await?)
    })
    .await?;
    Ok(())
}

/// Like `revoke_user_everywhere` for a person who stays: a new sign-in may connect apps at once.
pub async fn revoke_sign_ins(email: &str, now: i64) -> anyhow::Result<()> {
    let key = policy::user_cut_off_key(email)?;
    write_then_send(&key, || async {
        Ok(policy::cut_off_user(email, now).await?)
    })
    .await?;
    Ok(())
}

/// The outbox entry for the user-wide cut-off that a delete of `email`'s row writes in its
/// transaction; `None` when nothing replicates.
pub fn cut_off_entry_on_delete(email: &str) -> anyhow::Result<Option<Noted>> {
    note_in_transaction(&policy::user_cut_off_key(email)?)
}

pub async fn put_blocked_domains(domains: &[String], now: i64) -> anyhow::Result<i64> {
    write_then_send(BLOCKED_DOMAINS_KEY, || async {
        Ok(policy::put_blocked_domains(domains, now).await?)
    })
    .await
}

/// The cut-off, by email, goes first, so a grant the prefix delete misses reads as cut off. The
/// delete needs this region's `user_id`, runs even when the cut-off fails, and spares later grants.
pub async fn revoke_user(
    org: &str,
    email: &str,
    user_id: Option<&str>,
    now: i64,
) -> anyhow::Result<()> {
    let cut_off = bump_not_before(org, email, now).await;
    let deleted = match user_id {
        Some(user_id) => grant::delete_user_grants(org, user_id, now).await,
        None => Ok(()),
    };
    cut_off?;
    Ok(deleted?)
}

/// Like `revoke_user`, for every user of `org`.
pub async fn revoke_org(org: &str, now: i64) -> anyhow::Result<()> {
    let cut_off = bump_not_before(org, ALL_USERS, now).await;
    let deleted = grant::delete_org_grants(org, now).await;
    cut_off?;
    Ok(deleted?)
}

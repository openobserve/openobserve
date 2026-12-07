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

//! The two emails consent and redeem send to the person (§7 "Email"); never to org admins.

use config::{SMTP_CLIENT, get_config};
use lettre::{AsyncTransport, Message, message::SinglePart};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NoticeKind {
    /// Every `full` and `continue` consent.
    NewGrant { read_only: bool },
    /// A code redeemed, with the "another machine" choice, from outside the consenting network.
    RemoteRedeem { ip: String, at: i64 },
}

/// One email, built where the event happens and sent after the response.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Notice {
    pub kind: NoticeKind,
    pub to: String,
    pub app: String,
    pub org: String,
    pub grant_id: String,
    pub region: String,
}

impl Notice {
    pub fn event(&self) -> &'static str {
        match self.kind {
            NoticeKind::NewGrant { .. } => "mcp_new_grant",
            NoticeKind::RemoteRedeem { .. } => "mcp_remote_redeem",
        }
    }
}

/// `web_base` is this region's `{web_url}{base_uri}`. Without SMTP the email is skipped and logged.
pub async fn send(notice: Notice, web_base: String) {
    let cfg = get_config();
    let Some(client) = SMTP_CLIENT.as_ref().filter(|_| cfg.smtp.smtp_enabled) else {
        log::info!(
            "[MCP_OAUTH] {} email skipped: SMTP is not configured",
            notice.event()
        );
        return;
    };
    let org_name = crate::organization::get_org(&notice.org)
        .await
        .map_or_else(|| notice.org.clone(), |org| org.name);
    let built = (|| -> anyhow::Result<Message> {
        let mut email = Message::builder()
            .from(cfg.smtp.smtp_from_email.parse()?)
            .to(notice.to.parse()?)
            .subject(subject(&notice));
        if !cfg.smtp.smtp_reply_to.is_empty() {
            email = email.reply_to(cfg.smtp.smtp_reply_to.parse()?);
        }
        Ok(email.singlepart(SinglePart::html(body(&notice, &org_name, &web_base)))?)
    })();
    let sent = match built {
        Ok(email) => client
            .send(email)
            .await
            .map(|_| ())
            .map_err(anyhow::Error::from),
        Err(e) => Err(e),
    };
    match sent {
        Ok(()) => log::info!("[MCP_OAUTH] {} email sent", notice.event()),
        Err(e) => log::error!("[MCP_OAUTH] {} email failed: {e}", notice.event()),
    }
}

fn subject(notice: &Notice) -> String {
    match notice.kind {
        NoticeKind::NewGrant { read_only: true } => {
            format!("{} can now read your OpenObserve data", notice.app)
        }
        NoticeKind::NewGrant { read_only: false } => {
            format!(
                "{} can now read and change your OpenObserve data",
                notice.app
            )
        }
        NoticeKind::RemoteRedeem { .. } => {
            format!("{} connected from another network", notice.app)
        }
    }
}

fn body(notice: &Notice, org_name: &str, web_base: &str) -> String {
    let app = escape(&notice.app);
    let org = escape(org_name);
    let region = escape(&notice.region);
    let org_query: String = url::form_urlencoded::byte_serialize(notice.org.as_bytes()).collect();
    let link = escape(&format!(
        "{}/web/connected-apps?org_identifier={org_query}&revoke={}",
        web_base.trim_end_matches('/'),
        notice.grant_id
    ));
    let event = match &notice.kind {
        NoticeKind::NewGrant { read_only } => {
            let access = if *read_only { "Read only" } else { "Your role" };
            format!(
                "<p>You allowed <b>{app}</b> to use <b>{org}</b> in region {region} as you, until you revoke it or after 90 days without use (180 days at most).</p><p>Access: {access}</p>"
            )
        }
        NoticeKind::RemoteRedeem { ip, at } => {
            let when = chrono::DateTime::from_timestamp_micros(*at)
                .map_or_else(String::new, |at| at.to_rfc2822());
            format!(
                "<p><b>{app}</b> finished connecting to <b>{org}</b> in region {region} from {}, a network other than the one you approved it from, at {when}.</p>",
                escape(ip)
            )
        }
    };
    format!("{event}<p>If this wasn't you, revoke it: <a href=\"{link}\">{link}</a></p>")
}

/// Client names come from the client, so they are escaped before they reach HTML.
fn escape(text: &str) -> String {
    text.chars()
        .map(|c| match c {
            '&' => "&amp;".to_string(),
            '<' => "&lt;".to_string(),
            '>' => "&gt;".to_string(),
            '"' => "&quot;".to_string(),
            '\'' => "&#39;".to_string(),
            c => c.to_string(),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_email_states_access_and_an_escaped_revoke_link() {
        let new = |org: &str, kind| Notice {
            kind,
            to: "ada@example.com".to_string(),
            app: "Zed".to_string(),
            org: org.to_string(),
            grant_id: "g1".to_string(),
            region: "us1".to_string(),
        };
        let remote = NoticeKind::RemoteRedeem {
            ip: "203.0.113.9".to_string(),
            at: 0,
        };
        let read_only = NoticeKind::NewGrant { read_only: true };
        let role = NoticeKind::NewGrant { read_only: false };
        for (notice, web_base, link, access) in [
            (
                new("default", read_only),
                "https://o2.example",
                "https://o2.example/web/connected-apps?org_identifier=default&amp;revoke=g1",
                Some("Access: Read only"),
            ),
            (
                new("default", role),
                "https://o2.example",
                "https://o2.example/web/connected-apps?org_identifier=default&amp;revoke=g1",
                Some("Access: Your role"),
            ),
            (
                new("acme & co/1", remote),
                "https://o2.example/base/",
                "https://o2.example/base/web/connected-apps?org_identifier=acme+%26+co%2F1&amp;revoke=g1",
                None,
            ),
        ] {
            let html = body(&notice, "Acme", web_base);
            let anchor = format!("<a href=\"{link}\">{link}</a>");
            assert!(html.contains(&anchor), "{html}");
            assert_eq!(html.contains("Access: "), access.is_some(), "{html}");
            assert!(access.is_none_or(|access| html.contains(access)), "{html}");
        }
    }
}

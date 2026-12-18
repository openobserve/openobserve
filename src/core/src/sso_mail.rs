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

//! The emails an SSO sign-in method change sends: the code that proves the email, and the notice
//! that a method was added.

use config::{SMTP_CLIENT, get_config, utils::time::now_micros};
use lettre::{
    AsyncTransport, Message,
    message::{Attachment, MultiPart, SinglePart, header::ContentType},
};

use crate::alerts::notifications::render::markdown::escape_html;

/// The code email for one attempt; every value is escaped when the body is built.
pub struct CodeMail<'a> {
    pub to: &'a str,
    pub code: &'a str,
    pub lifetime: &'a str,
    pub at: i64,
    pub user_agent: &'a str,
    /// The host the sign-in came through, from `site_of`.
    pub site: &'a str,
    pub purpose: CodeFor<'a>,
}

impl CodeMail<'_> {
    pub fn subject(&self) -> String {
        match self.purpose {
            CodeFor::Join(org) => format!("Your code to join {org} on OpenObserve"),
            CodeFor::SignUp => "Your code to finish signing up for OpenObserve".to_string(),
            CodeFor::NewMethod => {
                "Your code to add a new way to sign in to OpenObserve".to_string()
            }
        }
    }

    /// The body never holds a link: the code is typed into the browser that asked for it.
    pub fn body(&self) -> String {
        let to = escape_html(self.to);
        let (heading, lead, again) = match self.purpose {
            CodeFor::Join(org) => (
                format!("Join {}", escape_html(org)),
                para(&format!("Enter this code to join {}.", escape_html(org))),
                "If it expires, request a new code from the invitation.",
            ),
            CodeFor::SignUp => (
                "Confirm your email".to_string(),
                para(&format!("Someone is signing up for OpenObserve with {to}."))
                    + &para(
                        "Enter this code on the page where you were signing up to confirm your email:",
                    ),
                "If it expires, sign in again the same way to get a new one.",
            ),
            CodeFor::NewMethod => (
                "Confirm a new way to sign in".to_string(),
                para(&format!(
                    "Someone is adding a new way to sign in to the OpenObserve account for {to}."
                )) + &para("Enter this code on the page where you were signing in:"),
                "If it expires, sign in again the same way to get a new one.",
            ),
        };
        let rows: String = [
            ("URL", self.site.to_string()),
            ("When", when_text(self.at)),
            ("Browser", browser_of(self.user_agent)),
        ]
        .iter()
        .map(|(label, value)| {
            format!(
                "<tr><td class=\"o2-muted\" style=\"padding:2px 16px 2px 0;color:#6b7280\">{label}\
                 </td><td class=\"o2-text\" style=\"color:#111827\">{}</td></tr>",
                escape_html(value)
            )
        })
        .collect();
        let code = spaced(self.code);
        let lifetime = escape_html(self.lifetime);
        format!(
            "<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\">\
             <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\
             <meta name=\"color-scheme\" content=\"light dark\">\
             <meta name=\"supported-color-schemes\" content=\"light dark\">{DARK_CSS}</head>\
             <body class=\"o2-body\" style=\"margin:0;padding:0;background-color:#f4f5f7\">\
             <div style=\"display:none;max-height:0;overflow:hidden;mso-hide:all\">{code} is your \
             OpenObserve code. It expires in {lifetime}.</div>\
             <table role=\"presentation\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" \
             border=\"0\" class=\"o2-body\" style=\"background-color:#f4f5f7\"><tr>\
             <td align=\"center\" style=\"padding:32px 16px\">\
             <table role=\"presentation\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" \
             border=\"0\" class=\"o2-card\" style=\"max-width:480px;background-color:#ffffff;\
             border:1px solid #e5e7eb;border-radius:12px;font-family:{FONT};text-align:left\">\
             <tr><td style=\"padding:32px 32px 8px\">\
             <img src=\"cid:logo-light.png\" width=\"158\" height=\"31\" alt=\"OpenObserve\" \
             class=\"o2-logo-light\" style=\"display:block;border:0\">\
             <img src=\"cid:logo-dark.png\" width=\"158\" height=\"31\" alt=\"OpenObserve\" \
             class=\"o2-logo-dark\" style=\"display:none;max-height:0;overflow:hidden;\
             mso-hide:all;border:0\"></td></tr>\
             <tr><td style=\"padding:24px 32px 0\"><h1 class=\"o2-text\" style=\"margin:0 0 12px;\
             font-size:22px;line-height:28px;font-weight:600;color:#111827\">{heading}</h1>{lead}\
             </td></tr>\
             <tr><td style=\"padding:12px 32px 24px\"><div class=\"o2-code\" \
             style=\"background-color:#f3f4f6;border-radius:8px;padding:16px;text-align:center;\
             font-family:'SF Mono',Menlo,Consolas,'Courier New',monospace;font-size:32px;\
             line-height:40px;font-weight:700;letter-spacing:8px;color:#111827\">{code}</div>\
             </td></tr>\
             <tr><td style=\"padding:0 32px\">{expiry}<table role=\"presentation\" \
             cellpadding=\"0\" cellspacing=\"0\" border=\"0\" style=\"margin:0 0 12px;\
             font-size:13px;line-height:20px\">{rows}</table>{share}{ignore}</td></tr>\
             <tr><td style=\"padding:0 0 20px\"></td></tr></table>\
             <p class=\"o2-muted\" style=\"margin:16px 0 0;font-family:{FONT};font-size:12px;\
             line-height:18px;color:#9ca3af\">OpenObserve</p></td></tr></table></body></html>",
            expiry = muted(&format!(
                "This code expires in {lifetime} and works only in the browser that asked for it. \
                 {again}"
            )),
            share = para("<b>Never share this code.</b> OpenObserve will never ask you for it."),
            ignore = muted("If this wasn't you, ignore this email. Nothing changes."),
        )
    }
}

/// What a code email asks its reader to confirm.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CodeFor<'a> {
    /// A new way to sign in to an existing account.
    NewMethod,
    /// The email of a first sign-up, before any account holds it.
    SignUp,
    /// Joining the org an invite accepted in the app names; that code only proves the email.
    Join(&'a str),
}

/// How a new sign-in method was added, as the notice names it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AddedHow {
    Code,
    Allowed,
    Admin,
}

impl AddedHow {
    fn text(self) -> &'static str {
        match self {
            Self::Code => "Confirmed with a code sent to this email",
            Self::Allowed => "Allowed by an administrator",
            Self::Admin => "Added by an administrator",
        }
    }
}

/// Sends the code email; the error says why, never the code.
pub async fn send_code(mail: &CodeMail<'_>) -> anyhow::Result<()> {
    send(mail.to, &mail.subject(), mail.body(), true).await
}

/// Tells the account a sign-in method was added, in the background and only while email works;
/// a failed send is logged and never undoes the binding.
pub fn notify_method_added(
    email: &str,
    connector_id: &str,
    how: AddedHow,
    user_agent: Option<&str>,
) {
    if !config::meta::sso::email_links_available() {
        return;
    }
    let (email, connector_id) = (email.to_string(), connector_id.to_string());
    let user_agent = user_agent.map(str::to_string);
    tokio::spawn(async move {
        let (subject, body) = method_added_email(&email, now_micros(), how, user_agent.as_deref());
        let sent = send(&email, subject, body, false).await;
        if let Err(e) = &sent {
            log::warn!("[SSO] the notice that {connector_id} was added failed to send: {e}");
        }
        config::meta::sso::note_email_link_delivery(sent.is_ok());
    });
}

/// Whether a code's binding adds a method: a new pair, or one a refused sign-in left unsettled;
/// an identity already bound to the account adds nothing to tell.
pub fn code_adds_method(held: Option<db::sso_binding::BindingState>) -> bool {
    held.is_none_or(|state| state == db::sso_binding::BindingState::Provisional)
}

/// The "New sign-in method added" email; the browser row only for a change made in the user's
/// own browser.
pub fn method_added_email(
    to: &str,
    at: i64,
    how: AddedHow,
    user_agent: Option<&str>,
) -> (&'static str, String) {
    let mut rows = vec![("When", when_text(at)), ("How", how.text().to_string())];
    if let Some(user_agent) = user_agent {
        rows.push(("Browser", browser_of(user_agent)));
    }
    let body = format!(
        "<p>A new way to sign in was added to the OpenObserve account for {to}.</p>\
         {rows}<p>You can still sign in the way you did before.</p><p>If this wasn't you, \
         contact your administrator.</p>",
        to = escape_html(to),
        rows = details(&rows),
    );
    ("New sign-in method added to your OpenObserve account", body)
}

/// "Chrome on macOS" from a User-Agent; tokens are checked most specific first, since most
/// browsers also name the ones they derive from.
pub fn browser_of(user_agent: &str) -> String {
    const BROWSERS: [(&str, &str); 7] = [
        ("Edg", "Edge"),
        ("OPR/", "Opera"),
        ("Firefox/", "Firefox"),
        ("FxiOS/", "Firefox"),
        ("CriOS/", "Chrome"),
        ("Chrome/", "Chrome"),
        ("Safari/", "Safari"),
    ];
    const SYSTEMS: [(&str, &str); 7] = [
        ("iPhone", "iOS"),
        ("iPad", "iPadOS"),
        ("Android", "Android"),
        ("CrOS", "ChromeOS"),
        ("Windows", "Windows"),
        ("Mac OS X", "macOS"),
        ("Linux", "Linux"),
    ];
    let find = |names: &[(&str, &'static str)]| {
        names
            .iter()
            .find(|(token, _)| user_agent.contains(token))
            .map(|(_, name)| *name)
    };
    match (find(&BROWSERS), find(&SYSTEMS)) {
        (Some(browser), Some(system)) => format!("{browser} on {system}"),
        (Some(browser), None) => browser.to_string(),
        (None, Some(system)) => format!("A browser on {system}"),
        (None, None) => "Unknown browser".to_string(),
    }
}

/// Plain host and port of `ZO_WEB_URL`, so the email names its environment without a link.
pub fn site_of(web_url: &str) -> String {
    match url::Url::parse(web_url) {
        Ok(url) => match (url.host_str(), url.port()) {
            (Some(host), Some(port)) => format!("{host}:{port}"),
            (Some(host), None) => host.to_string(),
            _ => web_url.to_string(),
        },
        Err(_) => web_url.trim_end_matches('/').to_string(),
    }
}

/// "28 Nov 2026, 10:42 UTC".
pub fn when_text(at: i64) -> String {
    chrono::DateTime::from_timestamp_micros(at)
        .map(|at| at.format("%-d %b %Y, %H:%M UTC").to_string())
        .unwrap_or_default()
}

/// The HTML with both logos inside the message: mail apps block remote images and SVG.
fn with_logos(html: String) -> MultiPart {
    let png = ContentType::parse("image/png").expect("static content type");
    MultiPart::related()
        .singlepart(SinglePart::html(html))
        .singlepart(
            Attachment::new_inline("logo-light.png".to_string())
                .body(LOGO_LIGHT.to_vec(), png.clone()),
        )
        .singlepart(
            Attachment::new_inline("logo-dark.png".to_string()).body(LOGO_DARK.to_vec(), png),
        )
}

static LOGO_LIGHT: &[u8] = include_bytes!("sso_mail/logo-light.png");
static LOGO_DARK: &[u8] = include_bytes!("sso_mail/logo-dark.png");

async fn send(
    to: &str,
    subject: impl Into<String>,
    body: String,
    logos: bool,
) -> anyhow::Result<()> {
    let conf = get_config();
    let mut message = Message::builder()
        .from(conf.smtp.smtp_from_email.parse()?)
        .to(to.parse()?)
        .subject(subject);
    if !conf.smtp.smtp_reply_to.is_empty() {
        message = message.reply_to(conf.smtp.smtp_reply_to.parse()?);
    }
    let message = if logos {
        message.multipart(with_logos(body))?
    } else {
        message.singlepart(SinglePart::html(body))?
    };
    let client = SMTP_CLIENT
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("no SMTP client"))?;
    client.send(message).await?;
    Ok(())
}

fn details(rows: &[(&str, String)]) -> String {
    let rows: String = rows
        .iter()
        .map(|(label, value)| {
            format!(
                "<tr><td style=\"padding:2px 16px 2px 0;color:#6b7280\">{label}</td><td>{}</td></tr>",
                escape_html(value)
            )
        })
        .collect();
    format!("<table>{rows}</table>")
}

const FONT: &str = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

/// Dark-mode colors and the logo swap; mail apps that ignore it keep the light card.
const DARK_CSS: &str = "<style>:root{color-scheme:light dark;supported-color-schemes:light dark}\
@media (prefers-color-scheme:dark){.o2-body{background-color:#121212!important}\
.o2-card{background-color:#1e1e1e!important;border-color:#333333!important}\
.o2-text{color:#f3f4f6!important}.o2-muted{color:#9ca3af!important}\
.o2-code{background-color:#2a2a2a!important;color:#ffffff!important}\
.o2-logo-light{display:none!important}\
.o2-logo-dark{display:block!important;max-height:none!important;overflow:visible!important}}\
</style>";

fn para(html: &str) -> String {
    format!(
        "<p class=\"o2-text\" style=\"margin:0 0 12px;font-size:15px;line-height:22px;\
         color:#374151\">{html}</p>"
    )
}

fn muted(html: &str) -> String {
    format!(
        "<p class=\"o2-muted\" style=\"margin:0 0 12px;font-size:13px;line-height:20px;\
         color:#6b7280\">{html}</p>"
    )
}

/// "482 913": two groups of three read easily across devices.
fn spaced(code: &str) -> String {
    let (head, tail) = code.split_at(code.len().min(3));
    escape_html(&format!("{head} {tail}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: i64 = 1_795_862_520_000_000;
    const CHROME_MAC: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 \
                              (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

    #[test]
    fn the_code_email_names_the_attempt_and_holds_no_link() {
        for (purpose, subject, heading, lead, again) in [
            (
                CodeFor::NewMethod,
                "Your code to add a new way to sign in to OpenObserve",
                ">Confirm a new way to sign in</h1>",
                "Someone is adding a new way to sign in to the OpenObserve account for a&amp;b@x.io.",
                "If it expires, sign in again the same way to get a new one.",
            ),
            (
                CodeFor::SignUp,
                "Your code to finish signing up for OpenObserve",
                ">Confirm your email</h1>",
                "Someone is signing up for OpenObserve with a&amp;b@x.io.",
                "If it expires, sign in again the same way to get a new one.",
            ),
            (
                CodeFor::Join("A&B <Corp>"),
                "Your code to join A&B <Corp> on OpenObserve",
                ">Join A&amp;B &lt;Corp&gt;</h1>",
                "Enter this code to join A&amp;B &lt;Corp&gt;.</p>",
                "If it expires, request a new code from the invitation.",
            ),
        ] {
            let mail = CodeMail {
                to: "a&b@x.io",
                code: "482913",
                lifetime: "15 minutes",
                at: AT,
                user_agent: CHROME_MAC,
                site: "o2.example.com",
                purpose,
            };
            let body = mail.body();
            assert_eq!(mail.subject(), subject);
            let new_method = purpose == CodeFor::NewMethod;
            assert_eq!(body.contains("Someone is adding"), new_method, "{body}");
            for want in [
                heading,
                lead,
                ">482 913</div>",
                "cid:logo-light.png",
                "cid:logo-dark.png",
                "prefers-color-scheme:dark",
                "This code expires in 15 minutes and works only in the browser that asked for it.",
                again,
                ">URL</td><td class=\"o2-text\" style=\"color:#111827\">o2.example.com</td>",
                "28 Nov 2026, 10:42 UTC",
                "Chrome on macOS",
                "<b>Never share this code.</b> OpenObserve will never ask you for it.",
                "If this wasn't you, ignore this email. Nothing changes.",
            ] {
                assert!(body.contains(want), "{want}: {body}");
            }
            for absent in ["href", "{option}", "Sign-in option", "You already sign in"] {
                assert!(!body.contains(absent), "{absent}: {body}");
            }
        }
    }

    #[test]
    fn the_code_email_carries_both_logos_inline() {
        let raw = String::from_utf8(with_logos("<p>x</p>".to_string()).formatted()).unwrap();
        for want in [
            "multipart/related",
            "text/html",
            "Content-ID: <logo-light.png>",
            "Content-ID: <logo-dark.png>",
            "Content-Disposition: inline",
        ] {
            assert!(raw.contains(want), "{want}");
        }
    }

    #[test]
    fn the_site_is_the_web_url_host_without_scheme_or_path() {
        for (web_url, site) in [
            ("https://cloud.example.com", "cloud.example.com"),
            ("https://cloud.example.com/", "cloud.example.com"),
            ("http://localhost:5080", "localhost:5080"),
            ("https://o2.example.com:8443/base/", "o2.example.com:8443"),
            ("not a url/", "not a url"),
        ] {
            assert_eq!(site_of(web_url), site, "{web_url}");
        }
    }

    #[test]
    fn the_added_email_says_how_and_whom_to_contact() {
        for (how, user_agent, want, browser) in [
            (
                AddedHow::Code,
                Some(CHROME_MAC),
                "Confirmed with a code sent to this email",
                true,
            ),
            (
                AddedHow::Allowed,
                None,
                "Allowed by an administrator",
                false,
            ),
            (AddedHow::Admin, None, "Added by an administrator", false),
        ] {
            let (subject, body) = method_added_email("a@x.io", AT, how, user_agent);
            assert_eq!(
                subject,
                "New sign-in method added to your OpenObserve account"
            );
            assert!(body.contains(want), "{body}");
            assert!(
                body.contains(
                    "A new way to sign in was added to the OpenObserve account for a@x.io."
                ),
                "{body}"
            );
            assert!(
                !body.contains("Sign-in method") && !body.contains('{'),
                "{body}"
            );
            assert_eq!(body.contains("Chrome on macOS"), browser, "{body}");
            assert!(body.contains("If this wasn't you, contact your administrator."));
        }

        use db::sso_binding::BindingState::{Bound, Provisional};
        #[rustfmt::skip]
        let codes = [
            ("a code binds a new identity", None, true),
            ("a code settles a refused sign-in's pair", Some(Provisional), true),
            ("an invite code for the identity already bound", Some(Bound), false),
        ];
        for (name, held, want) in codes {
            assert_eq!(code_adds_method(held), want, "{name}");
        }
    }

    #[test]
    fn a_user_agent_reads_as_browser_and_system() {
        for (user_agent, want) in [
            (CHROME_MAC, "Chrome on macOS"),
            (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0",
                "Edge on Windows",
            ),
            (
                "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
                "Safari on iOS",
            ),
            (
                "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36",
                "Chrome on Android",
            ),
            (
                "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
                "Firefox on Linux",
            ),
            ("curl/8.0", "Unknown browser"),
        ] {
            assert_eq!(browser_of(user_agent), want, "{user_agent}");
        }
    }
}

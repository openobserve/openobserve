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

//! The SMTP transport for every mail sender: the env-built client for a literal password, and on
//! enterprise builds the store-backed one for a `{{secrets.NAME}}` password.

use config::meta::secret_refs::has_ref_marker;
use lettre::{
    AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor,
    transport::smtp::response::Response,
};

/// Why a mail was not sent; it never holds the password.
#[derive(Debug, thiserror::Error)]
pub enum MailError {
    #[error("SMTP is not available")]
    Unavailable,
    #[error("Error sending email: {0}")]
    Send(#[from] lettre::transport::smtp::Error),
}

/// `None` when SMTP is off or cannot be built; a ref password on an OSS build is never sent.
pub async fn transport() -> Option<AsyncSmtpTransport<Tokio1Executor>> {
    #[cfg(feature = "enterprise")]
    {
        match o2_enterprise::enterprise::secret_store::platform::smtp_transport().await {
            Ok(transport) => transport,
            Err(error) => {
                log::error!("[SMTP] the platform secret behind ZO_SMTP_PASSWORD failed: {error}");
                None
            }
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        config::SMTP_CLIENT.clone()
    }
}

/// Sends `email` over [`transport`]; an authentication failure makes the next send fetch a
/// platform password again.
pub async fn send(email: Message) -> Result<Response, MailError> {
    let transport = transport().await.ok_or(MailError::Unavailable)?;
    let sent = transport.send(email).await;
    #[cfg(feature = "enterprise")]
    if let Err(e) = &sent
        && e.status()
            .is_some_and(|code| is_auth_failure(&code.to_string()))
    {
        o2_enterprise::enterprise::secret_store::platform::report_smtp_auth_failure();
    }
    Ok(sent?)
}

/// Whether mail can be sent at all, for status flags; it does not fetch the secret.
pub fn configured() -> bool {
    let cfg = config::get_config();
    if !cfg.smtp.smtp_enabled {
        return false;
    }
    if has_ref_marker(&cfg.smtp.smtp_password) {
        return cfg!(feature = "enterprise")
            && ref_password_sendable(&cfg.smtp.smtp_password, config::smtp_encryption(&cfg.smtp));
    }
    config::SMTP_CLIENT.is_some()
}

/// A ref password is sent only as one whole ref over implicit TLS or STARTTLS.
fn ref_password_sendable(password: &str, encryption: &str) -> bool {
    let whole_ref = config::meta::secret_refs::parse_refs(password)
        .is_ok_and(|tokens| matches!(tokens.as_slice(), [only] if only.start == 0 && only.end == password.len()));
    whole_ref && matches!(encryption, "ssltls" | "starttls")
}

/// SMTP replies that mean the server refused the login, not the message.
#[cfg(any(feature = "enterprise", test))]
fn is_auth_failure(code: &str) -> bool {
    matches!(code, "530" | "534" | "535")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_login_refusals_refetch_the_password() {
        for code in ["530", "534", "535"] {
            assert!(is_auth_failure(code), "{code}");
        }
        for code in ["250", "421", "450", "550", "554"] {
            assert!(!is_auth_failure(code), "{code}");
        }
    }

    #[test]
    fn a_ref_password_is_ready_only_when_it_could_be_sent() {
        assert!(ref_password_sendable("{{secrets.SMTP}}", "starttls"));
        assert!(ref_password_sendable("{{secrets.SMTP}}", "ssltls"));
        assert!(!ref_password_sendable("{{secrets.SMTP}}", ""));
        assert!(!ref_password_sendable("{{secrets.SMTP}}", "none"));
        assert!(!ref_password_sendable("{{secrets.SM TP}}", "starttls"));
        assert!(!ref_password_sendable("pw{{secrets.SMTP}}", "starttls"));
    }

    #[tokio::test]
    async fn mail_is_unavailable_while_smtp_is_off() {
        assert!(!config::get_config().smtp.smtp_enabled);
        let email = Message::builder()
            .from("o2@example.com".parse().unwrap())
            .to("dana@example.com".parse().unwrap())
            .subject("s")
            .body(String::from("b"))
            .unwrap();
        assert!(matches!(send(email).await, Err(MailError::Unavailable)));
        assert!(!configured());
    }
}

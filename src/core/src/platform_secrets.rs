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

//! Platform env credentials whose whole value may be `{{secrets.NAME}}`, a secret of `_meta`.
//! Enterprise builds resolve them at send time; OSS builds treat them as unset.

use std::fmt;

use config::meta::secret_refs::{Zeroizing, has_ref_marker};
use url::Url;

/// The store's code for a refused platform ref; never holds a value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlatformSecretError(pub String);

impl PlatformSecretError {
    /// A store outage or throttle, which a later attempt may get past.
    pub fn is_transient(&self) -> bool {
        matches!(
            self.0.as_str(),
            "fetch_failed:unavailable" | "fetch_failed:throttled"
        )
    }
}

impl fmt::Display for PlatformSecretError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for PlatformSecretError {}

/// The text to send to `to` for `env`, whose configured value is `configured`; formatting such as
/// `Basic` or `Bearer` stays with the caller.
pub async fn resolve(
    env: &str,
    configured: &str,
    to: &Url,
) -> Result<Zeroizing<String>, PlatformSecretError> {
    if !has_ref_marker(configured) {
        return Ok(Zeroizing::new(configured.to_string()));
    }
    #[cfg(feature = "enterprise")]
    {
        let value = o2_enterprise::enterprise::secret_store::platform::resolve_platform(env)
            .await
            .map_err(|e| PlatformSecretError(e.to_string()))?;
        let text = value
            .expose(to)
            .map_err(|e| PlatformSecretError(e.to_string()))?;
        Ok(Zeroizing::new(text.to_string()))
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (env, to);
        Err(PlatformSecretError("store_disabled".to_string()))
    }
}

/// Startup: checks this node's platform refs on enterprise builds, or logs each env var an OSS
/// build will treat as unset; then publishes whether mail can be sent.
pub fn start() {
    config::MAIL_READY.store(
        crate::mail::configured(),
        std::sync::atomic::Ordering::Relaxed,
    );
    #[cfg(feature = "enterprise")]
    {
        tokio::task::spawn(o2_enterprise::enterprise::secret_store::platform::run());
    }
    #[cfg(not(feature = "enterprise"))]
    for name in unresolved_env_refs(std::env::vars()) {
        log::error!(
            "{name} holds a secret reference; this build has no secret store, so it is unset"
        );
    }
}

/// Names of `ZO_`/`O2_` env vars whose value holds a ref.
#[cfg(not(feature = "enterprise"))]
fn unresolved_env_refs(vars: impl Iterator<Item = (String, String)>) -> Vec<String> {
    let mut names: Vec<String> = vars
        .filter(|(name, value)| {
            (name.starts_with("ZO_") || name.starts_with("O2_")) && has_ref_marker(value)
        })
        .map(|(name, _)| name)
        .collect();
    names.sort();
    names
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_literal_env_value_is_sent_as_is() {
        let to = Url::parse("https://usage.example.com/api").unwrap();
        let value = resolve("ZO_USAGE_REPORTING_CREDS", "Basic abc", &to)
            .await
            .unwrap();
        assert_eq!(value.as_str(), "Basic abc");
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn an_oss_build_never_sends_ref_text() {
        let to = Url::parse("https://usage.example.com/api").unwrap();
        let refused = resolve("ZO_USAGE_REPORTING_CREDS", "{{secrets.USAGE}}", &to).await;
        assert_eq!(refused, Err(PlatformSecretError("store_disabled".into())));
        let vars = [
            ("ZO_SMTP_PASSWORD", "{{secrets.SMTP}}"),
            ("ZO_SMTP_HOST", "mail.example.com"),
            ("HOME", "{{secrets.X}}"),
            ("O2_TELEPHONY_AUTH_TOKEN", "{{secrets.T}}"),
        ]
        .into_iter()
        .map(|(n, v)| (n.to_string(), v.to_string()));
        assert_eq!(
            unresolved_env_refs(vars),
            ["O2_TELEPHONY_AUTH_TOKEN", "ZO_SMTP_PASSWORD"]
        );
    }
}

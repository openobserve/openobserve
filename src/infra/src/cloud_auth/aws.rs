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

use aws_config::{BehaviorVersion, Region, SdkConfig, retry::RetryConfig, timeout::TimeoutConfig};
use aws_credential_types::{Credentials, provider::SharedCredentialsProvider};

use super::{CONNECT_TIMEOUT, Error, TOTAL_TIMEOUT};

/// An SDK config holding only the given key: built, never loaded, so no env, profile, IMDS or
/// web-identity credential and no endpoint override can reach it.
pub fn static_config(region: &str, key: &str, secret: &str) -> Result<SdkConfig, Error> {
    // The key id becomes a signed header value, which the signer unwraps.
    let key_ok = !key.is_empty() && key.bytes().all(|b| b.is_ascii_graphic());
    if !valid_region(region) || !key_ok || secret.is_empty() {
        return Err(Error::Invalid);
    }
    let credentials = Credentials::new(key, secret, None, None, "static");
    Ok(SdkConfig::builder()
        .behavior_version(BehaviorVersion::latest())
        .region(Region::new(region.to_owned()))
        .credentials_provider(SharedCredentialsProvider::new(credentials))
        .timeout_config(
            TimeoutConfig::builder()
                .connect_timeout(CONNECT_TIMEOUT)
                .operation_timeout(TOTAL_TIMEOUT)
                .build(),
        )
        .retry_config(RetryConfig::disabled())
        .build())
}

/// `[a-z0-9-]{1,32}`: the region becomes part of the endpoint host.
pub fn valid_region(region: &str) -> bool {
    (1..=32).contains(&region.len())
        && region
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

#[cfg(test)]
mod tests {
    use aws_credential_types::provider::ProvideCredentials;

    use super::*;

    #[tokio::test]
    async fn static_config_holds_only_the_given_key_and_no_endpoint() {
        let config = static_config("eu-west-1", "AKIABACKEND", "backend-secret").unwrap();
        assert_eq!(config.region().map(Region::as_ref), Some("eu-west-1"));
        assert!(config.endpoint_url().is_none());
        let credentials = config
            .credentials_provider()
            .unwrap()
            .provide_credentials()
            .await
            .unwrap();
        assert_eq!(credentials.access_key_id(), "AKIABACKEND");
        assert!(credentials.session_token().is_none());
        assert_eq!(config.retry_config().unwrap().max_attempts(), 1);
    }

    #[test]
    fn a_region_that_could_change_the_endpoint_host_is_refused() {
        for region in [
            "",
            "US-EAST-1",
            "us-east-1.evil.com",
            "a/b",
            &"a".repeat(33),
        ] {
            assert_eq!(
                static_config(region, "k", "s").err(),
                Some(Error::Invalid),
                "{region}"
            );
        }
        assert!(static_config("us-east-1", "", "s").is_err());
    }

    #[test]
    fn a_key_id_that_is_not_a_header_value_is_refused() {
        for key in ["AKIA KEY", "AKIA\nKEY", "AKIA\u{7f}", "AKIAÉ"] {
            assert_eq!(
                static_config("us-east-1", key, "s").err(),
                Some(Error::Invalid),
                "{key:?}"
            );
        }
    }
}

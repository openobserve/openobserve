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

use std::{
    sync::LazyLock,
    time::{Duration, UNIX_EPOCH},
};

use aws_config::{BehaviorVersion, Region, SdkConfig, retry::RetryConfig, timeout::TimeoutConfig};
use aws_credential_types::{Credentials, provider::SharedCredentialsProvider};
use aws_sdk_sts::{
    config::{
        ConfigBag, Intercept, RuntimeComponents, SharedHttpClient,
        interceptors::{
            BeforeDeserializationInterceptorContextMut, BeforeDeserializationInterceptorContextRef,
        },
    },
    error::{BoxError, SdkError},
};
use aws_smithy_http_client::{ConnectorBuilder, proxy::ProxyConfig, tls};
use aws_smithy_types::body::SdkBody;
use http_body_util::Limited;
use reqwest::StatusCode;
use tokio::sync::OnceCell;
use zeroize::Zeroizing;

use super::{CONNECT_TIMEOUT, Error, MAX_RESPONSE_BYTES, TOTAL_TIMEOUT};

/// One hour, the AWS default a role's maximum session length always allows.
const SESSION_SECONDS: i32 = 3600;
/// STS needs a region to pick an endpoint; the node's own config may name none.
const FALLBACK_STS_REGION: &str = "us-east-1";

static NODE_CONFIG: OnceCell<SdkConfig> = OnceCell::const_new();
/// Transport only, never credentials: each STS client still signs with its own config.
static SHARED_HTTPS: LazyLock<SharedHttpClient> = LazyLock::new(build_https);
#[cfg(test)]
static HTTPS_BUILDS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// Temporary credentials of one role session; there is no `Debug`, so they are never printed.
pub struct AssumedRole {
    pub access_key_id: String,
    pub secret_access_key: Zeroizing<String>,
    pub session_token: Zeroizing<String>,
    /// Unix seconds.
    pub expiry: i64,
}

impl AssumedRole {
    /// An SDK config holding only this session, built as [`static_config`] builds one.
    pub fn sdk_config(&self, region: &str) -> Result<SdkConfig, Error> {
        if !valid_region(region) {
            return Err(Error::Invalid);
        }
        let expiry = UNIX_EPOCH + Duration::from_secs(u64::try_from(self.expiry).unwrap_or(0));
        let credentials = Credentials::new(
            self.access_key_id.as_str(),
            self.secret_access_key.as_str(),
            Some(self.session_token.to_string()),
            Some(expiry),
            "assumed-role",
        );
        Ok(explicit_config(region, credentials))
    }
}

/// Drops a non-2xx body unread and caps a 2xx reply by declared length and while it is read.
#[derive(Debug)]
pub struct ResponseCap;

impl Intercept for ResponseCap {
    fn name(&self) -> &'static str {
        "CloudAuthResponseCap"
    }

    fn read_before_deserialization(
        &self,
        context: &BeforeDeserializationInterceptorContextRef<'_>,
        _: &RuntimeComponents,
        _: &mut ConfigBag,
    ) -> Result<(), BoxError> {
        let declared = context
            .response()
            .headers()
            .get("content-length")
            .and_then(|length| length.parse::<usize>().ok());
        match declared {
            Some(length) if length > MAX_RESPONSE_BYTES => Err("response over the cap".into()),
            _ => Ok(()),
        }
    }

    // A chunked reply has no length to check, so the cap must stop the read itself.
    fn modify_before_deserialization(
        &self,
        context: &mut BeforeDeserializationInterceptorContextMut<'_>,
        _: &RuntimeComponents,
        _: &mut ConfigBag,
    ) -> Result<(), BoxError> {
        let response = context.response_mut();
        let success = response.status().is_success();
        let body = response.body_mut();
        let uncapped = std::mem::replace(body, SdkBody::taken());
        *body = if success {
            SdkBody::from_body_1_x(Limited::new(uncapped, MAX_RESPONSE_BYTES))
        } else {
            SdkBody::empty()
        };
        Ok(())
    }
}

/// An SDK config holding only the given key: built, never loaded, so no env, profile, IMDS or
/// web-identity credential and no endpoint override can reach it.
pub fn static_config(region: &str, key: &str, secret: &str) -> Result<SdkConfig, Error> {
    // The key id becomes a signed header value, which the signer unwraps.
    let key_ok = !key.is_empty() && key.bytes().all(|b| b.is_ascii_graphic());
    if !valid_region(region) || !key_ok || secret.is_empty() {
        return Err(Error::Invalid);
    }
    let credentials = Credentials::new(key, secret, None, None, "static");
    Ok(explicit_config(region, credentials))
}

/// `sts:AssumeRole` signed by the node's own identity: each attempt has a time limit, and the
/// SDK's default retries apply.
pub async fn assume_role(
    region: &str,
    role_arn: &str,
    external_id: Option<&str>,
    session_name: &str,
) -> Result<AssumedRole, Error> {
    assume_role_as(
        node_config().await,
        region,
        role_arn,
        external_id,
        session_name,
    )
    .await
}

/// [`assume_role`] signed by `signer`; tests pass a fake identity and endpoint.
pub async fn assume_role_as(
    signer: &SdkConfig,
    region: &str,
    role_arn: &str,
    external_id: Option<&str>,
    session_name: &str,
) -> Result<AssumedRole, Error> {
    let config = aws_sdk_sts::config::Builder::from(signer)
        .region(Region::new(region.to_owned()))
        .timeout_config(
            TimeoutConfig::builder()
                .connect_timeout(CONNECT_TIMEOUT)
                .operation_attempt_timeout(TOTAL_TIMEOUT)
                .build(),
        )
        .build();
    send_assume_role(config, role_arn, external_id, session_name).await
}

/// [`assume_role`] for the secret store, under the store's transport limits; it never retries.
pub async fn store_assume_role(
    region: &str,
    role_arn: &str,
    external_id: Option<&str>,
    session_name: &str,
) -> Result<AssumedRole, Error> {
    store_assume_role_as(
        node_config().await,
        region,
        role_arn,
        external_id,
        session_name,
    )
    .await
}

/// [`store_assume_role`] signed by `signer`; tests pass a fake identity and endpoint.
pub async fn store_assume_role_as(
    signer: &SdkConfig,
    region: &str,
    role_arn: &str,
    external_id: Option<&str>,
    session_name: &str,
) -> Result<AssumedRole, Error> {
    if !valid_region(region) {
        return Err(Error::Invalid);
    }
    let config = limited(signer)
        .region(Region::new(region.to_owned()))
        .build();
    send_assume_role(config, role_arn, external_id, session_name).await
}

/// The ARN the node signs as, under the store's limits: the principal a mapped role's trust policy
/// names.
pub async fn node_arn() -> Result<String, Error> {
    node_arn_as(node_config().await).await
}

/// [`node_arn`] signed by `signer`; tests pass a fake identity and endpoint.
pub async fn node_arn_as(signer: &SdkConfig) -> Result<String, Error> {
    let mut config = limited(signer);
    if signer.region().is_none() {
        config = config.region(Region::from_static(FALLBACK_STS_REGION));
    }
    aws_sdk_sts::Client::from_conf(config.build())
        .get_caller_identity()
        .send()
        .await
        .map_err(sdk_error)?
        .arn
        .ok_or(Error::Invalid)
}

/// `[a-z0-9-]{1,32}`: the region becomes part of the endpoint host.
pub fn valid_region(region: &str) -> bool {
    (1..=32).contains(&region.len())
        && region
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

// Loaded once: its credentials provider caches and refreshes the node's identity itself.
async fn node_config() -> &'static SdkConfig {
    NODE_CONFIG
        .get_or_init(|| aws_config::load_defaults(BehaviorVersion::latest()))
        .await
}

fn explicit_config(region: &str, credentials: Credentials) -> SdkConfig {
    SdkConfig::builder()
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
        .build()
}

/// The secret store's transport limits on an STS client: 3 s connect, 10 s total, one attempt.
fn limited(signer: &SdkConfig) -> aws_sdk_sts::config::Builder {
    // A signer that brings its own transport (a test fake) keeps it.
    let https = signer.http_client().unwrap_or_else(|| SHARED_HTTPS.clone());
    aws_sdk_sts::config::Builder::from(signer)
        .timeout_config(
            TimeoutConfig::builder()
                .connect_timeout(CONNECT_TIMEOUT)
                .operation_timeout(TOTAL_TIMEOUT)
                .build(),
        )
        .retry_config(RetryConfig::disabled())
        .interceptor(ResponseCap)
        .http_client(https)
}

// Built as the SDK's own default client (aws-lc TLS, env proxy), once per process, not per call.
fn build_https() -> SharedHttpClient {
    #[cfg(test)]
    HTTPS_BUILDS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    aws_smithy_http_client::Builder::new().build_with_connector_fn(|settings, components| {
        let mut builder = ConnectorBuilder::default().tls_provider(tls::Provider::Rustls(
            tls::rustls_provider::CryptoMode::AwsLc,
        ));
        builder.set_connector_settings(settings.cloned());
        if let Some(components) = components {
            builder.set_sleep_impl(components.sleep_impl());
        }
        builder.set_proxy_config(Some(ProxyConfig::from_env()));
        builder.build()
    })
}

async fn send_assume_role(
    config: aws_sdk_sts::Config,
    role_arn: &str,
    external_id: Option<&str>,
    session_name: &str,
) -> Result<AssumedRole, Error> {
    let output = aws_sdk_sts::Client::from_conf(config)
        .assume_role()
        .role_arn(role_arn)
        .role_session_name(session_name)
        .set_external_id(external_id.map(str::to_owned))
        .duration_seconds(SESSION_SECONDS)
        .send()
        .await
        .map_err(sdk_error)?;
    let credentials = output.credentials.ok_or(Error::Invalid)?;
    Ok(AssumedRole {
        access_key_id: credentials.access_key_id,
        secret_access_key: Zeroizing::new(credentials.secret_access_key),
        session_token: Zeroizing::new(credentials.session_token),
        expiry: credentials.expiration.secs(),
    })
}

/// The class of a failed STS call from the HTTP status alone; the parsed error is ignored.
fn sdk_error<E>(error: SdkError<E>) -> Error {
    if let Some(response) = error.raw_response() {
        return match StatusCode::from_u16(response.status().as_u16()) {
            Ok(status) if status.is_success() => Error::Invalid,
            Ok(status) => Error::Status(status),
            Err(_) => Error::Unavailable,
        };
    }
    match error {
        SdkError::ConstructionFailure(_) => Error::Invalid,
        _ => Error::Unavailable,
    }
}

#[cfg(test)]
mod tests {
    use aws_credential_types::provider::ProvideCredentials;

    use super::*;
    use crate::cloud_auth::fake_sts::{self, FakeSts};

    const ROLE: &str = "arn:aws:iam::210987654321:role/reader";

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

    fn node_signer(sts: &FakeSts) -> SdkConfig {
        SdkConfig::builder()
            .behavior_version(BehaviorVersion::latest())
            .credentials_provider(SharedCredentialsProvider::new(Credentials::new(
                "AKIANODE",
                "node-secret",
                None,
                None,
                "test",
            )))
            .endpoint_url(&sts.url)
            .build()
    }

    #[tokio::test]
    async fn assume_role_sends_the_external_id_and_session_signed_by_the_signer() {
        let sts = FakeSts::start().await;
        sts.trust(ROLE, Some("expected-id"));
        let session = assume_role_as(
            &node_signer(&sts),
            "eu-west-1",
            ROLE,
            Some("expected-id"),
            "openobserve-secrets-acme",
        )
        .await
        .unwrap();
        assert_eq!(session.access_key_id, fake_sts::SESSION_KEY_ID);
        assert_eq!(session.session_token.as_str(), fake_sts::SESSION_TOKEN);
        assert_eq!(session.expiry, fake_sts::SESSION_EXPIRY);

        let sent = sts.requests();
        assert_eq!(sent.len(), 1);
        assert!(sent[0].authorization.contains("Credential=AKIANODE/"));
        assert!(sent[0].authorization.contains("/eu-west-1/sts/"));
        let form = &sent[0].form;
        assert_eq!(form["RoleArn"], ROLE);
        assert_eq!(form["ExternalId"], "expected-id");
        assert_eq!(form["RoleSessionName"], "openobserve-secrets-acme");
        assert_eq!(form["DurationSeconds"], "3600");
    }

    #[tokio::test]
    async fn a_refused_assume_role_is_its_status_and_none_sends_no_external_id() {
        let sts = FakeSts::start().await;
        sts.trust(ROLE, Some("expected-id"));
        let signer = node_signer(&sts);
        for external_id in [Some("wrong-id"), None] {
            let refused = assume_role_as(&signer, "us-east-1", ROLE, external_id, "s")
                .await
                .err();
            assert_eq!(refused, Some(Error::Status(StatusCode::FORBIDDEN)));
        }
        assert!(!sts.requests()[1].form.contains_key("ExternalId"));
    }

    #[tokio::test]
    async fn a_session_config_holds_only_the_session_and_validates_the_region() {
        let sts = FakeSts::start().await;
        sts.trust(ROLE, None);
        let session = assume_role_as(&node_signer(&sts), "us-east-1", ROLE, None, "s")
            .await
            .unwrap();
        assert_eq!(session.sdk_config("bad.region").err(), Some(Error::Invalid));
        let config = session.sdk_config("us-east-1").unwrap();
        assert!(config.endpoint_url().is_none());
        let credentials = config
            .credentials_provider()
            .unwrap()
            .provide_credentials()
            .await
            .unwrap();
        assert_eq!(credentials.access_key_id(), fake_sts::SESSION_KEY_ID);
        assert_eq!(credentials.session_token(), Some(fake_sts::SESSION_TOKEN));
    }

    #[tokio::test]
    async fn store_sts_calls_make_one_attempt_and_class_a_failure_by_its_status() {
        let sts = FakeSts::start().await;
        sts.fail_with("503 Service Unavailable");
        let signer = node_signer(&sts);
        let refused = store_assume_role_as(&signer, "us-east-1", ROLE, Some("id"), "s")
            .await
            .err();
        assert_eq!(
            refused,
            Some(Error::Status(StatusCode::SERVICE_UNAVAILABLE))
        );
        assert_eq!(sts.requests().len(), 1);
        assert_eq!(
            node_arn_as(&signer).await.err(),
            Some(Error::Status(StatusCode::SERVICE_UNAVAILABLE))
        );
        assert_eq!(sts.requests().len(), 2);
    }

    #[tokio::test]
    async fn a_store_assume_role_refuses_a_region_that_could_change_the_endpoint_host() {
        let sts = FakeSts::start().await;
        sts.trust(ROLE, None);
        let refused =
            store_assume_role_as(&node_signer(&sts), "us-east-1.evil.com", ROLE, None, "s")
                .await
                .err();
        assert_eq!(refused, Some(Error::Invalid));
        assert!(sts.requests().is_empty());
    }

    #[tokio::test]
    async fn a_store_sts_reply_over_the_cap_is_invalid() {
        let sts = FakeSts::start().await;
        sts.trust(ROLE, None);
        sts.pad_replies();
        let signer = node_signer(&sts);
        let assumed = store_assume_role_as(&signer, "us-east-1", ROLE, None, "s").await;
        assert_eq!(assumed.err(), Some(Error::Invalid));
        assert_eq!(node_arn_as(&signer).await.err(), Some(Error::Invalid));
    }

    #[tokio::test]
    async fn store_sts_clients_share_one_https_client() {
        let sts = FakeSts::start().await;
        sts.trust(ROLE, None);
        let signer = node_signer(&sts);
        store_assume_role_as(&signer, "us-east-1", ROLE, None, "s")
            .await
            .unwrap();
        store_assume_role_as(&signer, "us-east-1", ROLE, None, "s")
            .await
            .unwrap();
        node_arn_as(&signer).await.unwrap();
        assert_eq!(sts.requests().len(), 3);
        assert_eq!(HTTPS_BUILDS.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn node_arn_is_the_signer_caller_identity() {
        let sts = FakeSts::start().await;
        assert_eq!(
            node_arn_as(&node_signer(&sts)).await.unwrap(),
            fake_sts::NODE_ARN
        );
    }
}

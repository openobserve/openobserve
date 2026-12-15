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
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
    time::Duration,
};

use infra::{
    cloud_auth::aws::{self, AssumedRole},
    table::org_storage_providers::AwsRoleArn,
};
use object_store::aws::{AmazonS3, AmazonS3Builder, AwsCredential};
use tokio::sync::RwLock;

// we buffer and reset session by 1 min
const EXPIRY_BUFFER_SEC: i64 = 60;

#[derive(Debug)]
pub struct CredentialProvider {
    org_id: String,
    role_arn: String,
    external_id: String,
    region: String,
    expiry: AtomicI64,
    cache: RwLock<Arc<AwsCredential>>,
}

// NOTE FOR THIS MODULE
// sts provides temporary credentials which expires after certain time. So we have two ways we can
// keep them updated
// 1. run a background job which will periodically call the sts update, get new creds, create a new
//    object store, and update the existing instance with this new one.
// 2. use the credential provider, keep a track of when the credentials will expire and auto-refresh
//    when near expiry
// we use the second approach here to prevent the need to creating and tracking another job. However
// that means we need to create a struct and impl the trait , which is what we do below.
// see the individual comments below to see the specifics of the implementation way

#[async_trait::async_trait]
impl object_store::CredentialProvider for CredentialProvider {
    type Credential = AwsCredential;
    async fn get_credential(&self) -> object_store::Result<std::sync::Arc<Self::Credential>> {
        let expiry = self.expiry.load(Ordering::Relaxed);
        let now = chrono::Utc::now().timestamp();

        // if already expired or almost near expiry, do a refresh, get new
        // credentials, update the cache with them
        if expiry <= now || expiry - now <= EXPIRY_BUFFER_SEC {
            // acquire a lock
            let mut lock = self.cache.write().await;
            // re-load the expiry, in case some other thread has already updated it
            let expiry = self.expiry.load(Ordering::Relaxed);
            let now = chrono::Utc::now().timestamp();
            if expiry <= now || expiry - now <= EXPIRY_BUFFER_SEC {
                // if the expiry condition still holds, do the sts call
                // and update the credentials and expiry
                log::info!(
                    "attempting to refresh credentials via sts for org {}",
                    self.org_id
                );
                let session = aws::assume_role(
                    &self.region,
                    &self.role_arn,
                    Some(&self.external_id),
                    &session_name(&self.org_id),
                )
                .await
                .map_err(|e| {
                    log::info!(
                        "error in refreshing credentials via sts for org {} : {e}",
                        self.org_id
                    );
                    object_store::Error::Generic {
                        store: "org_level_storage_sts",
                        source: Box::new(std::io::Error::other(e)),
                    }
                })?;
                *lock = Arc::new(session_credential(&session));
                self.expiry.store(session.expiry, Ordering::Relaxed);
                log::info!(
                    "successfully updated credentials via sts for org {}",
                    self.org_id
                );
            } else {
                log::info!(
                    "some other thread already updated credentials via sts for org {}",
                    self.org_id
                );
            }
            // if expiry condition does not hold after we got the lock, i.e.
            // some thread had already acquired it before us and updated the creds,
            // simply drop the lock and use the new credentials
            drop(lock);
        }

        // in both expiry and non-expiry path, we simply get a read lock and clone the creds
        // in case of cred expiry, the above if-block would have updated the cache,
        // so we will get refreshed credentials
        let lock = self.cache.read().await;
        let creds = lock.clone();
        drop(lock);
        Ok(creds)
    }
}

pub async fn get_aws_from_role(org_id: &str, config: AwsRoleArn) -> object_store::Result<AmazonS3> {
    let opts = object_store::ClientOptions::default()
        .with_connect_timeout(std::time::Duration::from_secs(30))
        .with_timeout(std::time::Duration::from_secs(30))
        .with_http2_keep_alive_timeout(Duration::from_secs(30))
        .with_allow_http(true);
    let retry_config = object_store::RetryConfig {
        max_retries: 10,
        // this value is from the default arrow-rs object
        // https://github.com/apache/arrow-rs/blob/678517018ddfd21b202a94df13b06dfa1ab8a378/object_store/src/client/retry.rs#L171-L179
        retry_timeout: Duration::from_secs(3 * 60),
        backoff: object_store::BackoffConfig::default(),
    };

    let session = aws::assume_role(
        &config.region,
        &config.role_arn,
        Some(&config.external_id),
        &session_name(org_id),
    )
    .await
    .map_err(|e| object_store::Error::Generic {
        store: "aws_from_role",
        source: Box::new(std::io::Error::other(e)),
    })?;

    let credential_provider = CredentialProvider {
        org_id: org_id.to_string(),
        role_arn: config.role_arn,
        external_id: config.external_id,
        region: config.region.clone(),
        expiry: AtomicI64::new(session.expiry),
        cache: RwLock::new(Arc::new(session_credential(&session))),
    };

    let builder = AmazonS3Builder::new()
        .with_client_options(opts)
        .with_bucket_name(&config.bucket_name)
        .with_region(&config.region)
        .with_credentials(Arc::new(credential_provider))
        .with_retry(retry_config);

    builder.build()
}

fn session_name(org_id: &str) -> String {
    format!("openobserve-cloud-{org_id}")
}

fn session_credential(session: &AssumedRole) -> AwsCredential {
    AwsCredential {
        key_id: session.access_key_id.clone(),
        secret_key: session.secret_access_key.to_string(),
        token: Some(session.session_token.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use infra::cloud_auth::fake_sts::{self, FakeSts};
    use object_store::CredentialProvider as _;

    use super::*;

    const ROLE: &str = "arn:aws:iam::210987654321:role/byob";

    #[tokio::test]
    async fn byob_assumes_its_role_through_the_shared_helper_with_its_external_id() {
        let sts = FakeSts::start().await;
        sts.trust(ROLE, Some("customer-typed-id"));
        // The node identity is the default chain, so the fake stands in through the env it reads.
        unsafe {
            std::env::set_var("AWS_ACCESS_KEY_ID", "AKIANODE");
            std::env::set_var("AWS_SECRET_ACCESS_KEY", "node-secret");
            std::env::set_var("AWS_ENDPOINT_URL", &sts.url);
            std::env::set_var("AWS_EC2_METADATA_DISABLED", "true");
        }
        let config = AwsRoleArn {
            bucket_name: "bucket".into(),
            region: "eu-west-1".into(),
            role_arn: ROLE.into(),
            external_id: "customer-typed-id".into(),
        };
        get_aws_from_role("acme", config).await.unwrap();

        let provider = CredentialProvider {
            org_id: "acme".into(),
            role_arn: ROLE.into(),
            external_id: "customer-typed-id".into(),
            region: "eu-west-1".into(),
            expiry: AtomicI64::new(0),
            cache: RwLock::new(Arc::new(AwsCredential {
                key_id: "stale".into(),
                secret_key: "stale".into(),
                token: None,
            })),
        };
        let refreshed = provider.get_credential().await.unwrap();
        assert_eq!(refreshed.key_id, fake_sts::SESSION_KEY_ID);
        assert_eq!(refreshed.token.as_deref(), Some(fake_sts::SESSION_TOKEN));
        assert_eq!(
            provider.expiry.load(Ordering::Relaxed),
            fake_sts::SESSION_EXPIRY
        );

        let sent = sts.requests();
        assert_eq!(sent.len(), 2);
        for request in sent {
            assert!(request.authorization.contains("Credential=AKIANODE/"));
            assert_eq!(request.form["Action"], "AssumeRole");
            assert_eq!(request.form["RoleArn"], ROLE);
            assert_eq!(request.form["ExternalId"], "customer-typed-id");
            assert_eq!(request.form["RoleSessionName"], "openobserve-cloud-acme");
            assert_eq!(request.form["DurationSeconds"], "3600");
        }
    }
}

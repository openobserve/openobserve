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

use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use bytes::Bytes;
use config::get_config;
use infra::table::org_storage_providers::{
    AwsCredentials, AzureCredentials, GcpCredentials, OrgStorageProvider, ProviderType,
};
use o2_enterprise::enterprise::{
    secret_refs::org_storage::{self as refs, ACCESS_KEY, Credential, SECRET_KEY},
    secret_store::SecretError,
};
use object_store::{
    ClientOptions, CredentialProvider, ObjectStore, ObjectStoreExt,
    aws::{AmazonS3, AmazonS3Builder, AwsCredential},
    azure::{AzureAccessKey, AzureCredential, MicrosoftAzure, MicrosoftAzureBuilder},
    client::{HttpClient, HttpConnector, HttpError, HttpRequest, HttpResponse, HttpService},
    gcp::{GcpCredential, GoogleCloudStorage, GoogleCloudStorageBuilder},
    path::Path,
};
use tokio::{sync::Mutex, time::Instant};

const TEST_FILE: &str = "o2_test/check.txt";
/// A held value, a GCP token and a pooled connection all live at most this long (design 9.5).
const HELD_FOR: Duration = Duration::from_secs(5 * 60);
const TOKEN_SERVES_FOR: Duration = Duration::from_secs(30 * 60);
const GCS_SCOPE: &str = "https://www.googleapis.com/auth/devstorage.read_write";
const MARK_STALE_EVERY: Duration = Duration::from_secs(60);
/// Store error codes of a 403 that refuse the key itself, not the bucket or object permission.
const REFUSED_KEY_CODES: [&str; 6] = [
    "InvalidAccessKeyId",
    "SignatureDoesNotMatch",
    "ExpiredToken",
    "InvalidToken",
    "AuthenticationFailed",
    "InvalidAuthenticationInfo",
];

/// The HTTP client of a store whose keys are refs: https only, no redirects, no `Referer`.
#[derive(Debug)]
struct NoRedirects {
    gate: Arc<StaleGate>,
}

impl NoRedirects {
    fn new(keys: Arc<dyn HeldKeys>) -> Self {
        Self {
            gate: Arc::new(StaleGate {
                keys,
                last_marked: std::sync::Mutex::new(None),
            }),
        }
    }
}

impl HttpConnector for NoRedirects {
    fn connect(&self, _: &ClientOptions) -> object_store::Result<HttpClient> {
        let cfg = get_config();
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .referer(false)
            .https_only(true)
            .connect_timeout(Duration::from_secs(cfg.s3.connect_timeout))
            .timeout(Duration::from_secs(cfg.s3.request_timeout))
            .pool_idle_timeout(HELD_FOR)
            .pool_max_idle_per_host(match cfg.s3.max_idle_per_host {
                0 => usize::MAX,
                n => n,
            })
            .build()
            .map_err(|e| object_store::Error::Generic {
                store: "org_storage",
                source: Box::new(e),
            })?;
        Ok(HttpClient::new(StaleOnAuthError {
            client,
            gate: Arc::clone(&self.gate),
        }))
    }
}

/// Marks the held keys stale on a refused key, so a later request fetches them again (design 9.5).
#[derive(Debug)]
struct StaleOnAuthError {
    client: reqwest::Client,
    gate: Arc<StaleGate>,
}

#[async_trait]
impl HttpService for StaleOnAuthError {
    async fn call(&self, req: HttpRequest) -> Result<HttpResponse, HttpError> {
        let response = HttpService::call(&self.client, req).await?;
        match response.status().as_u16() {
            401 => self.gate.mark(),
            403 => {
                let (parts, body) = response.into_parts();
                let body = body.bytes().await?;
                let header = parts
                    .headers
                    .get("x-ms-error-code")
                    .map(|v| v.as_bytes())
                    .unwrap_or_default();
                if refused_key(header, &body) {
                    self.gate.mark();
                }
                return Ok(HttpResponse::from_parts(parts, body.into()));
            }
            _ => {}
        }
        Ok(response)
    }
}

/// Lets one credential's held keys go stale at most once per `MARK_STALE_EVERY`, so a run of
/// refusals costs one refetch instead of one per request.
#[derive(Debug)]
struct StaleGate {
    keys: Arc<dyn HeldKeys>,
    last_marked: std::sync::Mutex<Option<Instant>>,
}

impl StaleGate {
    fn mark(&self) {
        let mut last = self
            .last_marked
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if last.is_some_and(|at| at.elapsed() < MARK_STALE_EVERY) {
            return;
        }
        *last = Some(Instant::now());
        self.keys.mark_stale();
    }
}

trait HeldKeys: std::fmt::Debug + Send + Sync + 'static {
    fn mark_stale(&self);
}

/// S3 keys of which at least one is a ref; each request signs with the held values.
#[derive(Debug)]
struct AwsRefKeys {
    access: Credential,
    secret: Credential,
}

#[async_trait]
impl CredentialProvider for AwsRefKeys {
    type Credential = AwsCredential;

    async fn get_credential(&self) -> object_store::Result<Arc<AwsCredential>> {
        let (key_id, _) = self.access.get().await.map_err(refused)?;
        let (secret_key, _) = self.secret.get().await.map_err(refused)?;
        Ok(Arc::new(AwsCredential {
            key_id: key_id.to_string(),
            secret_key: secret_key.to_string(),
            token: None,
        }))
    }
}

impl HeldKeys for AwsRefKeys {
    fn mark_stale(&self) {
        self.access.mark_stale();
        self.secret.mark_stale();
    }
}

/// An Azure shared key held from a ref.
#[derive(Debug)]
struct AzureRefKey(Credential);

#[async_trait]
impl CredentialProvider for AzureRefKey {
    type Credential = AzureCredential;

    async fn get_credential(&self) -> object_store::Result<Arc<AzureCredential>> {
        let (key, _) = self.0.get().await.map_err(refused)?;
        let key = AzureAccessKey::try_new(&key)?;
        Ok(Arc::new(AzureCredential::AccessKey(key)))
    }
}

impl HeldKeys for AzureRefKey {
    fn mark_stale(&self) {
        self.0.mark_stale();
    }
}

/// A GCP service-account key held from a ref, exchanged for a token at the fixed Google token
/// endpoint; the token is reused until the key changes or it is five minutes old.
#[derive(Debug)]
struct GcpRefKey {
    key: Credential,
    token: std::sync::Mutex<Option<(u64, Instant, Arc<GcpCredential>)>>,
    exchange: Mutex<()>,
}

impl GcpRefKey {
    /// The held token while it belongs to `generation` and is younger than `limit`.
    fn held(&self, generation: u64, limit: Duration) -> Option<Arc<GcpCredential>> {
        let token = self
            .token
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        token
            .as_ref()
            .filter(|(held, at, _)| *held == generation && at.elapsed() < limit)
            .map(|(_, _, bearer)| Arc::clone(bearer))
    }
}

#[async_trait]
impl CredentialProvider for GcpRefKey {
    type Credential = GcpCredential;

    async fn get_credential(&self) -> object_store::Result<Arc<GcpCredential>> {
        let (key, generation) = self.key.get().await.map_err(refused)?;
        if let Some(bearer) = self.held(generation, HELD_FOR) {
            return Ok(bearer);
        }
        let _exchange = match self.exchange.try_lock() {
            Ok(exchange) => exchange,
            Err(_) => {
                // one exchange at a time; a token Google issued for an hour serves meanwhile
                if let Some(bearer) = self.held(generation, TOKEN_SERVES_FOR) {
                    return Ok(bearer);
                }
                self.exchange.lock().await
            }
        };
        if let Some(bearer) = self.held(generation, HELD_FOR) {
            return Ok(bearer);
        }
        let bearer = infra::cloud_auth::gcp::service_account_token(&key, GCS_SCOPE)
            .await
            .map_err(|e| object_store::Error::Generic {
                store: "org_storage",
                source: format!("GCP token exchange failed: {e}").into(),
            })?;
        let bearer = Arc::new(GcpCredential {
            bearer: bearer.to_string(),
        });
        *self
            .token
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) =
            Some((generation, Instant::now(), Arc::clone(&bearer)));
        Ok(bearer)
    }
}

impl HeldKeys for GcpRefKey {
    fn mark_stale(&self) {
        self.key.mark_stale();
        // A refetched key of the same generation would otherwise reuse the refused token.
        *self
            .token
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
    }
}

pub fn get_aws(config: AwsCredentials) -> object_store::Result<AmazonS3> {
    let cfg = get_config();
    let mut opts = object_store::ClientOptions::default()
        .with_connect_timeout(std::time::Duration::from_secs(cfg.s3.connect_timeout))
        .with_timeout(std::time::Duration::from_secs(cfg.s3.request_timeout))
        .with_allow_invalid_certificates(cfg.s3.allow_invalid_certificates)
        .with_http2_keep_alive_timeout(Duration::from_secs(cfg.s3.keepalive_timeout))
        .with_allow_http(true);
    if cfg.s3.feature_http1_only {
        opts = opts.with_http1_only();
    }
    if cfg.s3.feature_http2_only {
        opts = opts.with_http2_only();
    }
    if cfg.s3.max_idle_per_host > 0 {
        opts = opts.with_pool_max_idle_per_host(cfg.s3.max_idle_per_host)
    }
    let force_hosted_style = cfg.s3.feature_force_hosted_style;
    let retry_config = object_store::RetryConfig {
        max_retries: cfg.s3.max_retries,
        // this value is from the default arrow-rs object
        // https://github.com/apache/arrow-rs/blob/678517018ddfd21b202a94df13b06dfa1ab8a378/object_store/src/client/retry.rs#L171-L179
        retry_timeout: Duration::from_secs(3 * 60),
        backoff: object_store::BackoffConfig::default(),
    };
    let mut builder = AmazonS3Builder::from_env()
        .with_client_options(opts)
        .with_bucket_name(&config.bucket_name)
        .with_retry(retry_config)
        .with_virtual_hosted_style_request(force_hosted_style)
        .with_access_key_id(&config.access_key)
        .with_secret_access_key(&config.secret_key);
    if !config.server_url.is_empty() {
        builder = builder.with_endpoint(&config.server_url);
    }
    if !config.region.is_empty() {
        builder = builder.with_region(&config.region);
    }
    builder.build()
}

pub fn get_azure(config: AzureCredentials) -> object_store::Result<MicrosoftAzure> {
    let cfg = get_config();
    let mut builder = MicrosoftAzureBuilder::from_env()
        .with_client_options(
            object_store::ClientOptions::default()
                .with_connect_timeout(std::time::Duration::from_secs(cfg.s3.connect_timeout))
                .with_timeout(std::time::Duration::from_secs(cfg.s3.request_timeout))
                .with_allow_invalid_certificates(cfg.s3.allow_invalid_certificates),
        )
        .with_container_name(&config.bucket_name)
        .with_account(&config.storage_account)
        .with_access_key(&config.secret_key);
    if !config.server_url.is_empty() {
        builder = builder.with_endpoint(config.server_url.clone());
    }
    builder.build()
}

pub fn get_gcp(config: GcpCredentials) -> object_store::Result<GoogleCloudStorage> {
    let cfg = get_config();
    let mut builder = GoogleCloudStorageBuilder::from_env()
        .with_client_options(
            object_store::ClientOptions::default()
                .with_connect_timeout(std::time::Duration::from_secs(cfg.s3.connect_timeout))
                .with_timeout(std::time::Duration::from_secs(cfg.s3.request_timeout))
                .with_allow_invalid_certificates(cfg.s3.allow_invalid_certificates),
        )
        .with_bucket_name(&config.bucket_name);
    // Configs saved before the secret store name a key file on the node; only JSON is a key itself.
    builder = if config.access_key.trim_start().starts_with('{') {
        builder.with_service_account_key(&config.access_key)
    } else {
        builder.with_service_account_path(&config.access_key)
    };

    if !config.server_url.is_empty() {
        builder = builder.with_url(&config.server_url);
    }

    builder.build()
}

/// The store of a config whose key fields hold refs, or `None` when none does: no env
/// fallback, https only, no redirects, keys read through holds that refresh every five minutes.
pub async fn get_with_refs(
    provider: &OrgStorageProvider,
) -> Result<Option<Box<dyn ObjectStore>>, anyhow::Error> {
    let cfg = get_config();
    let opts = ClientOptions::default()
        .with_connect_timeout(Duration::from_secs(cfg.s3.connect_timeout))
        .with_timeout(Duration::from_secs(cfg.s3.request_timeout))
        .with_pool_idle_timeout(HELD_FOR);
    let store: Box<dyn ObjectStore> = match provider.provider_type {
        ProviderType::AwsCredentials => {
            let access = refs::credential(provider, ACCESS_KEY)?;
            let secret = refs::credential(provider, SECRET_KEY)?;
            if !access.is_ref() && !secret.is_ref() {
                return Ok(None);
            }
            prime(&[&access, &secret]).await;
            let c: AwsCredentials = serde_json::from_str(&provider.data)?;
            let keys = Arc::new(AwsRefKeys { access, secret });
            let mut builder = AmazonS3Builder::new()
                .with_client_options(opts)
                .with_http_connector(NoRedirects::new(keys.clone()))
                .with_retry(retry_config())
                .with_bucket_name(&c.bucket_name)
                .with_virtual_hosted_style_request(cfg.s3.feature_force_hosted_style)
                .with_credentials(keys);
            if !c.server_url.is_empty() {
                builder = builder.with_endpoint(&c.server_url);
            }
            if !c.region.is_empty() {
                builder = builder.with_region(&c.region);
            }
            Box::new(builder.build()?)
        }
        ProviderType::AzureCredentials => {
            let key = refs::credential(provider, SECRET_KEY)?;
            if !key.is_ref() {
                return Ok(None);
            }
            prime(&[&key]).await;
            let c: AzureCredentials = serde_json::from_str(&provider.data)?;
            let keys = Arc::new(AzureRefKey(key));
            let mut builder = MicrosoftAzureBuilder::new()
                .with_client_options(opts)
                .with_http_connector(NoRedirects::new(keys.clone()))
                .with_container_name(&c.bucket_name)
                .with_account(&c.storage_account)
                .with_credentials(keys);
            if !c.server_url.is_empty() {
                builder = builder.with_endpoint(c.server_url.clone());
            }
            Box::new(builder.build()?)
        }
        ProviderType::GcpCredentials => {
            let key = refs::credential(provider, ACCESS_KEY)?;
            if !key.is_ref() {
                return Ok(None);
            }
            prime(&[&key]).await;
            let c: GcpCredentials = serde_json::from_str(&provider.data)?;
            let keys = Arc::new(GcpRefKey {
                key,
                token: std::sync::Mutex::new(None),
                exchange: Mutex::new(()),
            });
            let mut builder = GoogleCloudStorageBuilder::new()
                .with_client_options(opts)
                .with_http_connector(NoRedirects::new(keys.clone()))
                .with_bucket_name(&c.bucket_name)
                .with_credentials(keys);
            if !c.server_url.is_empty() {
                builder = builder.with_url(&c.server_url);
            }
            Box::new(builder.build()?)
        }
        ProviderType::AwsRoleArn => return Ok(None),
    };
    Ok(Some(store))
}

pub async fn test_provider(provider: &dyn ObjectStore) -> Result<(), anyhow::Error> {
    // Test upload
    let path = Path::parse(TEST_FILE)?;
    let data = Bytes::from("Hello, OpenObserve!");
    if let Err(e) = provider.put(&path, data.into()).await {
        return Err(test_failure("upload", e));
    }

    // Test download
    match provider.get(&path).await {
        Ok(_) => {
            return Ok(());
        }
        Err(e) => match e {
            object_store::Error::NotFound { .. } => {}
            object_store::Error::PermissionDenied { path: _, source }
                if source.to_string().contains("ListBucket") => {}
            _ => {
                return Err(test_failure("download", e));
            }
        },
    };

    Ok(())
}

/// Resolves each ref once as the client is built; a failure only shows here, since every call
/// resolves again and fails closed.
async fn prime(keys: &[&Credential]) {
    for key in keys.iter().filter(|key| key.is_ref()) {
        if let Err(e) = key.get().await {
            log::error!("[org_storage] {key:?} cannot be resolved: {e}");
        }
    }
}

/// A 403 without a readable code (a HEAD has no body) may still be a refused key.
fn refused_key(header: &[u8], body: &[u8]) -> bool {
    let text = [header, body].concat();
    let text = String::from_utf8_lossy(&text);
    text.trim().is_empty() || REFUSED_KEY_CODES.iter().any(|code| text.contains(code))
}

fn retry_config() -> object_store::RetryConfig {
    object_store::RetryConfig {
        max_retries: get_config().s3.max_retries,
        retry_timeout: Duration::from_secs(3 * 60),
        backoff: object_store::BackoffConfig::default(),
    }
}

/// A refused key ref keeps its store code, so the route answers it as every ref-taking route does.
fn test_failure(step: &str, e: object_store::Error) -> anyhow::Error {
    let mut cause: Option<&(dyn std::error::Error + 'static)> = Some(&e);
    while let Some(err) = cause {
        if let Some(code) = err.downcast_ref::<SecretError>() {
            return (*code).into();
        }
        cause = err.source();
    }
    anyhow::anyhow!("{step} test failed: {e}")
}

fn refused(error: SecretError) -> object_store::Error {
    object_store::Error::Generic {
        store: "org_storage",
        source: Box::new(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug)]
    struct Refusing;

    #[async_trait]
    impl CredentialProvider for Refusing {
        type Credential = AwsCredential;

        async fn get_credential(&self) -> object_store::Result<Arc<AwsCredential>> {
            Err(refused(SecretError::UseDenied))
        }
    }

    #[derive(Debug, Default)]
    struct CountingKeys(std::sync::atomic::AtomicUsize);

    impl HeldKeys for CountingKeys {
        fn mark_stale(&self) {
            self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
    }

    fn gcp(access_key: &str) -> String {
        get_gcp(GcpCredentials {
            bucket_name: "b".to_string(),
            server_url: String::new(),
            access_key: access_key.to_string(),
        })
        .err()
        .map(|e| e.to_string())
        .unwrap_or_default()
    }

    #[tokio::test]
    async fn a_refused_key_ref_keeps_its_store_code_through_the_storage_test() {
        let store = AmazonS3Builder::new()
            .with_bucket_name("b")
            .with_region("us-east-1")
            .with_endpoint("http://127.0.0.1:9")
            .with_allow_http(true)
            .with_retry(object_store::RetryConfig {
                max_retries: 0,
                retry_timeout: Duration::from_secs(1),
                backoff: object_store::BackoffConfig::default(),
            })
            .with_credentials(Arc::new(Refusing))
            .build()
            .unwrap();

        let e = test_provider(&store).await.unwrap_err();

        assert_eq!(
            e.downcast_ref::<SecretError>(),
            Some(&SecretError::UseDenied),
            "{e}"
        );
    }

    async fn stale_marks_after(replies: &[&str]) -> usize {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let bodies: Vec<&str> = replies
            .iter()
            .map(|reply| reply.split_once('|').map_or("", |(_, body)| body))
            .collect();
        let replies: Vec<String> = replies
            .iter()
            .map(|reply| {
                let (status, body) = reply.split_once('|').unwrap_or((reply, ""));
                format!(
                    "HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                )
            })
            .collect();
        let server = tokio::spawn(async move {
            for reply in replies {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = [0u8; 4096];
                let _ = socket.read(&mut request).await;
                socket.write_all(reply.as_bytes()).await.unwrap();
            }
        });
        let keys = Arc::new(CountingKeys::default());
        let service = StaleOnAuthError {
            client: reqwest::Client::new(),
            gate: NoRedirects::new(keys.clone()).gate,
        };
        for body in bodies {
            let mut request = HttpRequest::new(object_store::client::HttpRequestBody::empty());
            *request.uri_mut() = format!("http://{addr}/b/o").parse().unwrap();
            let response = service.call(request).await.unwrap();
            let read = response.into_body().bytes().await.unwrap();
            assert_eq!(
                read,
                body.as_bytes(),
                "the store must still read the error body"
            );
        }
        server.await.unwrap();
        keys.0.load(std::sync::atomic::Ordering::SeqCst)
    }

    #[tokio::test]
    async fn a_refused_key_marks_the_held_keys_stale_and_other_answers_do_not() {
        let refused_key = "403 Forbidden|<Error><Code>InvalidAccessKeyId</Code></Error>";
        let no_permission = "403 Forbidden|<Error><Code>AccessDenied</Code></Error>";
        assert_eq!(stale_marks_after(&["401 Unauthorized"]).await, 1);
        assert_eq!(stale_marks_after(&[refused_key]).await, 1);
        assert_eq!(stale_marks_after(&["403 Forbidden"]).await, 1);
        assert_eq!(stale_marks_after(&[no_permission]).await, 0);
        assert_eq!(stale_marks_after(&["200 OK"]).await, 0);
        assert_eq!(stale_marks_after(&["404 Not Found"]).await, 0);
    }

    #[tokio::test]
    async fn a_run_of_refusals_marks_the_held_keys_stale_once() {
        let refusals = ["401 Unauthorized", "401 Unauthorized", "403 Forbidden"];
        assert_eq!(stale_marks_after(&refusals).await, 1);
    }

    #[test]
    fn only_key_refusal_codes_count_as_a_refused_key() {
        assert!(refused_key(b"", b"<Code>SignatureDoesNotMatch</Code>"));
        assert!(refused_key(b"AuthenticationFailed", b""));
        assert!(!refused_key(b"AuthorizationPermissionMismatch", b""));
    }

    #[test]
    fn a_gcp_key_path_is_read_from_the_file_and_inline_json_is_the_key() {
        let key = r#"{"private_key":"not a pem","client_email":"a@b.iam","private_key_id":"k"}"#;
        let path = std::env::temp_dir().join(format!("o2-sa-{}.json", config::ider::ksuid()));
        std::fs::write(&path, key).unwrap();
        let from_file = gcp(path.to_str().unwrap());
        let inline = gcp(key);
        std::fs::remove_file(&path).unwrap();

        let missing = gcp("/nonexistent/o2/service-account.json");
        assert!(
            missing.contains("Unable to open service account file"),
            "{missing}"
        );
        for error in [&from_file, &inline] {
            assert!(!error.contains("Unable to open"), "{error}");
            assert!(!error.contains("Unable to decode"), "{error}");
        }
        assert_eq!(
            from_file, inline,
            "the file and the inline key build the same way"
        );
    }
}

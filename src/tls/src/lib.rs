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

//! TLS configuration and certificate utilities.

use std::{
    io::BufReader,
    sync::{Arc, Once},
};

use itertools::Itertools;
use rustls::{
    DigitallySignedStruct, RootCertStore, SignatureScheme,
    client::{
        WebPkiServerVerifier,
        danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    },
    crypto::{CryptoProvider, aws_lc_rs, verify_tls12_signature, verify_tls13_signature},
    pki_types::{CertificateDer, ServerName, UnixTime, pem::PemObject},
};

static SKIP_VERIFY_WARNING: Once = Once::new();

/// TLS settings shared by the node's internal HTTP clients (router proxy, heartbeat).
#[derive(Debug, Clone)]
pub struct InternalTls {
    pub enabled: bool,
    pub skip_verify: bool,
    pub cert_domain: String,
    pub roots: config::TlsRootCertificates,
    pub cert_path: String,
    pub post_quantum: bool,
}

impl InternalTls {
    pub fn from_config(cfg: &config::Config) -> Self {
        Self {
            enabled: cfg.http.tls_enabled,
            skip_verify: cfg.http.tls_skip_verify,
            cert_domain: cfg.http.tls_cert_domain.clone(),
            roots: cfg.http.tls_root_certificates,
            cert_path: cfg.http.tls_cert_path.clone(),
            post_quantum: cfg.common.tls_post_quantum_enabled,
        }
    }
}

/// Accepts any certificate chain and name, but still checks handshake signatures.
#[derive(Debug)]
pub struct AcceptAnyCert(pub Arc<CryptoProvider>);

impl ServerCertVerifier for AcceptAnyCert {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

/// Full webpki validation against a fixed name instead of the dialled host.
#[derive(Debug)]
struct FixedNameVerifier {
    inner: Arc<WebPkiServerVerifier>,
    name: ServerName<'static>,
}

impl ServerCertVerifier for FixedNameVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        self.inner
            .verify_server_cert(end_entity, intermediates, &self.name, ocsp_response, now)
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.inner.supported_verify_schemes()
    }
}

/// Builds the aws-lc-rs provider; `post_quantum = false` drops the hybrid group.
pub fn crypto_provider(post_quantum: bool) -> Arc<CryptoProvider> {
    let mut provider = aws_lc_rs::default_provider();
    if !post_quantum {
        provider.kx_groups = vec![
            aws_lc_rs::kx_group::X25519,
            aws_lc_rs::kx_group::SECP256R1,
            aws_lc_rs::kx_group::SECP384R1,
        ];
    }
    Arc::new(provider)
}

/// True when the provider offers the same key exchange groups, in order, as `post_quantum` mode.
pub fn kx_matches(provider: &CryptoProvider, post_quantum: bool) -> bool {
    let want = crypto_provider(post_quantum);
    provider.kx_groups.len() == want.kx_groups.len()
        && provider
            .kx_groups
            .iter()
            .zip(want.kx_groups.iter())
            .all(|(a, b)| a.name() == b.name())
}

/// Installs the process default; an already installed provider must offer the same groups.
pub fn install_default_provider(post_quantum: bool) -> anyhow::Result<()> {
    if CryptoProvider::install_default(crypto_provider(post_quantum).as_ref().clone()).is_ok() {
        return Ok(());
    }
    match CryptoProvider::get_default() {
        Some(installed) if kx_matches(installed, post_quantum) => Ok(()),
        _ => Err(anyhow::anyhow!(
            "a different TLS crypto provider is already installed"
        )),
    }
}

pub fn client_tls_config(tls: &InternalTls) -> anyhow::Result<rustls::ClientConfig> {
    let provider = crypto_provider(tls.post_quantum);
    let builder = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()?;
    let mut config = if tls.skip_verify {
        SKIP_VERIFY_WARNING.call_once(|| {
            log::warn!(
                "ZO_HTTP_TLS_SKIP_VERIFY is on; internal HTTP clients skip certificate checks"
            );
        });
        builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(AcceptAnyCert(provider)))
            .with_no_client_auth()
    } else if !tls.cert_domain.is_empty() {
        let name = ServerName::try_from(tls.cert_domain.clone()).map_err(|e| {
            anyhow::anyhow!("Invalid ZO_HTTP_TLS_CERT_DOMAIN {}: {}", tls.cert_domain, e)
        })?;
        let inner =
            WebPkiServerVerifier::builder_with_provider(Arc::new(root_store(tls)?), provider)
                .build()?;
        builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(FixedNameVerifier { inner, name }))
            .with_no_client_auth()
    } else {
        builder
            .with_root_certificates(root_store(tls)?)
            .with_no_client_auth()
    };
    config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    Ok(config)
}

/// Applies the internal TLS settings only; timeouts, pools and redirects stay with the caller.
pub fn apply_internal_tls(
    builder: reqwest::ClientBuilder,
    tls: &InternalTls,
) -> anyhow::Result<reqwest::ClientBuilder> {
    if !tls.enabled {
        return Ok(builder.danger_accept_invalid_certs(tls.skip_verify));
    }
    Ok(builder.use_preconfigured_tls(client_tls_config(tls)?))
}

pub fn reqwest_client_tls_config() -> Result<reqwest::Client, anyhow::Error> {
    let cfg = config::get_config();
    let client_builder = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(cfg.route.timeout))
        .pool_max_idle_per_host(cfg.route.max_connections)
        .redirect(reqwest::redirect::Policy::none());
    let client_builder = apply_internal_tls(client_builder, &InternalTls::from_config(&cfg))?;
    Ok(client_builder.build()?)
}

/// True when a rustls certificate error is anywhere in the error chain.
pub fn is_certificate_error(err: &(dyn std::error::Error + 'static)) -> bool {
    let mut cur: Option<&(dyn std::error::Error + 'static)> = Some(err);
    while let Some(e) = cur {
        if matches!(
            e.downcast_ref::<rustls::Error>(),
            Some(rustls::Error::InvalidCertificate(_))
        ) {
            return true;
        }
        if let Some(inner) = e
            .downcast_ref::<std::io::Error>()
            .and_then(|io| io.get_ref())
            && is_certificate_error(inner)
        {
            return true;
        }
        cur = e.source();
    }
    false
}

/// The error's message followed by every cause, joined with ": ".
pub fn error_chain(err: &(dyn std::error::Error + 'static)) -> String {
    let mut parts = vec![err.to_string()];
    let mut cur = err.source();
    while let Some(e) = cur {
        let msg = e.to_string();
        if parts.last() != Some(&msg) {
            parts.push(msg);
        }
        cur = e.source();
    }
    parts.join(": ")
}

fn root_store(tls: &InternalTls) -> anyhow::Result<RootCertStore> {
    let mut cert_store = RootCertStore::empty();
    match tls.roots {
        config::TlsRootCertificates::Native => {
            let native_certs = rustls_native_certs::load_native_certs();
            for cert in native_certs.certs {
                cert_store.add(cert)?;
            }
            if let Some(err) = native_certs.errors.first() {
                log::warn!("Failed to load some native certificates: {}", err);
            }
        }
        config::TlsRootCertificates::Webpki => {
            cert_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            if !tls.cert_path.is_empty() {
                let cert_file =
                    &mut BufReader::new(std::fs::File::open(&tls.cert_path).map_err(|e| {
                        anyhow::anyhow!(
                            "Failed to open TLS certificate file {}: {}",
                            tls.cert_path,
                            e
                        )
                    })?);
                let cert_chain = CertificateDer::pem_reader_iter(cert_file);
                cert_store.add_parsable_certificates(cert_chain.try_collect::<_, Vec<_>, _>()?);
            }
        }
    }
    Ok(cert_store)
}

#[cfg(test)]
mod tests {
    use rustls::{ClientConnection, NamedGroup, ServerConnection, pki_types::PrivateKeyDer};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use super::*;

    #[test]
    fn certificate_errors_are_found_through_wrappers() {
        let cert = rustls::Error::InvalidCertificate(rustls::CertificateError::NotValidForName);
        let wrapped = std::io::Error::other(cert.clone());
        assert!(is_certificate_error(&cert));
        assert!(is_certificate_error(&wrapped));
        assert!(!is_certificate_error(&rustls::Error::HandshakeNotComplete));
        assert_eq!(
            error_chain(&std::io::Error::other(std::io::Error::other("inner"))),
            "inner"
        );
    }

    async fn serve(chain: Vec<CertificateDer<'static>>, key: PrivateKeyDer<'static>) -> u16 {
        let server_cfg = rustls::ServerConfig::builder_with_provider(crypto_provider(true))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(chain, key)
            .unwrap();
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(server_cfg));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((tcp, _)) = listener.accept().await {
                let Ok(mut tls) = acceptor.accept(tcp).await else {
                    continue;
                };
                let _ = tls.read(&mut [0u8; 1024]).await;
                let ok = b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
                let _ = tls.write_all(ok).await;
                let _ = tls.shutdown().await;
            }
        });
        port
    }

    fn pump(from: &mut rustls::Connection, to: &mut rustls::Connection) {
        let mut buf = Vec::new();
        while from.wants_write() {
            from.write_tls(&mut buf).unwrap();
        }
        let mut rd = &buf[..];
        while !rd.is_empty() {
            to.read_tls(&mut rd).unwrap();
            to.process_new_packets().unwrap();
        }
    }

    #[test]
    fn negotiated_group_follows_mode() {
        for (mode, expected) in [
            (true, NamedGroup::X25519MLKEM768),
            (false, NamedGroup::X25519),
        ] {
            let provider = crypto_provider(mode);
            let key = rcgen::generate_simple_self_signed(["localhost".to_string()]).unwrap();
            let cert = key.cert.der().clone();
            let der = PrivateKeyDer::try_from(key.signing_key.serialize_der()).unwrap();
            let server_cfg = rustls::ServerConfig::builder_with_provider(provider.clone())
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_no_client_auth()
                .with_single_cert(vec![cert.clone()], der)
                .unwrap();
            let mut roots = rustls::RootCertStore::empty();
            roots.add(cert).unwrap();
            let client_cfg = rustls::ClientConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_root_certificates(roots)
                .with_no_client_auth();
            let mut client: rustls::Connection =
                ClientConnection::new(Arc::new(client_cfg), "localhost".try_into().unwrap())
                    .unwrap()
                    .into();
            let mut server: rustls::Connection =
                ServerConnection::new(Arc::new(server_cfg)).unwrap().into();
            let mut rounds = 0;
            while client.is_handshaking() || server.is_handshaking() {
                rounds += 1;
                assert!(rounds <= 10, "handshake did not finish in 10 rounds");
                pump(&mut client, &mut server);
                pump(&mut server, &mut client);
            }
            let group = match &client {
                rustls::Connection::Client(c) => c.negotiated_key_exchange_group(),
                _ => unreachable!(),
            };
            assert_eq!(group.unwrap().name(), expected, "post_quantum={mode}");
        }
    }

    #[tokio::test]
    async fn internal_client_verification() {
        let _ = CryptoProvider::install_default(crypto_provider(true).as_ref().clone());
        let der = |k: &rcgen::KeyPair| PrivateKeyDer::try_from(k.serialize_der()).unwrap();
        let unrelated = rcgen::generate_simple_self_signed(["node.internal".to_string()]).unwrap();
        let mut ca_params = rcgen::CertificateParams::new(Vec::<String>::new()).unwrap();
        ca_params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
        let ca =
            rcgen::CertifiedIssuer::self_signed(ca_params, rcgen::KeyPair::generate().unwrap())
                .unwrap();
        let leaf_key = rcgen::KeyPair::generate().unwrap();
        let leaf = rcgen::CertificateParams::new(vec!["node.internal".to_string()])
            .unwrap()
            .signed_by(&leaf_key, &ca)
            .unwrap();
        let ca_file = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(ca_file.path(), ca.pem()).unwrap();
        let ca_path = ca_file.path().to_str().unwrap();
        let unrelated_port = serve(
            vec![unrelated.cert.der().clone()],
            der(&unrelated.signing_key),
        )
        .await;
        let leaf_port = serve(vec![leaf.der().clone()], der(&leaf_key)).await;
        for (row, (enabled, port, cert_path, skip_verify, cert_domain, accepted)) in [
            (true, unrelated_port, "", false, "", false),
            (true, unrelated_port, "", true, "", true),
            (true, unrelated_port, "", false, "node.internal", false),
            (true, leaf_port, ca_path, false, "", false),
            (true, leaf_port, ca_path, true, "", true),
            (true, leaf_port, ca_path, false, "node.internal", true),
            (false, unrelated_port, "", false, "", false),
            (false, unrelated_port, "", true, "", true),
        ]
        .into_iter()
        .enumerate()
        {
            let tls = InternalTls {
                enabled,
                skip_verify,
                cert_domain: cert_domain.to_string(),
                roots: config::TlsRootCertificates::Webpki,
                cert_path: cert_path.to_string(),
                post_quantum: true,
            };
            let client = apply_internal_tls(reqwest::Client::builder().no_proxy(), &tls)
                .unwrap()
                .build()
                .unwrap();
            let res = client
                .get(format!("https://127.0.0.1:{port}/healthz"))
                .send()
                .await;
            let status = res.map(|r| r.status().as_u16()).ok();
            assert_eq!(status, accepted.then_some(200), "row {row}");
        }
    }

    #[test]
    fn kx_matches_detects_mode() {
        for (a, b) in [(true, true), (true, false), (false, true), (false, false)] {
            assert_eq!(kx_matches(&crypto_provider(a), b), a == b);
        }
    }
}

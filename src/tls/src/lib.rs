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

use std::{io::BufReader, sync::Arc};

use itertools::Itertools;
use rustls::{
    crypto::{CryptoProvider, aws_lc_rs},
    pki_types::{CertificateDer, pem::PemObject},
};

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

pub fn client_tls_config() -> Result<rustls::ClientConfig, anyhow::Error> {
    let cfg = config::get_config();
    let cert_store = match cfg.http.tls_root_certificates {
        config::TlsRootCertificates::Native => {
            let mut cert_store = rustls::RootCertStore::empty();
            let native_certs = rustls_native_certs::load_native_certs();
            for cert in native_certs.certs {
                cert_store.add(cert)?;
            }
            if let Some(err) = native_certs.errors.first() {
                log::warn!("Failed to load some native certificates: {}", err);
            }
            cert_store
        }
        config::TlsRootCertificates::Webpki => {
            let mut cert_store = rustls::RootCertStore::empty();
            cert_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            if !cfg.http.tls_cert_path.is_empty() {
                let cert_file = &mut BufReader::new(
                    std::fs::File::open(&cfg.http.tls_cert_path).map_err(|e| {
                        anyhow::anyhow!(
                            "Failed to open TLS certificate file {}: {}",
                            cfg.http.tls_cert_path,
                            e
                        )
                    })?,
                );
                let cert_chain = CertificateDer::pem_reader_iter(cert_file);
                cert_store.add_parsable_certificates(cert_chain.try_collect::<_, Vec<_>, _>()?);
            }
            cert_store
        }
    };

    let mut config = rustls::ClientConfig::builder()
        .with_root_certificates(cert_store)
        .with_no_client_auth();

    let protos = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    config.alpn_protocols = protos;

    Ok(config)
}

pub fn reqwest_client_tls_config() -> Result<reqwest::Client, anyhow::Error> {
    let cfg = config::get_config();
    let mut client_builder = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(cfg.route.timeout))
        .pool_max_idle_per_host(cfg.route.max_connections)
        .redirect(reqwest::redirect::Policy::none());

    if cfg.http.tls_enabled {
        let tls_config = client_tls_config()?;
        client_builder = client_builder.use_preconfigured_tls(tls_config);
    }
    if cfg.http.tls_skip_verify {
        client_builder = client_builder.danger_accept_invalid_certs(true);
    }

    Ok(client_builder.build()?)
}

#[cfg(test)]
mod tests {
    use rustls::{ClientConnection, NamedGroup, ServerConnection, pki_types::PrivateKeyDer};

    use super::*;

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
            while client.is_handshaking() || server.is_handshaking() {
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

    #[test]
    fn kx_matches_detects_mode() {
        for (a, b) in [(true, true), (true, false), (false, true), (false, false)] {
            assert_eq!(kx_matches(&crypto_provider(a), b), a == b);
        }
    }
}

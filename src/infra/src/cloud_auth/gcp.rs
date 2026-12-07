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

use config::utils::time::now_micros;
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use serde::Deserialize;
use serde_json::json;
use zeroize::Zeroizing;

use super::{Error, Network, Transport, exchange};

/// Fixed: a key's own `token_uri` would send the signed assertion wherever the key names.
pub const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
pub const CLOUD_PLATFORM_SCOPE: &str = "https://www.googleapis.com/auth/cloud-platform";

#[derive(Deserialize)]
struct ServiceAccountKey {
    client_email: String,
    private_key: String,
    private_key_id: String,
}

/// An access token for a service-account key given as its JSON text.
pub async fn service_account_token(key: &str, scope: &str) -> Result<Zeroizing<String>, Error> {
    service_account_token_via(&Network, key, scope).await
}

/// [`service_account_token`] over `transport`.
pub async fn service_account_token_via(
    transport: &dyn Transport,
    key: &str,
    scope: &str,
) -> Result<Zeroizing<String>, Error> {
    let assertion = assertion(key, scope)?;
    exchange(
        transport,
        TOKEN_URL,
        &[
            ("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer"),
            ("assertion", &assertion),
        ],
    )
    .await
}

fn assertion(key: &str, scope: &str) -> Result<Zeroizing<String>, Error> {
    let key: ServiceAccountKey = serde_json::from_str(key).map_err(|_| Error::Invalid)?;
    let private_key = Zeroizing::new(key.private_key);
    let signing_key =
        EncodingKey::from_rsa_pem(private_key.as_bytes()).map_err(|_| Error::Invalid)?;
    let mut header = Header::new(Algorithm::RS256);
    header.kid = Some(key.private_key_id);
    let iat = now_micros().div_euclid(1_000_000);
    let claims = json!({
        "iss": key.client_email,
        "scope": scope,
        "aud": TOKEN_URL,
        "iat": iat,
        "exp": iat + 600,
    });
    encode(&header, &claims, &signing_key)
        .map(Zeroizing::new)
        .map_err(|_| Error::Invalid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_that_is_not_service_account_json_is_invalid() {
        for key in ["", "/etc/gcp/key.json", r#"{"client_email":"a@b"}"#] {
            assert_eq!(
                assertion(key, CLOUD_PLATFORM_SCOPE).err(),
                Some(Error::Invalid)
            );
        }
        let not_rsa = json!({
            "client_email": "a@b",
            "private_key": "not a pem",
            "private_key_id": "k",
        });
        assert_eq!(
            assertion(&not_rsa.to_string(), CLOUD_PLATFORM_SCOPE).err(),
            Some(Error::Invalid)
        );
    }
}

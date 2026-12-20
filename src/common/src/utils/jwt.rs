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

use base64::Engine as _;
#[cfg(feature = "enterprise")]
use {
    infra::errors::JwtError,
    jsonwebtoken::{
        Algorithm, DecodingKey, TokenData, Validation, decode, decode_header,
        jwk::{self, AlgorithmParameters, KeyAlgorithm},
    },
    serde_json::Value,
    std::collections::HashMap,
};

#[cfg(feature = "enterprise")]
use crate::meta::user::TokenValidationResponse;

/// What a Dex token is checked for; it decides where the email may come from and the role.
#[cfg(feature = "enterprise")]
#[derive(Clone, Copy, Debug)]
pub enum TokenPurpose<'a> {
    /// An interactive sign-in or its refresh.
    Login,
    /// The token `/config/token` receives from Dex's token exchange.
    Exchange,
    /// A Bearer on an ordinary request; one from the exchange connector is read as `Exchange`.
    Request { exchange_connector: &'a str },
    /// A Bearer on `/{org}/mcp` or MCP's loopback call: MCP clients register with Dex
    /// themselves, so a token issued to any Dex client passes until MCP has its own OAuth.
    McpRequest { exchange_connector: &'a str },
}

#[cfg(feature = "enterprise")]
impl TokenPurpose<'_> {
    /// The exchange scope carries no `email`, so only an exchanged token names its user by the
    /// federated id; any other token without a top-level `email` is refused.
    fn reads_federated_id(self, sub: Option<&str>) -> bool {
        match self {
            Self::Login => false,
            Self::Exchange => true,
            Self::Request { exchange_connector } | Self::McpRequest { exchange_connector } => {
                !exchange_connector.is_empty()
                    && sub
                        .and_then(dex_subject)
                        .is_some_and(|subject| subject.connector == exchange_connector)
            }
        }
    }
}

/// The two fields Dex packs into a token's `sub`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DexSubject {
    pub user_id: String,
    pub connector: String,
}

#[cfg(feature = "enterprise")]
pub type VerifyTokenResult = Result<
    (
        TokenValidationResponse,
        Option<TokenData<HashMap<String, Value>>>,
    ),
    anyhow::Error,
>;

/// Convert a `KeyAlgorithm` to an `Algorithm`
///
/// There's no built-in conversion from `KeyAlgorithm`
/// to `Algorithm` so we need to do it manually, while
/// avoiding string conversions.
#[cfg(feature = "enterprise")]
#[inline]
fn key_algorithm_to_algorithm(key_algo: &KeyAlgorithm) -> Option<Algorithm> {
    match key_algo {
        KeyAlgorithm::HS256 => Some(Algorithm::HS256),
        KeyAlgorithm::HS384 => Some(Algorithm::HS384),
        KeyAlgorithm::HS512 => Some(Algorithm::HS512),
        KeyAlgorithm::RS256 => Some(Algorithm::RS256),
        KeyAlgorithm::RS384 => Some(Algorithm::RS384),
        KeyAlgorithm::RS512 => Some(Algorithm::RS512),
        KeyAlgorithm::ES256 => Some(Algorithm::ES256),
        KeyAlgorithm::ES384 => Some(Algorithm::ES384),
        KeyAlgorithm::PS256 => Some(Algorithm::PS256),
        KeyAlgorithm::PS384 => Some(Algorithm::PS384),
        KeyAlgorithm::PS512 => Some(Algorithm::PS512),
        // Other algorithms are not supported yet
        _ => None,
    }
}

/// `aud` holding O2's client is not enough: a token issued to another client may list it too, so
/// `azp`, when present, must be O2's client, and a token for several audiences must carry it.
#[cfg(feature = "enterprise")]
fn check_authorized_party(
    claims: &HashMap<String, Value>,
    client_id: &str,
) -> Result<(), anyhow::Error> {
    let authorized = match claims.get("azp") {
        Some(azp) => azp.as_str() == Some(client_id),
        None => !claims
            .get("aud")
            .and_then(Value::as_array)
            .is_some_and(|aud| aud.len() > 1),
    };
    if authorized {
        Ok(())
    } else {
        Err(anyhow::anyhow!(
            "token was issued to another client than {client_id}"
        ))
    }
}

#[cfg(feature = "enterprise")]
fn token_email(claims: &HashMap<String, Value>, purpose: TokenPurpose<'_>) -> Option<String> {
    fn non_empty(value: &Value) -> Option<&str> {
        value.as_str().filter(|value| !value.is_empty())
    }
    let email = claims.get("email").and_then(non_empty);
    let sub = claims.get("sub").and_then(Value::as_str);
    if email.is_some() || !purpose.reads_federated_id(sub) {
        return email.map(str::to_string);
    }
    let federated = claims.get("federated_claims").and_then(Value::as_object)?;
    federated
        .get("email")
        .and_then(non_empty)
        .or_else(|| federated.get("user_id").and_then(non_empty))
        .map(str::to_string)
}

fn read_varint(bytes: &[u8]) -> Option<(u64, &[u8])> {
    let mut value = 0u64;
    for (i, byte) in bytes.iter().enumerate().take(10) {
        value |= u64::from(byte & 0x7f) << (7 * i);
        if byte & 0x80 == 0 {
            return Some((value, &bytes[i + 1..]));
        }
    }
    None
}

/// Verifies a Dex token against `jwks`: signature, expiry, and that it was issued to `aud`.
#[allow(clippy::type_complexity)]
#[cfg(feature = "enterprise")]
pub fn verify_decode_token(
    token: &str,
    jwks: &str,
    aud: &str,
    get_decode_token: bool,
    purpose: TokenPurpose<'_>,
) -> VerifyTokenResult {
    use config::meta::user::UserRole;

    let jwks: jwk::JwkSet = serde_json::from_str(jwks)?;
    let header = decode_header(token)?;
    let kid = match header.kid {
        Some(k) => k,
        None => return Err(JwtError::MissingAttribute("`kid` header".to_owned()).into()),
    };

    let j = jwks.find(&kid).ok_or(JwtError::KeyNotExists())?;
    let AlgorithmParameters::RSA(rsa) = &j.algorithm else {
        return Err(JwtError::ValidationFailed().into());
    };

    let decoding_key = DecodingKey::from_rsa_components(&rsa.n, &rsa.e)?;

    let mut validation = j
        .common
        .key_algorithm
        .as_ref()
        .and_then(key_algorithm_to_algorithm)
        .map(Validation::new)
        .ok_or(JwtError::ValidationFailed())?;
    // There is no second `exp` check on the auth path, so expiry is enforced here for every token.
    validation.validate_exp = true;
    let any_client = matches!(purpose, TokenPurpose::McpRequest { .. });
    if any_client {
        validation.validate_aud = false;
    } else {
        validation.set_audience(&[aud]);
    }

    let decoded_token =
        decode::<HashMap<String, serde_json::Value>>(token, &decoding_key, &validation)?;
    let claims = &decoded_token.claims;
    if !any_client {
        check_authorized_party(claims, aud)?;
    }

    let user_email = token_email(claims, purpose)
        .ok_or_else(|| JwtError::MissingAttribute("`email` claim".to_owned()))?;
    let claim = |name: &str| {
        claims
            .get(name)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned()
    };

    Ok((
        TokenValidationResponse {
            is_valid: true,
            user_email,
            user_name: claim("name"),
            family_name: claim("family_name"),
            given_name: claim("given_name"),
            is_internal_user: false,
            user_role: matches!(purpose, TokenPurpose::Exchange)
                .then_some(UserRole::ServiceAccount),
        },
        get_decode_token.then_some(decoded_token),
    ))
}

/// Verifies a Dex token with the node's cached keys, refetching them once for an unknown `kid`.
#[cfg(feature = "enterprise")]
pub async fn verify_dex_token(
    token: &str,
    purpose: TokenPurpose<'_>,
    get_decode_token: bool,
) -> VerifyTokenResult {
    use o2_dex::service::auth::{get_dex_jwks, refetch_dex_jwks};

    let client_id = &o2_dex::config::get_config().client_id;
    let keys = get_dex_jwks().await;
    match verify_decode_token(token, &keys, client_id, get_decode_token, purpose) {
        Err(e) if matches!(e.downcast_ref(), Some(JwtError::KeyNotExists())) => {
            match refetch_dex_jwks().await {
                Some(keys) => {
                    verify_decode_token(token, &keys, client_id, get_decode_token, purpose)
                }
                None => Err(e),
            }
        }
        verified => verified,
    }
}

/// Whether Dex issued `token` to O2's own client: the audience and authorized-party checks every
/// `Request` Bearer passes.
#[cfg(feature = "enterprise")]
pub async fn issued_to_o2(token: &str, exchange_connector: &str) -> bool {
    let purpose = TokenPurpose::Request { exchange_connector };
    verify_dex_token(token, purpose, false).await.is_ok()
}

#[cfg(feature = "enterprise")]
pub async fn get_user_name_from_token(auth_str: &str) -> Option<String> {
    let exchange_connector = &o2_dex::config::get_config().token_exchange_connector_id;
    let result = verify_dex_token(
        auth_str.strip_prefix("Bearer")?.trim(),
        TokenPurpose::Request { exchange_connector },
        false,
    )
    .await
    .ok()?;
    result.0.is_valid.then_some(result.0.user_email)
}

/// Dex's `sub` is base64url(protobuf{1: user_id, 2: connector_id}); `None` when it is not that.
pub fn dex_subject(sub: &str) -> Option<DexSubject> {
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(sub.trim_end_matches('='))
        .ok()?;
    let mut rest = bytes.as_slice();
    let (mut user_id, mut connector) = (String::new(), None);
    while !rest.is_empty() {
        let (key, after) = read_varint(rest)?;
        // Dex writes only length-delimited string fields, so any other wire type is not a Dex sub.
        if key & 7 != 2 {
            return None;
        }
        let (len, after) = read_varint(after)?;
        let len = usize::try_from(len).ok()?;
        if after.len() < len {
            return None;
        }
        let (value, after) = after.split_at(len);
        match key >> 3 {
            1 => user_id = std::str::from_utf8(value).ok()?.to_string(),
            2 => connector = Some(std::str::from_utf8(value).ok()?.to_string()),
            _ => {}
        }
        rest = after;
    }
    Some(DexSubject {
        user_id,
        connector: connector?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(feature = "enterprise")]
    use crate::utils::jwt_test_keys as test_keys;

    #[cfg(feature = "enterprise")]
    const CLIENT: &str = "o2-client";
    #[cfg(feature = "enterprise")]
    const EXCHANGE: &str = "o2-exchange";
    /// sub of user `admin` on connector `local`.
    #[cfg(feature = "enterprise")]
    const LOCAL_SUB: &str = "CgVhZG1pbhIFbG9jYWw";
    /// sub of user `sa` on connector `o2-exchange`.
    #[cfg(feature = "enterprise")]
    const EXCHANGE_SUB: &str = "CgJzYRILbzItZXhjaGFuZ2U";

    /// A real RS256 token signed by the test key: a valid O2 sign-in token with `changes` applied,
    /// where a `null` value removes the claim.
    #[cfg(feature = "enterprise")]
    fn mint_token(changes: serde_json::Value) -> String {
        let now = chrono::Utc::now().timestamp();
        let mut claims = serde_json::json!({
            "sub": LOCAL_SUB,
            "aud": CLIENT,
            "iss": "http://localhost:5556/dex",
            "email": "victim@example.com",
            "name": "Victim User",
            "iat": now - 3600,
            "exp": now + 3600,
        });
        let map = claims.as_object_mut().unwrap();
        for (name, value) in changes.as_object().unwrap() {
            if value.is_null() {
                map.remove(name);
            } else {
                map.insert(name.clone(), value.clone());
            }
        }
        test_keys::mint(&claims)
    }

    #[cfg(feature = "enterprise")]
    fn purposes() -> [TokenPurpose<'static>; 4] {
        [
            TokenPurpose::Login,
            TokenPurpose::Exchange,
            TokenPurpose::Request {
                exchange_connector: EXCHANGE,
            },
            TokenPurpose::McpRequest {
                exchange_connector: EXCHANGE,
            },
        ]
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn dex_token_audience_rules() {
        let (o2, multi) = (serde_json::json!(CLIENT), serde_json::json!([CLIENT, "x"]));
        let other = serde_json::json!("other-client");
        for (aud, azp, accepted) in [
            (&o2, None, true),
            (&o2, Some(CLIENT), true),
            (&o2, Some("other-client"), false),
            (&multi, None, false),
            (&multi, Some(CLIENT), true),
            (&other, None, false),
        ] {
            let token = mint_token(serde_json::json!({ "aud": aud, "azp": azp }));
            for purpose in purposes() {
                let result =
                    verify_decode_token(&token, &test_keys::jwks(), CLIENT, false, purpose);
                // A foreign-client token passes only where MCP clients call.
                let any_client = matches!(purpose, TokenPurpose::McpRequest { .. });
                assert_eq!(
                    result.is_ok(),
                    accepted || any_client,
                    "aud {aud} azp {azp:?} {purpose:?}"
                );
            }
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn dex_token_email_by_purpose() {
        use config::meta::user::UserRole;

        let federated =
            |field: &str| serde_json::json!({ "connector_id": EXCHANGE, field: "f@x.io" });
        let shapes = [
            (
                "email",
                serde_json::json!({}),
                Some("victim@example.com"),
                None,
            ),
            (
                "federated email",
                serde_json::json!({ "email": null, "federated_claims": federated("email") }),
                None,
                Some("f@x.io"),
            ),
            (
                "user_id only",
                serde_json::json!({ "email": null, "federated_claims": federated("user_id") }),
                None,
                Some("f@x.io"),
            ),
            ("none", serde_json::json!({ "email": null }), None, None),
        ];
        let request = |exchange_connector| TokenPurpose::Request { exchange_connector };
        for (name, purpose, sub, reads_federated) in [
            ("login", TokenPurpose::Login, EXCHANGE_SUB, false),
            ("exchange", TokenPurpose::Exchange, EXCHANGE_SUB, true),
            (
                "request, exchange sub",
                request(EXCHANGE),
                EXCHANGE_SUB,
                true,
            ),
            ("request, other sub", request(EXCHANGE), LOCAL_SUB, false),
            ("request, connector unset", request(""), EXCHANGE_SUB, false),
        ] {
            for (shape, changes, email, federated_email) in &shapes {
                let mut changes = changes.clone();
                changes["sub"] = sub.into();
                let token = mint_token(changes);
                let want = email.or(federated_email.filter(|_| reads_federated));
                let result =
                    verify_decode_token(&token, &test_keys::jwks(), CLIENT, false, purpose);
                assert_eq!(
                    result.as_ref().ok().map(|(res, _)| res.user_email.as_str()),
                    want,
                    "{name}: {shape}"
                );
                if let Ok((res, _)) = result {
                    let role = matches!(purpose, TokenPurpose::Exchange)
                        .then_some(UserRole::ServiceAccount);
                    assert_eq!(res.user_role, role, "{name}: {shape}");
                }
            }
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn dex_token_expiry_is_enforced_for_every_purpose() {
        let now = chrono::Utc::now().timestamp();
        for (name, exp, accepted) in [
            ("fresh", now + 3600, true),
            ("expired an hour ago", now - 3600, false),
            ("expired ten years ago", now - 315_360_000, false),
        ] {
            let token = mint_token(serde_json::json!({ "exp": exp }));
            for purpose in purposes() {
                let result =
                    verify_decode_token(&token, &test_keys::jwks(), CLIENT, false, purpose);
                assert_eq!(result.is_ok(), accepted, "{name} {purpose:?}");
            }
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_verify_decode_token_missing_kid_header() {
        // Test that the function returns an error when the token header is missing the 'kid' field
        let invalid_token = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.EkN-DOsnsuRjRO6BxXemmJDm3HbxrbRzXglbN2S4sOkopdU4IsDxTI8jO19W_A4K8ZPJijNLis4EZsHeY559a4DFOd50_OqgHGuERTqYZyuhtF39yxJPAjUESwxk2J5k_4zM3O-vtd1Ghyo4IbqKKSy6J9mTniYJPenn5-HIirE";

        let jwks =
            r#"{"keys":[{"kty":"RSA","kid":"test-key","n":"test-n","e":"AQAB","alg":"RS256"}]}"#;

        let result =
            verify_decode_token(invalid_token, jwks, "test-aud", false, TokenPurpose::Login);
        assert!(result.is_err_and(|e| e.to_string().contains("kid")));
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_verify_decode_token_invalid_jwks() {
        // Test that the function handles invalid JWKS format
        let token = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.EkN-DOsnsuRjRO6BxXemmJDm3HbxrbRzXglbN2S4sOkopdU4IsDxTI8jO19W_A4K8ZPJijNLis4EZsHeY559a4DFOd50_OqgHGuERTqYZyuhtF39yxJPAjUESwxk2J5k_4zM3O-vtd1Ghyo4IbqKKSy6J9mTniYJPenn5-HIirE";

        let invalid_jwks = "invalid json";

        let result =
            verify_decode_token(token, invalid_jwks, "test-aud", false, TokenPurpose::Login);
        assert!(result.is_err(), "Should return error for invalid JWKS");
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_verify_decode_token_key_not_found() {
        // Test that the function returns an error when the kid is not found in JWKS
        let token = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6Im5vbmV4aXN0ZW50LWtleSJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.EkN-DOsnsuRjRO6BxXemmJDm3HbxrbRzXglbN2S4sOkopdU4IsDxTI8jO19W_A4K8ZPJijNLis4EZsHeY559a4DFOd50_OqgHGuERTqYZyuhtF39yxJPAjUESwxk2J5k_4zM3O-vtd1Ghyo4IbqKKSy6J9mTniYJPenn5-HIirE";

        let jwks = r#"{"keys":[{"kty":"RSA","kid":"different-key","n":"test-n","e":"AQAB","alg":"RS256"}]}"#;

        let result = verify_decode_token(token, jwks, "test-aud", false, TokenPurpose::Login);
        assert!(result.is_err_and(|e| matches!(e.downcast_ref(), Some(JwtError::KeyNotExists()))));
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_verify_decode_token_non_rsa_algorithm() {
        // Test that the function returns an error for non-RSA algorithms
        let token = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6InRlc3Qta2V5In0.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";

        let jwks = r#"{"keys":[{"kty":"EC","kid":"test-key","crv":"P-256","x":"test-x","y":"test-y","alg":"ES256"}]}"#;

        let result = verify_decode_token(token, jwks, "test-aud", false, TokenPurpose::Login);
        assert!(result.is_err_and(|e| e.to_string().contains("Token can't be verified")));
    }

    #[test]
    fn dex_subject_reads_the_user_and_connector_fields() {
        let subject = |user_id: &str, connector: &str| DexSubject {
            user_id: user_id.to_string(),
            connector: connector.to_string(),
        };
        for (sub, want) in [
            ("CgVhZG1pbhIFbG9jYWw", Some(subject("admin", "local"))),
            ("CgVhZG1pbhIFbG9jYWw=", Some(subject("admin", "local"))),
            ("EgVsb2NhbA", Some(subject("", "local"))),
            ("1234567890", None),
            ("not a dex sub!", None),
            ("", None),
        ] {
            assert_eq!(dex_subject(sub), want, "{sub:?}");
        }
    }
}

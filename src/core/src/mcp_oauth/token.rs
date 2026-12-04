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

//! `/oauth/token` and `/oauth/revoke`: code redeem (§5 "Code claims") and refresh rotation (§6).

use std::net::IpAddr;

use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use config::{
    metrics::mcp_oauth::{MCP_OAUTH_REDEEM_REFUSED_TOTAL, MCP_OAUTH_TOKEN_TOTAL},
    utils::{
        delegation::{
            MCP_FAM, McpClaims, REFRESH_PREFIX, TOKEN_VERSION, refresh_retry_jti,
            refresh_successor, sign_mcp,
        },
        json,
        rand::{random_bytes, random_hex},
        str::constant_time_eq,
    },
};
use infra::{
    db::get_db,
    mcp_oauth::{
        code::{self, CodeClaim, CodeRecord, RedeemInput},
        grant::{self, ABSOLUTE_CAP_MICROS, Grant, IDLE_CAP_MICROS},
        net_prefix,
        refresh::{self, RefreshClaim, RefreshRecord, RotateInput},
        sha256_hex,
    },
};
use serde::Serialize;
use sha2::{Digest, Sha256};

use super::{
    ACCESS_READ, ACCESS_ROLE, Usable, access_scope,
    authorize::is_pkce_value,
    consent::Context,
    email::{Notice, NoticeKind},
    grant_parts, known_scope,
    redirect::Redirect,
    requested_access, resource, resource_org, revoke_detached, revoke_grant, set_remote_machine,
    usable,
};

pub const ACCESS_LIFETIME_SECS: i64 = 3600;
const REFRESH_BYTES: usize = 32;
const JTI_BYTES: usize = 16;
const MICROS: i64 = 1_000_000;
// Never a real /24 or /64, so a code bound to a known network refuses an unresolved redeemer.
const UNRESOLVED_NET: &str = "unresolved";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TokenError {
    InvalidGrant,
    InvalidTarget,
    InvalidScope,
    InvalidRequest,
    UnsupportedGrantType,
    UnauthorizedClient,
}

impl TokenError {
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidGrant => "invalid_grant",
            Self::InvalidTarget => "invalid_target",
            Self::InvalidScope => "invalid_scope",
            Self::InvalidRequest => "invalid_request",
            Self::UnsupportedGrantType => "unsupported_grant_type",
            Self::UnauthorizedClient => "unauthorized_client",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct TokenPair {
    pub access_token: String,
    pub token_type: &'static str,
    pub expires_in: i64,
    pub refresh_token: String,
    pub scope: &'static str,
}

#[derive(Clone, Debug, Default)]
pub struct CodeRequest {
    pub code: String,
    pub redirect_uri: String,
    pub client_id: String,
    pub code_verifier: String,
    pub resource: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct RefreshRequest {
    pub refresh_token: String,
    pub client_id: String,
    pub scope: Option<String>,
}

/// A pair, and the email a remote redeem sends.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Issued {
    pub pair: TokenPair,
    pub notice: Option<Box<Notice>>,
}

pub type TokenResult<T> = anyhow::Result<Result<T, TokenError>>;

/// PKCE first, so a wrong verifier leaves the code; then one claim decides redeem, replay or
/// a network refusal.
pub async fn redeem(
    ctx: Context<'_>,
    ip: Option<IpAddr>,
    req: &CodeRequest,
) -> TokenResult<Issued> {
    let refused = |reason: &str| -> TokenResult<Issued> {
        MCP_OAUTH_REDEEM_REFUSED_TOTAL
            .with_label_values(&[reason])
            .inc();
        Ok(Err(TokenError::InvalidGrant))
    };
    let Some(record) = code::get(&req.code).await? else {
        return refused("missing");
    };
    if !pkce_matches(&req.code_verifier, &record.pkce_challenge) {
        return refused("pkce");
    }
    if let Some(raw) = &req.resource {
        let named = resource_org(ctx.issuer, raw).map(|org| resource(ctx.issuer, &org));
        if named.as_deref() != Some(record.resource.as_str()) {
            return Ok(Err(TokenError::InvalidTarget));
        }
    }
    let (Some((org, user_id, _)), Some(redirect)) = (
        grant_parts(&record.grant_key),
        Redirect::parse(&req.redirect_uri),
    ) else {
        return refused("redirect_mismatch");
    };
    let checked = usable(org, user_id, &record.grant_key, "", ctx.now).await?;
    let live_grant_at = match &checked {
        Usable::Live { grant, .. } => Some(grant.created_at),
        Usable::Refused(_) => None,
    };
    let net = net_of(ip);
    let input = RedeemInput {
        client_id: req.client_id.clone(),
        redirect_uri: redirect.as_str().to_string(),
        redeem_net: net.clone(),
        live_grant_at,
    };
    // Marked before the claim burns the code: a failed mark is a 503 with the code intact, so
    // the retry marks again, while a burnt code would only ever answer `Burnt`.
    if refuses_network(&record, &input, ctx.now) {
        set_remote_machine(&record.grant_key, record.grant_at, ctx.now).await?;
    }
    match code::claim(&req.code, input, ctx.now).await? {
        CodeClaim::Redeemed => {}
        CodeClaim::Replayed => {
            super::audit::record("mcp_code_replay", org, user_id, "").await;
            revoke_detached(&record.grant_key, record.grant_at, ctx.now, "code_replay").await;
            return Ok(Err(TokenError::InvalidGrant));
        }
        CodeClaim::Refused(_) | CodeClaim::Missing => return Ok(Err(TokenError::InvalidGrant)),
    }
    let Usable::Live { grant, email, .. } = checked else {
        return Ok(Err(TokenError::InvalidGrant));
    };
    let remote = !record.net_bound && record.consent_net != net;
    if remote {
        super::audit::record("mcp_remote_redeem", org, user_id, "").await;
    }
    let notice = remote.then(|| {
        Box::new(Notice {
            kind: NoticeKind::RemoteRedeem {
                ip: ip.map_or_else(|| UNRESOLVED_NET.to_string(), |ip| ip.to_string()),
                at: ctx.now,
            },
            to: email,
            app: grant.client_name.clone(),
            org: org.to_string(),
            grant_id: grant::grant_id(&grant.client_id),
            region: grant.region.clone(),
        })
    });
    let refresh_token = format!(
        "{REFRESH_PREFIX}{}",
        BASE64_URL_SAFE_NO_PAD.encode(random_bytes(REFRESH_BYTES))
    );
    let minted = Mint {
        grant_key: &record.grant_key,
        grant: &grant,
        access: grant.access,
        iat: ctx.now / MICROS,
        jti: random_hex(JTI_BYTES),
        refresh_token,
        derived: false,
    };
    let pair = issue(ctx, minted).await?;
    MCP_OAUTH_TOKEN_TOTAL
        .with_label_values(&["authorization_code"])
        .inc();
    Ok(Ok(Issued { pair, notice }))
}

/// Rotation through `refresh::claim`: a 30 s retry from the same network gets the identical pair,
/// other reuse revokes the grant; an unknown scope is refused, and `mcp_read` narrows for good.
pub async fn refresh(
    ctx: Context<'_>,
    ip: Option<IpAddr>,
    req: &RefreshRequest,
) -> TokenResult<TokenPair> {
    if req
        .scope
        .as_deref()
        .is_some_and(|scope| scope.split_whitespace().any(|s| !known_scope(s)))
    {
        return Ok(Err(TokenError::InvalidScope));
    }
    let Some(record) = read_refresh(&req.refresh_token).await? else {
        return Ok(Err(TokenError::InvalidGrant));
    };
    let Some((org, user_id, _)) = grant_parts(&record.grant_key) else {
        return Ok(Err(TokenError::InvalidGrant));
    };
    let checked = usable(org, user_id, &record.grant_key, "", ctx.now).await?;
    let live_grant_at = match &checked {
        Usable::Live { grant, .. } if grant.client_id == req.client_id => Some(grant.created_at),
        _ => None,
    };
    let successor = |key: &[u8]| refresh_successor(key, &req.refresh_token);
    let input = RotateInput {
        live_grant_at,
        net: net_of(ip),
        successor: successor(&ctx.keys.current),
        previous_successor: ctx.keys.previous.as_deref().map(successor),
    };
    let (rotated, fresh) = match refresh::claim(&req.refresh_token, input, ctx.now).await? {
        RefreshClaim::Rotated(rotated) => (rotated, true),
        RefreshClaim::Retry(rotated) => (rotated, false),
        RefreshClaim::Reused(used) => {
            super::audit::record("mcp_refresh_reuse", org, user_id, "").await;
            revoke_detached(&used.grant_key, used.grant_at, ctx.now, "refresh_reuse").await;
            return Ok(Err(TokenError::InvalidGrant));
        }
        RefreshClaim::Refused(_) | RefreshClaim::Missing => {
            return Ok(Err(TokenError::InvalidGrant));
        }
    };
    let Usable::Live { grant, .. } = checked else {
        return Ok(Err(TokenError::InvalidGrant));
    };
    // A retry returns the successor its rotation stored, which the previous key may have derived.
    let key = ctx
        .keys
        .previous
        .as_deref()
        .filter(|key| rotated.replaced_by == sha256_hex(&successor(key)))
        .unwrap_or(&ctx.keys.current);
    let family = match record.access {
        ACCESS_READ => ACCESS_READ,
        _ => ACCESS_ROLE,
    };
    let minted = Mint {
        grant_key: &record.grant_key,
        grant: &grant,
        access: grant
            .access
            .min(family)
            .min(requested_access(req.scope.as_deref())),
        iat: rotated.used_at / MICROS,
        jti: refresh_retry_jti(key, &req.refresh_token),
        refresh_token: successor(key),
        derived: true,
    };
    let pair = issue(ctx, minted).await?;
    if fresh && let Err(e) = grant::touch(&record.grant_key, grant.created_at, ctx.now).await {
        log::warn!("[MCP_OAUTH] last-used bump skipped: {e}");
    }
    MCP_OAUTH_TOKEN_TOTAL
        .with_label_values(&["refresh_token"])
        .inc();
    Ok(Ok(pair))
}

/// RFC 7009: a refresh token ends its grant only for the client it was issued to; an access token
/// just expires, and an unknown token is answered as revoked.
pub async fn revoke(token: &str, client_id: &str, now: i64) -> TokenResult<()> {
    let Some(record) = read_refresh(token).await? else {
        return Ok(Ok(()));
    };
    let issued_to = grant_parts(&record.grant_key).map(|(_, _, grant_id)| grant_id);
    if issued_to != Some(grant::grant_id(client_id).as_str()) {
        return Ok(Err(TokenError::UnauthorizedClient));
    }
    revoke_grant(&record.grant_key, record.grant_at, now, "client_revoke").await?;
    Ok(Ok(()))
}

struct Mint<'a> {
    grant_key: &'a str,
    grant: &'a Grant,
    /// The lower of the grant's access, the family's and the scope asked for.
    access: u8,
    iat: i64,
    jti: String,
    refresh_token: String,
    /// A rotation's successor, derived from the old token, which a concurrent retry may store
    /// first.
    derived: bool,
}

async fn issue(ctx: Context<'_>, mint: Mint<'_>) -> anyhow::Result<TokenPair> {
    let Some((org, user_id, grant_id)) = grant_parts(mint.grant_key) else {
        anyhow::bail!("[MCP_OAUTH] malformed grant key");
    };
    let grant = mint.grant;
    let record = RefreshRecord {
        seq: 1,
        grant_key: mint.grant_key.to_string(),
        grant_at: grant.created_at,
        expires_at: (ctx.now + IDLE_CAP_MICROS).min(grant.consented_at + ABSOLUTE_CAP_MICROS),
        used_at: 0,
        used_net: String::new(),
        replaced_by: String::new(),
        access: mint.access,
    };
    // A retry answers with the access its rotation stored, whatever scope the retry asked for.
    let access = if refresh::put_new(&mint.refresh_token, &record).await? {
        mint.access
    } else if mint.derived
        && let Some(stored) = same_rotation(&mint.refresh_token, &record).await?
    {
        if stored == 0 { mint.access } else { stored }
    } else {
        anyhow::bail!("[MCP_OAUTH] refresh token collision");
    };
    let claims = McpClaims {
        v: TOKEN_VERSION,
        fam: MCP_FAM.to_string(),
        sub: user_id.to_string(),
        org: org.to_string(),
        aud: resource(ctx.issuer, org),
        region: ctx.region.to_string(),
        grant: grant_id.to_string(),
        grant_at: grant.created_at,
        client: grant.client_id.clone(),
        scope: access_scope(access).to_string(),
        iat: mint.iat,
        exp: mint.iat + ACCESS_LIFETIME_SECS,
        jti: mint.jti,
    };
    Ok(TokenPair {
        access_token: sign_mcp(ctx.keys, &claims),
        token_type: "Bearer",
        expires_in: ACCESS_LIFETIME_SECS,
        refresh_token: mint.refresh_token,
        scope: access_scope(access),
    })
}

/// Read on the primary: a retry can follow the rotation that wrote it within milliseconds.
async fn read_refresh(token: &str) -> anyhow::Result<Option<RefreshRecord>> {
    if !token.starts_with(REFRESH_PREFIX) {
        return Ok(None);
    }
    match get_db()
        .await
        .get_with_revision_primary(&refresh::refresh_key(token))
        .await?
    {
        Some((value, _)) => Ok(Some(json::from_slice(&value)?)),
        None => Ok(None),
    }
}

/// The stored successor's access when it belongs to this rotation: the same grant generation.
async fn same_rotation(token: &str, record: &RefreshRecord) -> anyhow::Result<Option<u8>> {
    Ok(read_refresh(token)
        .await?
        .filter(|found| found.grant_key == record.grant_key && found.grant_at == record.grant_at)
        .map(|found| found.access))
}

/// The claim's own network-refusal test (`code::decide`), run before it so the mark goes first.
fn refuses_network(record: &CodeRecord, input: &RedeemInput, now: i64) -> bool {
    record.used_at == 0
        && record.burnt_at == 0
        && record.expires_at > now
        && record.client_id == input.client_id
        && record.redirect_uri == input.redirect_uri
        && input.live_grant_at == Some(record.grant_at)
        && record.net_bound
        && record.consent_net != input.redeem_net
}

fn pkce_matches(verifier: &str, challenge: &str) -> bool {
    let computed = BASE64_URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    is_pkce_value(verifier) && constant_time_eq(computed.as_bytes(), challenge.as_bytes())
}

fn net_of(ip: Option<IpAddr>) -> String {
    ip.map_or_else(|| UNRESOLVED_NET.to_string(), net_prefix)
}

#[cfg(test)]
mod tests {
    use std::{
        sync::atomic::{AtomicU32, Ordering},
        time::Duration,
    };

    use config::{
        meta::user::UserRole,
        utils::{
            delegation::{Keys, SCOPE_MCP, SCOPE_MCP_READ, verify_mcp},
            time::now_micros,
        },
    };

    use super::*;
    use crate::mcp_oauth::{
        DETACHED,
        consent::{Allowed, GrantSeen, Mode, RequestClaims, allow},
        retry_detached,
        test_support::{ISSUER, claims, ctx, keys, member},
    };

    const VERIFIER: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const HOME: &str = "203.0.113.9";
    const AWAY: &str = "198.51.100.7";

    fn ip(raw: &str) -> Option<IpAddr> {
        Some(raw.parse().unwrap())
    }

    /// Consents as a fresh member with `access` and returns the code, the request and the grant
    /// key.
    async fn consented(remote: bool, access: u8) -> (String, RequestClaims, String) {
        let (user_id, _) = member("mcp_token", UserRole::User).await;
        let claims = RequestClaims {
            code_challenge: BASE64_URL_SAFE_NO_PAD.encode(Sha256::digest(VERIFIER.as_bytes())),
            ..claims("mcp_token", &user_id, Mode::Full)
        };
        let keys = keys();
        let Allowed::Redirect { location, .. } =
            allow(ctx(&keys), &claims, access, remote, ip(HOME))
                .await
                .unwrap()
        else {
            panic!("consent refused");
        };
        let code = url::Url::parse(&location)
            .unwrap()
            .query_pairs()
            .find(|(k, _)| k == "code")
            .unwrap()
            .1
            .to_string();
        let key =
            grant::grant_key("mcp_token", &user_id, &grant::grant_id(&claims.client_id)).unwrap();
        (code, claims, key)
    }

    fn request(code: &str, claims: &RequestClaims) -> CodeRequest {
        CodeRequest {
            code: code.to_string(),
            redirect_uri: claims.redirect_uri.clone(),
            client_id: claims.client_id.clone(),
            code_verifier: VERIFIER.to_string(),
            resource: Some(claims.resource.clone()),
        }
    }

    async fn stored(key: &str) -> Grant {
        grant::get(key).await.unwrap().unwrap().0
    }

    async fn settle() {
        let tasks = std::mem::take(&mut *DETACHED.lock());
        for task in tasks {
            task.await.unwrap();
        }
    }

    #[tokio::test]
    async fn redeem_outcomes() {
        let keys = keys();
        let bad = TokenError::InvalidGrant;
        let (code, claims, key) = consented(false, ACCESS_ROLE).await;
        let good = request(&code, &claims);
        let wrong = CodeRequest {
            code_verifier: format!("{VERIFIER}x"),
            ..good.clone()
        };
        let other = CodeRequest {
            resource: Some(format!("{ISSUER}/api/other/mcp")),
            ..good.clone()
        };
        assert_eq!(
            redeem(ctx(&keys), ip(HOME), &wrong).await.unwrap(),
            Err(bad),
            "wrong verifier"
        );
        assert_eq!(
            redeem(ctx(&keys), ip(HOME), &other).await.unwrap(),
            Err(TokenError::InvalidTarget)
        );
        let issued = redeem(ctx(&keys), ip(HOME), &good).await.unwrap().unwrap();
        assert!(issued.notice.is_none(), "a bound redeem sends no email");
        let token = verify_mcp(&keys, &issued.pair.access_token, now_micros() / MICROS).unwrap();
        assert_eq!(
            (token.aud.as_str(), token.scope.as_str()),
            (claims.resource.as_str(), SCOPE_MCP)
        );
        assert_eq!(
            redeem(ctx(&keys), ip(HOME), &good).await.unwrap(),
            Err(bad),
            "replay"
        );
        assert!(
            stored(&key).await.revoked_at > 0,
            "a replay's answer comes after the revoke's first try"
        );
        let rescreen = RequestClaims {
            grant_seen: Some(GrantSeen::of(&stored(&key).await)),
            ..claims.clone()
        };
        assert!(matches!(
            allow(ctx(&keys), &rescreen, ACCESS_ROLE, false, ip(HOME))
                .await
                .unwrap(),
            Allowed::Redirect { .. }
        ));
        assert_eq!(
            redeem(ctx(&keys), ip(HOME), &good).await.unwrap(),
            Err(bad),
            "replay after re-consent"
        );
        settle().await;
        assert_eq!(
            stored(&key).await.revoked_at,
            0,
            "an old code's replay leaves the re-consented grant alone"
        );

        let (code, claims, key) = consented(false, ACCESS_ROLE).await;
        let away = request(&code, &claims);
        assert_eq!(
            redeem(ctx(&keys), ip(AWAY), &away).await.unwrap(),
            Err(bad),
            "other network"
        );
        assert!(
            stored(&key).await.remote_machine,
            "the refusal marks the grant"
        );
        assert_eq!(
            redeem(ctx(&keys), ip(HOME), &away).await.unwrap(),
            Err(bad),
            "burnt"
        );
        assert_eq!(
            stored(&key).await.revoked_at,
            0,
            "a burnt code's retry is no replay"
        );

        let (code, claims, _) = consented(true, ACCESS_ROLE).await;
        let issued = redeem(ctx(&keys), ip(AWAY), &request(&code, &claims))
            .await
            .unwrap()
            .unwrap();
        let notice = issued
            .notice
            .expect("a remote redeem from elsewhere alerts");
        assert!(matches!(notice.kind, NoticeKind::RemoteRedeem { .. }));

        let (_, _, key) = consented(false, ACCESS_ROLE).await;
        let generation = stored(&key).await.created_at;
        let (tries, target) = (std::sync::Arc::new(AtomicU32::new(0)), key.clone());
        let (first, _) = tokio::sync::oneshot::channel();
        let revoked = retry_detached(2, Duration::from_millis(1), first, move || {
            let (tries, key) = (tries.clone(), target.clone());
            async move {
                if tries.fetch_add(1, Ordering::SeqCst) == 0 {
                    anyhow::bail!("store unavailable");
                }
                revoke_grant(&key, generation, now_micros(), "test").await
            }
        })
        .await
        .unwrap();
        assert!(
            revoked && stored(&key).await.revoked_at > 0,
            "a failed first revoke is retried until the grant ends"
        );

        let (code, claims, _) = consented(false, ACCESS_ROLE).await;
        let later = Context {
            now: now_micros() + 2 * code_lifetime(),
            ..ctx(&keys)
        };
        assert_eq!(
            redeem(later, ip(HOME), &request(&code, &claims))
                .await
                .unwrap(),
            Err(bad),
            "expired"
        );
    }

    #[tokio::test]
    async fn refresh_outcomes() {
        let keys = keys();
        let (code, claims, key) = consented(false, ACCESS_ROLE).await;
        let first = redeem(ctx(&keys), ip(HOME), &request(&code, &claims))
            .await
            .unwrap()
            .unwrap()
            .pair;
        let rotate = |token: &str, scope: Option<&str>| RefreshRequest {
            refresh_token: token.to_string(),
            client_id: claims.client_id.clone(),
            scope: scope.map(str::to_string),
        };
        let successor = refresh_successor(&keys.current, &first.refresh_token);
        let raced = read_refresh(&first.refresh_token).await.unwrap().unwrap();
        assert!(
            refresh::put_new(&successor, &raced).await.unwrap(),
            "a concurrent retry stores the successor first"
        );
        let second = refresh(ctx(&keys), ip(HOME), &rotate(&first.refresh_token, None))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(second.refresh_token, successor);
        let retry = refresh(
            ctx(&keys),
            ip(HOME),
            &rotate(&first.refresh_token, Some(SCOPE_MCP_READ)),
        )
        .await
        .unwrap();
        assert_eq!(
            retry,
            Ok(second.clone()),
            "a same-network retry gets the identical pair"
        );
        let rekeyed = Keys {
            current: vec![7u8; 32],
            previous: Some(keys.current.clone()),
        };
        let retry = refresh(ctx(&rekeyed), ip(HOME), &rotate(&first.refresh_token, None))
            .await
            .unwrap();
        assert_eq!(
            retry.map(|pair| pair.refresh_token),
            Ok(second.refresh_token.clone()),
            "a retry on a node whose signing key rotated gets the same successor"
        );
        let widen = refresh(
            ctx(&keys),
            ip(HOME),
            &rotate(&second.refresh_token, Some("mcp_read mcp_write")),
        )
        .await
        .unwrap();
        assert_eq!(widen, Err(TokenError::InvalidScope));
        let foreign = revoke(&second.refresh_token, "another-client", now_micros()).await;
        assert_eq!(foreign.unwrap(), Err(TokenError::UnauthorizedClient));
        assert_eq!(
            stored(&key).await.revoked_at,
            0,
            "another client cannot revoke"
        );
        let reuse = refresh(ctx(&keys), ip(AWAY), &rotate(&first.refresh_token, None))
            .await
            .unwrap();
        assert_eq!(reuse, Err(TokenError::InvalidGrant));
        assert!(
            stored(&key).await.revoked_at > 0,
            "a reuse's answer comes after the revoke's first try"
        );
        let after = refresh(ctx(&keys), ip(HOME), &rotate(&second.refresh_token, None))
            .await
            .unwrap();
        assert_eq!(
            after,
            Err(TokenError::InvalidGrant),
            "nothing rotates on a revoked grant"
        );

        // A read-only grant, an `mcp_read` refresh and "Make read-only" each narrow for good.
        let scope_of = |pair: &TokenPair| {
            let token = verify_mcp(&keys, &pair.access_token, now_micros() / MICROS).unwrap();
            assert_eq!(token.scope, pair.scope);
            pair.scope
        };
        let pair = |access: u8| {
            let keys = &keys;
            async move {
                let (code, claims, key) = consented(false, access).await;
                let issued = redeem(ctx(keys), ip(HOME), &request(&code, &claims)).await;
                (issued.unwrap().unwrap().pair, key)
            }
        };
        let next = |token: String, scope: Option<&'static str>| {
            let (keys, request) = (&keys, rotate(&token, scope));
            async move {
                let pair = refresh(ctx(keys), ip(HOME), &request).await;
                pair.unwrap().unwrap()
            }
        };
        let (read, _) = pair(ACCESS_READ).await;
        assert_eq!(scope_of(&read), SCOPE_MCP_READ, "read-only consent");
        let widen = next(read.refresh_token, Some(SCOPE_MCP)).await;
        assert_eq!(scope_of(&widen), SCOPE_MCP_READ, "asked to widen");
        let (role, key) = pair(ACCESS_ROLE).await;
        assert_eq!(scope_of(&role), SCOPE_MCP, "role consent");
        let asked = next(role.refresh_token, Some(SCOPE_MCP_READ)).await;
        assert_eq!(scope_of(&asked), SCOPE_MCP_READ, "mcp_read asked");
        let later = next(asked.refresh_token, None).await;
        assert_eq!(scope_of(&later), SCOPE_MCP_READ, "a later refresh stays");
        assert_eq!(stored(&key).await.access, ACCESS_ROLE, "the grant stays");
        let (role, key) = pair(ACCESS_ROLE).await;
        let grant_at = stored(&key).await.created_at;
        crate::mcp_oauth::narrow_generation(&key, grant_at)
            .await
            .unwrap();
        let narrowed = next(role.refresh_token, None).await;
        assert_eq!(scope_of(&narrowed), SCOPE_MCP_READ, "made read-only");
    }

    fn code_lifetime() -> i64 {
        crate::mcp_oauth::consent::CODE_LIFETIME_MICROS
    }
}

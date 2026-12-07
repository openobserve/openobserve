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
            refresh_successor, sign_mcp, verify_mcp,
        },
        json,
        rand::{random_bytes, random_hex},
        str::constant_time_eq,
    },
};
use infra::{
    db::get_db,
    mcp_oauth::{
        code::{self, CodeClaim, CodeRecord, RedeemInput, RedeemRefusal},
        grant::{self, ABSOLUTE_CAP_MICROS, AppClass, Grant, IDLE_CAP_MICROS},
        net_prefix,
        refresh::{self, RefreshClaim, RefreshRecord, RotateInput},
        sha256_hex,
    },
};
use serde::Serialize;
use sha2::{Digest, Sha256};

use super::{
    ACCESS_READ, ACCESS_ROLE, Usable, access_name, access_scope,
    audit::{self, Call},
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
    UnsupportedTokenType,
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
            Self::UnsupportedTokenType => "unsupported_token_type",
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
    let call = |code| token_call(ctx, ip, code);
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
    let (Some((org, user_id, grant_id)), Some(redirect)) = (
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
            let detail = format!("grant={grant_id} ip={}", ip_text(ip));
            audit::record(call(400), "mcp_code_replay", org, user_id, &detail).await;
            let (key, grant_at) = (&record.grant_key, record.grant_at);
            revoke_detached(key, grant_at, None, ctx.now, "code_replay").await;
            return Ok(Err(TokenError::InvalidGrant));
        }
        CodeClaim::Refused(RedeemRefusal::Network) => {
            let detail = away_detail(grant_id, ip, &record.consent_net);
            let event = "mcp_redeem_refused_network";
            audit::record(call(400), event, org, user_id, &detail).await;
            return Ok(Err(TokenError::InvalidGrant));
        }
        CodeClaim::Refused(_) | CodeClaim::Missing => return Ok(Err(TokenError::InvalidGrant)),
    }
    let Usable::Live {
        grant,
        email,
        access: limit,
        ..
    } = checked
    else {
        return Ok(Err(TokenError::InvalidGrant));
    };
    let remote =
        grant.app_class == AppClass::Local && !record.net_bound && record.consent_net != net;
    if remote {
        let detail = away_detail(grant_id, ip, &record.consent_net);
        audit::record(call(200), "mcp_remote_redeem", org, user_id, &detail).await;
    }
    let notice = remote.then(|| {
        Box::new(Notice {
            kind: NoticeKind::RemoteRedeem {
                ip: ip_text(ip),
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
        limit,
        iat: ctx.now / MICROS,
        jti: random_hex(JTI_BYTES),
        refresh_token,
        derived: false,
    };
    let pair = issue(ctx, minted).await?;
    let detail = format!("grant={grant_id} access={}", access_name(grant.access));
    audit::record(call(200), "mcp_code_redeemed", org, user_id, &detail).await;
    MCP_OAUTH_TOKEN_TOTAL
        .with_label_values(&["authorization_code"])
        .inc();
    Ok(Ok(Issued { pair, notice }))
}

/// Rotation through `refresh::claim`: a 30 s retry from the same network gets the identical pair,
/// other reuse ends that device's token; an unknown scope is refused, and `mcp_read` narrows for
/// good.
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
    let Some((org, user_id, grant_id)) = grant_parts(&record.grant_key) else {
        return Ok(Err(TokenError::InvalidGrant));
    };
    let call = |code| token_call(ctx, ip, code);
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
            let detail = format!(
                "grant={grant_id} ip={} used_net={}",
                ip_text(ip),
                used.used_net
            );
            audit::record(call(400), "mcp_refresh_reuse", org, user_id, &detail).await;
            let grant_at = used.grant_at;
            let key = &record.grant_key;
            revoke_detached(key, grant_at, Some(used), ctx.now, "refresh_reuse").await;
            return Ok(Err(TokenError::InvalidGrant));
        }
        RefreshClaim::Refused(_) | RefreshClaim::Missing => {
            return Ok(Err(TokenError::InvalidGrant));
        }
    };
    let Usable::Live {
        grant,
        access: limit,
        ..
    } = checked
    else {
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
        limit,
        iat: rotated.used_at / MICROS,
        jti: refresh_retry_jti(key, &req.refresh_token),
        refresh_token: successor(key),
        derived: true,
    };
    let pair = issue(ctx, minted).await?;
    if fresh {
        let detail = format!("grant={grant_id}");
        audit::record(call(200), "mcp_token_refreshed", org, user_id, &detail).await;
        if let Err(e) = grant::touch(&record.grant_key, grant.created_at, ctx.now).await {
            log::warn!("[MCP_OAUTH] last-used bump skipped: {e}");
        }
    }
    MCP_OAUTH_TOKEN_TOTAL
        .with_label_values(&["refresh_token"])
        .inc();
    Ok(Ok(pair))
}

/// RFC 7009: a refresh token ends its grant only for the client it was issued to; a live access
/// token is refused, as it only expires, and an unknown token is answered as revoked.
pub async fn revoke(
    ctx: Context<'_>,
    ip: Option<IpAddr>,
    token: &str,
    client_id: &str,
) -> TokenResult<()> {
    if verify_mcp(ctx.keys, token, ctx.now / MICROS).is_ok() {
        return Ok(Err(TokenError::UnsupportedTokenType));
    }
    let Some(record) = read_refresh(token).await? else {
        return Ok(Ok(()));
    };
    let issued_to = grant_parts(&record.grant_key).map(|(_, _, grant_id)| grant_id);
    if issued_to != Some(grant::grant_id(client_id).as_str()) {
        return Ok(Err(TokenError::UnauthorizedClient));
    }
    let call = Call {
        path: "/oauth/revoke",
        ..token_call(ctx, ip, 200)
    };
    let (key, grant_at) = (&record.grant_key, record.grant_at);
    revoke_grant(call, key, grant_at, ctx.now, "client_revoke").await?;
    Ok(Ok(()))
}

struct Mint<'a> {
    grant_key: &'a str,
    grant: &'a Grant,
    /// The lower of the grant's access, the family's and the scope asked for, which the refresh
    /// record keeps, so lifting an admin's limit restores it on the next refresh.
    access: u8,
    /// The grant check's access with an admin's limit applied; only the tokens' scope follows it.
    limit: u8,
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
    let scope = access_scope(access.min(mint.limit));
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
        scope: scope.to_string(),
        iat: mint.iat,
        exp: mint.iat + ACCESS_LIFETIME_SECS,
        jti: mint.jti,
    };
    Ok(TokenPair {
        access_token: sign_mcp(ctx.keys, &claims),
        token_type: "Bearer",
        expires_in: ACCESS_LIFETIME_SECS,
        refresh_token: mint.refresh_token,
        scope,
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

fn token_call(ctx: Context<'_>, ip: Option<IpAddr>, code: u16) -> Call<'_> {
    Call {
        path: "/oauth/token",
        code,
        ip,
        user_agent: ctx.user_agent,
    }
}

fn net_of(ip: Option<IpAddr>) -> String {
    ip.map_or_else(|| UNRESOLVED_NET.to_string(), net_prefix)
}

fn ip_text(ip: Option<IpAddr>) -> String {
    ip.map_or_else(|| UNRESOLVED_NET.to_string(), |ip| ip.to_string())
}

/// A redeem from outside the network the consent came from, refused or alerted.
fn away_detail(grant_id: &str, ip: Option<IpAddr>, consent_net: &str) -> String {
    format!(
        "grant={grant_id} ip={} consent_net={consent_net}",
        ip_text(ip)
    )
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
            delegation::{Keys, SCOPE_MCP, SCOPE_MCP_READ},
            time::now_micros,
        },
    };

    use super::*;
    use crate::mcp_oauth::{
        DETACHED, admin,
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

    async fn consented(remote: bool, access: u8) -> (String, RequestClaims, String) {
        consented_as(AppClass::Local, remote, access).await
    }

    /// Consents to a `class` app as a fresh member with `access` and returns the code, the
    /// request and the grant key.
    async fn consented_as(
        class: AppClass,
        remote: bool,
        access: u8,
    ) -> (String, RequestClaims, String) {
        let (user_id, _) = member("mcp_token", UserRole::User).await;
        let base = claims("mcp_token", &user_id, Mode::Full);
        let redirect_uri = match class {
            AppClass::Local => base.redirect_uri.clone(),
            AppClass::Web => "https://app.example.com/cb".to_string(),
        };
        let claims = RequestClaims {
            code_challenge: BASE64_URL_SAFE_NO_PAD.encode(Sha256::digest(VERIFIER.as_bytes())),
            app_class: class,
            redirect_uri,
            ..base
        };
        let code = code_for(&claims, remote, access).await;
        let key =
            grant::grant_key("mcp_token", &user_id, &grant::grant_id(&claims.client_id)).unwrap();
        (code, claims, key)
    }

    async fn code_for(claims: &RequestClaims, remote: bool, access: u8) -> String {
        let keys = keys();
        let Allowed::Redirect { location, .. } =
            allow(ctx(&keys), claims, access, remote, ip(HOME))
                .await
                .unwrap()
        else {
            panic!("consent refused");
        };
        url::Url::parse(&location)
            .unwrap()
            .query_pairs()
            .find(|(k, _)| k == "code")
            .unwrap()
            .1
            .to_string()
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
        let redeemed = format!("mcp_code_redeemed org=mcp_token user={}", claims.user_id);
        let call = token_call(ctx(&keys), ip(HOME), 200);
        assert!(
            audit::RECORDED
                .lock()
                .iter()
                .any(|line| line.starts_with(&redeemed) && line.ends_with(&format!("{call:?}"))),
            "a redeem is audited with its address and client"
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

        let (code, claims, key) = consented_as(AppClass::Web, false, ACCESS_ROLE).await;
        let issued = redeem(ctx(&keys), ip(AWAY), &request(&code, &claims))
            .await
            .unwrap()
            .expect("a hosted app redeems from its own servers");
        assert!(
            issued.notice.is_none(),
            "a hosted app's redeem is no remote redeem"
        );
        assert!(
            !stored(&key).await.remote_machine,
            "a hosted app's redeem leaves the grant unmarked"
        );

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
                let keys = crate::mcp_oauth::test_support::keys();
                let call = token_call(ctx(&keys), None, 400);
                revoke_grant(call, &key, generation, now_micros(), "test").await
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
        let refreshes = || {
            let event = format!("mcp_token_refreshed org=mcp_token user={}", claims.user_id);
            let records = audit::RECORDED.lock();
            records.iter().filter(|r| r.starts_with(&event)).count()
        };
        assert_eq!(refreshes(), 1);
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
        assert_eq!(refreshes(), 1, "which is no second refresh in the audit");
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
        for (token, client_id, want) in [
            (
                second.refresh_token.as_str(),
                "another-client",
                Err(TokenError::UnauthorizedClient),
            ),
            (
                &second.access_token,
                &claims.client_id,
                Err(TokenError::UnsupportedTokenType),
            ),
            ("unknown", &claims.client_id, Ok(())),
        ] {
            let got = revoke(ctx(&keys), ip(HOME), token, client_id).await;
            assert_eq!(got.unwrap(), want, "revoking {token}");
        }
        assert_eq!(
            stored(&key).await.revoked_at,
            0,
            "another client cannot revoke"
        );
        let reuse = refresh(ctx(&keys), ip(AWAY), &rotate(&first.refresh_token, None))
            .await
            .unwrap();
        assert_eq!(reuse, Err(TokenError::InvalidGrant));
        assert_eq!(
            stored(&key).await.revoked_at,
            0,
            "a reuse keeps the grant for the other devices"
        );
        let after = refresh(ctx(&keys), ip(HOME), &rotate(&second.refresh_token, None))
            .await
            .unwrap();
        assert_eq!(
            after,
            Err(TokenError::InvalidGrant),
            "a reuse's answer comes after its live token ended"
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

        // An admin's limit on the person narrows each token; the grant keeps what was approved.
        let (code, claims, key) = consented(false, ACCESS_ROLE).await;
        let (_, user_id, grant_id) = grant_parts(&key).unwrap();
        let limit = async |on| {
            let done = admin::limit_person("mcp_token", user_id, grant_id, on, now_micros()).await;
            assert!(matches!(done.unwrap(), admin::Revoked::Done(_)));
        };
        limit(true).await;
        let issued = redeem(ctx(&keys), ip(HOME), &request(&code, &claims)).await;
        let limited = issued.unwrap().unwrap().pair;
        assert_eq!(scope_of(&limited), SCOPE_MCP_READ, "redeemed while limited");
        let still = next(limited.refresh_token, None).await;
        assert_eq!(scope_of(&still), SCOPE_MCP_READ, "refreshed while limited");
        limit(false).await;
        let lifted = next(still.refresh_token, None).await;
        assert_eq!(scope_of(&lifted), SCOPE_MCP, "refreshed after the lift");
    }

    #[tokio::test]
    async fn a_refresh_reuse_ends_only_its_own_device() {
        let keys = keys();
        let (code, claims, key) = consented(false, ACCESS_ROLE).await;
        let connect = async |code: &str| {
            let issued = redeem(ctx(&keys), ip(HOME), &request(code, &claims)).await;
            issued.unwrap().unwrap().pair.refresh_token
        };
        let consent_again = async || {
            let again = RequestClaims {
                grant_seen: Some(GrantSeen::of(&stored(&key).await)),
                ..claims.clone()
            };
            code_for(&again, false, ACCESS_ROLE).await
        };
        let rotate = async |token: &str, net: &str| {
            let request = RefreshRequest {
                refresh_token: token.to_string(),
                client_id: claims.client_id.clone(),
                scope: None,
            };
            let pair = refresh(ctx(&keys), ip(net), &request).await.unwrap();
            pair.map(|pair| pair.refresh_token)
        };
        let bad = Err(TokenError::InvalidGrant);

        let first = connect(&code).await;
        let other = connect(&consent_again().await).await;
        let second = rotate(&first, HOME).await.unwrap();
        let third = rotate(&second, HOME).await.unwrap();
        assert_eq!(rotate(&first, AWAY).await, bad, "reused");
        assert_eq!(rotate(&third, HOME).await, bad, "its live token is ended");
        let other = rotate(&other, HOME).await.expect("the other device works");

        let mut record = read_refresh(&other).await.unwrap().unwrap();
        let rotation = RotateInput {
            live_grant_at: Some(record.grant_at),
            net: net_of(ip(HOME)),
            successor: refresh_successor(&keys.current, &other),
            previous_successor: None,
        };
        refresh::claim(&other, rotation, now_micros())
            .await
            .unwrap();
        assert_eq!(rotate(&other, AWAY).await, bad, "reused during a rotation");
        let unstored = rotate(&other, HOME).await.unwrap();
        assert_eq!(rotate(&unstored, HOME).await, bad, "which then stores it");
        assert_eq!(stored(&key).await.revoked_at, 0);

        let endless = format!("{other}-endless");
        (record.used_at, record.replaced_by) = (1, sha256_hex(&endless));
        refresh::put_new(&endless, &record).await.unwrap();
        assert_eq!(rotate(&endless, HOME).await, bad);
        assert!(
            stored(&key).await.revoked_at > 0,
            "more links than it follows"
        );
    }

    #[tokio::test]
    async fn refusals_and_remote_redeems_name_the_grant_and_address() {
        let keys = keys();
        let redeem_from = async |remote: bool, net: &str, times: usize| {
            let (code, claims, key) = consented(remote, ACCESS_ROLE).await;
            let mut pair = None;
            for _ in 0..times {
                let issued = redeem(ctx(&keys), ip(net), &request(&code, &claims)).await;
                pair = pair.or(issued.unwrap().ok().map(|issued| issued.pair));
            }
            (key, claims.client_id, pair)
        };
        let (replayed, ..) = redeem_from(false, HOME, 2).await;
        let (refused, ..) = redeem_from(false, AWAY, 1).await;
        let (remote, ..) = redeem_from(true, AWAY, 1).await;
        let (reused, client_id, first) = redeem_from(false, HOME, 1).await;
        let rotate = |net| {
            let request = RefreshRequest {
                refresh_token: first.clone().unwrap().refresh_token,
                client_id: client_id.clone(),
                scope: None,
            };
            let keys = &keys;
            async move { refresh(ctx(keys), ip(net), &request).await.unwrap() }
        };
        assert!(rotate(HOME).await.is_ok());
        assert_eq!(rotate(AWAY).await, Err(TokenError::InvalidGrant));
        let home = net_of(ip(HOME));
        for (event, key, detail) in [
            ("mcp_code_replay", &replayed, format!("ip={HOME}")),
            (
                "mcp_redeem_refused_network",
                &refused,
                format!("ip={AWAY} consent_net={home}"),
            ),
            (
                "mcp_remote_redeem",
                &remote,
                format!("ip={AWAY} consent_net={home}"),
            ),
            (
                "mcp_refresh_reuse",
                &reused,
                format!("ip={AWAY} used_net={home}"),
            ),
        ] {
            let (org, user_id, grant_id) = grant_parts(key).unwrap();
            let want = format!("{event} org={org} user={user_id} grant={grant_id} {detail} ");
            let recorded = audit::RECORDED.lock();
            assert!(
                recorded.iter().any(|line| line.starts_with(&want)),
                "{want}"
            );
        }
    }

    fn code_lifetime() -> i64 {
        crate::mcp_oauth::consent::CODE_LIFETIME_MICROS
    }
}

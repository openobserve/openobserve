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

use bytes::Bytes;
use config::{metrics::mcp_oauth::MCP_OAUTH_REDEEM_REFUSED_TOTAL, utils::json};
use serde::{Deserialize, Serialize};

use super::{CODE_PREFIX, decide_and_write, read_primary, sha256_hex};
use crate::{db::get_db, errors::Result};

/// Times are microseconds, 0 meaning never; only the code's SHA-256 is in the key.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodeRecord {
    pub seq: u64,
    pub grant_key: String,
    pub grant_at: i64,
    pub client_id: String,
    pub redirect_uri: String,
    pub pkce_challenge: String,
    pub resource: String,
    pub consent_net: String,
    pub net_bound: bool,
    pub expires_at: i64,
    pub used_at: i64,
    pub burnt_at: i64,
}

/// What the token request presents; `live_grant_at` is the live grant's `created_at`, if any.
#[derive(Clone, Debug)]
pub struct RedeemInput {
    pub client_id: String,
    pub redirect_uri: String,
    pub redeem_net: String,
    pub live_grant_at: Option<i64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RedeemRefusal {
    Expired,
    Burnt,
    ClientMismatch,
    RedirectMismatch,
    GrantMismatch,
    Network,
}

impl RedeemRefusal {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Expired => "expired",
            Self::Burnt => "burnt",
            Self::ClientMismatch => "client_mismatch",
            Self::RedirectMismatch => "redirect_mismatch",
            Self::GrantMismatch => "grant_mismatch",
            Self::Network => "network",
        }
    }
}

/// `Replayed` only follows a successful redeem; the caller revokes the grant for it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CodeClaim {
    Redeemed,
    Replayed,
    Refused(RedeemRefusal),
    Missing,
}

pub async fn put_new(code: &str, record: &CodeRecord) -> Result<bool> {
    get_db()
        .await
        .put_if_revision(&code_key(code), Bytes::from(json::to_vec(record)?), None)
        .await
}

/// Read on the primary, since the token request often follows the code's write at once.
pub async fn get(code: &str) -> Result<Option<CodeRecord>> {
    match read_primary(&code_key(code)).await? {
        Some(value) => Ok(Some(json::from_slice(&value)?)),
        None => Ok(None),
    }
}

/// Single use across nodes: the checks and the `used_at` or `burnt_at` write share one transaction.
pub async fn claim(code: &str, input: RedeemInput, now: i64) -> Result<CodeClaim> {
    let outcome = decide_and_write(&code_key(code), false, move |current| {
        decide(current, &input, now)
    })
    .await?;
    let reason = match outcome {
        CodeClaim::Redeemed => None,
        CodeClaim::Replayed => Some("replayed"),
        CodeClaim::Refused(refusal) => Some(refusal.as_str()),
        CodeClaim::Missing => Some("missing"),
    };
    if let Some(reason) = reason {
        MCP_OAUTH_REDEEM_REFUSED_TOTAL
            .with_label_values(&[reason])
            .inc();
    }
    Ok(outcome)
}

pub fn code_key(code: &str) -> String {
    format!("{CODE_PREFIX}{}", sha256_hex(code))
}

/// Only a network refusal writes (`burnt_at`); the other refusals leave the code redeemable.
fn decide(
    current: Option<&[u8]>,
    input: &RedeemInput,
    now: i64,
) -> Result<(CodeClaim, Option<Bytes>)> {
    let Some(current) = current else {
        return Ok((CodeClaim::Missing, None));
    };
    let record: CodeRecord = json::from_slice(current)?;
    if record.used_at > 0 {
        return Ok((CodeClaim::Replayed, None));
    }
    let refusal = if record.burnt_at > 0 {
        Some(RedeemRefusal::Burnt)
    } else if record.expires_at <= now {
        Some(RedeemRefusal::Expired)
    } else if record.client_id != input.client_id {
        Some(RedeemRefusal::ClientMismatch)
    } else if record.redirect_uri != input.redirect_uri {
        Some(RedeemRefusal::RedirectMismatch)
    } else if input.live_grant_at != Some(record.grant_at) {
        Some(RedeemRefusal::GrantMismatch)
    } else {
        None
    };
    if let Some(refusal) = refusal {
        return Ok((CodeClaim::Refused(refusal), None));
    }
    let seq = record.seq + 1;
    let (outcome, written) = if record.net_bound && record.consent_net != input.redeem_net {
        let burnt = CodeRecord {
            seq,
            burnt_at: now,
            ..record
        };
        (CodeClaim::Refused(RedeemRefusal::Network), burnt)
    } else {
        let used = CodeRecord {
            seq,
            used_at: now,
            ..record
        };
        (CodeClaim::Redeemed, used)
    };
    Ok((outcome, Some(Bytes::from(json::to_vec(&written)?))))
}

#[cfg(test)]
pub(crate) mod tests {
    use config::utils::rand::random_hex;

    use super::*;
    use crate::db::create_table;

    pub(crate) const NOW: i64 = 1_800_000_000_000_000;
    pub(crate) const GRANT_AT: i64 = 1_700_000_000_000_000;

    pub(crate) fn record(net_bound: bool) -> CodeRecord {
        CodeRecord {
            seq: 1,
            grant_key: "/mcp_grant/org/u_01/g".to_string(),
            grant_at: GRANT_AT,
            client_id: "client".to_string(),
            redirect_uri: "http://127.0.0.1:8976/callback".to_string(),
            pkce_challenge: "challenge".to_string(),
            resource: "https://o2.example.com/api/org/mcp".to_string(),
            consent_net: "203.0.113.0/24".to_string(),
            net_bound,
            expires_at: NOW + 60_000_000,
            used_at: 0,
            burnt_at: 0,
        }
    }

    pub(crate) fn input() -> RedeemInput {
        RedeemInput {
            client_id: "client".to_string(),
            redirect_uri: "http://127.0.0.1:8976/callback".to_string(),
            redeem_net: "203.0.113.0/24".to_string(),
            live_grant_at: Some(GRANT_AT),
        }
    }

    pub(crate) async fn fresh_code(net_bound: bool) -> String {
        create_table().await.unwrap();
        let code = format!("code_{}", random_hex(16));
        assert!(put_new(&code, &record(net_bound)).await.unwrap());
        code
    }

    #[tokio::test]
    async fn code_claim_outcomes() {
        let other_net = RedeemInput {
            redeem_net: "198.51.100.0/24".to_string(),
            ..input()
        };
        let refused = CodeClaim::Refused;
        for (name, net_bound, first, then, outcomes) in [
            (
                "redeem, then a replay",
                true,
                input(),
                input(),
                [CodeClaim::Redeemed, CodeClaim::Replayed],
            ),
            (
                "net-bound burn is not a replay",
                true,
                other_net.clone(),
                input(),
                [
                    refused(RedeemRefusal::Network),
                    refused(RedeemRefusal::Burnt),
                ],
            ),
            (
                "unbound ignores the network",
                false,
                other_net,
                input(),
                [CodeClaim::Redeemed, CodeClaim::Replayed],
            ),
            (
                "client mismatch does not burn",
                true,
                RedeemInput {
                    client_id: "other".to_string(),
                    ..input()
                },
                input(),
                [refused(RedeemRefusal::ClientMismatch), CodeClaim::Redeemed],
            ),
            (
                "redirect mismatch does not burn",
                true,
                RedeemInput {
                    redirect_uri: "http://127.0.0.1:1/cb".to_string(),
                    ..input()
                },
                input(),
                [
                    refused(RedeemRefusal::RedirectMismatch),
                    CodeClaim::Redeemed,
                ],
            ),
            (
                "old grant_at after a revoke and replace",
                true,
                RedeemInput {
                    live_grant_at: Some(GRANT_AT + 1),
                    ..input()
                },
                RedeemInput {
                    live_grant_at: None,
                    ..input()
                },
                [
                    refused(RedeemRefusal::GrantMismatch),
                    refused(RedeemRefusal::GrantMismatch),
                ],
            ),
        ] {
            let code = fresh_code(net_bound).await;
            assert_eq!(
                claim(&code, first, NOW).await.unwrap(),
                outcomes[0],
                "{name}"
            );
            assert_eq!(
                claim(&code, then, NOW).await.unwrap(),
                outcomes[1],
                "{name}, second"
            );
        }
        let code = fresh_code(true).await;
        let expires_at = record(true).expires_at;
        assert_eq!(
            claim(&code, input(), expires_at).await.unwrap(),
            refused(RedeemRefusal::Expired)
        );
        assert_eq!(
            claim("never-issued", input(), NOW).await.unwrap(),
            CodeClaim::Missing
        );
        let stored = get(&code).await.unwrap().unwrap();
        assert_eq!(
            (stored.used_at, stored.burnt_at),
            (0, 0),
            "expiry writes nothing"
        );
    }

    #[tokio::test]
    async fn every_write_changes_the_revision() {
        let code = fresh_code(true).await;
        let key = code_key(&code);
        let db = get_db().await;
        let (_, before) = db.get_with_revision(&key).await.unwrap().unwrap();
        assert_eq!(
            claim(&code, input(), NOW).await.unwrap(),
            CodeClaim::Redeemed
        );
        let (_, after) = db.get_with_revision(&key).await.unwrap().unwrap();
        assert_ne!(before, after);
        assert_eq!(get(&code).await.unwrap().unwrap().seq, 2);
    }
}

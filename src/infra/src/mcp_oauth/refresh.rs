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
use config::{metrics::mcp_oauth::MCP_OAUTH_REFRESH_REUSE_TOTAL, utils::json};
use serde::{Deserialize, Serialize};

use super::{REFRESH_PREFIX, decide_and_write, sha256_hex};
use crate::{db::get_db, errors::Result};

/// A reuse inside this window from the same network with the same successor is a retry.
pub const RETRY_WINDOW_MICROS: i64 = 30_000_000;
/// Far more rotations than a client makes in the hour a used record is kept.
const MAX_LINKS: usize = 64;

/// Times are microseconds, 0 meaning never; `replaced_by` is the successor's SHA-256.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RefreshRecord {
    pub seq: u64,
    pub grant_key: String,
    pub grant_at: i64,
    pub expires_at: i64,
    pub used_at: i64,
    pub used_net: String,
    pub replaced_by: String,
    /// The access this token family reaches at most; 0, from earlier builds, follows the grant.
    #[serde(default)]
    pub access: u8,
}

/// `successor` is `refresh_successor(key, token)`; `live_grant_at` as in a code redeem.
#[derive(Clone, Debug)]
pub struct RotateInput {
    pub live_grant_at: Option<i64>,
    pub net: String,
    pub successor: String,
    /// The successor under the previous signing key: a retry may reach a node whose key rotated.
    pub previous_successor: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RefreshRefusal {
    Expired,
    GrantMismatch,
}

/// Each found variant carries the stored record: the caller needs its grant, and `used_at` as
/// `iat`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RefreshClaim {
    Rotated(RefreshRecord),
    Retry(RefreshRecord),
    Reused(RefreshRecord),
    Refused(RefreshRefusal),
    Missing,
}

pub async fn put_new(token: &str, record: &RefreshRecord) -> Result<bool> {
    get_db()
        .await
        .put_if_revision(
            &refresh_key(token),
            Bytes::from(json::to_vec(record)?),
            None,
        )
        .await
}

/// One rotation per token across nodes; any reuse but a retry is `Reused`.
pub async fn claim(token: &str, input: RotateInput, now: i64) -> Result<RefreshClaim> {
    let outcome = decide_and_write(&refresh_key(token), false, move |current| {
        decide(current, &input, now)
    })
    .await?;
    if matches!(outcome, RefreshClaim::Reused(_)) {
        MCP_OAUTH_REFRESH_REUSE_TOTAL.inc();
    }
    Ok(outcome)
}

/// Ends the live token that `used` was rotated into; false when the links run past `MAX_LINKS`.
pub async fn end_successor(used: &RefreshRecord, now: i64) -> Result<bool> {
    let mut next = used.replaced_by.clone();
    for _ in 0..MAX_LINKS {
        let unstored = RefreshRecord {
            used_at: 0,
            used_net: String::new(),
            replaced_by: String::new(),
            ..used.clone()
        };
        let key = format!("{REFRESH_PREFIX}{next}");
        let followed = decide_and_write(&key, false, move |current| {
            // A rotation under way has yet to store its successor, and then finds it ended.
            let live = match current {
                Some(current) => json::from_slice::<RefreshRecord>(current)?,
                None => unstored,
            };
            if live.used_at > 0 {
                return Ok((Some(live.replaced_by), None));
            }
            let ended = RefreshRecord {
                expires_at: now,
                ..live
            };
            Ok((None, Some(Bytes::from(json::to_vec(&ended)?))))
        })
        .await?;
        match followed {
            Some(successor) => next = successor,
            None => return Ok(true),
        }
    }
    Ok(false)
}

pub fn refresh_key(token: &str) -> String {
    format!("{REFRESH_PREFIX}{}", sha256_hex(token))
}

fn decide(
    current: Option<&[u8]>,
    input: &RotateInput,
    now: i64,
) -> Result<(RefreshClaim, Option<Bytes>)> {
    let Some(current) = current else {
        return Ok((RefreshClaim::Missing, None));
    };
    let record: RefreshRecord = json::from_slice(current)?;
    let grant_matches = input.live_grant_at == Some(record.grant_at);
    if record.used_at > 0 {
        let same_successor = std::iter::once(&input.successor)
            .chain(&input.previous_successor)
            .any(|successor| record.replaced_by == sha256_hex(successor));
        let retry = now - record.used_at <= RETRY_WINDOW_MICROS
            && record.used_net == input.net
            && same_successor;
        let outcome = match (retry, grant_matches) {
            (false, _) => RefreshClaim::Reused(record),
            (true, true) => RefreshClaim::Retry(record),
            (true, false) => RefreshClaim::Refused(RefreshRefusal::GrantMismatch),
        };
        return Ok((outcome, None));
    }
    if record.expires_at <= now {
        return Ok((RefreshClaim::Refused(RefreshRefusal::Expired), None));
    }
    if !grant_matches {
        return Ok((RefreshClaim::Refused(RefreshRefusal::GrantMismatch), None));
    }
    let rotated = RefreshRecord {
        seq: record.seq + 1,
        used_at: now,
        used_net: input.net.clone(),
        replaced_by: sha256_hex(&input.successor),
        ..record
    };
    let write = Bytes::from(json::to_vec(&rotated)?);
    Ok((RefreshClaim::Rotated(rotated), Some(write)))
}

#[cfg(test)]
mod tests {
    use config::utils::rand::random_hex;

    use super::*;
    use crate::{
        db::create_table,
        mcp_oauth::code::{self, CodeClaim},
    };

    const NOW: i64 = 1_800_000_000_000_000;
    const GRANT_AT: i64 = 1_700_000_000_000_000;

    fn record() -> RefreshRecord {
        RefreshRecord {
            seq: 1,
            grant_key: "/mcp_grant/org/u_01/g".to_string(),
            grant_at: GRANT_AT,
            expires_at: NOW + 3_600_000_000,
            used_at: 0,
            used_net: String::new(),
            replaced_by: String::new(),
            access: 0,
        }
    }

    fn rotate(net: &str, successor: &str) -> RotateInput {
        RotateInput {
            live_grant_at: Some(GRANT_AT),
            net: net.to_string(),
            successor: successor.to_string(),
            previous_successor: None,
        }
    }

    async fn fresh_token() -> String {
        create_table().await.unwrap();
        let token = format!("o2mr_{}", random_hex(16));
        assert!(put_new(&token, &record()).await.unwrap());
        token
    }

    fn kind(claim: &RefreshClaim) -> &'static str {
        match claim {
            RefreshClaim::Rotated(_) => "rotated",
            RefreshClaim::Retry(_) => "retry",
            RefreshClaim::Reused(_) => "reused",
            RefreshClaim::Refused(RefreshRefusal::Expired) => "expired",
            RefreshClaim::Refused(RefreshRefusal::GrantMismatch) => "grant_mismatch",
            RefreshClaim::Missing => "missing",
        }
    }

    #[tokio::test]
    async fn refresh_claim_outcomes() {
        let net = "203.0.113.0/24";
        let later = NOW + RETRY_WINDOW_MICROS + 1;
        let stale_grant = RotateInput {
            live_grant_at: Some(GRANT_AT + 1),
            ..rotate(net, "next")
        };
        for (name, second, at, expected) in [
            (
                "same net and successor within 30 s",
                rotate(net, "next"),
                NOW + RETRY_WINDOW_MICROS,
                "retry",
            ),
            ("after 30 s", rotate(net, "next"), later, "reused"),
            (
                "another net",
                rotate("198.51.100.0/24", "next"),
                NOW + 1,
                "reused",
            ),
            (
                "another successor under either key",
                RotateInput {
                    previous_successor: Some("older".to_string()),
                    ..rotate(net, "other")
                },
                NOW + 1,
                "reused",
            ),
            (
                "retry on a node whose signing key rotated since",
                RotateInput {
                    previous_successor: Some("next".to_string()),
                    ..rotate(net, "rekeyed")
                },
                NOW + 1,
                "retry",
            ),
            (
                "retry after the grant was replaced",
                stale_grant,
                NOW + 1,
                "grant_mismatch",
            ),
        ] {
            let token = fresh_token().await;
            let first = claim(&token, rotate(net, "next"), NOW).await.unwrap();
            let RefreshClaim::Rotated(rotated) = &first else {
                panic!("{name}: {first:?}");
            };
            assert_eq!((rotated.used_at, rotated.seq), (NOW, 2), "{name}");
            assert_eq!(rotated.replaced_by, sha256_hex("next"), "{name}");
            assert_eq!(
                kind(&claim(&token, second, at).await.unwrap()),
                expected,
                "{name}"
            );
        }
        let token = fresh_token().await;
        let stale_grant = RotateInput {
            live_grant_at: None,
            ..rotate(net, "next")
        };
        let expires_at = record().expires_at;
        for (input, at, expected) in [
            (rotate(net, "next"), expires_at, "expired"),
            (stale_grant, NOW, "grant_mismatch"),
            (rotate(net, "next"), NOW, "rotated"),
        ] {
            assert_eq!(kind(&claim(&token, input, at).await.unwrap()), expected);
        }
        assert_eq!(
            kind(&claim("o2mr_unknown", rotate(net, "n"), NOW).await.unwrap()),
            "missing"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_claims_have_one_winner() {
        for _ in 0..5 {
            let code = code::tests::fresh_code(true).await;
            let racers = [0, 1].map(|_| {
                let code = code.clone();
                tokio::spawn(async move {
                    code::claim(&code, code::tests::input(), code::tests::NOW)
                        .await
                        .unwrap()
                })
            });
            let mut redeemed = 0;
            for racer in racers {
                redeemed += usize::from(racer.await.unwrap() == CodeClaim::Redeemed);
            }
            assert_eq!(redeemed, 1, "code");

            let token = fresh_token().await;
            let racers = [0, 1].map(|_| {
                let token = token.clone();
                tokio::spawn(async move {
                    claim(&token, rotate("203.0.113.0/24", "next"), NOW)
                        .await
                        .unwrap()
                })
            });
            let mut rotated = 0;
            for racer in racers {
                rotated += usize::from(matches!(racer.await.unwrap(), RefreshClaim::Rotated(_)));
            }
            assert_eq!(rotated, 1, "refresh");
        }
    }
}

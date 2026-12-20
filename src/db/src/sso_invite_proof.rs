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
use infra::db::get_db;
use serde::{Deserialize, Serialize};

const PROOF_PREFIX: &str = "/sso_invite_proof/";
const SECRET_LEN: usize = 43;

static LAST_SWEEP: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);

/// The secret one invite email carries for its invitee, keyed by the secret's hash: it accepts
/// that invite with no second email, once.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct InviteProof {
    pub email: String,
    pub org_id: String,
    pub invite_token: String,
    pub expires_at: i64,
    #[serde(default)]
    pub used_at: Option<i64>,
}

impl InviteProof {
    /// Whether the proof accepts `invite_token` for `email` at `now`.
    pub fn accepts(&self, email: &str, invite_token: &str, now: i64) -> bool {
        self.used_at.is_none()
            && self.expires_at > now
            && self.invite_token == invite_token
            && self.email == crate::sso_binding::normalize_email(email)
    }
}

/// The invitation email's secret and the invite it belongs to, as a browser carries them into
/// an SSO sign-in; kept with the sign-in's login state until its callback.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CarriedProof {
    pub invite_token: String,
    pub secret: String,
}

/// Stores a proof for the invite and returns its secret, which only the invite email holds.
pub async fn issue(
    email: &str,
    org_id: &str,
    invite_token: &str,
    expires_at: i64,
    now: i64,
) -> anyhow::Result<String> {
    sweep(now).await;
    let secret = config::utils::rand::generate_random_string(SECRET_LEN);
    let proof = InviteProof {
        email: crate::sso_binding::normalize_email(email),
        org_id: org_id.to_string(),
        invite_token: invite_token.to_string(),
        expires_at,
        used_at: None,
    };
    let value = Bytes::from(serde_json::to_vec(&proof)?);
    if !crate::sso_outbox::put_if_revision(&key(&secret), value, None).await? {
        anyhow::bail!("an invite proof with the same hash exists");
    }
    Ok(secret)
}

/// Whether the carried proof still accepts its invite for `email`; a sign-in reads it and never
/// spends it, and a proof this region has not seen yet proves nothing.
pub async fn proves(carried: &CarriedProof, email: &str, now: i64) -> bool {
    match load(&carried.secret).await {
        Ok(Some((proof, _))) => proof.accepts(email, &carried.invite_token, now),
        Ok(None) => false,
        Err(e) => {
            log::error!("[SSO] reading {email}'s invite proof failed: {e}");
            false
        }
    }
}

/// Runs `accept` when the proof accepts this invite and spends the proof only after it succeeded,
/// so a refused accept keeps it; `None` when no proof applies and the email must be confirmed.
pub async fn accept_with<T>(
    secret: Option<&str>,
    email: &str,
    invite_token: &str,
    now: i64,
    accept: impl Future<Output = anyhow::Result<T>>,
) -> Option<anyhow::Result<T>> {
    let secret = secret?;
    match load(secret).await {
        Ok(Some((proof, _))) if proof.accepts(email, invite_token, now) => {}
        Ok(_) => {
            log::info!("[SSO] {email}'s invite proof does not accept this invite");
            return None;
        }
        Err(e) => {
            log::error!("[SSO] reading {email}'s invite proof failed: {e}");
            return None;
        }
    }
    // Two accepts can both pass the check; the invite's own claim lets only one of them join.
    let accepted = accept.await;
    if accepted.is_ok() {
        match spend(secret, email, invite_token, now).await {
            Ok(true) => {}
            Ok(false) => log::info!("[SSO] {email}'s invite proof was spent concurrently"),
            Err(e) => log::warn!("[SSO] spending {email}'s invite proof failed: {e}"),
        }
    }
    Some(accepted)
}

/// Spends the proof when it accepts this invite for this email; of two spends, one wins.
pub async fn spend(
    secret: &str,
    email: &str,
    invite_token: &str,
    now: i64,
) -> anyhow::Result<bool> {
    let Some((proof, revision)) = load(secret).await? else {
        return Ok(false);
    };
    if !proof.accepts(email, invite_token, now) {
        return Ok(false);
    }
    let key = key(secret);
    let used = InviteProof {
        used_at: Some(now),
        ..proof
    };
    let value = Bytes::from(serde_json::to_vec(&used)?);
    crate::sso_outbox::put_if_revision(&key, value, Some(revision)).await
}

/// Applies another region's write to a proof; a spent proof never comes back unspent.
pub async fn apply_replica(key: &str, value: Option<Bytes>) -> anyhow::Result<()> {
    let Some(value) = value else {
        return apply_replica_delete(key, config::utils::time::now_micros()).await;
    };
    let incoming: InviteProof = serde_json::from_slice(&value)?;
    crate::sso_binding::apply_unless(key, value, |stored: InviteProof| {
        stored.used_at.is_some() && incoming.used_at.is_none()
    })
    .await
}

/// Deletes unless the row is a spent proof inside its lifetime: that tombstone is what keeps a
/// late copy of the original from reviving it.
async fn apply_replica_delete(key: &str, now: i64) -> anyhow::Result<()> {
    for _ in 0..3 {
        let Some((stored, revision)) = get_db().await.get_with_revision_primary(key).await? else {
            return Ok(());
        };
        let tombstone = serde_json::from_slice::<InviteProof>(&stored)
            .is_ok_and(|proof| proof.used_at.is_some() && proof.expires_at > now);
        if tombstone || get_db().await.delete_if_revision(key, revision).await? {
            return Ok(());
        }
    }
    anyhow::bail!("{key} kept changing")
}

async fn load(secret: &str) -> anyhow::Result<Option<(InviteProof, u64)>> {
    if secret.len() != SECRET_LEN || !secret.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Ok(None);
    }
    let Some((value, revision)) = get_db().await.get_with_revision(&key(secret)).await? else {
        return Ok(None);
    };
    Ok(Some((serde_json::from_slice(&value)?, revision)))
}

/// Drops expired proofs, spent ones too: a spent proof stays as its tombstone until then. Runs at
/// most once per interval on this node, so a batch of invites does not list every proof each time.
async fn sweep(now: i64) {
    if !crate::sso_link::sweep_due(&LAST_SWEEP, now) {
        return;
    }
    let rows = match get_db().await.list(PROOF_PREFIX).await {
        Ok(rows) => rows,
        Err(e) => {
            log::warn!("[SSO] listing invite proofs failed: {e}");
            return;
        }
    };
    for (key, value) in rows {
        let dead = match serde_json::from_slice::<InviteProof>(&value) {
            Ok(proof) => proof.expires_at <= now,
            Err(_) => true,
        };
        if dead && let Err(e) = crate::sso_outbox::delete_if_exists(&key).await {
            log::warn!("[SSO] sweeping an invite proof failed: {e}");
        }
    }
}

fn key(secret: &str) -> String {
    format!("{PROOF_PREFIX}{}", sha256::digest(secret))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn an_invite_proof_accepts_its_own_invite_once() {
        let _ = infra::db::create_table().await;
        let run = config::utils::time::now_micros();
        let email = format!("carol{run}@x.io");
        let token = format!("invite{run}");
        let secret = issue(&email, "acme", &token, i64::MAX, run).await.unwrap();
        let stored = get_db().await.get(&key(&secret)).await.unwrap();
        assert!(
            !String::from_utf8_lossy(&stored).contains(&secret),
            "only the hash is stored"
        );
        let carried = |secret: &str, token: &str| CarriedProof {
            invite_token: token.to_string(),
            secret: secret.to_string(),
        };
        assert!(
            proves(&carried(&secret, &token), &email.to_uppercase(), run).await,
            "a sign-in of the invited email"
        );
        let wrong = config::utils::rand::generate_random_string(SECRET_LEN);
        for (name, secret, email, token) in [
            (
                "a wrong secret",
                wrong.as_str(),
                email.clone(),
                token.as_str(),
            ),
            (
                "another email",
                secret.as_str(),
                format!("eve{run}@x.io"),
                token.as_str(),
            ),
            (
                "another invite",
                secret.as_str(),
                email.clone(),
                "other-invite",
            ),
        ] {
            let proven = proves(&carried(secret, token), &email, run).await;
            assert!(!proven, "{name}: a sign-in");
            assert!(!spend(secret, &email, token, run).await.unwrap(), "{name}");
        }
        let upper = email.to_uppercase();
        let (first, second) = tokio::join!(
            spend(&secret, &upper, &token, run),
            spend(&secret, &email, &token, run)
        );
        assert_eq!(
            [first.unwrap(), second.unwrap()]
                .iter()
                .filter(|w| **w)
                .count(),
            1
        );
        assert!(!spend(&secret, &email, &token, run).await.unwrap(), "used");
        let after = proves(&carried(&secret, &token), &email, run).await;
        assert!(!after, "a sign-in after the accept spent it");
        let tombstone = load(&secret).await.unwrap().expect("a spent proof stays");
        assert!(tombstone.0.used_at.is_some(), "as its tombstone");
        let original = InviteProof {
            email: email.clone(),
            org_id: "acme".into(),
            invite_token: token.clone(),
            expires_at: i64::MAX,
            used_at: None,
        };
        let bytes = |proof: &InviteProof| Bytes::from(serde_json::to_vec(proof).unwrap());
        for (name, expires_at, kept) in [
            (
                "a live spent proof outlives a replica delete",
                i64::MAX,
                true,
            ),
            ("an expired one goes with the sweep's delete", run, false),
        ] {
            let replica = config::utils::rand::generate_random_string(SECRET_LEN);
            let spent = InviteProof {
                expires_at,
                used_at: Some(run),
                ..original.clone()
            };
            apply_replica(&key(&replica), Some(bytes(&spent)))
                .await
                .unwrap();
            apply_replica(&key(&replica), None).await.unwrap();
            let stored = load(&replica).await.unwrap();
            assert_eq!(stored.is_some(), kept, "{name}");
            if kept {
                apply_replica(&key(&replica), Some(bytes(&original)))
                    .await
                    .unwrap();
                let (late, _) = load(&replica).await.unwrap().unwrap();
                assert!(
                    !late.accepts(&email, &token, run),
                    "{name}: the delayed original"
                );
            }
        }
        let expired = issue(&email, "acme", &token, run, run).await.unwrap();
        assert!(
            !spend(&expired, &email, &token, run).await.unwrap(),
            "expired"
        );

        let kept = issue(&email, "acme", &token, i64::MAX, run).await.unwrap();
        let refused = async { Err::<(), _>(anyhow::anyhow!("the free-org limit")) };
        let failed = accept_with(Some(&kept), &email, &token, run, refused).await;
        assert!(
            failed.is_some_and(|r| r.is_err()),
            "the accept ran, refused"
        );
        let joined = std::sync::atomic::AtomicBool::new(false);
        let claim = || async {
            // The invite's own claim: of two accepts, only the first joins.
            if joined.swap(true, std::sync::atomic::Ordering::SeqCst) {
                anyhow::bail!("no longer valid");
            }
            Ok(())
        };
        let (first, second) = tokio::join!(
            accept_with(Some(&kept), &email, &token, run, claim()),
            accept_with(Some(&kept), &email, &token, run, claim())
        );
        let accepted = [first, second]
            .into_iter()
            .filter(|r| matches!(r, Some(Ok(()))))
            .count();
        assert_eq!(accepted, 1, "the refused accept kept the proof; one join");
        let again = accept_with(Some(&kept), &email, &token, run, async { Ok(()) }).await;
        assert!(again.is_none(), "spent once an accept succeeded");
    }
}

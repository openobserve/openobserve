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

//! Own test binary: installing the process-wide master key would break other infra tests.

use aes_siv::{KeyInit, siv::Aes256Siv};
use base64::{Engine, prelude::BASE64_STANDARD};
use config::utils::encryption::Algorithm;
use infra::{
    db::get_orm_client_rw,
    secrets::{self, SecretError, SecretMaterial, SecretOwnerKind},
    table::{
        cipher::{self, DEFAULT_DEK_NAME, WRAP_V2_PREFIX},
        synthetics_probe_tokens,
    },
};
use sea_orm::{ConnectionTrait, Statement};

const ORG: &str = "acme";
const MASTER: [u8; 64] = [7; 64];
const DEK: [u8; 64] = [3; 64];
const PRE_STORE_KINDS: [SecretOwnerKind; 4] = [
    SecretOwnerKind::Task,
    SecretOwnerKind::Scorer,
    SecretOwnerKind::PromptWebhook,
    SecretOwnerKind::WorkflowTrigger,
];

async fn run(sql: &str) {
    let db = get_orm_client_rw().await;
    db.execute(Statement::from_string(db.get_database_backend(), sql))
        .await
        .unwrap_or_else(|e| panic!("{sql}: {e}"));
}

/// Runs every registered migration, the teardown last, on the store `ZO_META_STORE` names.
async fn migrated_meta_store(data_dir: &std::path::Path) {
    let dir = format!("{}/", data_dir.display());
    // SAFETY: set before any thread reads the config, which is loaded once on first use.
    unsafe {
        std::env::set_var("ZO_LOCAL_MODE", "true");
        if std::env::var("ZO_META_STORE").is_err() {
            std::env::set_var("ZO_META_STORE", "sqlite");
        }
        std::env::set_var("ZO_DATA_DIR", &dir);
        std::env::set_var("ZO_DATA_DB_DIR", format!("{dir}db/"));
    }
    std::fs::create_dir_all(data_dir.join("db")).unwrap();
    infra::db::create_table().await.unwrap();
    infra::db_init().await.unwrap();
    infra::table::migrate().await.unwrap();
}

/// Sealed by hand: boot no longer writes `o2w2:` rows but must still read the ones the store left.
async fn seed_o2w2_dek() {
    let ad: Vec<u8> = [ORG, "cipher_key", DEFAULT_DEK_NAME, "true"]
        .iter()
        .flat_map(|part| [&(part.len() as u32).to_be_bytes()[..], part.as_bytes()].concat())
        .collect();
    let sealed = Aes256Siv::new_from_slice(&MASTER)
        .unwrap()
        .encrypt([ad], BASE64_STANDARD.encode(DEK).as_bytes())
        .unwrap();
    let data = format!("{WRAP_V2_PREFIX}{}", BASE64_STANDARD.encode(sealed));
    run(&format!(
        "INSERT INTO cipher_keys (org, created_by, created_at, name, kind, data, is_system) \
         VALUES ('{ORG}', 'system', 1, '{DEFAULT_DEK_NAME}', 'cipher_key', '{data}', TRUE)"
    ))
    .await;
}

fn material(kind: SecretOwnerKind) -> SecretMaterial {
    SecretMaterial::Token {
        value: format!("value-{}", kind.as_str()),
    }
}

async fn seed_credential(kind: SecretOwnerKind, state: &str, grace_expires_at: &str) {
    let plain = serde_json::to_string(&material(kind)).unwrap();
    let sealed = Algorithm::Aes256Siv.encrypt(&DEK, &plain).unwrap();
    let kind = kind.as_str();
    run(&format!(
        "INSERT INTO llm_secrets (id, secret_ref, org_id, owner_kind, owner_id, purpose, state, \
         ciphertext, grace_expires_at, created_at, updated_at) VALUES ('{kind}-{state}', \
         'ref-{kind}', '{ORG}', '{kind}', 'owner-{kind}', 'auth', '{state}', '{sealed}', \
         {grace_expires_at}, 1, 1)"
    ))
    .await;
}

/// A slot's database outlives this test; a wrapped key row left behind fails later `boot(None)`s.
async fn clear_shared_slot_rows() {
    for table in ["cipher_keys", "llm_secrets", "synthetics_probe_tokens"] {
        run(&format!("DELETE FROM {table}")).await;
    }
}

#[tokio::test]
async fn retained_credential_paths_work_after_the_real_migrations() {
    let data_dir = tempfile::tempdir().unwrap();
    migrated_meta_store(data_dir.path()).await;
    let outcome = tokio::spawn(retained_credential_paths()).await;
    clear_shared_slot_rows().await;
    outcome.unwrap();
}

async fn retained_credential_paths() {
    seed_o2w2_dek().await;
    cipher::boot(Some(&BASE64_STANDARD.encode(MASTER)))
        .await
        .unwrap();
    assert!(cipher::is_encrypting(), "the o2w2 row unwraps at boot");
    assert_eq!(cipher::get_dek(ORG).await.unwrap(), DEK);

    for kind in PRE_STORE_KINDS {
        seed_credential(kind, secrets::CURRENT, "NULL").await;
    }
    seed_credential(SecretOwnerKind::Task, "retired", "5").await;
    assert_eq!(secrets::sweep_expired().await.unwrap(), 1);
    let swept = secrets::resolve_record(
        ORG,
        "ref-task",
        SecretOwnerKind::Task,
        "owner-task",
        "retired",
    )
    .await;
    assert!(matches!(swept, Err(SecretError::NotFound)), "{swept:?}");
    for kind in PRE_STORE_KINDS {
        let owner = format!("owner-{}", kind.as_str());
        let reference = format!("ref-{}", kind.as_str());
        let (meta, opened) =
            secrets::resolve_record(ORG, &reference, kind, &owner, secrets::CURRENT)
                .await
                .unwrap();
        assert_eq!(meta.owner_kind, kind);
        assert_eq!(opened, material(kind), "{}", kind.as_str());
    }

    run(
        "INSERT INTO synthetics_probe_tokens (id, org_id, token, enabled, created_by, created_at, \
         updated_at, name, is_default) VALUES ('t1', 'acme', 'o2syn_plain', TRUE, 'u', 1, 1, \
         'default', TRUE)",
    )
    .await;
    let token = synthetics_probe_tokens::find_global("o2syn_plain")
        .await
        .unwrap()
        .expect("the saved plaintext token authenticates");
    assert_eq!(token.org_id, ORG);
}

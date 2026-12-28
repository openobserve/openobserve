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

//! Service layer for the `providers` table.
//!
//! All functions operate with **plaintext** `auth_config` at the service
//! boundary. Encryption (write) and decryption (read) are handled transparently
//! using the org's per-org DEK via [`cipher::get_dek`].

use sea_orm::{
    ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder, QuerySelect, Schema, Set,
};
use serde::{Deserialize, Serialize};

use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors,
    table::{
        cipher,
        entity::providers::{ActiveModel, Column, Entity, Model},
    },
};

/// Optional execution limits applied independently to one configured Provider.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderRateLimits {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_concurrency: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requests_per_minute: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens_per_minute: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Provider {
    pub id: String,
    pub org_id: String,
    pub name: String,
    pub provider_type: String,
    pub endpoint: Option<String>,
    pub default_model: String,
    pub available_models: Vec<String>,
    /// Plaintext auth config at the service layer (e.g. `{"api_key": "sk-..."}`).
    /// At rest, this is encrypted with the org's DEK before being stored.
    pub auth_config: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rate_limits: Option<ProviderRateLimits>,
    pub is_default: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

// ---------------------------------------------------------------------------
// Encryption helpers (AES-256-SIV with the org DEK)
// ---------------------------------------------------------------------------

fn encrypt_data(dek: &[u8], plaintext: &str) -> Result<String, errors::Error> {
    config::utils::encryption::Algorithm::Aes256Siv
        .encrypt(dek, plaintext)
        .map_err(|e| errors::Error::Message(e.to_string()))
}

fn decrypt_data(dek: &[u8], ciphertext_b64: &str) -> Result<String, errors::Error> {
    config::utils::encryption::Algorithm::Aes256Siv
        .decrypt(dek, ciphertext_b64)
        .map_err(|e| errors::Error::Message(e.to_string()))
}

// ---------------------------------------------------------------------------
// Model conversion
// ---------------------------------------------------------------------------

fn model_to_provider(model: Model, dek: &[u8]) -> Result<Provider, errors::Error> {
    let auth_config = match model.auth_config.as_deref() {
        Some(ct) if !ct.is_empty() => {
            let plaintext = decrypt_data(dek, ct)?;
            serde_json::from_str(&plaintext).map_err(|e| errors::Error::Message(e.to_string()))?
        }
        _ => serde_json::Value::Null,
    };
    Ok(Provider {
        id: model.id,
        org_id: model.org_id,
        name: model.name,
        provider_type: model.provider_type,
        endpoint: model.endpoint,
        default_model: model.default_model,
        available_models: serde_json::from_value(model.available_models).unwrap_or_default(),
        auth_config,
        rate_limits: model
            .rate_limits
            .map(serde_json::from_value)
            .transpose()
            .map_err(|error| errors::Error::Message(error.to_string()))?,
        is_default: model.is_default,
        created_at: model.created_at,
        updated_at: model.updated_at,
    })
}

pub async fn create_table() -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    let builder = client.get_database_backend();

    let schema = Schema::new(builder);
    let create_table_stmt = schema
        .create_table_from_entity(Entity)
        .if_not_exists()
        .take();

    client.execute(builder.build(&create_table_stmt)).await?;

    Ok(())
}

pub async fn add(provider: &Provider) -> Result<(), errors::Error> {
    add_in(get_orm_client_rw().await, provider).await
}

pub async fn add_in<C: ConnectionTrait>(
    conn: &C,
    provider: &Provider,
) -> Result<(), errors::Error> {
    let record = provider_active_model(provider).await?;
    Entity::insert(record).exec(conn).await?;
    Ok(())
}

pub async fn update(provider: &Provider) -> Result<(), errors::Error> {
    update_in(get_orm_client_rw().await, provider).await
}

pub async fn update_in<C: ConnectionTrait>(
    conn: &C,
    provider: &Provider,
) -> Result<(), errors::Error> {
    let record = provider_active_model(provider).await?;
    Entity::update(record).exec(conn).await?;
    Ok(())
}

async fn provider_active_model(provider: &Provider) -> Result<ActiveModel, errors::Error> {
    let encrypted_auth_config = if provider.auth_config.is_null() {
        None
    } else {
        let dek = cipher::get_dek(&provider.org_id).await?;
        let plaintext = serde_json::to_string(&provider.auth_config)
            .map_err(|e| errors::Error::Message(e.to_string()))?;
        Some(encrypt_data(&dek, &plaintext)?)
    };

    let rate_limits = provider
        .rate_limits
        .as_ref()
        .map(serde_json::to_value)
        .transpose()
        .map_err(|error| errors::Error::Message(error.to_string()))?;
    Ok(ActiveModel {
        id: Set(provider.id.clone()),
        org_id: Set(provider.org_id.clone()),
        name: Set(provider.name.clone()),
        provider_type: Set(provider.provider_type.clone()),
        endpoint: Set(provider.endpoint.clone()),
        default_model: Set(provider.default_model.clone()),
        available_models: Set(serde_json::json!(provider.available_models)),
        auth_config: Set(encrypted_auth_config),
        rate_limits: Set(rate_limits),
        is_default: Set(provider.is_default),
        created_at: Set(provider.created_at),
        updated_at: Set(provider.updated_at),
    })
}

/// A provider in another organization is reported as absent.
pub async fn get(org_id: &str, id: &str) -> Result<Option<Provider>, errors::Error> {
    let client = get_orm_client_ro().await;

    let model = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .one(client)
        .await?;

    match model {
        Some(m) => {
            let dek = cipher::get_dek(&m.org_id).await?;
            model_to_provider(m, &dek).map(Some)
        }
        None => Ok(None),
    }
}

/// [`get`] on the caller's connection with the row locked until its transaction ends, so a check
/// its write depends on cannot read a row another save is about to replace.
pub async fn get_for_update_on<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
) -> Result<Option<Provider>, errors::Error> {
    let model = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .lock_exclusive()
        .one(conn)
        .await?;
    match model {
        Some(m) => {
            let dek = cipher::get_dek(&m.org_id).await?;
            model_to_provider(m, &dek).map(Some)
        }
        None => Ok(None),
    }
}

pub async fn get_all_by_org(org_id: &str) -> Result<Vec<Provider>, errors::Error> {
    list_on(get_orm_client_ro().await, org_id).await
}

pub async fn list_on<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
) -> Result<Vec<Provider>, errors::Error> {
    let rows = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .order_by(Column::CreatedAt, sea_orm::Order::Desc)
        .all(conn)
        .await?;

    if rows.is_empty() {
        return Ok(vec![]);
    }

    let dek = cipher::get_dek(org_id).await?;
    rows.into_iter()
        .map(|m| model_to_provider(m, &dek))
        .collect()
}

pub async fn get_default(org_id: &str) -> Result<Option<Provider>, errors::Error> {
    let client = get_orm_client_ro().await;

    let model = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::IsDefault.eq(true))
        .one(client)
        .await?;

    match model {
        Some(m) => {
            let dek = cipher::get_dek(org_id).await?;
            model_to_provider(m, &dek).map(Some)
        }
        None => Ok(None),
    }
}

pub async fn delete(id: &str) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    Entity::delete_many()
        .filter(Column::Id.eq(id))
        .exec(client)
        .await?;

    Ok(())
}

pub async fn delete_all_by_org(org_id: &str) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .exec(client)
        .await?;

    Ok(())
}

pub async fn exists(id: &str) -> Result<bool, errors::Error> {
    let client = get_orm_client_ro().await;
    let record = Entity::find().filter(Column::Id.eq(id)).one(client).await?;

    Ok(record.is_some())
}

#[cfg(test)]
mod tests {
    use base64::{Engine, prelude::BASE64_STANDARD};
    use config::utils::rand::random_bytes;

    use super::*;

    fn make_model(auth_config: Option<String>) -> Model {
        Model {
            id: "prov-1".to_string(),
            org_id: "myorg".to_string(),
            name: "openai".to_string(),
            provider_type: "openai".to_string(),
            endpoint: None,
            default_model: "gpt-4o".to_string(),
            available_models: serde_json::json!(["gpt-4o", "gpt-4o-mini"]),
            auth_config,
            rate_limits: None,
            is_default: true,
            created_at: 1000,
            updated_at: 2000,
        }
    }

    // -----------------------------------------------------------------------
    // encrypt_data / decrypt_data
    // -----------------------------------------------------------------------

    #[test]
    fn test_encrypt_decrypt_roundtrip() {
        let dek = random_bytes(64);
        let plaintext = r#"{"api_key":"sk-secret-xyz"}"#;

        let encrypted = encrypt_data(&dek, plaintext).unwrap();
        // Encrypted value must differ from plaintext
        assert_ne!(encrypted, plaintext);
        // Must be valid base64
        assert!(BASE64_STANDARD.decode(&encrypted).is_ok());

        let decrypted = decrypt_data(&dek, &encrypted).unwrap();
        assert_eq!(decrypted, plaintext);
    }

    #[test]
    fn test_decrypt_with_wrong_dek_fails() {
        let dek1 = random_bytes(64);
        let dek2 = random_bytes(64);
        let encrypted = encrypt_data(&dek1, r#"{"api_key":"sk-secret"}"#).unwrap();
        // Decrypting with a different key must fail (AES-SIV authentication)
        assert!(decrypt_data(&dek2, &encrypted).is_err());
    }

    // -----------------------------------------------------------------------
    // model_to_provider
    // -----------------------------------------------------------------------

    #[test]
    fn test_model_to_provider_returns_plaintext_auth_config() {
        let dek = random_bytes(64);
        let plaintext = r#"{"api_key":"sk-xxx"}"#;
        let encrypted = encrypt_data(&dek, plaintext).unwrap();

        let model = make_model(Some(encrypted));
        let p = model_to_provider(model, &dek).unwrap();
        assert_eq!(p.id, "prov-1");
        assert_eq!(p.org_id, "myorg");
        assert_eq!(p.name, "openai");
        assert_eq!(p.provider_type, "openai");
        assert!(p.is_default);
        assert_eq!(p.available_models, vec!["gpt-4o", "gpt-4o-mini"]);
        assert_eq!(p.auth_config, serde_json::json!({"api_key": "sk-xxx"}));
    }

    #[test]
    fn test_model_to_provider_handles_null_auth_config() {
        let dek = random_bytes(64);
        let model = make_model(None);
        let p = model_to_provider(model, &dek).unwrap();
        assert!(p.auth_config.is_null());
    }

    #[test]
    fn test_model_to_provider_with_endpoint() {
        let dek = random_bytes(64);
        let mut model = make_model(None);
        model.endpoint = Some("https://custom.openai.com".to_string());
        let p = model_to_provider(model, &dek).unwrap();
        assert_eq!(p.endpoint, Some("https://custom.openai.com".to_string()));
    }

    #[test]
    fn test_provider_available_models_defaults_empty() {
        let dek = random_bytes(64);
        let mut model = make_model(None);
        model.available_models = serde_json::json!(42);
        let p = model_to_provider(model, &dek).unwrap();
        assert!(p.available_models.is_empty());
    }

    #[test]
    fn test_model_to_provider_wrong_dek_fails() {
        let dek1 = random_bytes(64);
        let dek2 = random_bytes(64);
        let encrypted = encrypt_data(&dek1, r#"{"api_key":"sk-xxx"}"#).unwrap();
        let model = make_model(Some(encrypted));
        assert!(model_to_provider(model, &dek2).is_err());
    }
}

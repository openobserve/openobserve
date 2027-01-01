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

use crate as db;

// pub static TANTIVY_INDEX_UPDATED_AT: Lazy<i64> = Lazy::new(get_or_create_idx_updated_at);

pub mod version {
    use super::db;

    pub async fn get() -> Result<String, anyhow::Error> {
        let ret = db::get("/meta/kv/version").await?;
        let version = std::str::from_utf8(&ret).unwrap();
        Ok(version.to_string())
    }

    pub async fn set() -> Result<(), anyhow::Error> {
        db::put(
            "/meta/kv/version",
            bytes::Bytes::from(config::VERSION),
            db::NO_NEED_WATCH,
            None,
        )
        .await?;
        Ok(())
    }
}

pub mod latest_release {
    use bytes::Bytes;
    use infra::{db::NO_NEED_WATCH, errors::Result};
    use serde::{Deserialize, Serialize};
    use utoipa::ToSchema;

    use super::db;

    const KEY: &str = "/meta/kv/latest_release";

    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
    pub struct ReleaseUpdate {
        pub latest_version: String,
        pub release_url: String,
    }

    pub async fn get() -> Option<ReleaseUpdate> {
        let raw = db::get(KEY).await.ok()?;
        serde_json::from_slice(&raw).ok()
    }

    pub async fn set(update: &ReleaseUpdate) -> Result<()> {
        let payload = serde_json::to_vec(update)?;
        db::put(KEY, Bytes::from(payload), NO_NEED_WATCH, None).await
    }

    /// True when `latest` is a stable release strictly newer than `current`.
    pub fn is_newer_version(current: &str, latest: &str) -> bool {
        let Some((cur_num, cur_pre)) = parse_semver(current) else {
            return false;
        };
        let Some((lat_num, lat_pre)) = parse_semver(latest) else {
            return false;
        };
        if lat_pre {
            return false;
        }
        lat_num > cur_num || (lat_num == cur_num && cur_pre)
    }

    fn parse_semver(raw: &str) -> Option<([u64; 3], bool)> {
        let trimmed = raw.trim();
        let trimmed = trimmed
            .strip_prefix('v')
            .or_else(|| trimmed.strip_prefix('V'))
            .unwrap_or(trimmed);
        let without_build = trimmed.split('+').next()?;
        let (core, is_pre) = match without_build.split_once('-') {
            Some((c, _)) => (c, true),
            None => (without_build, false),
        };
        let mut parts = core.split('.');
        let major = parts.next()?.parse::<u64>().ok()?;
        let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
        let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
        if parts.next().is_some() {
            return None;
        }
        Some(([major, minor, patch], is_pre))
    }

    #[cfg(test)]
    mod tests {
        use super::is_newer_version;

        #[test]
        fn compares_stable_and_prerelease_versions() {
            assert!(is_newer_version("0.93.0", "0.94.0"));
            assert!(is_newer_version("0.93.0", "v0.94.0"));
            assert!(is_newer_version("0.93.0", "v0.93.1"));
            assert!(is_newer_version("0.93.0-rc1", "v0.93.0"));
            assert!(is_newer_version("0.93.0", "v1.0.0"));
            assert!(is_newer_version("0.9.0", "0.10.0"));
            assert!(!is_newer_version("0.93.0", "0.93.0"));
            assert!(!is_newer_version("0.93.0", "v0.93.0"));
            assert!(!is_newer_version("0.94.0", "v0.93.0"));
            assert!(!is_newer_version("0.93.0-rc1", "v0.92.0"));
            assert!(!is_newer_version("0.93.0", "v0.94.0-rc1"));
            assert!(!is_newer_version("", "v0.94.0"));
            assert!(!is_newer_version("0.93.0", "not-a-version"));
        }
    }
}

pub mod instance {
    use infra::errors::{DbError, Error, Result};

    use super::db;

    /// Returns `Ok(None)` only when the instance id is genuinely not stored
    /// yet. Other errors (db unreachable/overloaded) propagate: the caller
    /// must NOT generate a new instance id then.
    pub async fn get() -> Result<Option<String>> {
        let ret = match db::get("/instance/").await {
            Ok(v) => v,
            Err(Error::DbError(DbError::KeyNotExists(_))) => return Ok(None),
            Err(e) => return Err(e),
        };
        let loc_value = String::from_utf8_lossy(&ret).to_string();
        let loc_value = loc_value.trim().trim_matches('"').to_string();
        let value = Some(loc_value);
        Ok(value)
    }

    pub async fn set(id: &str) -> Result<()> {
        let data = bytes::Bytes::from(id.to_string());
        db::put("/instance/", data, db::NO_NEED_WATCH, None).await
    }
}

pub mod grpc_token {
    use infra::errors::Result;

    // its own module, not a key under /instance/: NATS get falls back to a prefix scan there
    const KEY: &str = "/internal_grpc_token/";

    pub async fn get() -> Result<Option<String>> {
        super::secret::get(KEY).await
    }

    pub async fn get_or_create(candidate: &str) -> Result<String> {
        super::secret::get_or_create(KEY, candidate).await
    }
}

pub mod ext_auth_salt {
    use infra::errors::Result;

    const KEY: &str = "/ext_auth_salt/";

    pub async fn get() -> Result<Option<String>> {
        super::secret::get(KEY).await
    }

    pub async fn get_or_create(candidate: &str) -> Result<String> {
        super::secret::get_or_create(KEY, candidate).await
    }
}

mod secret {
    use bytes::Bytes;
    use infra::{
        db::{NO_NEED_WATCH, get_db},
        errors::{Error, Result},
    };

    pub(super) async fn get(key: &str) -> Result<Option<String>> {
        let value = get_db().await.get_if_exists(key).await?;
        Ok(value
            .map(|v| String::from_utf8_lossy(&v).trim().to_string())
            .filter(|v| !v.is_empty()))
    }

    /// Returns the stored value, which is `candidate` only when nothing was stored yet.
    pub(super) async fn get_or_create(key: &str, candidate: &str) -> Result<String> {
        let value = Bytes::from(candidate.to_string());
        let owned_key = key.to_string();
        get_db()
            .await
            .get_for_update(
                key,
                NO_NEED_WATCH,
                None,
                Box::new(move |existing| {
                    Ok(match existing {
                        Some(_) => None,
                        None => Some((None, Some((owned_key, value, None)))),
                    })
                }),
            )
            .await?;
        get(key)
            .await?
            .ok_or_else(|| Error::Message(format!("{key} is missing after create")))
    }
}

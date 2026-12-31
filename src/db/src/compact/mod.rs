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

pub mod compactor_manual_jobs;
pub mod downsampling;
pub mod files;
pub mod organization;
pub mod retention;
pub mod stats;
pub mod stream;

/// `(0, "")` for a missing key. Any error stays one: taken as offset 0, the stream would start
/// again from its creation time.
async fn read_offset(key: &str) -> Result<(i64, String), anyhow::Error> {
    let stored = infra::db::get_db().await.get_if_exists(key).await?;
    let value = stored.as_deref().map(String::from_utf8_lossy);
    // an older version commits an empty value before the first real one, and can stop in between
    let Some(value) = value.filter(|value| !value.is_empty()) else {
        return Ok((0, String::new()));
    };
    let (offset, node) = value.split_once(';').unwrap_or((&value, ""));
    let offset = offset
        .parse()
        .map_err(|e| anyhow::anyhow!("malformed offset {value:?} at {key}: {e}"))?;
    Ok((offset, node.to_string()))
}

#[cfg(test)]
mod tests {
    use config::{get_config, meta::stream::StreamType};
    use infra::db::{NO_NEED_WATCH, create_table, get_orm_client_rw};
    use sea_orm::ConnectionTrait;

    use super::*;

    #[tokio::test]
    async fn test_read_offset() {
        create_table().await.unwrap();
        let key = format!("/compact/files/read_offset/logs/{}", config::ider::uuid());
        assert_eq!(read_offset(&key).await.unwrap(), (0, String::new()));
        for (value, expected) in [
            ("", Some((0, ""))),
            ("42", Some((42, ""))),
            ("42;node", Some((42, "node"))),
            ("abc;node", None),
            (";node", None),
        ] {
            crate::put(&key, value.into(), NO_NEED_WATCH, None)
                .await
                .unwrap();
            let expected = expected.map(|(offset, node)| (offset, node.to_string()));
            assert_eq!(read_offset(&key).await.ok(), expected, "{value:?}");
        }
    }

    #[tokio::test]
    async fn a_failed_read_is_an_error_and_is_not_cached() {
        if get_config().common.meta_store != "sqlite" {
            eprintln!("skipped: only SQLite can hold a value that fails to read");
            return;
        }
        create_table().await.unwrap();
        let org = format!("failed_read_{}", config::ider::uuid());
        let (metrics, rule) = (StreamType::Metrics, (0, 60));
        for key in [
            format!("/compact/files/{org}/metrics/cpu"),
            format!("/compact/downsampling/{org}/metrics/cpu/0/60"),
        ] {
            crate::put(&key, "100".into(), NO_NEED_WATCH, None)
                .await
                .unwrap();
        }
        let set_value = async |value: &str| {
            let sql = format!("UPDATE meta SET value = {value} WHERE key2 LIKE '{org}/%'");
            let client = get_orm_client_rw().await;
            client.execute_unprepared(&sql).await.unwrap();
        };

        set_value("x'ff'").await;
        let merge = files::get_offset(&org, metrics, "cpu").await;
        let downsampling = downsampling::get_offset(&org, metrics, "cpu", rule).await;
        assert!(merge.is_err(), "{merge:?}");
        assert!(downsampling.is_err(), "{downsampling:?}");

        set_value("'100'").await;
        let merge = files::get_offset(&org, metrics, "cpu").await;
        let downsampling = downsampling::get_offset(&org, metrics, "cpu", rule).await;
        assert_eq!(merge.unwrap(), (100, String::new()));
        assert_eq!(downsampling.unwrap(), (100, String::new()));
    }
}

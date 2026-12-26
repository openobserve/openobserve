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

use std::{collections::HashMap, fmt::Display, time::Duration};

use serde_json::Value;
use tokio::time::{Instant, timeout_at};

/// The feature-usage fields of the heartbeat; a count that fails or runs out of time is absent.
pub struct FeatureUsage {
    deadline: Instant,
    fields: HashMap<String, Value>,
}

impl FeatureUsage {
    pub fn new(budget: Duration) -> Self {
        Self {
            deadline: Instant::now() + budget,
            fields: HashMap::new(),
        }
    }

    pub fn set(&mut self, name: impl Into<String>, value: impl Into<Value>) {
        self.fields.insert(name.into(), value.into());
    }

    /// Sets `name` to the count, or leaves it out.
    pub async fn count<E: Display>(
        &mut self,
        name: &str,
        count: impl Future<Output = Result<u64, E>>,
    ) {
        if let Some(count) = self.in_time(name, count).await {
            self.set(name, count);
        }
    }

    /// The result of `work`; None, logged, when it fails or runs past the shared deadline.
    pub async fn in_time<T, E: Display>(
        &self,
        what: &str,
        work: impl Future<Output = Result<T, E>>,
    ) -> Option<T> {
        match timeout_at(self.deadline, work).await {
            Ok(Ok(value)) => Some(value),
            Ok(Err(e)) => {
                log::warn!("[TELEMETRY] left out {what}: {e}");
                None
            }
            Err(_) => {
                log::warn!("[TELEMETRY] left out {what}: out of time");
                None
            }
        }
    }

    pub fn into_fields(self) -> HashMap<String, Value> {
        self.fields
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_failed_or_late_count_is_absent_and_a_zero_is_sent() {
        let mut usage = FeatureUsage::new(Duration::from_secs(60));
        usage.count("zero", async { Ok::<_, String>(0) }).await;
        usage.count("failed", async { Err("no table") }).await;
        usage
            .count("late", async {
                tokio::time::sleep(Duration::from_secs(3600)).await;
                Ok::<_, String>(1)
            })
            .await;
        let started = Instant::now();
        usage
            .count("too_late", std::future::pending::<Result<u64, String>>())
            .await;
        assert_eq!(started.elapsed(), Duration::ZERO);
        usage.set("on", true);

        let expected = [("zero", Value::from(0)), ("on", Value::from(true))];
        assert_eq!(
            usage.into_fields(),
            expected.map(|(k, v)| (k.to_string(), v)).into()
        );
    }
}

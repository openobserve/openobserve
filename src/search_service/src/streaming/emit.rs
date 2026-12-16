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

use config::meta::search::{Response, StreamResponses, TimeOffset};
use tokio::sync::mpsc;

/// Sends every event of one streaming search to its client; a multi search's errors are `E`.
pub(crate) struct Emitter<E = infra::errors::Error> {
    trace_id: String,
    sender: mpsc::Sender<Result<StreamResponses, E>>,
}

impl<E> Emitter<E> {
    pub(crate) fn new(trace_id: String, sender: mpsc::Sender<Result<StreamResponses, E>>) -> Self {
        Self { trace_id, sender }
    }

    /// Sends progress 0, which tells the client the search started.
    pub(crate) async fn start(self) -> Self {
        self.progress(0).await;
        self
    }

    /// Sends one partition's results over `window`, a streaming aggs chunk with its id; false
    /// once the client has left.
    pub(crate) async fn chunk(
        &self,
        results: Response,
        streaming_id: Option<&str>,
        (start_time, end_time): (i64, i64),
    ) -> bool {
        self.send(Ok(StreamResponses::SearchResponse {
            results: Box::new(results),
            streaming_aggs: streaming_id.is_some(),
            streaming_id: streaming_id.map(str::to_string),
            time_offset: TimeOffset {
                start_time,
                end_time,
            },
        }))
        .await
    }

    /// Sends the share of the time range searched so far; false once the client has left.
    pub(crate) async fn progress(&self, percent: usize) -> bool {
        self.send(Ok(StreamResponses::Progress { percent })).await
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.sender.is_closed()
    }

    pub(crate) async fn done(&self) {
        self.send(Ok(StreamResponses::Done)).await;
    }

    /// Sends an event as it is; false once the client has left.
    pub(crate) async fn send(&self, event: Result<StreamResponses, E>) -> bool {
        let sent = self.sender.send(event).await.is_ok();
        if !sent {
            log::warn!(
                "[SEARCH_STREAM trace_id {}] Sender is closed",
                self.trace_id
            );
        }
        sent
    }
}

impl Emitter {
    /// Sends the error that ended the run and returns its status and message.
    pub(crate) async fn fail(&self, e: infra::errors::Error) -> (u16, String) {
        let failure = (e.http_status(), e.to_string());
        self.send(Err(e)).await;
        failure
    }
}

// Derived `Clone` would require `E: Clone`, which the search error is not.
impl<E> Clone for Emitter<E> {
    fn clone(&self) -> Self {
        Self {
            trace_id: self.trace_id.clone(),
            sender: self.sender.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use tokio::sync::mpsc;

    use super::Emitter;

    #[tokio::test]
    async fn send_reports_a_closed_client() {
        let (tx, rx) = mpsc::channel(1);
        drop(rx);
        let emit: Emitter = Emitter::new("t".to_string(), tx);
        assert!(!emit.progress(5).await);
    }
}

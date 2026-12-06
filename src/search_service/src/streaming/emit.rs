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

use crate::cache as search_cache;

/// Sends every event of one streaming search to its client; a multi search's errors are `E`.
pub(crate) struct Emitter<E = infra::errors::Error> {
    trace_id: String,
    sender: mpsc::Sender<Result<StreamResponses, E>>,
    pages: PageRules,
}

impl<E> Emitter<E> {
    pub(crate) fn new(trace_id: String, sender: mpsc::Sender<Result<StreamResponses, E>>) -> Self {
        Self {
            trace_id,
            sender,
            pages: PageRules::default(),
        }
    }

    pub(crate) fn with_page_rules(
        mut self,
        org_id: String,
        all_streams: String,
        result_array_vrl: Option<String>,
        is_histogram_eligible: Option<bool>,
    ) -> Self {
        self.pages = PageRules {
            org_id,
            all_streams,
            result_array_vrl,
            is_histogram_eligible,
        };
        self
    }

    /// Sends one page of results; false once the client has left.
    pub(crate) async fn page(
        &self,
        mut results: Response,
        streaming_aggs: bool,
        streaming_id: Option<String>,
        time_offset: TimeOffset,
    ) -> bool {
        results.is_histogram_eligible = self.pages.is_histogram_eligible;
        if self.pages.result_array_vrl.is_some() {
            results.hits = search_cache::apply_vrl_to_response(
                self.pages.result_array_vrl.clone(),
                &mut results,
                &self.pages.org_id,
                &self.pages.all_streams,
                &self.trace_id,
            );
        }
        self.send(
            Ok(StreamResponses::SearchResponse {
                results,
                streaming_aggs,
                streaming_id,
                time_offset,
            }),
            "search response",
        )
        .await
    }

    /// Sends the share of the time range searched so far; false once the client has left.
    pub(crate) async fn progress(&self, percent: usize) -> bool {
        self.send(Ok(StreamResponses::Progress { percent }), "progress")
            .await
    }

    /// Sends an event another search already shaped; false once the client has left.
    pub(crate) async fn forward(&self, event: Result<StreamResponses, E>) -> bool {
        self.send(event, "forwarded event").await
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.sender.is_closed()
    }

    pub(crate) async fn done(&self) {
        self.send(Ok(StreamResponses::Done), "completion").await;
    }

    async fn send(&self, event: Result<StreamResponses, E>, what: &str) -> bool {
        let sent = self.sender.send(event).await.is_ok();
        if !sent {
            log::warn!(
                "[HTTP2_STREAM trace_id {}] Sender is closed, stop sending {what}",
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
        self.send(Err(e), "error").await;
        failure
    }
}

// Derived `Clone` would require `E: Clone`, which the search error is not.
impl<E> Clone for Emitter<E> {
    fn clone(&self) -> Self {
        Self {
            trace_id: self.trace_id.clone(),
            sender: self.sender.clone(),
            pages: self.pages.clone(),
        }
    }
}

/// What every page gets before it is sent, known once the search is planned.
#[derive(Clone, Default)]
struct PageRules {
    org_id: String,
    /// Comma-joined stream names, the VRL's stream context.
    all_streams: String,
    /// A `#ResultArray#` VRL, run on each page's hits instead of inside the search.
    result_array_vrl: Option<String>,
    is_histogram_eligible: Option<bool>,
}

#[cfg(test)]
mod tests {
    use config::meta::search::{Response, StreamResponses, TimeOffset};
    use tokio::sync::mpsc;

    use super::Emitter;

    #[tokio::test]
    async fn page_carries_the_histogram_flag() {
        let (tx, mut rx) = mpsc::channel(1);
        let emit: Emitter = Emitter::new("t".to_string(), tx).with_page_rules(
            "org".to_string(),
            "s".to_string(),
            None,
            Some(true),
        );
        let offset = TimeOffset {
            start_time: 0,
            end_time: 1,
        };
        assert!(emit.page(Response::default(), false, None, offset).await);
        match rx.recv().await.unwrap().unwrap() {
            StreamResponses::SearchResponse { results, .. } => {
                assert_eq!(results.is_histogram_eligible, Some(true));
            }
            _ => panic!("expected a search response"),
        }
    }

    #[tokio::test]
    async fn send_reports_a_closed_client() {
        let (tx, rx) = mpsc::channel(1);
        drop(rx);
        let emit: Emitter = Emitter::new("t".to_string(), tx);
        assert!(!emit.progress(5).await);
    }
}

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

use std::sync::OnceLock;

use crate::get_config;

/// Room left in a folded reply for the protobuf envelope and the gzip framing.
pub const FOLDED_REPLY_MARGIN_BYTES: usize = 64 * 1024;

/// The encoding limit the search gRPC server was built with; a config reload cannot change it.
static SEARCH_SERVER_MAX_ENCODING_BYTES: OnceLock<usize> = OnceLock::new();

/// Records the limit given to `SearchServer::max_encoding_message_size`; only the first call wins.
pub fn record_search_server_max_encoding_bytes(bytes: usize) {
    let _ = SEARCH_SERVER_MAX_ENCODING_BYTES.set(bytes);
}

/// The installed search server limit, or the configured one before the server starts.
pub fn search_server_max_encoding_bytes() -> usize {
    SEARCH_SERVER_MAX_ENCODING_BYTES
        .get()
        .copied()
        .unwrap_or_else(grpc_max_message_bytes)
}

/// `ZO_GRPC_MAX_MESSAGE_SIZE` in bytes, read from the live configuration.
pub fn grpc_max_message_bytes() -> usize {
    get_config().grpc.max_message_size * 1024 * 1024
}

/// The largest folded reply body that both the server codec and the client decoder accept.
pub fn folded_reply_limit(server_max: usize, client_max: u64) -> usize {
    let client_max = usize::try_from(client_max).unwrap_or(usize::MAX);
    let limit = if client_max == 0 {
        server_max
    } else {
        server_max.min(client_max)
    };
    limit.saturating_sub(FOLDED_REPLY_MARGIN_BYTES)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_smaller_of_the_two_limits_wins_minus_the_margin() {
        let mib = 1024 * 1024;
        assert_eq!(
            folded_reply_limit(32 * mib, 16 * mib as u64),
            16 * mib - FOLDED_REPLY_MARGIN_BYTES
        );
        assert_eq!(
            folded_reply_limit(16 * mib, 32 * mib as u64),
            16 * mib - FOLDED_REPLY_MARGIN_BYTES
        );
        assert_eq!(
            folded_reply_limit(8 * mib, 0),
            8 * mib - FOLDED_REPLY_MARGIN_BYTES
        );
        assert_eq!(folded_reply_limit(1024, 0), 0);
    }

    #[test]
    fn the_recorded_server_limit_survives_a_config_change() {
        record_search_server_max_encoding_bytes(3 * 1024 * 1024);
        record_search_server_max_encoding_bytes(64 * 1024 * 1024);
        assert_eq!(search_server_max_encoding_bytes(), 3 * 1024 * 1024);
        assert_ne!(search_server_max_encoding_bytes(), grpc_max_message_bytes());
    }
}

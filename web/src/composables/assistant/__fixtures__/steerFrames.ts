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

// o2-ai vendors these three frames under tests/fixtures/assistant_frames/frames/.
export const STEER_FRAMES: Record<string, { _source: string; frame: Record<string, unknown> }> = {
  steer: {
    _source: "o2-ai src/opencode/events.py _note_chat_steer",
    frame: {
      type: "steer",
      steer_id: "stg_2QabcdefghijklmnopqrstuvWXY",
      text: "Also check if the payments deploy at 13:55 changed timeouts",
      sent_at: 1795942598000000,
    },
  },
  steer_read: {
    _source: "o2-ai src/opencode/events.py _steer_read_lines",
    frame: {
      type: "steer_read",
      steer_id: "stg_2QabcdefghijklmnopqrstuvWXY",
      read_at: 1795942600000000,
    },
  },
  steer_unread: {
    _source: "o2-ai src/opencode/events.py steer_end_lines",
    frame: {
      type: "steer_unread",
      steer_ids: ["stg_2QZYXWVUTSRQPONMLKJIHGFEDCB"],
      pending_ids: ["stg_2QabcdefghijklmnopqrstuvWXY"],
    },
  },
};

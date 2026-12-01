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

// The `expected` half of the goldens inlined in src/core/src/ai_chat/projection.rs; keep them identical.
export const CHAT_STEERS_EXPECTED: { title?: string | null; last_seq: number; turns: any[] } = {
  turns: [
    {
      user_message_id: "msg_u",
      created: 1000,
      user: {
        text: "why 502?",
        images: [],
      },
      frames: [
        {
          type: "message_delta",
          content: "Looking at checkout.",
        },
        {
          type: "steer",
          steer_id: "stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ1",
          text: "also check the 13:55 deploy",
          sent_at: 3000000,
        },
        {
          type: "steer_read",
          steer_id: "stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ1",
          read_at: 4000000,
        },
        {
          type: "message_delta",
          content: "The ",
        },
        {
          type: "message_delta",
          content: "deploy changed timeouts.",
        },
        {
          type: "steer",
          steer_id: "stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ2",
          text: "keep it to 6 h",
          sent_at: 5000000,
        },
        {
          type: "steer",
          steer_id: "stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ3",
          text: "and the 14:00 one",
        },
        {
          type: "steer_unread",
          steer_ids: ["stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ3"],
          pending_ids: ["stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ2"],
        },
        {
          type: "cancelled",
        },
      ],
      error: null,
      error_code: null,
      first_seq: 1,
      last_seq: 7,
    },
  ],
  title: "why 502",
  last_seq: 7,
};

export const WALKTHROUGH_PREVIEWS_EXPECTED: {
  title?: string | null;
  last_seq: number;
  turns: any[];
} = {
  turns: [
    {
      user_message_id: "msg_u",
      created: 1794478475088,
      user: {
        text: "Why is checkout returning 502s?",
        images: [],
      },
      frames: [
        {
          type: "tool_call",
          tool: "StreamList",
          message: "Listing log streams",
          context: {
            org_id: "default",
            type: "logs",
          },
          call_id: "call_streams",
        },
        {
          type: "tool_result",
          tool: "StreamList",
          success: true,
          message: "StreamList completed successfully",
          response: {
            columns: [
              "name",
              "stream_type",
              "stats.doc_num",
              "storage_type",
              "stats.storage_size",
              "stats.doc_time_min",
            ],
            items: [
              {
                name: "default",
                stream_type: "logs",
                "stats.doc_num": 18200000,
                storage_type: "disk",
                "stats.storage_size": 9.5,
                "stats.doc_time_min": 1794478000000000,
              },
              {
                name: "k8s_events",
                stream_type: "logs",
                "stats.doc_num": 2100000,
                storage_type: "disk",
                "stats.storage_size": 1.2,
                "stats.doc_time_min": 1794478000000000,
              },
              {
                name: "payments_api",
                stream_type: "logs",
                "stats.doc_num": 940000,
                storage_type: "disk",
                "stats.storage_size": 0.6,
                "stats.doc_time_min": 1794478000000000,
              },
              {
                name: "nginx_ingress",
                stream_type: "logs",
                "stats.doc_num": 611000,
                storage_type: "disk",
                "stats.storage_size": 0.4,
                "stats.doc_time_min": 1794478000000000,
              },
              {
                name: "app_0",
                stream_type: "logs",
                "stats.doc_num": 1000,
                storage_type: "disk",
                "stats.storage_size": 0.1,
                "stats.doc_time_min": 1794478000000000,
              },
              {
                name: "app_1",
                stream_type: "logs",
                "stats.doc_num": 999,
                storage_type: "disk",
                "stats.storage_size": 0.1,
                "stats.doc_time_min": 1794478000000000,
              },
              {
                name: "app_2",
                stream_type: "logs",
                "stats.doc_num": 998,
                storage_type: "disk",
                "stats.storage_size": 0.1,
                "stats.doc_time_min": 1794478000000000,
              },
              {
                name: "app_3",
                stream_type: "logs",
                "stats.doc_num": 997,
                storage_type: "disk",
                "stats.storage_size": 0.1,
                "stats.doc_time_min": 1794478000000000,
              },
              {
                name: "app_4",
                stream_type: "logs",
                "stats.doc_num": 996,
                storage_type: "disk",
                "stats.storage_size": 0.1,
                "stats.doc_time_min": 1794478000000000,
              },
              {
                name: "app_5",
                stream_type: "logs",
                "stats.doc_num": 995,
                storage_type: "disk",
                "stats.storage_size": 0.1,
                "stats.doc_time_min": 1794478000000000,
              },
            ],
            total: 42,
          },
          call_args: {
            org_id: "default",
            type: "logs",
          },
          call_id: "call_streams",
        },
        {
          type: "tool_call",
          tool: "GetAlert",
          message: "Fetching alert details",
          context: {
            org_id: "default",
            alert_id: "2qXyz",
          },
          call_id: "call_alert",
        },
        {
          type: "tool_result",
          tool: "GetAlert",
          success: true,
          message: "GetAlert completed successfully",
          response: {
            fields: [
              ["name", "checkout-5xx"],
              ["stream_type", "logs"],
              ["enabled", true],
              ["id", "2qXyz"],
              ["org_id", "default"],
              ["stream_name", "default"],
              ["is_real_time", false],
              ["destinations", "sre-oncall, checkout"],
              ["folder_id", "default"],
              ["description", "Checkout 5xx above 50 in 5 min"],
              ["last_triggered_at", 1794478320000000],
            ],
            id: "2qXyz",
            name: "checkout-5xx",
            org_id: "default",
            folder_id: "default",
          },
          call_args: {
            org_id: "default",
            alert_id: "2qXyz",
          },
          call_id: "call_alert",
        },
        {
          type: "tool_call",
          tool: "GetDestination",
          message: "Executing GetDestination",
          context: {
            org_id: "default",
            name: "sre-slack",
          },
          call_id: "call_destination",
        },
        {
          type: "tool_result",
          tool: "GetDestination",
          success: true,
          message: "GetDestination completed successfully",
          response: {
            fields: [
              ["name", "sre-slack"],
              ["type", "http"],
              ["url", "https://hooks.slack.com/[redacted]"],
              ["method", "post"],
              ["skip_tls_verify", false],
              ["template", "slack"],
              ["api_token", "[redacted]"],
            ],
            name: "sre-slack",
          },
          call_args: {
            org_id: "default",
            name: "sre-slack",
          },
          call_id: "call_destination",
        },
        {
          type: "message_delta",
          content: "The alert ",
        },
        {
          type: "message_delta",
          content: "checkout-5xx is firing.",
        },
        {
          type: "complete",
        },
      ],
      error: null,
      error_code: null,
      first_seq: 0,
      last_seq: 5,
    },
  ],
  title: null,
  last_seq: 5,
};

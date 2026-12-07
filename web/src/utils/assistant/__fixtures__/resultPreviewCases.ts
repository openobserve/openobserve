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

// Copy of PREVIEW_CASES in src/core/src/ai_chat/projection.rs; rustParity.spec.ts keeps them in sync.
export const RESULT_PREVIEW_CASES: {
  name: string;
  tool: string;
  body: unknown;
  preview: unknown;
}[] = [
  {
    name: "a destination keeps its host but not its webhook path or token",
    tool: "GetDestination",
    body: {
      name: "sre-slack",
      type: "http",
      url: "https://hooks.slack.com/services/T0AAA/B0BBB/abcdefXYZ123",
      method: "post",
      skip_tls_verify: false,
      headers: {
        Authorization: "Bearer abc",
      },
      template: "slack",
      api_token: "tok-123",
      destination_id: "dst1",
    },
    preview: {
      fields: [
        ["name", "sre-slack"],
        ["type", "http"],
        ["url", "https://hooks.slack.com/[redacted]"],
        ["method", "post"],
        ["skip_tls_verify", false],
        ["template", "slack"],
        ["api_token", "[redacted]"],
        ["destination_id", "dst1"],
      ],
      name: "sre-slack",
      destination_id: "dst1",
    },
  },
  {
    name: "a listing masks secret columns and URL credentials",
    tool: "ListUsers",
    body: {
      data: [
        {
          email: "a@x.io",
          password: "p1",
          role: "admin",
          config: {
            token: "t",
            url: "https://u:pw@db.example.com/x?k=1",
          },
        },
        {
          email: "b@x.io",
          password: "",
          role: "viewer",
        },
      ],
    },
    preview: {
      columns: ["email", "password", "role", "config.token", "config.url"],
      items: [
        {
          email: "a@x.io",
          password: "[redacted]",
          role: "admin",
          "config.token": "[redacted]",
          "config.url": "https://db.example.com/[redacted]",
        },
        {
          email: "b@x.io",
          password: "",
          role: "viewer",
        },
      ],
      total: 2,
    },
  },
  {
    name: "at most 8 ids are lifted and a secret-named id never is",
    tool: "GetThing",
    body: {
      id: "i0",
      secret_id: "s9",
      a_id: "1",
      b_id: "2",
      c_id: "3",
      d_id: "4",
      e_id: "5",
      f_id: "6",
      g_id: "7",
      h_id: "8",
      i_id: "9",
    },
    preview: {
      fields: [
        ["id", "i0"],
        ["secret_id", "[redacted]"],
        ["a_id", "1"],
        ["b_id", "2"],
        ["c_id", "3"],
        ["d_id", "4"],
        ["e_id", "5"],
        ["f_id", "6"],
        ["g_id", "7"],
        ["h_id", "8"],
        ["i_id", "9"],
      ],
      id: "i0",
      a_id: "1",
      b_id: "2",
      c_id: "3",
      d_id: "4",
      e_id: "5",
      f_id: "6",
      g_id: "7",
    },
  },
  {
    name: "redaction runs before bounding, and long keys are cut",
    tool: "GetReport",
    body: {
      title:
        "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx sk-abcdefghijklmnopqrstuvwx",
      kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk_id:
        "vvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvv",
      note: "sent Authorization: Bearer abc.def to the hook",
    },
    preview: {
      fields: [
        [
          "title",
          "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx [redacted",
        ],
        [
          "kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk",
          "vvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvv",
        ],
        ["note", "sent Authorization: [redacted] to the hook"],
      ],
      kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk:
        "vvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvv",
    },
  },
  {
    name: "a bare list of strings is redacted per row",
    tool: "listValues",
    body: ["a", "Bearer abcdef123456"],
    preview: {
      columns: ["value"],
      items: [
        {
          value: "a",
        },
        {
          value: "Bearer [redacted]",
        },
      ],
      total: 2,
    },
  },
  {
    name: "a joined list of strings under a secret key is masked whole",
    tool: "GetServiceAccount",
    body: {
      name: "ci",
      tokens: ["t1", "t2"],
      roles: ["admin", "editor"],
      user_id: 42,
      enabled: true,
    },
    preview: {
      fields: [
        ["name", "ci"],
        ["enabled", true],
        ["tokens", "[redacted]"],
        ["roles", "admin, editor"],
        ["user_id", 42],
      ],
      name: "ci",
      user_id: 42,
    },
  },
  {
    name: "a credential is masked by its key before its value, even a number, a JSON string or a signed URL in prose",
    tool: "GetDestination",
    body: {
      name: "s3-sink",
      access_key: "abc123secretvalue",
      passcode: 123456,
      headers: '{"Authorization": "Bearer abc.def", "Cookie": "sid=abc123", "Accept": "*/*"}',
      config: '{"private_key": "MIIabcdef", "region": "us-east-1"}',
      description:
        "Upload to https://bucket.example.com/obj?X-Amz-Date=1&sig=zz9secret&X-Amz-Signature=deadbeef now",
      retries: 3,
      enabled: true,
    },
    preview: {
      fields: [
        ["name", "s3-sink"],
        ["enabled", true],
        ["access_key", "[redacted]"],
        ["passcode", "[redacted]"],
        ["headers", '{"Authorization": [redacted], "Cookie": [redacted], "Accept": "*/*"}'],
        ["config", '{"private_key": [redacted], "region": "us-east-1"}'],
        [
          "description",
          "Upload to https://bucket.example.com/obj?X-Amz-Date=1&sig=[redacted]&X-Amz-Signature=[redacted] now",
        ],
        ["retries", 3],
      ],
      name: "s3-sink",
    },
  },
  {
    name: "a secret straddling the display cut is still masked whole",
    tool: "GetThing",
    body: {
      note: "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      long: "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy",
    },
    preview: {
      fields: [
        [
          "note",
          "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx [redacted]",
        ],
        [
          "long",
          "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy",
        ],
      ],
    },
  },
  {
    name: "numeric keys order columns the same way in every client",
    tool: "ListThings",
    body: {
      list: [
        {
          k1: "a",
          k2: "b",
          k3: "c",
          "17": 1,
          "9": {
            a: 5,
          },
          "2": 2,
          k4: "d",
        },
      ],
    },
    preview: {
      columns: ["2", "17", "9.a", "k1", "k2", "k3"],
      items: [
        {
          "2": 2,
          "17": 1,
          "9.a": 5,
          k1: "a",
          k2: "b",
          k3: "c",
        },
      ],
      total: 1,
    },
  },
  {
    name: "an escaped quote inside a quoted credential does not end it",
    tool: "GetThing",
    body: {
      name: "probe-escaped",
      headers: '{"Cookie": "sid=ab\\"SECRETTAIL1; x=1", "Accept": "*/*"}',
      config: '{"password": "pa\\"SECRETTAIL2", "region": "eu"}',
      wrapped: '{\\"Cookie\\": \\"sid=ab\\\\\\"SECRETTAIL3\\"}',
    },
    preview: {
      fields: [
        ["name", "probe-escaped"],
        ["headers", '{"Cookie": [redacted], "Accept": "*/*"}'],
        ["config", '{"password": [redacted], "region": "eu"}'],
        ["wrapped", '{\\"Cookie\\": [redacted]}'],
      ],
      name: "probe-escaped",
    },
  },
  {
    name: "a Set-Cookie array is masked whole",
    tool: "GetThing",
    body: {
      name: "probe-cookies",
      raw: '{"Set-Cookie": ["sid=SECRETA; Path=/", "t=SECRET\\"B]"], "Vary": "Accept"}',
    },
    preview: {
      fields: [
        ["name", "probe-cookies"],
        ["raw", '{"Set-Cookie": [redacted], "Vary": "Accept"}'],
      ],
      name: "probe-cookies",
    },
  },
  {
    name: "a signature parameter is masked when its name or its URL is percent-encoded",
    tool: "GetThing",
    body: {
      name: "probe-signed",
      note: "Upload to https://b.example.com/o?X%2DAmz%2DSignature=deadbeef1&X-Amz-%53ignature=deadbeef2&next=https%3A%2F%2Fh.example.com%2Fp%3Fsig%3Dzz9secret%26a%3D1 done",
    },
    preview: {
      fields: [
        ["name", "probe-signed"],
        [
          "note",
          "Upload to https://b.example.com/o?X%2DAmz%2DSignature=[redacted]&X-Amz-%53ignature=[redacted]&next=https%3A%2F%2Fh.example.com%2Fp%3Fsig%3D[redacted]%26a%3D1 done",
        ],
      ],
      name: "probe-signed",
    },
  },
  {
    name: "a JWT cut by the scan limit is masked whole",
    tool: "GetThing",
    body: {
      name: "probe-jwt",
      note: "trace aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa eyJhbGciOiJIUzI1NiJ9.eyJbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    },
    preview: {
      fields: [
        ["name", "probe-jwt"],
        [
          "note",
          "trace aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa [redacted]",
        ],
      ],
      name: "probe-jwt",
    },
  },
  {
    name: "a whole-number total sent as a float is kept",
    tool: "ListThings",
    body: {
      list: [
        {
          name: "a",
        },
      ],
      total: 42.0,
    },
    preview: {
      columns: ["name"],
      items: [
        {
          name: "a",
        },
      ],
      total: 42,
    },
  },
  {
    name: "a listing keeps the time it took",
    tool: "GetLatestTraces",
    body: {
      hits: [
        {
          trace_id: "t1",
          service_name: "api",
        },
      ],
      total: 42,
      took: 7,
    },
    preview: {
      columns: ["trace_id", "service_name"],
      items: [
        {
          trace_id: "t1",
          service_name: "api",
        },
      ],
      total: 42,
      took: 7,
    },
  },
  {
    name: "a webhook inside serialized JSON and every cookie of a plain header are masked",
    tool: "GetThing",
    body: {
      name: "probe-webhook",
      raw: '{"alert": {"webhook": "https://hooks.example.com/services/SECRETPATH"}, "on": true}',
      note: "sent Cookie: sid=AAA1; theme=SECRETB\nnext line",
    },
    preview: {
      fields: [
        ["name", "probe-webhook"],
        ["raw", '{"alert": {"webhook": [redacted]}, "on": true}'],
        ["note", "sent Cookie: [redacted]\nnext line"],
      ],
      name: "probe-webhook",
    },
  },
];

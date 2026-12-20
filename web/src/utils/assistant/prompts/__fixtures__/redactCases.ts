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

// Copy of SHARED_CASES in src/config/src/utils/redact/tests.rs; rustParity.spec.ts keeps them in sync.
export const REDACT_CASES: [string, string][] = [
  ["Authorization: Bearer abc.def.ghi-123", "Authorization: [redacted]"],
  ["authorization=Basic dXNlcjpwYXNzd29yZA==", "authorization=[redacted]"],
  ["curl -H 'x' Bearer eyJhbGciOiJIUzI1NiJ9xyz", "curl -H 'x' Bearer [redacted]"],
  ["login failed password=hunter22 for bob", "login failed password=[redacted] for bob"],
  ['{"db_password": "s3cr3t", "user": "bob"}', '{"db_password": [redacted], "user": "bob"}'],
  ["?api_key=AbC123&page=2", "?api_key=[redacted]&page=2"],
  ["key AKIAIOSFODNN7EXAMPLE used", "key [redacted] used"],
  ["jwt eyJhbGciOiJIUzI1NiJ9.cGF5bG9hZDEyMzQ1Ng.dozjgNryP4J3jVmNHl0w5N", "jwt [redacted]"],
  ["https://bob:hunter22@db.example.com/x", "https://bob:[redacted]@db.example.com/x"],
  ["sent basic dXNlcjpwYXNz upstream", "sent basic [redacted] upstream"],
  ["token ghp_abcdefghijklmnopqrstuvwxyz0123456789 leaked", "token [redacted] leaked"],
  ["key sk-abcdefghijklmnopqrstuvwx in env", "key [redacted] in env"],
  [
    "Basic authentication failed for basic plan users",
    "Basic authentication failed for basic plan users",
  ],
  ["Bearer authentication is required", "Bearer authentication is required"],
  [
    "upstream payments returned 502: connection reset after 3 retries",
    "upstream payments returned 502: connection reset after 3 retries",
  ],
  [
    'SELECT count(*) FROM "default" WHERE http_status = 502',
    'SELECT count(*) FROM "default" WHERE http_status = 502',
  ],
  ['{"Authorization": "opaque0paque"}', '{"Authorization": [redacted]}'],
  ["{'authorization': 'Bearer abc.def.ghi-123'}", "{'authorization': [redacted]}"],
  ['{"password": "p\\"ss word", "user": "bob"}', '{"password": [redacted], "user": "bob"}'],
  ["password='it\\'s secret' ok", "password=[redacted] ok"],
  ["用户token=abc123 ok", "用户token=[redacted] ok"],
  ["错误Authorization: Bearer abc.def.ghi-123", "错误Authorization: [redacted]"],
  ["Cookie: sid=9f8e7d6c5b4a; theme=dark", "Cookie: [redacted]"],
  ["Set-Cookie: sid=9f8e7d6c5b4a; Path=/; HttpOnly", "Set-Cookie: [redacted]"],
  ["WHERE password = 'it''s s3cret' AND id = 1", "WHERE password = [redacted] AND id = 1"],
  [
    '{"message":"{\\"Authorization\\":\\"opaque0paque\\",\\"user\\":\\"bob\\"}"}',
    '{"message":"{\\"Authorization\\":[redacted],\\"user\\":\\"bob\\"}"}',
  ],
  [
    '{"message":"{\\"password\\":\\"hunter22\\",\\"user\\":\\"bob\\"}"}',
    '{"message":"{\\"password\\":[redacted],\\"user\\":\\"bob\\"}"}',
  ],
  [
    "Authorization: opaque0paque\npassword: hunter22",
    "Authorization: [redacted]\npassword: [redacted]",
  ],
  ['Cookie: theme="dark"; session=s3ss10nV4lue', "Cookie: [redacted]"],
  [
    'Authorization: Digest username="bob", realm="x", response="6629fae49393a053"',
    "Authorization: [redacted]",
  ],
  ['Authorization: Token "abc123xyz"', "Authorization: [redacted]"],
  [
    '{"headers":"Cookie: pref=\\"a\\"; sid=zzz999", "user":"bob"}',
    '{"headers":"Cookie: [redacted]", "user":"bob"}',
  ],
  [
    '{"msg":"{\\\\\\"authorization\\\\\\":\\\\\\"Token opaqueV4lue\\\\\\",\\\\\\"u\\\\\\":1}"}',
    '{"msg":"{\\\\\\"authorization\\\\\\":[redacted]"}',
  ],
  ['{"password": "pa\\"SECRETTAIL", "user": "bob"}', '{"password": [redacted], "user": "bob"}'],
  ['Authorization: "Bearer ab\\"SECRETTAIL" ok', "Authorization: [redacted] ok"],
  ["éBearer abc123.def456x sent", "éBearer [redacted] sent"],
  ['{"password": "ab\\\ncd", "user": "bob"}', '{"password": [redacted], "user": "bob"}'],
];

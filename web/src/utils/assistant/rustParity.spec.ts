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

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  CHAT_STEERS_EXPECTED,
  WALKTHROUGH_PREVIEWS_EXPECTED,
} from "@/composables/assistant/__fixtures__/projectionGoldens";

import { RESULT_PREVIEW_CASES } from "./__fixtures__/resultPreviewCases";
import { REDACT_CASES } from "./prompts/__fixtures__/redactCases";

const REPO_ROOT = resolve(__dirname, "../../../..");
const PROJECTION = "src/core/src/ai_chat/projection.rs";

function rustRawConst(file: string, name: string): any {
  const source = readFileSync(resolve(REPO_ROOT, file), "utf8");
  const open = `const ${name}: &str = r#"`;
  const start = source.indexOf(open);
  if (start < 0) throw new Error(`${name} not found in ${file}`);
  const body = start + open.length;
  return JSON.parse(source.slice(body, source.indexOf('"#;', body)));
}

// The browser and the server must redact and project alike, so each TS copy is pinned to the Rust one.
describe("cases shared with the Rust tests", () => {
  it("redaction cases match src/config/src/utils/redact/tests.rs", () => {
    expect(rustRawConst("src/config/src/utils/redact/tests.rs", "SHARED_CASES")).toEqual(
      REDACT_CASES,
    );
  });

  it("result-preview cases match projection.rs", () => {
    expect(rustRawConst(PROJECTION, "PREVIEW_CASES")).toEqual(RESULT_PREVIEW_CASES);
  });

  it("projection goldens match projection.rs", () => {
    expect(rustRawConst(PROJECTION, "CHAT_STEERS_GOLDEN").expected).toEqual(CHAT_STEERS_EXPECTED);
    expect(rustRawConst(PROJECTION, "WALKTHROUGH_PREVIEWS_GOLDEN").expected).toEqual(
      WALKTHROUGH_PREVIEWS_EXPECTED,
    );
  });
});

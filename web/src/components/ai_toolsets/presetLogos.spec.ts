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

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "../../../..");
const logos = resolve(__dirname, "../../assets/images/ai_toolsets");

describe("shipped toolset presets", () => {
  it("each has a logo file and an entry in the form's logo map", () => {
    const { presets } = JSON.parse(
      readFileSync(resolve(root, "config/prebuilt-ai-toolsets.json"), "utf8"),
    ) as { presets: { id: string }[] };
    const form = readFileSync(
      resolve(__dirname, "../settings/assistant/AssistantToolsetForm.vue"),
      "utf8",
    );
    for (const { id } of presets) {
      expect(existsSync(resolve(logos, `${id}.svg`)), `${id}.svg`).toBe(true);
      expect(form, `${id} in PRESET_LOGOS`).toContain(`${id}: "${id}",`);
    }
  });
});

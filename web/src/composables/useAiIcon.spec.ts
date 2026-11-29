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

import { afterEach, describe, expect, it } from "vitest";

import { TWIN_MAIN, TWIN_MINI } from "@/components/ai-assistant/common/AssistantSpark.vue";

import { useAiIcon } from "./useAiIcon";

const AURORA = ["#1a9a66", "#5960b2", "#8a4fe0", "#e0472f", "#e06a00"];

describe("useAiIcon", () => {
  afterEach(() => document.documentElement.removeAttribute("style"));

  it("draws the Twin Spark with the five resolved Aurora stops and no bloom", () => {
    const root = document.documentElement.style;
    AURORA.forEach((hex, i) => root.setProperty(`--color-assistant-aurora-${i + 1}`, hex));
    root.setProperty("--color-assistant-companion", AURORA[4]);
    const svg = decodeURIComponent(useAiIcon().aiIconSrc.value.replace("data:image/svg+xml,", ""));
    for (const hex of AURORA) expect(svg).toContain(`stop-color="${hex}"`);
    expect(svg).toContain(`d="${TWIN_MAIN}"`);
    expect(svg).toContain(`d="${TWIN_MINI}"`);
    expect(svg).toContain('stroke-linejoin="round"');
    expect(svg).not.toContain("<filter");
    expect(svg).not.toContain("var(");
  });
});

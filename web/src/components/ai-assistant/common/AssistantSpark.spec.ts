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

import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import { defineComponent, h } from "vue";

import AssistantSpark, { TWIN_MAIN, TWIN_MINI } from "./AssistantSpark.vue";
import { ASSISTANT_MOTION } from "./assistantMotion";

const AURORA = [1, 2, 3, 4, 5].map((i) => `--color-assistant-aurora-${i}`);

describe("AssistantSpark", () => {
  it("is a decorative twin star painted with the five Aurora stops", () => {
    const spark = mount(AssistantSpark).get('[data-test="assistant-spark"]');
    expect(spark.attributes("aria-hidden")).toBe("true");
    expect(spark.find("img").exists()).toBe(false);
    const paths = spark.findAll("path").map((p) => p.attributes("d"));
    expect(paths).toContain(TWIN_MAIN);
    expect(paths).toContain(TWIN_MINI);
    const stops = spark
      .get("linearGradient")
      .findAll("stop")
      .map((stop) => stop.attributes("style"));
    expect(stops).toHaveLength(5);
    for (const [i, token] of AURORA.entries()) expect(stops[i]).toContain(token);
  });

  it("lights the main star from inside with a white core", () => {
    const spark = mount(AssistantSpark);
    expect(spark.get("radialGradient").html()).toContain("--color-assistant-core");
    expect(spark.get('[data-test="assistant-spark-core"]').attributes("d")).toBe(TWIN_MAIN);
  });

  it.each([
    [16, "size-4"],
    [20, "size-5"],
    [24, "size-6"],
    [32, "size-8"],
  ] as const)("size %s renders %s", (size, cls) => {
    expect(mount(AssistantSpark, { props: { size } }).classes()).toContain(cls);
  });

  it("gives each spark on a page its own gradient", () => {
    const pair = mount(defineComponent(() => () => [h(AssistantSpark), h(AssistantSpark)]));
    const ids = pair.findAll("linearGradient").map((g) => g.attributes("id"));
    expect(new Set(ids).size).toBe(ids.length);
    const mains = pair.findAll('[data-test="assistant-spark-main"]');
    expect(mains.map((p) => p.attributes("fill"))).toEqual(
      mains.map((_, i) => `url(#${ids[i * 2]})`),
    );
  });

  it("adds the outer bloom only when asked, so inline buttons stay crisp", () => {
    expect(mount(AssistantSpark).find('[data-test="assistant-spark-bloom"]').exists()).toBe(false);
    const glow = mount(AssistantSpark, { props: { glow: true } });
    expect(glow.attributes("data-glow")).toBe("");
    expect(glow.findAll("filter")).toHaveLength(2);
    expect(glow.get('[data-test="assistant-spark-bloom"]').findAll("path")).toHaveLength(4);
  });

  it("paints the system text colour and hides the light in forced colours", () => {
    const spark = mount(AssistantSpark, { props: { glow: true } });
    const main = spark.get('[data-test="assistant-spark-main"]');
    expect(main.classes()).toEqual(
      expect.arrayContaining(["forced-colors:fill-current", "forced-colors:stroke-current"]),
    );
    expect(spark.get('[data-test="assistant-spark-core"]').classes()).toContain(
      "forced-colors:hidden",
    );
    expect(spark.get('[data-test="assistant-spark-bloom"]').classes()).toContain(
      "forced-colors:hidden",
    );
  });

  it("thinks on the same star while working: shape, core and bloom stay", () => {
    const working = mount(AssistantSpark, { props: { working: true, glow: true } });
    expect(working.attributes("data-working")).toBe("");
    expect(working.get("svg").classes()).toContain(ASSISTANT_MOTION.glowThinking);
    expect(working.find('[data-test="assistant-spark-core"]').exists()).toBe(true);
    expect(working.find('[data-test="assistant-spark-bloom"]').exists()).toBe(true);
    expect(mount(AssistantSpark).get("svg").classes()).not.toContain(ASSISTANT_MOTION.glowThinking);
  });

  it("mutes to one colour with no gradient, core, bloom or motion", () => {
    const muted = mount(AssistantSpark, { props: { working: true, muted: true, glow: true } });
    expect(muted.attributes("data-tone")).toBe("muted");
    expect(muted.attributes("data-working")).toBeUndefined();
    expect(muted.find("defs").exists()).toBe(false);
    expect(muted.find('[data-test="assistant-spark-bloom"]').exists()).toBe(false);
    expect(muted.get("svg").classes()).not.toContain(ASSISTANT_MOTION.glowThinking);
    for (const path of muted.findAll("path")) {
      expect(path.attributes("fill")).toBe("currentColor");
      expect(path.attributes("stroke")).toBe("currentColor");
    }
  });
});

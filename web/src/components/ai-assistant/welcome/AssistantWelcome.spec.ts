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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AssistantScope, Starter } from "@/composables/assistant";
import { liveRegions } from "@/test/unit/helpers/liveRegions";
import { raw } from "@/types/i18n";

import AssistantWelcome, {
  resetWelcomeTelemetryForTests,
  type AssistantWelcomeProps,
} from "./AssistantWelcome.vue";

const { track } = vi.hoisted(() => ({ track: vi.fn() }));

vi.mock("@/services/assistantAnalytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/assistantAnalytics")>()),
  trackAssistant: track,
}));

const SCOPE: AssistantScope = {
  org: "acme",
  orgName: "acme",
  streamCount: 12,
  timeRange: raw("last 15 min"),
  canWrite: "yes",
};

const starter = (index: number, over: Partial<Starter> = {}): Starter => ({
  id: `s${index}`,
  kind: "page",
  label: raw(`Starter ${index} with a label long enough to wrap onto a second line`),
  prompt: `Starter ${index}`,
  chips: [],
  dataTest: `assistant-starter-${index}`,
  ...over,
});

const STARTERS = [starter(0), starter(1), starter(2, { kind: "recent", chatId: 42 })];

const mountWelcome = (props: Partial<AssistantWelcomeProps> = {}) =>
  mount(AssistantWelcome, {
    props: { variant: "compact", scope: SCOPE, starters: STARTERS, loading: false, ...props },
  });

beforeEach(() => resetWelcomeTelemetryForTests());
afterEach(() => track.mockClear());

describe("AssistantWelcome", () => {
  it("greets with the spark and a heading, then three icon starter rows, nothing else (§8)", () => {
    const wrapper = mountWelcome();
    const section = wrapper.get('[data-test="assistant-welcome"]');
    expect(section.element.tagName).toBe("SECTION");
    const heading = wrapper.get('[data-test="assistant-welcome-heading"]');
    expect(heading.text()).toMatch(/^(Good|Working)/);
    expect(section.attributes("aria-labelledby")).toBe(heading.attributes("id"));
    const greeting = wrapper.get('[data-test="assistant-welcome-greeting"]');
    expect(greeting.find('[data-test="assistant-spark"]').attributes("data-size")).toBe("20");
    expect(greeting.find('[data-test="assistant-mark"]').exists()).toBe(false);
    expect(greeting.find("p").exists()).toBe(false);
    expect(wrapper.findAll("img")).toHaveLength(greeting.findAll("img").length);
    expect(wrapper.findAll("li")).toHaveLength(3);
    expect(wrapper.findAll("h2")).toHaveLength(1);
    expect(wrapper.find('[data-test="assistant-welcome-scope"]').exists()).toBe(false);
    for (const card of wrapper.findAll("ul > li button")) {
      expect(card.find("svg").exists()).toBe(true);
    }
  });

  it("plays the opening only when asked: greeting and cards rising in turn, with no mark", () => {
    const still = mountWelcome();
    expect(still.find(".assistant-mark-sparkle").exists()).toBe(false);
    expect(still.find(".assistant-fade-up").exists()).toBe(false);
    const opening = mountWelcome({ opening: true });
    expect(opening.attributes("data-opening")).toBe("");
    expect(opening.find(".assistant-mark-sparkle").exists()).toBe(false);
    expect(opening.get('[data-test="assistant-welcome-greeting"]').classes()).toEqual(
      expect.arrayContaining(["assistant-fade-up", "assistant-fade-up-0"]),
    );
    expect(
      opening.findAll("li").map((li) => li.classes().find((c) => /fade-up-\d/.test(c))),
    ).toEqual(["assistant-fade-up-1", "assistant-fade-up-2", "assistant-fade-up-3"]);
  });

  it("never offers more than three, and marks a fresh org", () => {
    const wrapper = mountWelcome({
      scope: { ...SCOPE, streamCount: 0 },
      starters: [...STARTERS, starter(3)],
    });
    expect(wrapper.findAll("li")).toHaveLength(3);
    expect(wrapper.get('[data-test="assistant-welcome"]').attributes("data-fresh")).toBe("");
  });

  it("sets a backticked name in the mono face", () => {
    const wrapper = mountWelcome({
      starters: [starter(0, { label: raw("Summarise errors in `app_logs`") })],
    });
    expect(wrapper.get("code").text()).toBe("app_logs");
    expect(wrapper.text()).not.toContain("`");
  });

  it("keeps every starter row a 2.75 rem target on touch and below md", () => {
    for (const button of mountWelcome().findAll("ul > li button")) {
      expect(button.classes()).toEqual(
        expect.arrayContaining(["min-h-9", "max-md:min-h-11", "pointer-coarse:min-h-11"]),
      );
      expect(button.attributes("data-test")).toMatch(/^assistant-starter-/);
    }
  });

  it("on the full page greets alone, with a larger spark, and leaves the rest to its slot", () => {
    const wrapper = mount(AssistantWelcome, {
      props: { variant: "roomy", scope: SCOPE, starters: STARTERS, loading: false },
      slots: { default: '<div data-test="below-stub" />' },
    });
    expect(wrapper.find('[data-test="assistant-spark"]').attributes("data-size")).toBe("32");
    expect(wrapper.find("li").exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-welcome-loading"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="below-stub"]').exists()).toBe(true);
  });

  it("shows skeleton rows instead of the starters while loading", () => {
    const wrapper = mountWelcome({ loading: true });
    expect(wrapper.find('[data-test="assistant-welcome-loading"]').exists()).toBe(true);
    expect(wrapper.find("li").exists()).toBe(false);
  });

  it("says Loading once for its skeleton rows, not once per row", () => {
    const wrapper = mountWelcome({ loading: true });
    expect(
      liveRegions(wrapper.get('[data-test="assistant-welcome-loading"]').element),
    ).toHaveLength(1);
  });

  it("emits a page starter for staging and opens a recent chat instead", async () => {
    const wrapper = mountWelcome();
    await wrapper.get('[data-test="assistant-starter-0"]').trigger("click");
    await wrapper.get('[data-test="assistant-starter-2"]').trigger("click");
    expect(wrapper.emitted("select-starter")).toEqual([[STARTERS[0]]]);
    expect(wrapper.emitted("open-chat")).toEqual([[{ chatId: 42 }]]);
    expect(track).toHaveBeenCalledWith("ai_welcome_starter", {
      starter_kind: "page",
      index: 0,
      via: "click",
    });
  });

  it("reports ai_welcome_shown once per container", () => {
    mountWelcome({ container: "sidebar" });
    mountWelcome({ container: "sidebar" });
    mountWelcome({ container: "full_view" });
    expect(track.mock.calls.filter(([name]) => name === "ai_welcome_shown")).toEqual([
      ["ai_welcome_shown", { fresh_org: false, starter_kinds: ["page", "page", "recent"] }],
      ["ai_welcome_shown", { fresh_org: false, starter_kinds: ["page", "page", "recent"] }],
    ]);
  });

  it("reports no starters for the full page, which shows none", () => {
    mountWelcome({ container: "full_view", variant: "roomy" });
    expect(track.mock.calls.filter(([name]) => name === "ai_welcome_shown")).toEqual([
      ["ai_welcome_shown", { fresh_org: false, starter_kinds: [] }],
    ]);
  });
});

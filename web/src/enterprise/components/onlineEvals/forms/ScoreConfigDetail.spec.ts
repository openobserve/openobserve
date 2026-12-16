// @vitest-environment jsdom
import { nextTick } from "vue";
import { mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import store from "@/test/unit/helpers/store";
import type { ScoreConfig } from "@/services/online-evals.service";

vi.mock("@/types/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/types/i18n")>();
  return { ...actual, useI18nTyped: () => ({ t: (key: string) => key }) };
});

import ScoreConfigDetail from "./ScoreConfigDetail.vue";

const ROW: ScoreConfig = {
  id: "c",
  entity_id: "c",
  name: "conciseness",
  version: 1,
  data_type: "numeric",
};

function mountDetail() {
  return mount(ScoreConfigDetail, {
    props: { row: ROW, scorers: [] },
    global: {
      plugins: [store],
      stubs: { ODrawer: { template: "<div><slot /></div>" } },
    },
  });
}

/** A hint a keyboard user can reach: focusable, and named by the hint itself. */
function expectFocusableHint(el: Element | undefined, hint: string) {
  expect(el?.getAttribute("tabindex")).toBe("0");
  expect(el?.getAttribute("role")).toBe("img");
  expect(el?.getAttribute("aria-label")).toBe(hint);
}

describe("ScoreConfigDetail hints", () => {
  it("puts the missing-threshold hint behind a focusable info icon", () => {
    const wrapper = mountDetail();
    expectFocusableHint(
      wrapper.find('[data-test="score-config-detail-threshold-info"]').element,
      "onlineEvals.scoreConfig.detail.noThresholdHint",
    );
  });

  it("puts the versions hint behind a focusable info icon", async () => {
    const wrapper = mountDetail();
    wrapper.findComponent({ name: "OTabs" }).vm.$emit("update:model-value", "versions");
    await nextTick();
    expectFocusableHint(
      wrapper.find('[data-test="score-config-detail-versions-info"]').element,
      "onlineEvals.scoreConfig.detail.versionsIntro",
    );
  });
});

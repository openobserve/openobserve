// @vitest-environment jsdom
// Copyright 2026 OpenObserve Inc.

import { describe, it, expect, beforeEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createStore } from "vuex";
import ScoreConfigLibrary from "./ScoreConfigLibrary.vue";
import { fetchOnlineEvalsCatalog } from "@/services/online-evals-catalog.service";
import i18n from "@/locales";

vi.mock("@/services/online-evals-catalog.service", () => ({
  fetchOnlineEvalsCatalog: vi.fn(),
}));

const store = createStore({ state: { selectedOrganization: { identifier: "test-org" } } });

describe("ScoreConfigLibrary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchOnlineEvalsCatalog).mockRejectedValue(new Error("offline"));
  });

  it("draws a failed catalog as the shared failed state, Retry an action card that reloads", async () => {
    const wrapper = mount(ScoreConfigLibrary, {
      props: { orgId: "test-org" },
      global: { plugins: [store, i18n] },
    });
    await flushPromises();

    const state = wrapper.find('[data-test="score-config-library-error"]');
    expect(state.classes()).toContain("o2-empty-state--hero");
    expect(state.text()).toContain("offline");
    vi.mocked(fetchOnlineEvalsCatalog).mockClear();
    await state.find('[data-test="o2-empty-state-action-retry"]').trigger("click");
    await flushPromises();
    expect(fetchOnlineEvalsCatalog).toHaveBeenCalled();
    wrapper.unmount();
  });
});

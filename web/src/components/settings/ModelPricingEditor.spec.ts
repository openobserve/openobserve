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

import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { mount, flushPromises, type VueWrapper } from "@vue/test-utils";
import { nextTick } from "vue";
import ModelPricingEditor from "./ModelPricingEditor.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import i18n from "@/locales";
import {
  findAmbiguousTiers,
  findUnreachableTiers,
  makeModelPricingSchema,
} from "./ModelPricingEditor.schema";

// Service mocks
vi.mock("@/services/model_pricing", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      list: vi.fn(),
      get: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      test: vi.fn(),
    },
  });
});

// Toast mock
const mockToastFn = vi.fn();
vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: (...args: any[]) => mockToastFn(...args),
}));

// Clipboard mock
const mockCopyToClipboard = vi.fn().mockResolvedValue(true);
vi.mock("@/utils/clipboard", () => ({
  copyToClipboard: (...args: any[]) => mockCopyToClipboard(...args),
}));

// Router mocks — useRouter/useRoute consumed by the component
const mockRouterPush = vi.fn();
let mockRouteQuery: Record<string, any> = {};
vi.mock("vue-router", async () => {
  const actual = await vi.importActual<any>("vue-router");
  return {
    ...actual,
    useRouter: () => ({ push: mockRouterPush }),
    useRoute: () => ({ query: mockRouteQuery }),
  };
});

import modelPricingService from "@/services/model_pricing";

const mockService = modelPricingService as any;

// Vuex store mock
const mockStore = {
  state: {
    theme: "light",
    selectedOrganization: { identifier: "test-org" },
    // "UTC" keeps the local-time window hints quiet by default; individual
    // tests override to a real zone to exercise the conversion.
    timezone: "UTC",
  },
};

// In-house ODialog stub — exposes props + emits the events the component listens to
const ODialogStub = {
  name: "ODialog",
  props: [
    "open",
    "size",
    "title",
    "subTitle",
    "persistent",
    "showClose",
    "width",
    "primaryButtonLabel",
    "secondaryButtonLabel",
    "neutralButtonLabel",
    "primaryButtonVariant",
    "secondaryButtonVariant",
    "neutralButtonVariant",
    "primaryButtonDisabled",
    "secondaryButtonDisabled",
    "neutralButtonDisabled",
    "primaryButtonLoading",
    "secondaryButtonLoading",
    "neutralButtonLoading",
  ],
  emits: ["update:open", "click:primary", "click:secondary", "click:neutral"],
  template: `
    <div
      data-test-stub="o-dialog"
      :data-open="String(open)"
      :data-size="size"
      :data-title="title"
      :data-sub-title="subTitle"
    >
      <slot name="header" />
      <slot />
      <slot name="footer" />
      <button
        data-test-stub="o-dialog-primary"
        @click="$emit('click:primary')"
      >{{ primaryButtonLabel }}</button>
      <button
        data-test-stub="o-dialog-secondary"
        @click="$emit('click:secondary')"
      >{{ secondaryButtonLabel }}</button>
    </div>
  `,
};

// OButton stub — keeps clicks working and the slot content rendered
const OButtonStub = {
  name: "OButton",
  props: ["variant", "size", "active", "disabled", "loading", "type"],
  emits: ["click"],
  // Mirror the real OButton default (type="button") so stubbed buttons inside
  // the <OForm> don't accidentally submit it on click.
  template: `
    <button
      data-test-stub="o-button"
      :data-variant="variant"
      :data-size="size"
      :data-active="String(active)"
      :type="type || 'button'"
      :disabled="disabled || loading"
      @click="$emit('click', $event)"
    >
      <slot name="icon-left" />
      <slot />
    </button>
  `,
};

const createWrapper = (overrides: { query?: Record<string, any> } = {}) => {
  mockRouteQuery = overrides.query || {};
  return mount(ModelPricingEditor, {
    global: {
      plugins: [i18n],
      mocks: {
        $store: mockStore,
      },
      provide: {
        store: mockStore,
      },
      stubs: {
        ODialog: ODialogStub,
        OButton: OButtonStub,
      },
    },
  });
};

// ── Field-array test helpers: drive the real form (tiers/prices are now
//    form-owned; values are PER-MILLION rows). ──────────────────────────────
// OWNER pattern: the component creates the form via useOForm and exposes it as
// `form` (handed to <OForm :form="form">) — read it directly, not via a ref.
const getForm = (wrapper: any) => (wrapper.vm as any).form;
const row = (key: string, value: number) => ({ key, value });
const tier = (overrides: Record<string, any> = {}) => ({
  name: "Default",
  condition: null,
  utc_windows: [] as any[],
  prices: [] as any[],
  draftKey: "",
  draftValue: 0,
  ...overrides,
});
// Seed a valid form: name + pattern + a default tier with one non-zero price.
const fillValid = (wrapper: any, tiers?: any[]) => {
  const form = getForm(wrapper);
  form.setFieldValue("name", "GPT 4o");
  form.setFieldValue("match_pattern", "gpt-4o");
  form.setFieldValue("tiers", tiers ?? [tier({ prices: [row("input", 1)] })]);
};

describe("ModelPricingEditor.vue", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockService.list.mockResolvedValue({ data: [] });
    mockService.get.mockResolvedValue({ data: null });
    mockService.create.mockResolvedValue({ data: { id: "new-id" } });
    mockService.update.mockResolvedValue({ data: { id: "existing-id" } });
    mockService.test.mockResolvedValue({ data: { captured_models: [] } });
    // reset store theme defaults
    mockStore.state.theme = "light";
    mockStore.state.selectedOrganization = { identifier: "test-org" };
    mockStore.state.timezone = "UTC";
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("Mounting", () => {
    it("renders the New title when not in edit mode", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      const title = wrapper.find('[data-test="model-pricing-editor-title"]');
      expect(title.text()).toBe("New model pricing");
    });

    it("renders the Edit title when route has id and not duplicate", async () => {
      mockService.get.mockResolvedValue({
        data: {
          id: "abc",
          name: "Existing",
          match_pattern: "gpt-.*",
          enabled: true,
          tiers: [{ name: "Default", condition: null, prices: { input: 0.001 } }],
        },
      });
      const wrapper = createWrapper({ query: { id: "abc" } });
      await flushPromises();
      const title = wrapper.find('[data-test="model-pricing-editor-title"]');
      expect(title.text()).toBe("Edit model pricing");
    });

    it("shows New title (and clears id) when route is duplicate", async () => {
      mockService.get.mockResolvedValue({
        data: {
          id: "abc",
          name: "Existing",
          match_pattern: "gpt-.*",
          enabled: true,
          tiers: [{ name: "Default", condition: null, prices: { input: 0.001 } }],
        },
      });
      const wrapper = createWrapper({ query: { id: "abc", duplicate: "true" } });
      await flushPromises();
      const title = wrapper.find('[data-test="model-pricing-editor-title"]');
      expect(title.text()).toBe("New model pricing");
      expect((wrapper.vm as any).model.id).toBeNull();
      expect((wrapper.vm as any).model.name).toContain("(Copy)");
    });

    it("prefills a new model's name and pattern from the route, as Create price links do", async () => {
      const wrapper = createWrapper({
        query: { name: "gpt-5.4-mini", match_pattern: "^gpt-5\\.4-mini$" },
      });
      await flushPromises();
      const form = getForm(wrapper);
      expect(form.state.values.name).toBe("gpt-5.4-mini");
      expect(form.state.values.match_pattern).toBe("^gpt-5\\.4-mini$");
      expect((wrapper.vm as any).model.id).toBeNull();
    });

    it("ignores prefill parameters when editing an existing model", async () => {
      mockService.get.mockResolvedValue({
        data: {
          id: "abc",
          name: "Existing",
          match_pattern: "gpt-.*",
          enabled: true,
          tiers: [{ name: "Default", condition: null, prices: { input: 0.001 } }],
        },
      });
      const wrapper = createWrapper({ query: { id: "abc", name: "other", match_pattern: "^x$" } });
      await flushPromises();
      const form = getForm(wrapper);
      expect(form.state.values.name).toBe("Existing");
      expect(form.state.values.match_pattern).toBe("gpt-.*");
    });
  });

  describe("Layout and explanatory copy", () => {
    it("renders the form in a left-aligned reading column", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      const column = wrapper.find('[data-test="constrained-page"] > div');
      expect(column.classes()).toContain("me-auto");
      expect(column.classes()).not.toContain("mx-auto");
    });

    it("opens the pricing tiers explanation from an About popover instead of inline", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      const desc = String(i18n.global.t("modelPricing.pricingTiersDesc"));
      const trigger = wrapper.find('[data-test="model-pricing-tiers-hint-trigger"]');
      expect(trigger.exists()).toBe(true);
      expect(trigger.text()).toBe("About pricing tiers");
      expect(wrapper.text()).not.toContain(desc);

      (wrapper.vm as any).tiersHintOpen = true;
      await flushPromises();
      const hint = document.body.querySelector('[data-test="model-pricing-tiers-hint"]');
      expect(hint?.textContent).toContain(desc);
      wrapper.unmount();
    });

    it("opens the priority explanation from an About popover instead of help text", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      (wrapper.vm as any).addTier();
      await flushPromises();
      const hintText = String(i18n.global.t("modelPricing.tierPriorityHint"));
      expect(wrapper.text()).not.toContain(hintText);
      const trigger = wrapper.find('[data-test="model-pricing-tier-priority-hint-trigger-1"]');
      expect(trigger.exists()).toBe(true);
      expect(trigger.attributes("aria-label")).toBe("About priority");
      const field = wrapper.find('[data-test="model-pricing-tier-priority-input-1"]');
      const label = field.find("label");
      expect(label.text()).toBe("Priority");
      expect(label.attributes("for")).toBe(field.find("input").attributes("id"));

      (wrapper.vm as any).priorityHintOpenIdx = 1;
      await flushPromises();
      const hint = document.body.querySelector('[data-test="model-pricing-tier-priority-hint-1"]');
      expect(hint?.textContent).toContain(hintText);
      wrapper.unmount();
    });

    it("does not repeat the prices in a preview table", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper);
      await flushPromises();
      expect(wrapper.find('[data-test="model-pricing-price-value-input-0-0"]').exists()).toBe(true);
      const priceTables = wrapper
        .findAll("table")
        .filter((table) => !table.element.closest('[data-test-stub="o-dialog"]'));
      expect(priceTables).toHaveLength(0);
      expect(wrapper.text()).not.toContain("per 1K");
    });
  });

  describe("Initial state", () => {
    it("initializes the form with a single default tier (no prices, no condition)", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      await nextTick();
      const tiers = (wrapper.vm as any).formTiers;
      expect(tiers).toHaveLength(1);
      expect(tiers[0].name).toBe("Default");
      expect(tiers[0].condition).toBeNull();
      expect(tiers[0].prices).toEqual([]);
    });

    it("loads existing models on mount for shadow-conflict detection", async () => {
      mockService.list.mockResolvedValue({
        data: [
          { id: "1", source: "org", org_id: "test-org", enabled: true, match_pattern: "gpt-.*" },
          { id: "2", source: "global", org_id: "test-org", enabled: true, match_pattern: "claude" },
        ],
      });
      const wrapper = createWrapper();
      await flushPromises();
      // global source is filtered out
      expect((wrapper.vm as any).existingModels).toHaveLength(1);
      expect((wrapper.vm as any).existingModels[0].id).toBe("1");
    });

    it("handles list service rejection gracefully", async () => {
      mockService.list.mockRejectedValue(new Error("boom"));
      const wrapper = createWrapper();
      await flushPromises();
      expect((wrapper.vm as any).existingModels).toEqual([]);
    });
  });

  // The name/match_pattern rules moved from computed refs into the co-located
  // Zod schema; test the schema directly (messages resolve via the real i18n).
  describe("Schema validation: name", () => {
    const schema = makeModelPricingSchema(i18n.global.t as any);
    const nameIssue = (name: string) => {
      const res = schema.safeParse({ name, match_pattern: "gpt" });
      return res.success
        ? ""
        : (res.error.issues.find((iss: any) => iss.path[0] === "name")?.message ?? "");
    };

    it("requires a model name", () => {
      expect(nameIssue("")).toBe("Model name is required");
    });

    it("rejects names over 256 chars", () => {
      expect(nameIssue("a".repeat(257))).toBe("Model name must be 256 characters or fewer");
    });

    it("accepts a valid name", () => {
      expect(nameIssue("Valid Name")).toBe("");
    });
  });

  describe("Schema validation: match_pattern", () => {
    const schema = makeModelPricingSchema(i18n.global.t as any);
    const patternIssue = (match_pattern: string) => {
      const res = schema.safeParse({ name: "X", match_pattern });
      return res.success
        ? ""
        : (res.error.issues.find((iss: any) => iss.path[0] === "match_pattern")?.message ?? "");
    };

    it("requires a match pattern", () => {
      expect(patternIssue("")).toBe("Match pattern is required");
    });

    it("rejects patterns over 512 chars", () => {
      expect(patternIssue("a".repeat(513))).toBe("Match pattern must be 512 characters or fewer");
    });

    it("reports an invalid regex with the parser error message", () => {
      expect(patternIssue("([")).toContain("Invalid regex:");
    });

    it("strips Rust-style inline flags before validating", () => {
      // (?i) is not valid in JS RegExp but the schema strips it
      expect(patternIssue("(?i)gpt-4")).toBe("");
    });

    it("accepts a valid pattern", () => {
      expect(patternIssue("gpt-.*")).toBe("");
    });
  });

  describe("Schema validation: price-row key", () => {
    const schema = makeModelPricingSchema(i18n.global.t as any);
    // Isolate the committed price-row key rule (path tiers[i].prices[j].key).
    const keyIssue = (key: string) => {
      const res = schema.safeParse({
        name: "X",
        match_pattern: "gpt",
        tiers: [{ name: "Default", condition: null, prices: [{ key, value: 1 }] }],
      });
      return res.success
        ? ""
        : (res.error.issues.find(
            (iss: any) =>
              iss.path[0] === "tiers" && iss.path[2] === "prices" && iss.path[4] === "key",
          )?.message ?? "");
    };

    it("rejects a pure-integer price key", () => {
      expect(keyIssue("123")).toBe("Usage key cannot be a pure integer");
    });

    it("rejects a price key that contains spaces", () => {
      expect(keyIssue("input tokens")).toBe("Usage key must not contain spaces");
    });

    it("accepts a valid alphanumeric price key", () => {
      expect(keyIssue("input")).toBe("");
    });

    it("ignores an empty price key (blank/draft row)", () => {
      expect(keyIssue("")).toBe("");
    });
  });

  describe("Schema validation: UTC time windows", () => {
    const schema = makeModelPricingSchema(i18n.global.t as any);
    // Isolate the window rules (path tiers[i].utc_windows[w].start|end).
    const windowIssue = (start: string, end: string, bound: "start" | "end") => {
      const res = schema.safeParse({
        name: "X",
        match_pattern: "gpt",
        tiers: [
          { name: "Default", condition: null, prices: [{ key: "input", value: 1 }] },
          { name: "Peak", condition: null, utc_windows: [{ start, end }], prices: [] },
        ],
      });
      return res.success
        ? ""
        : (res.error.issues.find(
            (iss: any) =>
              iss.path[0] === "tiers" && iss.path[2] === "utc_windows" && iss.path[4] === bound,
          )?.message ?? "");
    };

    it("accepts a well-formed HH:MM window", () => {
      expect(windowIssue("01:00", "04:00", "start")).toBe("");
      expect(windowIssue("01:00", "04:00", "end")).toBe("");
    });

    it("accepts a window that wraps past midnight", () => {
      expect(windowIssue("22:00", "02:00", "start")).toBe("");
      expect(windowIssue("22:00", "02:00", "end")).toBe("");
    });

    it("rejects a malformed start bound", () => {
      expect(windowIssue("25:00", "04:00", "start")).toContain("HH:MM");
    });

    it("rejects a malformed end bound", () => {
      expect(windowIssue("01:00", "4pm", "end")).toContain("HH:MM");
    });

    it("rejects a window whose bounds are equal", () => {
      expect(windowIssue("01:00", "01:00", "end")).toContain("start and end must differ");
    });
  });

  describe("UTC time windows (peak / off-peak pricing)", () => {
    it("converts HH:MM bounds to minutes past UTC midnight at submit", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper, [
        tier({ prices: [row("input", 660)] }),
        tier({
          name: "Peak",
          prices: [row("input", 1320)],
          utc_windows: [
            { start: "01:00", end: "04:00" },
            { start: "06:00", end: "10:00" },
          ],
        }),
      ]);
      await nextTick();
      await getForm(wrapper).handleSubmit();
      await flushPromises();

      const payload = mockService.create.mock.calls[0][1];
      expect(payload.tiers[0].utc_windows).toEqual([]);
      expect(payload.tiers[1].utc_windows).toEqual([
        { start_minute: 60, end_minute: 240 },
        { start_minute: 360, end_minute: 600 },
      ]);
      // A window-only tier carries no usage condition.
      expect(payload.tiers[1].condition).toBeNull();
    });

    it("shows each window converted to the user's timezone", async () => {
      mockStore.state.timezone = "Asia/Kolkata"; // UTC+5:30, no DST
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper, [
        tier({ prices: [row("input", 1)] }),
        tier({
          name: "Peak",
          prices: [row("input", 2)],
          utc_windows: [{ start: "01:00", end: "04:00" }],
        }),
      ]);
      await nextTick();

      const hint = wrapper.find('[data-test="model-pricing-tier-window-local-hint-1-0"]');
      expect(hint.exists()).toBe(true);
      expect(hint.text()).toContain("06:30–09:30");
    });

    it("hides the local-time hint when the user's timezone is UTC", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper, [
        tier({ prices: [row("input", 1)] }),
        tier({
          name: "Peak",
          prices: [row("input", 2)],
          utc_windows: [{ start: "01:00", end: "04:00" }],
        }),
      ]);
      await nextTick();

      expect(wrapper.find('[data-test="model-pricing-tier-window-local-hint-1-0"]').exists()).toBe(
        false,
      );
    });

    it("renders the live 24h hours bar for a tier with parseable windows", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper, [
        tier({ prices: [row("input", 1)] }),
        tier({
          name: "Peak",
          prices: [row("input", 2)],
          utc_windows: [
            { start: "01:00", end: "04:00" },
            { start: "06:00", end: "10:00" },
          ],
        }),
      ]);
      await nextTick();

      const bar = wrapper.find('[data-test="model-pricing-tier-window-bar-1"]');
      expect(bar.exists()).toBe(true);
      expect(bar.findAll("[data-test^='utc-hours-bar-segment-']")).toHaveLength(2);
    });

    it("hides the hours bar while no window row parses to a drawable range", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper, [
        tier({ prices: [row("input", 1)] }),
        tier({
          name: "Peak",
          prices: [row("input", 2)],
          // Unparseable + degenerate — nothing the preview can draw yet.
          utc_windows: [
            { start: "", end: "04:00" },
            { start: "05:00", end: "05:00" },
          ],
        }),
      ]);
      await nextTick();

      expect(wrapper.find('[data-test="model-pricing-tier-window-bar-1"]').exists()).toBe(false);
      // The window rows themselves still render for editing.
      expect(wrapper.find('[data-test="model-pricing-tier-window-start-1-0"]').exists()).toBe(true);
    });

    it("sends a midnight-wrapping window as start > end", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper, [
        tier({ prices: [row("input", 1)] }),
        tier({
          name: "Night",
          prices: [row("input", 2)],
          utc_windows: [{ start: "22:00", end: "02:00" }],
        }),
      ]);
      await nextTick();
      await getForm(wrapper).handleSubmit();
      await flushPromises();

      const payload = mockService.create.mock.calls[0][1];
      expect(payload.tiers[1].utc_windows).toEqual([{ start_minute: 1320, end_minute: 120 }]);
    });

    it("blocks submit when a non-default tier has neither a condition nor a window", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper, [
        tier({ prices: [row("input", 1)] }),
        tier({ name: "Orphan", prices: [row("input", 2)] }),
      ]);
      await nextTick();
      await getForm(wrapper).handleSubmit();
      await flushPromises();

      expect(mockService.create).not.toHaveBeenCalled();
      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: expect.stringContaining("Orphan"),
        }),
      );
    });

    it("addWindow / removeWindow mutate the form-owned tier", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper, [
        tier({ prices: [row("input", 1)] }),
        tier({ name: "Peak", condition: null, prices: [row("input", 2)] }),
      ]);
      await nextTick();

      (wrapper.vm as any).addWindow(1);
      await nextTick();
      let tiers = getForm(wrapper).state.values.tiers;
      expect(tiers[1].utc_windows).toEqual([{ start: "01:00", end: "04:00" }]);

      (wrapper.vm as any).removeWindow(1, 0);
      await nextTick();
      tiers = getForm(wrapper).state.values.tiers;
      expect(tiers[1].utc_windows).toEqual([]);
    });

    it("the tier's filter builder writes and clears the usage condition", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper, [
        tier({ prices: [row("input", 1)] }),
        tier({
          name: "Peak",
          prices: [row("input", 2)],
          utc_windows: [{ start: "01:00", end: "04:00" }],
        }),
      ]);
      await nextTick();
      const builder = wrapper.findComponent(
        '[data-test="model-pricing-tier-filter-builder-1-root"]',
      );
      expect(builder.exists()).toBe(true);

      (wrapper.vm as any).setTierFilter(1, {
        condition: { usage_key: "input", operator: "gt", value: 200000 },
        rules: [],
      });
      await nextTick();
      expect(getForm(wrapper).state.values.tiers[1].condition).toEqual({
        usage_key: "input",
        operator: "gt",
        value: 200000,
      });

      (wrapper.vm as any).setTierFilter(1, { condition: null, rules: [] });
      await nextTick();
      expect(getForm(wrapper).state.values.tiers[1].condition).toBeNull();
    });
    it("hydrates a window-only tier from the API without inventing a condition", async () => {
      mockService.get.mockResolvedValue({
        data: {
          id: "ds",
          name: "DeepSeek V4 Pro",
          match_pattern: "(?i)deepseek-v4-pro",
          enabled: true,
          tiers: [
            { name: "Off-Peak", condition: null, prices: { input: 0.00000066 } },
            {
              name: "Peak",
              condition: null,
              utc_windows: [
                { start_minute: 60, end_minute: 240 },
                { start_minute: 360, end_minute: 600 },
              ],
              prices: { input: 0.00000132 },
            },
          ],
        },
      });
      const wrapper = createWrapper({ query: { id: "ds" } });
      await flushPromises();

      const tiers = getForm(wrapper).state.values.tiers;
      expect(tiers[0].utc_windows).toEqual([]);
      expect(tiers[1].condition).toBeNull();
      expect(tiers[1].utc_windows).toEqual([
        { start: "01:00", end: "04:00" },
        { start: "06:00", end: "10:00" },
      ]);
    });

    it("round-trips an end-of-day bound of 1440 as 00:00", async () => {
      mockService.get.mockResolvedValue({
        data: {
          id: "n",
          name: "Night",
          match_pattern: "night",
          enabled: true,
          tiers: [
            { name: "Default", condition: null, prices: { input: 0.000001 } },
            {
              name: "Late",
              condition: null,
              utc_windows: [{ start_minute: 1320, end_minute: 1440 }],
              prices: { input: 0.000002 },
            },
          ],
        },
      });
      const wrapper = createWrapper({ query: { id: "n" } });
      await flushPromises();

      const tiers = getForm(wrapper).state.values.tiers;
      expect(tiers[1].utc_windows).toEqual([{ start: "22:00", end: "00:00" }]);

      await getForm(wrapper).handleSubmit();
      await flushPromises();
      const payload = mockService.update.mock.calls[0][2];
      // 22:00 -> 00:00 still means "22:00 to end of day" via the wrap rule.
      expect(payload.tiers[1].utc_windows).toEqual([{ start_minute: 1320, end_minute: 0 }]);
    });
  });

  describe("Schema validation: attribute rules", () => {
    const schema = makeModelPricingSchema(i18n.global.t as any);
    const ruleIssue = (rule: Record<string, any>, field: string) => {
      const res = schema.safeParse({
        name: "X",
        match_pattern: "gpt",
        tiers: [
          { name: "Default", condition: null, prices: [{ key: "input", value: 1 }] },
          { name: "Flex", condition: null, rules: [rule], prices: [] },
        ],
      });
      return res.success
        ? ""
        : (res.error.issues.find(
            (iss: any) =>
              iss.path[0] === "tiers" && iss.path[2] === "rules" && iss.path[4] === field,
          )?.message ?? "");
    };

    it("accepts a set rule with a key and values", () => {
      const rule = { keys: "openai.response.service_tier", op: "in", values: "flex", value: 0 };
      expect(ruleIssue(rule, "keys")).toBe("");
      expect(ruleIssue(rule, "values")).toBe("");
      expect(ruleIssue(rule, "value")).toBe("");
    });

    it("requires at least one attribute key", () => {
      expect(ruleIssue({ keys: " , ", op: "in", values: "flex", value: 0 }, "keys")).toContain(
        "attribute key",
      );
    });

    it("requires values for a set operator", () => {
      expect(
        ruleIssue({ keys: "service_tier", op: "not_in", values: "", value: 0 }, "values"),
      ).toContain("at least one value");
    });

    it("rejects a non-numeric threshold for a comparison operator", () => {
      expect(
        ruleIssue({ keys: "usage.input", op: "gt", values: "", value: "abc" }, "value"),
      ).not.toBe("");
      expect(ruleIssue({ keys: "usage.input", op: "gt", values: "", value: 1000 }, "value")).toBe(
        "",
      );
    });

    it("rejects an empty or infinite threshold for a comparison operator", () => {
      expect(
        ruleIssue({ keys: "usage.input", op: "gt", values: "", value: "" }, "value"),
      ).toContain("numeric threshold");
      expect(
        ruleIssue({ keys: "usage.input", op: "lte", values: "", value: Infinity }, "value"),
      ).not.toBe("");
    });

    it("needs neither values nor a threshold for a presence operator", () => {
      const rule = { keys: "service_tier", op: "exists", values: "", value: 0 };
      expect(ruleIssue(rule, "values")).toBe("");
      expect(ruleIssue(rule, "value")).toBe("");
    });
  });

  describe("Tier ordering, priority and ambiguity", () => {
    const flexRule = (values = "flex") => ({
      keys: "openai.response.service_tier, openai.request.service_tier",
      op: "in",
      values,
      value: 0,
    });
    const extended = { usage_key: "input", operator: "gte", value: 272000 };

    it("moves a built-in's unrestricted tier to the front and saves it back losslessly", async () => {
      const apiTiers = [
        {
          name: "Extended Context (200k+)",
          condition: { usage_key: "input", operator: "gte", value: 200000 },
          prices: { input: 0.000006 },
        },
        { name: "Default", condition: null, prices: { input: 0.000003 } },
      ];
      mockService.get.mockResolvedValue({
        data: {
          id: "sonnet",
          name: "Claude Sonnet 4",
          match_pattern: "(?i)claude-sonnet-4",
          enabled: true,
          tiers: apiTiers,
        },
      });
      const wrapper = createWrapper({ query: { id: "sonnet" } });
      await flushPromises();
      await getForm(wrapper).handleSubmit();
      await flushPromises();

      const call = mockService.update.mock.calls[0];
      const payload = call[call.length - 1];
      expect(payload.tiers.map((t: any) => [t.name, t.condition, t.prices])).toEqual([
        ["Default", null, { input: 0.000003 }],
        [
          "Extended Context (200k+)",
          { usage_key: "input", operator: "gte", value: 200000 },
          { input: 0.000006 },
        ],
      ]);
    });

    it("never offers to remove tier 0", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper, [
        tier({ prices: [row("input", 1)] }),
        tier({ name: "Flex", rules: [flexRule()], prices: [row("input", 2)] }),
      ]);
      await nextTick();
      expect(wrapper.find('[data-test="model-pricing-tier-remove-btn-0"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="model-pricing-tier-remove-btn-1"]').exists()).toBe(true);
    });

    it("round-trips a non-zero priority and omits a zero one", async () => {
      mockService.get.mockResolvedValue({
        data: {
          id: "p",
          name: "P",
          match_pattern: "p",
          enabled: true,
          tiers: [
            { name: "Default", prices: { input: 0.000001 } },
            { name: "Fast", priority: 5, rules: [{ keys: ["speed"], op: "exists" }], prices: {} },
            { name: "Long", condition: extended, prices: {} },
          ],
        },
      });
      const wrapper = createWrapper({ query: { id: "p" } });
      await flushPromises();
      expect(getForm(wrapper).state.values.tiers[1].priority).toBe(5);
      await getForm(wrapper).handleSubmit();
      await flushPromises();
      const call = mockService.update.mock.calls[0];
      const payload = call[call.length - 1];
      expect(payload.tiers[1].priority).toBe(5);
      expect("priority" in payload.tiers[2]).toBe(false);
      expect("priority" in payload.tiers[0]).toBe(false);
    });

    it("sends a rule edited in the builder with only what its operator reads", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper, [
        tier({ prices: [row("input", 1)] }),
        tier({ name: "Big", rules: [flexRule()], prices: [row("input", 2)] }),
      ]);
      await nextTick();
      expect((wrapper.vm as any).tierFilter(getForm(wrapper).state.values.tiers[1])).toEqual({
        condition: null,
        rules: [
          {
            keys: ["openai.response.service_tier", "openai.request.service_tier"],
            op: "in",
            values: ["flex"],
          },
        ],
      });

      (wrapper.vm as any).setTierFilter(1, {
        condition: null,
        rules: [
          {
            keys: ["openai.response.service_tier", "openai.request.service_tier"],
            op: "gte",
            value: 1000,
          },
        ],
      });
      await nextTick();
      await getForm(wrapper).handleSubmit();
      await flushPromises();
      expect(mockService.create.mock.calls[0][1].tiers[1].rules).toEqual([
        {
          keys: ["openai.response.service_tier", "openai.request.service_tier"],
          op: "gte",
          value: 1000,
        },
      ]);
    });
    it("keeps the rule chips mounted while other tier fields are typed", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper, [
        tier({ prices: [row("input", 1)] }),
        tier({ name: "Flex", rules: [flexRule()], prices: [row("input", 2)] }),
      ]);
      await nextTick();
      const chip = () =>
        wrapper.find(
          '[data-test="model-pricing-tier-filter-builder-1-chip-openai.response.service_tier, openai.request.service_tier"]',
        ).element;
      const before = chip();
      expect(before).toBeTruthy();
      for (const name of ["F", "Fl", "Fle", "Flex2"]) {
        getForm(wrapper).setFieldValue("tiers[1].name", name);
        await nextTick();
      }
      expect(chip()).toBe(before);
    });

    it("removing a middle rule chip keeps the other rules as they were", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper, [
        tier({ prices: [row("input", 1)] }),
        tier({
          name: "Multi",
          rules: [flexRule("a"), flexRule("b"), flexRule("c")],
          prices: [row("input", 2)],
        }),
      ]);
      await nextTick();
      const removes = () =>
        wrapper.findAll(
          '[data-test="model-pricing-tier-filter-builder-1-chip-openai.response.service_tier, openai.request.service_tier-remove"]',
        );
      expect(removes()).toHaveLength(3);
      await removes()[1].trigger("click");
      await flushPromises();
      expect(getForm(wrapper).state.values.tiers[1].rules).toEqual([flexRule("a"), flexRule("c")]);
      expect(removes()).toHaveLength(2);
    });
    it("shows a tie warning for overlapping tiers of equal rank", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper, [
        tier({ prices: [row("input", 1)] }),
        tier({ name: "Extended", condition: extended, prices: [row("input", 2)] }),
        tier({ name: "Fast", rules: [flexRule("priority")], prices: [row("input", 3)] }),
      ]);
      await nextTick();
      const banner = wrapper.find('[data-test="model-pricing-tier-tie-warning"]');
      expect(banner.exists()).toBe(true);
      expect(banner.text()).toContain("Extended");
      expect(banner.text()).toContain("Fast");
    });

    describe("findAmbiguousTiers", () => {
      const base = { condition: null, utc_windows: [], rules: [], priority: 0 };

      it("flags two overlapping tiers of equal priority and specificity", () => {
        expect(
          findAmbiguousTiers([
            base,
            { ...base, condition: extended },
            { ...base, rules: [flexRule("priority")] },
          ]),
        ).toEqual([[1, 2]]);
      });

      it("treats disjoint values on the same keys as exclusive", () => {
        expect(
          findAmbiguousTiers([
            base,
            { ...base, rules: [flexRule("flex")] },
            { ...base, rules: [flexRule("priority, FAST")] },
          ]),
        ).toEqual([]);
      });

      it("treats disjoint usage ranges as exclusive", () => {
        expect(
          findAmbiguousTiers([
            base,
            { ...base, condition: { usage_key: "input", operator: "gte", value: 272000 } },
            { ...base, condition: { usage_key: "input", operator: "lt", value: 272000 } },
          ]),
        ).toEqual([]);
      });

      it("is resolved by a tier that combines both restrictions", () => {
        expect(
          findAmbiguousTiers([
            base,
            { ...base, condition: extended },
            { ...base, rules: [flexRule("priority")] },
            { ...base, condition: extended, rules: [flexRule("priority")] },
          ]),
        ).toEqual([]);
      });

      it("is not resolved by a combined tier with an extra restriction", () => {
        const region = { keys: "resource.cloud.region", op: "in", values: "eu-west-1" };
        expect(
          findAmbiguousTiers([
            base,
            { ...base, condition: extended },
            { ...base, rules: [flexRule("priority")] },
            { ...base, condition: extended, rules: [flexRule("priority"), region] },
          ]),
        ).toEqual([[1, 2]]);
      });

      it("treats in against a not_in excluding its values as exclusive", () => {
        expect(
          findAmbiguousTiers([
            base,
            { ...base, rules: [flexRule("flex")] },
            { ...base, rules: [{ ...flexRule("flex, priority"), op: "not_in" }] },
          ]),
        ).toEqual([]);
      });

      it("is resolved by giving one tier a different priority", () => {
        expect(
          findAmbiguousTiers([
            base,
            { ...base, condition: extended },
            { ...base, rules: [flexRule("priority")], priority: 1 },
          ]),
        ).toEqual([]);
      });

      it("ignores tier 0 and unrestricted tiers", () => {
        expect(findAmbiguousTiers([base, base, { ...base, condition: extended }])).toEqual([]);
      });
    });
  });

  describe("Schema validation: backend limits", () => {
    const schema = makeModelPricingSchema(i18n.global.t as any);
    const defaultTier = { name: "Default", condition: null, prices: [{ key: "input", value: 1 }] };
    const issueAt = (tiers: any[], path: Array<string | number>) => {
      const res = schema.safeParse({ name: "X", match_pattern: "gpt", tiers });
      if (res.success) return "";
      return (
        res.error.issues.find((iss: any) => JSON.stringify(iss.path) === JSON.stringify(path))
          ?.message ?? ""
      );
    };
    const ruleIssue = (rule: Record<string, any>, field: string) =>
      issueAt(
        [defaultTier, { name: "Flex", condition: null, rules: [rule], prices: [] }],
        ["tiers", 1, "rules", 0, field],
      );
    const setRule = (overrides: Record<string, any> = {}) => ({
      keys: "service_tier",
      op: "in",
      values: "flex",
      value: 0,
      ...overrides,
    });

    it("bounds priority to plus or minus 1000 on the priority field", () => {
      const withPriority = (priority: number) =>
        issueAt(
          [defaultTier, { name: "Fast", rules: [setRule()], priority, prices: [] }],
          ["tiers", 1, "priority"],
        );
      expect(withPriority(1000)).toBe("");
      expect(withPriority(-1000)).toBe("");
      expect(withPriority(1001)).toContain("between -1000 and 1000");
      expect(withPriority(-5000)).toContain("between -1000 and 1000");
    });

    it("allows at most 32 tiers and flags the first extra one", () => {
      const extra = Array.from({ length: 32 }, (_, i) => ({
        name: `T${i}`,
        rules: [setRule({ values: `v${i}` })],
        prices: [],
      }));
      expect(issueAt([defaultTier, ...extra.slice(0, 31)], ["tiers", 31, "name"])).toBe("");
      expect(issueAt([defaultTier, ...extra], ["tiers", 32, "name"])).toContain(
        "At most 32 pricing tiers",
      );
    });

    it("allows at most 8 rules per tier", () => {
      const rules = Array.from({ length: 9 }, () => setRule());
      const tiers = [defaultTier, { name: "Many", rules, prices: [] }];
      expect(issueAt(tiers, ["tiers", 1, "rules", 7, "keys"])).toBe("");
      expect(issueAt(tiers, ["tiers", 1, "rules", 8, "keys"])).toContain("at most 8");
    });

    it("allows at most 16 keys and 64 values per rule", () => {
      const list = (n: number) => Array.from({ length: n }, (_, i) => `k${i}`).join(", ");
      expect(ruleIssue(setRule({ keys: list(16) }), "keys")).toBe("");
      expect(ruleIssue(setRule({ keys: list(17) }), "keys")).toContain("at most 16 keys");
      expect(ruleIssue(setRule({ values: list(64) }), "values")).toBe("");
      expect(ruleIssue(setRule({ values: list(65) }), "values")).toContain("64 values");
    });

    it("measures the 256 limit on keys and values in UTF-8 bytes", () => {
      expect(ruleIssue(setRule({ keys: "a".repeat(256) }), "keys")).toBe("");
      expect(ruleIssue(setRule({ keys: "a".repeat(257) }), "keys")).toContain("256 bytes");
      expect(ruleIssue(setRule({ values: "é".repeat(128) }), "values")).toBe("");
      expect(ruleIssue(setRule({ values: "é".repeat(129) }), "values")).toContain("256 bytes");
    });

    it("rejects a bare usage. key", () => {
      expect(ruleIssue(setRule({ keys: "Usage. ", op: "gt", value: 1 }), "keys")).toContain(
        "usage type",
      );
      expect(ruleIssue(setRule({ keys: "usage.input", op: "gt", value: 1 }), "keys")).toBe("");
    });

    it("rejects exists and not_exists on a usage. key on the operator field", () => {
      for (const op of ["exists", "not_exists"]) {
        expect(ruleIssue(setRule({ keys: "service_tier, usage.input", op }), "op")).toContain(
          "missing count reads as 0",
        );
        expect(ruleIssue(setRule({ keys: "service_tier", op }), "op")).toBe("");
      }
    });

    it("flags an operator this build does not know on the operator field", () => {
      expect(ruleIssue(setRule({ op: "regex" }), "op")).toContain('operator "regex"');
      expect(ruleIssue(setRule({ op: "regex" }), "values")).toBe("");
    });
  });

  describe("Loaded rules and priorities this editor cannot change", () => {
    const loadTiers = async (tiers: any[]) => {
      mockService.get.mockResolvedValue({
        data: { id: "m", name: "M", match_pattern: "m", enabled: true, tiers },
      });
      const wrapper = createWrapper({ query: { id: "m" } });
      await flushPromises();
      return wrapper;
    };

    it("keeps an unknown operator with its values and threshold and blocks save", async () => {
      const wrapper = await loadTiers([
        { name: "Default", prices: { input: 0.000001 } },
        {
          name: "Future",
          rules: [{ keys: ["service_tier"], op: "regex", values: ["fl.*"], value: 3 }],
          prices: { input: 0.000002 },
        },
      ]);
      const rule = getForm(wrapper).state.values.tiers[1].rules[0];
      expect(rule).toMatchObject({ keys: "service_tier", op: "regex", values: "fl.*", value: 3 });
      expect((wrapper.vm as any).ruleToModel(rule)).toEqual({
        keys: ["service_tier"],
        op: "regex",
        values: ["fl.*"],
        value: 3,
      });
      expect(
        wrapper.find('[data-test="model-pricing-tier-filter-builder-1-chip-locked"]').exists(),
      ).toBe(true);
      await getForm(wrapper).handleSubmit();
      await flushPromises();
      expect(mockService.update).not.toHaveBeenCalled();
      expect(wrapper.find('[data-test="model-pricing-tier-filter-errors-1"]').text()).toContain(
        "regex",
      );
    });
    it("keeps a usage-keyed rule a rule when another rule's values are edited in the builder", async () => {
      const kept = { keys: ["input"], op: "gt", value: 5 };
      const wrapper = await loadTiers([
        { name: "Default", prices: { input: 0.000001 } },
        {
          name: "Tagged",
          rules: [kept, { keys: ["tier"], op: "in", values: ["x"] }],
          prices: { input: 0.000002 },
        },
      ]);
      const dt = "model-pricing-tier-filter-builder-1";
      await wrapper.find(`[data-test="${dt}-chip-tier-value"]`).trigger("click");
      await flushPromises();
      const search = document.body.querySelector<HTMLInputElement>(`[data-test="${dt}-search"]`)!;
      search.value = "y";
      search.dispatchEvent(new Event("input"));
      await flushPromises();
      search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await flushPromises();
      document.body
        .querySelector<HTMLElement>(`[data-test="${dt}-apply"]`)!
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flushPromises();
      expect(wrapper.find('[data-test="model-pricing-tier-filter-errors-1"]').exists()).toBe(false);
      await getForm(wrapper).handleSubmit();
      await flushPromises();
      const call = mockService.update.mock.calls[0];
      const saved = call[call.length - 1].tiers[1];
      expect(saved.condition ?? null).toBeNull();
      expect(saved.rules).toEqual([kept, { keys: ["tier"], op: "in", values: ["x", "y"] }]);
      wrapper.unmount();
    });

    it("round-trips a priority on the default tier", async () => {
      const wrapper = await loadTiers([
        { name: "Default", priority: 3, prices: { input: 0.000001 } },
        { name: "Long", condition: { usage_key: "input", operator: "gt", value: 1 }, prices: {} },
      ]);
      expect(getForm(wrapper).state.values.tiers[0].priority).toBe(3);
      await getForm(wrapper).handleSubmit();
      await flushPromises();
      const call = mockService.update.mock.calls[0];
      expect(call[call.length - 1].tiers[0].priority).toBe(3);
    });
  });

  describe("Tier selection mode warnings", () => {
    const base = { condition: null, utc_windows: [], rules: [], priority: 0 };
    const extended = { usage_key: "input", operator: "gt", value: 272000 };
    const peak = [{ start: "01:00", end: "04:00" }];
    const flexRule = { keys: "service_tier", op: "in", values: "flex", value: 0 };

    it("does not report a tie in first-match mode", () => {
      const tiers = [base, { ...base, condition: extended }, { ...base, utc_windows: peak }];
      expect(findAmbiguousTiers(tiers)).toEqual([]);
      expect(findUnreachableTiers(tiers)).toEqual([]);
    });

    it("reports a combined tier shadowed by an earlier tier in first-match mode", () => {
      const tiers = [
        base,
        { ...base, condition: extended },
        { ...base, utc_windows: peak },
        { ...base, condition: extended, utc_windows: peak },
      ];
      expect(findUnreachableTiers(tiers)).toEqual([[1, 3]]);
      expect(findAmbiguousTiers(tiers)).toEqual([]);
    });

    it("treats a wider usage bound as covering a narrower one", () => {
      const over = (value: number, operator = "gt") => ({
        ...base,
        condition: { usage_key: "input", operator, value },
      });
      expect(findUnreachableTiers([base, over(200000), over(272000)])).toEqual([[1, 2]]);
      expect(findUnreachableTiers([base, over(272000), over(200000)])).toEqual([]);
      expect(findUnreachableTiers([base, over(200000, "gte"), over(200000)])).toEqual([[1, 2]]);
      expect(findUnreachableTiers([base, over(200000), over(200000, "gte")])).toEqual([]);
    });

    it("treats numerically equal rule values as the same value", () => {
      const tierIn = (values: string) => ({
        ...base,
        rules: [{ keys: "n", op: "in", values, value: 0 }],
      });
      expect(findAmbiguousTiers([base, tierIn("1"), tierIn("1.0")])).toEqual([[1, 2]]);
      expect(findAmbiguousTiers([base, tierIn("1"), tierIn("2")])).toEqual([]);
    });

    it("switches to the ranked tie check once a tier has a rule or a priority", () => {
      const firstMatch = [base, { ...base, condition: extended }, { ...base, utc_windows: peak }];
      const ranked = [{ ...base, priority: 1 }, ...firstMatch.slice(1)];
      expect(findAmbiguousTiers(ranked)).toEqual([[1, 2]]);
      const withRule = [...firstMatch, { ...base, rules: [flexRule] }];
      expect(findUnreachableTiers(withRule)).toEqual([]);
    });

    it("shows the unreachable banner instead of the tie banner in first-match mode", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper, [
        tier({ prices: [row("input", 1)] }),
        tier({ name: "Extended", condition: extended, prices: [row("input", 2)] }),
        tier({ name: "Peak", utc_windows: peak, prices: [row("input", 3)] }),
        tier({
          name: "Peak Extended",
          condition: extended,
          utc_windows: peak,
          prices: [row("input", 4)],
        }),
      ]);
      await nextTick();
      expect(wrapper.find('[data-test="model-pricing-tier-tie-warning"]').exists()).toBe(false);
      const banner = wrapper.find('[data-test="model-pricing-tier-unreachable-warning"]');
      expect(banner.exists()).toBe(true);
      expect(banner.text()).toContain('"Peak Extended" is always preceded by "Extended"');
    });
  });

  describe("Attribute rules (service tier pricing)", () => {
    it("splits comma-separated keys and values into arrays at submit", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper, [
        tier({ prices: [row("input", 2)] }),
        tier({
          name: "Flex",
          condition: null,
          prices: [row("input", 1)],
          rules: [
            {
              keys: "openai.response.service_tier, openai.request.service_tier",
              op: "in",
              values: "flex, Flex ",
              value: 0,
            },
            { keys: "usage.input", op: "gt", values: "", value: 272000 },
            { keys: "gen_ai.request.speed", op: "exists", values: "", value: 0 },
          ],
        }),
      ]);
      await nextTick();
      await getForm(wrapper).handleSubmit();
      await flushPromises();

      const payload = mockService.create.mock.calls[0][1];
      expect(payload.tiers[0].rules).toEqual([]);
      expect(payload.tiers[1].rules).toEqual([
        {
          keys: ["openai.response.service_tier", "openai.request.service_tier"],
          op: "in",
          values: ["flex", "Flex"],
        },
        { keys: ["usage.input"], op: "gt", value: 272000 },
        { keys: ["gen_ai.request.speed"], op: "exists" },
      ]);
      expect(payload.tiers[1].condition).toBeNull();
    });

    it("a rule added in the builder lands in the form-owned tier", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper, [
        tier({ prices: [row("input", 1)] }),
        tier({ name: "Flex", condition: null, prices: [row("input", 2)] }),
      ]);
      await nextTick();

      (wrapper.vm as any).setTierFilter(1, {
        condition: null,
        rules: [
          {
            keys: ["openai.response.service_tier", "openai.request.service_tier"],
            op: "in",
            values: ["flex"],
          },
        ],
      });
      await nextTick();
      let tiers = getForm(wrapper).state.values.tiers;
      expect(tiers[1].rules).toEqual([
        {
          keys: "openai.response.service_tier, openai.request.service_tier",
          op: "in",
          values: "flex",
          value: 0,
        },
      ]);

      (wrapper.vm as any).setTierFilter(1, { condition: null, rules: [] });
      await nextTick();
      tiers = getForm(wrapper).state.values.tiers;
      expect(tiers[1].rules).toEqual([]);
    });
    it("hydrates a rule-only tier from the API without inventing a condition", async () => {
      mockService.get.mockResolvedValue({
        data: {
          id: "gpt",
          name: "GPT-6 Sol",
          match_pattern: "(?i)gpt-6-sol",
          enabled: true,
          tiers: [
            { name: "Default", condition: null, prices: { input: 0.000002 } },
            {
              name: "Flex",
              condition: null,
              rules: [
                {
                  keys: ["openai.response.service_tier", "openai.request.service_tier"],
                  op: "in",
                  values: ["flex"],
                },
              ],
              prices: { input: 0.000001 },
            },
          ],
        },
      });
      const wrapper = createWrapper({ query: { id: "gpt" } });
      await flushPromises();

      const tiers = getForm(wrapper).state.values.tiers;
      expect(tiers[0].rules).toEqual([]);
      expect(tiers[1].condition).toBeNull();
      expect(tiers[1].rules).toEqual([
        {
          keys: "openai.response.service_tier, openai.request.service_tier",
          op: "in",
          values: "flex",
          value: 0,
        },
      ]);
    });
  });

  describe("Schema validation (real OForm)", () => {
    it("blocks submit and calls neither create nor update when name/pattern are empty", async () => {
      const wrapper = createWrapper();
      await flushPromises();

      const form = (wrapper.vm as any).form;
      await form.handleSubmit();
      await flushPromises();

      expect(form.state.isValid).toBe(false);
      expect(mockService.create).not.toHaveBeenCalled();
      expect(mockService.update).not.toHaveBeenCalled();
    });
  });

  describe("Tier management (field-array)", () => {
    it("addTier appends a conditional tier with a default condition", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      (wrapper.vm as any).addTier();
      await nextTick();
      const tiers = (wrapper.vm as any).formTiers;
      expect(tiers).toHaveLength(2);
      expect(tiers[1].condition).toEqual({
        usage_key: "input",
        operator: "gt",
        value: 200000,
      });
    });

    it("removeTier removes the tier at the given index", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      (wrapper.vm as any).addTier();
      await nextTick();
      (wrapper.vm as any).removeTier(1);
      await nextTick();
      expect((wrapper.vm as any).formTiers).toHaveLength(1);
    });

    it("hides the remove button on the only tier", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      const outlineDestructive = wrapper
        .findAll('[data-test-stub="o-button"]')
        .filter((b) => b.attributes("data-variant") === "outline-destructive");
      // No tier remove buttons when only the default tier exists (and the default
      // tier starts with no price rows → no price-delete buttons either).
      expect(outlineDestructive.length).toBe(0);
    });
  });

  describe("Pricing template helpers (field-array)", () => {
    it("applyTemplate seeds the tier rows with template keys and zero defaults", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      (wrapper.vm as any).applyTemplate(0, ["input", "output"]);
      await nextTick();
      const prices = (wrapper.vm as any).formTiers[0].prices;
      expect(prices.map((r: any) => r.key)).toEqual(["input", "output"]);
      expect(prices.every((r: any) => r.value === 0)).toBe(true);
    });

    it("applyTemplate preserves existing values for matching keys", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      getForm(wrapper).setFieldValue("tiers", [
        tier({ prices: [row("input", 0.5), row("foo", 1)] }),
      ]);
      await nextTick();
      (wrapper.vm as any).applyTemplate(0, ["input", "output"]);
      await nextTick();
      const prices = (wrapper.vm as any).formTiers[0].prices;
      expect(prices.map((r: any) => [r.key, r.value])).toEqual([
        ["input", 0.5],
        ["output", 0],
      ]);
    });

    it("clearTemplate removes the supplied keys from a tier", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      getForm(wrapper).setFieldValue("tiers", [
        tier({ prices: [row("input", 0.1), row("output", 0.2), row("foo", 0.3)] }),
      ]);
      await nextTick();
      (wrapper.vm as any).clearTemplate(0, ["input", "output"]);
      await nextTick();
      const prices = (wrapper.vm as any).formTiers[0].prices;
      expect(prices.map((r: any) => r.key)).toEqual(["foo"]);
    });

    it("Delete on an active template chip clears that template", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      await wrapper.find('[data-test^="model-pricing-tier-template-btn-0-"]').trigger("click");
      const active = () =>
        wrapper.find('[data-test^="model-pricing-tier-template-btn-0-"][aria-keyshortcuts]');
      expect(active().exists()).toBe(true);
      await active().trigger("keydown", { key: "Delete" });
      expect((wrapper.vm as any).formTiers[0].prices).toEqual([]);
      expect(active().exists()).toBe(false);
    });

    it("isTemplateActive returns true when rows match the template keys exactly", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      getForm(wrapper).setFieldValue("tiers", [
        tier({ prices: [row("input", 0), row("output", 0)] }),
      ]);
      await nextTick();
      expect((wrapper.vm as any).isTemplateActive(0, ["input", "output"])).toBe(true);
    });

    it("isTemplateActive returns false when rows do not match the template", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      getForm(wrapper).setFieldValue("tiers", [tier({ prices: [row("input", 0)] })]);
      await nextTick();
      expect((wrapper.vm as any).isTemplateActive(0, ["input", "output"])).toBe(false);
    });
  });

  describe("Price entry helpers", () => {
    it("addPrice commits the draft row into the tier and clears the draft", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      getForm(wrapper).setFieldValue("tiers", [tier({ draftKey: "input", draftValue: 5 })]);
      await nextTick();
      (wrapper.vm as any).addPrice(0);
      await nextTick();
      const t = (wrapper.vm as any).formTiers[0];
      expect(t.prices.map((r: any) => [r.key, r.value])).toEqual([["input", 5]]);
      expect(t.draftKey).toBe("");
      expect(t.draftValue).toBe(0);
    });

    it("addPrice is a no-op when the draft key is empty", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      getForm(wrapper).setFieldValue("tiers", [tier({ draftKey: "  ", draftValue: 5 })]);
      await nextTick();
      (wrapper.vm as any).addPrice(0);
      await nextTick();
      expect((wrapper.vm as any).formTiers[0].prices).toHaveLength(0);
    });

    it("removePrice removes the row at the given index", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      getForm(wrapper).setFieldValue("tiers", [tier({ prices: [row("a", 1), row("b", 2)] })]);
      await nextTick();
      (wrapper.vm as any).removePrice(0, 0);
      await nextTick();
      const prices = (wrapper.vm as any).formTiers[0].prices;
      expect(prices.map((r: any) => r.key)).toEqual(["b"]);
    });

    it("toPerMillion / fromPerMillion are inverses for non-zero", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      expect((wrapper.vm as any).toPerMillion(0.000001)).toBe(1);
      expect((wrapper.vm as any).fromPerMillion(1)).toBeCloseTo(0.000001);
      expect((wrapper.vm as any).toPerMillion(0)).toBe(0);
      expect((wrapper.vm as any).fromPerMillion(0)).toBe(0);
    });
  });

  describe("copyPattern", () => {
    it("writes the pattern to clipboard and sets copiedPattern", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      (wrapper.vm as any).copyPattern("gpt-4o");
      await flushPromises();
      expect(mockCopyToClipboard).toHaveBeenCalledWith("gpt-4o", expect.any(Function), {
        silent: true,
      });
      expect((wrapper.vm as any).copiedPattern).toBe("gpt-4o");
    });
  });

  describe("Pattern examples ODialog", () => {
    it("renders an ODialog stub for the examples dialog", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      const dialogs = wrapper.findAll('[data-test-stub="o-dialog"]');
      expect(dialogs.length).toBeGreaterThanOrEqual(1);
    });

    it("forwards title, subTitle and size='sm' to ODialog", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      const dialog = wrapper.findComponent(ODialogStub);
      expect(dialog.props("size")).toBe("sm");
      expect(dialog.props("title")).toBe("Match pattern examples");
      expect(dialog.props("subTitle")).toBe("Common regex patterns used for popular models");
    });

    it("binds open prop from showExamples state", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      const dialog = wrapper.findComponent(ODialogStub);
      expect(dialog.props("open")).toBe(false);
      (wrapper.vm as any).showExamples = true;
      await nextTick();
      expect(dialog.props("open")).toBe(true);
    });
  });

  describe("goBack", () => {
    it("pushes to the modelPricing route with the org identifier", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      (wrapper.vm as any).goBack();
      expect(mockRouterPush).toHaveBeenCalledWith({
        name: "modelPricing",
        query: { org_identifier: "test-org" },
      });
    });

    it("returns to Pricing gaps for the same stream when opened from there", async () => {
      const wrapper = createWrapper({
        query: { name: "acme-llm", match_pattern: "^acme-llm$", from: "gaps", stream: "llm" },
      });
      await flushPromises();
      (wrapper.vm as any).goBack();
      expect(mockRouterPush).toHaveBeenCalledWith({
        name: "modelPricingGaps",
        query: { org_identifier: "test-org", stream: "llm" },
      });
    });

    it("uses an empty org identifier when selectedOrganization is null", async () => {
      mockStore.state.selectedOrganization = null as any;
      const wrapper = createWrapper();
      await flushPromises();
      (wrapper.vm as any).goBack();
      expect(mockRouterPush).toHaveBeenCalledWith({
        name: "modelPricing",
        query: { org_identifier: "" },
      });
    });

    it("the back button calls goBack on click", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      const backBtn = wrapper.find('[data-test="model-pricing-editor-back-btn"]');
      await backBtn.trigger("click");
      expect(mockRouterPush).toHaveBeenCalled();
    });
  });

  describe("save flow — validation guards", () => {
    it("does not call the API when name/pattern are invalid (schema-gated submit)", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      // both fields empty by default — invalid; submit through the real form.
      const form = getForm(wrapper);
      await form.handleSubmit();
      await flushPromises();
      expect(form.state.isValid).toBe(false);
      expect(mockService.create).not.toHaveBeenCalled();
      expect(mockService.update).not.toHaveBeenCalled();
    });

    it("warns when the default tier has no prices and aborts", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      // valid name/pattern, but a default tier with NO price rows
      fillValid(wrapper, [tier({ prices: [] })]);
      await nextTick();
      await getForm(wrapper).handleSubmit();
      await flushPromises();
      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: "Add at least one token price in the default tier.",
        }),
      );
      expect(mockService.create).not.toHaveBeenCalled();
    });

    it("warns when a draft row has a value but no key", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper, [tier({ prices: [row("input", 1000)], draftKey: "", draftValue: 5 })]);
      await nextTick();
      await getForm(wrapper).handleSubmit();
      await flushPromises();
      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: expect.stringContaining("has a price without a usage key"),
        }),
      );
      expect(mockService.create).not.toHaveBeenCalled();
    });

    it("blocks submit when a non-default tier's condition.usage_key is a pure integer (schema)", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper, [
        tier({ prices: [row("input", 1000)] }),
        tier({
          name: "Tier 2",
          condition: { usage_key: "42", operator: "gt", value: 1 },
          prices: [],
        }),
      ]);
      await nextTick();
      const form = getForm(wrapper);
      await form.handleSubmit();
      await flushPromises();
      expect(form.state.isValid).toBe(false);
      expect(mockService.create).not.toHaveBeenCalled();
    });
  });

  describe("save flow — success", () => {
    it("calls create when there is no model id and notifies success", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper);
      await nextTick();
      await getForm(wrapper).handleSubmit();
      await flushPromises();
      expect(mockService.create).toHaveBeenCalledWith(
        "test-org",
        expect.objectContaining({ name: "GPT 4o", match_pattern: "gpt-4o" }),
      );
      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "success", message: "Model pricing saved" }),
      );
      expect(mockRouterPush).toHaveBeenCalled();
    });

    it("converts per-million rows back to a per-token price map", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      // 1000 per-million → 0.001 per-token
      fillValid(wrapper, [tier({ prices: [row("input", 1000)] })]);
      await nextTick();
      await getForm(wrapper).handleSubmit();
      await flushPromises();
      const payload = mockService.create.mock.calls[0][1];
      expect(payload.tiers[0].prices.input).toBeCloseTo(0.001);
    });

    it("sends the exact API tier shape (keys + types) and leaks no draft/helper fields", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      // A tier with a committed row AND a draft row: the draft must be committed
      // into `prices`, and the form-only draftKey/draftValue must NOT leak into
      // the payload (the {...value} regression ④b guards against).
      fillValid(wrapper, [
        tier({
          prices: [row("input", 1000)],
          draftKey: "output",
          draftValue: 2000,
        }),
      ]);
      await nextTick();
      await getForm(wrapper).handleSubmit();
      await flushPromises();

      expect(mockService.create).toHaveBeenCalledTimes(1);
      const payload = mockService.create.mock.calls[0][1];

      // top-level scalars — exact value + correct type
      expect(typeof payload.name).toBe("string");
      expect(payload.name).toBe("GPT 4o");
      expect(typeof payload.match_pattern).toBe("string");
      expect(payload.match_pattern).toBe("gpt-4o");
      expect(Array.isArray(payload.tiers)).toBe(true);

      // EXACT tier shape — only {condition, name, prices, utc_windows}; NO
      // draftKey/draftValue leak
      const t0 = payload.tiers[0];
      expect(Object.keys(t0).sort()).toEqual([
        "condition",
        "name",
        "prices",
        "rules",
        "utc_windows",
      ]);
      expect(t0.condition).toBeNull(); // default (first) tier
      expect(t0.utc_windows).toEqual([]); // default tier is never time-restricted
      expect(t0.rules).toEqual([]); // nor rule-restricted
      expect(typeof t0.name).toBe("string");

      // prices is a per-token MAP of numbers (committed row + committed draft)
      expect(Object.keys(t0.prices).sort()).toEqual(["input", "output"]);
      expect(typeof t0.prices.input).toBe("number");
      expect(typeof t0.prices.output).toBe("number");
      expect(t0.prices.input).toBeCloseTo(0.001); // 1000 per-million → per-token
      expect(t0.prices.output).toBeCloseTo(0.002); // 2000 per-million → per-token
    });

    it("calls update when the model has an id", async () => {
      mockService.get.mockResolvedValue({
        data: {
          id: "abc",
          name: "Existing",
          match_pattern: "gpt-.*",
          enabled: true,
          tiers: [{ name: "Default", condition: null, prices: { input: 0.001 } }],
        },
      });
      const wrapper = createWrapper({ query: { id: "abc" } });
      await flushPromises();
      await getForm(wrapper).handleSubmit();
      await flushPromises();
      expect(mockService.update).toHaveBeenCalledWith(
        "test-org",
        "abc",
        expect.objectContaining({ id: "abc" }),
      );
    });

    it("clears the condition on the default tier before saving", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      // a stale condition on the default tier — should be nulled on save
      fillValid(wrapper, [
        tier({
          prices: [row("input", 1000)],
          condition: { usage_key: "x", operator: "gt", value: 0 },
        }),
      ]);
      await nextTick();
      await getForm(wrapper).handleSubmit();
      await flushPromises();
      expect(mockService.create).toHaveBeenCalledWith(
        "test-org",
        expect.objectContaining({
          tiers: expect.arrayContaining([
            expect.objectContaining({ name: "Default", condition: null }),
          ]),
        }),
      );
    });

    it("auto-commits a draft row before saving", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper, [tier({ prices: [], draftKey: "input", draftValue: 1 })]);
      await nextTick();
      await getForm(wrapper).handleSubmit();
      await flushPromises();
      expect(mockService.create).toHaveBeenCalled();
      const payload = mockService.create.mock.calls[0][1];
      expect(payload.tiers[0].prices).toHaveProperty("input");
    });

    it("shows the shadow warning when a higher-priority duplicate exists", async () => {
      mockService.list.mockResolvedValue({
        data: [
          {
            id: "other",
            name: "Higher Priority",
            source: "org",
            org_id: "test-org",
            enabled: true,
            match_pattern: "gpt-4o",
            sort_order: -1,
          },
        ],
      });
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper);
      await nextTick();
      await getForm(wrapper).handleSubmit();
      await flushPromises();
      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "warning",
          message: expect.stringContaining("Higher Priority"),
        }),
      );
    });
  });

  describe("Models the pattern also prices", () => {
    const captured = (model_name: string, primary: boolean) => ({
      model_name,
      match_kind: primary ? "exact" : "approximate",
      primary,
      replaces: { name: model_name.toUpperCase(), source: "built_in" },
    });
    const confirmDialog = (wrapper: VueWrapper) => {
      const dialog = wrapper
        .findAll('[data-test-stub="o-dialog"]')
        .find((d) => d.attributes("data-title") === "Price other models with this rule?");
      if (!dialog) throw new Error("other-models confirm dialog is not rendered");
      return dialog;
    };

    beforeEach(() => {
      mockService.test.mockResolvedValue({
        data: { captured_models: [captured("gpt-4o", true), captured("gpt-4o-mini", false)] },
      });
    });

    it("previews the captured models and warns about the extra ones", async () => {
      vi.useFakeTimers();
      try {
        const wrapper = createWrapper();
        await flushPromises();
        getForm(wrapper).setFieldValue("match_pattern", "^gpt-4o");
        await nextTick();
        await vi.advanceTimersByTimeAsync(400);
        await flushPromises();

        expect(mockService.test).toHaveBeenCalledWith("test-org", {
          model_name: "",
          match_pattern: "^gpt-4o",
          rule_id: undefined,
        });
        expect(wrapper.find('[data-test="model-pricing-captured-gpt-4o-mini"]').exists()).toBe(
          true,
        );
        expect(wrapper.find('[data-test="model-pricing-captured-warning"]').exists()).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not save when the user cancels the other-models confirmation", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper);
      await nextTick();
      const submit = getForm(wrapper).handleSubmit();
      await vi.waitFor(() => expect(confirmDialog(wrapper).attributes("data-open")).toBe("true"));

      const dialog = confirmDialog(wrapper);
      expect(dialog.text()).toContain("gpt-4o-mini");
      await dialog.find('[data-test-stub="o-dialog-secondary"]').trigger("click");
      await submit;
      await flushPromises();

      expect(mockService.create).not.toHaveBeenCalled();
    });

    it("saves once the user confirms the other models", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper);
      await nextTick();
      const submit = getForm(wrapper).handleSubmit();
      await vi.waitFor(() => expect(confirmDialog(wrapper).attributes("data-open")).toBe("true"));

      await confirmDialog(wrapper).find('[data-test-stub="o-dialog-primary"]').trigger("click");
      await submit;
      await flushPromises();

      expect(mockService.create).toHaveBeenCalledTimes(1);
    });

    it("saves without asking when the pattern prices only its own model", async () => {
      mockService.test.mockResolvedValue({ data: { captured_models: [captured("gpt-4o", true)] } });
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper);
      await nextTick();
      await getForm(wrapper).handleSubmit();
      await flushPromises();

      expect(confirmDialog(wrapper).attributes("data-open")).toBe("false");
      expect(mockService.create).toHaveBeenCalledTimes(1);
    });
  });

  describe("save flow — errors", () => {
    it("notifies on save failure (non-403)", async () => {
      mockService.create.mockRejectedValue({
        response: { status: 500, data: { message: "server boom" } },
      });
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper);
      await nextTick();
      await getForm(wrapper).handleSubmit();
      await flushPromises();
      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: expect.stringContaining("server boom"),
        }),
      );
      // Loading is form-driven: after the awaited submit settles (even on
      // error), TanStack's isSubmitting resets — no manual `saving` flag.
      expect(getForm(wrapper).state.isSubmitting).toBe(false);
    });

    it("suppresses 403 error notification (handled globally)", async () => {
      mockService.create.mockRejectedValue({
        response: { status: 403, data: { message: "forbidden" } },
      });
      const wrapper = createWrapper();
      await flushPromises();
      fillValid(wrapper);
      await nextTick();
      await getForm(wrapper).handleSubmit();
      await flushPromises();
      const negativeCalls = mockToastFn.mock.calls.filter(
        ([arg]) => arg && arg.variant === "error",
      );
      expect(negativeCalls).toHaveLength(0);
    });
  });

  describe("Footer save button state", () => {
    it("stays enabled even when name/pattern are invalid (R3 — validation is schema-driven)", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      // Both fields empty (invalid) — the Save button is NOT disabled; the
      // schema blocks the actual submit instead.
      const saveBtn = wrapper.find('[data-test="model-pricing-editor-save-btn"]');
      expect(saveBtn.attributes("disabled")).toBeUndefined();
    });

    it("is enabled when name and pattern are valid", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      const form = (wrapper.vm as any).form;
      form.setFieldValue("name", "valid");
      form.setFieldValue("match_pattern", "gpt-.*");
      await nextTick();
      const saveBtn = wrapper.find('[data-test="model-pricing-editor-save-btn"]');
      expect(saveBtn.attributes("disabled")).toBeUndefined();
    });
  });

  describe("Edit-mode hydration", () => {
    it("hydrates the form from the service, converts prices to rows, and never invents a condition", async () => {
      mockService.get.mockResolvedValue({
        data: {
          id: "abc",
          name: "Existing",
          match_pattern: "gpt-.*",
          enabled: true,
          tiers: [
            { name: "Default", condition: null, prices: { input: 0.001 } },
            { name: "Tier 2", prices: {} },
          ],
        },
      });
      const wrapper = createWrapper({ query: { id: "abc" } });
      await flushPromises();
      await nextTick();

      // The loaded scalar values are seeded into the form.
      const form = getForm(wrapper);
      expect(form.state.values.name).toBe("Existing");
      expect(form.state.values.match_pattern).toBe("gpt-.*");

      const tiers = (wrapper.vm as any).formTiers;
      expect(tiers).toHaveLength(2);
      // 0.001 per-token → 1000 per-million
      expect(tiers[0].prices.map((r: any) => [r.key, r.value])).toEqual([["input", 1000]]);
      expect(tiers[0].condition).toBeNull();
      // Fabricating a condition here silently changed which spans the tier priced.
      expect(tiers[1].condition).toBeNull();
    });

    it("notifies and continues when get() rejects with non-403", async () => {
      mockService.get.mockRejectedValue({
        response: { status: 500, data: { message: "load fail" } },
      });
      createWrapper({ query: { id: "abc" } });
      await flushPromises();
      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: expect.stringContaining("load fail"),
        }),
      );
    });
  });

  // Regression: deleting a non-last price row must not leave the OTHER rows'
  // rendered inputs showing stale/shifted values. The form DATA was always
  // correct (the preview read it fine); the bug was a v-for :key (stable id) vs
  // index-based field-name mismatch, so reused field components kept stale name
  // bindings on a middle delete.
  describe("Price row delete — rendered inputs stay in sync (field-array keying)", () => {
    // Read each price-KEY field's rendered value (the OInput model-value =
    // the bound field's value). If the field component is bound to the wrong
    // path after a delete, this surfaces it (form data alone would not).
    const renderedPriceKeys = (wrapper: any) =>
      wrapper
        .findAllComponents(OFormInput)
        .filter((c: any) => /\.prices\[\d+\]\.key$/.test(c.props("name") || ""))
        .map((c: any) => c.findComponent(OInput).props("modelValue"));

    it("removing the FIRST of four price rows leaves the other three inputs showing the correct keys", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      getForm(wrapper).setFieldValue("tiers", [
        tier({
          prices: [
            row("input", 1),
            row("output", 2),
            row("cache_read_input_tokens", 3),
            row("output_reasoning_tokens", 4),
          ],
        }),
      ]);
      await nextTick();
      await flushPromises();

      // sanity — all four rendered in order
      expect(renderedPriceKeys(wrapper)).toEqual([
        "input",
        "output",
        "cache_read_input_tokens",
        "output_reasoning_tokens",
      ]);

      (wrapper.vm as any).removePrice(0, 0); // delete "input"
      await nextTick();
      await flushPromises();

      // form data is correct (only "input" removed)
      expect((wrapper.vm as any).formTiers[0].prices.map((p: any) => p.key)).toEqual([
        "output",
        "cache_read_input_tokens",
        "output_reasoning_tokens",
      ]);

      // the RENDERED inputs must match the data — not shifted, not blank
      expect(renderedPriceKeys(wrapper)).toEqual([
        "output",
        "cache_read_input_tokens",
        "output_reasoning_tokens",
      ]);
    });

    const renderedTierNames = (wrapper: any) =>
      wrapper
        .findAllComponents(OFormInput)
        .filter((c: any) => /^tiers\[\d+\]\.name$/.test(c.props("name") || ""))
        .map((c: any) => c.findComponent(OInput).props("modelValue"));

    it("removing a MIDDLE tier keeps the remaining tiers' name inputs correct", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      getForm(wrapper).setFieldValue("tiers", [
        tier({ name: "Default", prices: [row("input", 1)] }),
        tier({
          name: "Tier B",
          condition: { usage_key: "input", operator: "gt", value: 100 },
        }),
        tier({
          name: "Tier C",
          condition: { usage_key: "input", operator: "gt", value: 200 },
        }),
      ]);
      await nextTick();
      await flushPromises();

      expect(renderedTierNames(wrapper)).toEqual(["Default", "Tier B", "Tier C"]);

      (wrapper.vm as any).removeTier(1); // delete "Tier B"
      await nextTick();
      await flushPromises();

      expect((wrapper.vm as any).formTiers.map((t: any) => t.name)).toEqual(["Default", "Tier C"]);
      expect(renderedTierNames(wrapper)).toEqual(["Default", "Tier C"]);
    });

    it("edit-mode renders prices in the SAME order the API returns them (frontend does not reorder)", async () => {
      mockService.get.mockResolvedValue({
        data: {
          id: "m1",
          name: "GPT",
          match_pattern: "gpt-4o",
          enabled: true,
          tiers: [
            {
              name: "Default",
              condition: null,
              // API returns this exact key order
              prices: {
                input: 0.0000001,
                output: 0,
                cache_read_input_tokens: 0,
                output_reasoning_tokens: 0,
              },
            },
          ],
        },
      });
      const wrapper = createWrapper({ query: { id: "m1" } });
      await flushPromises();
      await nextTick();

      // modelToForm preserves the map's key order exactly — no sort, no reverse
      expect((wrapper.vm as any).formTiers[0].prices.map((p: any) => p.key)).toEqual([
        "input",
        "output",
        "cache_read_input_tokens",
        "output_reasoning_tokens",
      ]);
    });
  });
});

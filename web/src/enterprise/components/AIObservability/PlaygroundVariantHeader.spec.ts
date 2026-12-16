// Copyright 2026 OpenObserve Inc.
// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import { emptyVariant } from "@/enterprise/views/AIObservability/playgroundDraft";
import type { Provider } from "@/services/online-evals.service";
import PlaygroundVariantHeader from "./PlaygroundVariantHeader.vue";

vi.mock("@/types/i18n", async () => {
  const actual = await vi.importActual<typeof import("@/types/i18n")>("@/types/i18n");
  return {
    ...actual,
    useI18nTyped: () => ({ t: (key: string) => key }),
  };
});

const OSelect = {
  name: "OSelect",
  props: ["modelValue", "options"],
  emits: ["update:model-value", "create"],
  template: "<div />",
};

const providers: Provider[] = [
  {
    id: "openai",
    name: "OpenAI",
    providerType: "openai",
    availableModels: ["gpt-4o-mini"],
    defaultModel: "gpt-4o-mini",
  },
  {
    id: "anthropic",
    name: "Anthropic",
    providerType: "anthropic",
    availableModels: ["claude-sonnet", "claude-haiku"],
    defaultModel: "claude-sonnet",
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    providerType: "deepseek",
    availableModels: ["deepseek-chat"],
    defaultModel: "deepseek-chat",
  },
];

describe("PlaygroundVariantHeader", () => {
  it("labels each row with the connection name and its model", () => {
    const wrapper = mount(PlaygroundVariantHeader, {
      props: { variant: emptyVariant("openai", "gpt-4o-mini"), providers, label: "A" },
      global: {
        stubs: {
          OSelect,
          OButton: true,
          OInput: true,
          ODropdown: true,
          PlaygroundSchemaDialog: true,
        },
      },
    });

    expect(wrapper.findComponent(OSelect).props("options")).toContainEqual({
      label: "OpenAI : gpt-4o-mini",
      value: "openai::gpt-4o-mini",
    });
  });

  // The real-world case: three connections the user named differently, all
  // exposing one identical model string.
  it("stays distinguishable when every provider carries the same model", () => {
    const wrapper = mount(PlaygroundVariantHeader, {
      props: {
        variant: emptyVariant("", ""),
        providers: [
          {
            id: "a",
            name: "gemini",
            providerType: "openai_compatible",
            availableModels: ["dummy-evaluator"],
          },
          {
            id: "b",
            name: "openai",
            providerType: "openai_compatible",
            availableModels: ["dummy-evaluator"],
          },
        ] as Provider[],
        label: "A",
      },
      global: {
        stubs: {
          OSelect,
          OButton: true,
          OInput: true,
          ODropdown: true,
          PlaygroundSchemaDialog: true,
        },
      },
    });

    const options = wrapper.findComponent(OSelect).props("options");
    expect(options.map((option: any) => option.label)).toEqual([
      "gemini : dummy-evaluator",
      "openai : dummy-evaluator",
    ]);
  });

  // Without this the provider vanishes from a model-first list and becomes
  // unselectable, with nothing on screen saying why.
  it("falls back to a provider's default model, then says the list is empty", () => {
    const wrapper = mount(PlaygroundVariantHeader, {
      props: {
        variant: emptyVariant("", ""),
        providers: [
          { id: "p1", name: "Default only", defaultModel: "llama-3" },
          { id: "p2", name: "Nothing listed" },
        ] as Provider[],
        label: "A",
      },
      global: {
        stubs: {
          OSelect,
          OButton: true,
          OInput: true,
          ODropdown: true,
          PlaygroundSchemaDialog: true,
        },
      },
    });

    const options = wrapper.findComponent(OSelect).props("options");
    expect(options).toContainEqual({ label: "Default only : llama-3", value: "p1::llama-3" });
    expect(options).toContainEqual({
      label: "Nothing listed",
      value: "p2::",
      disabled: true,
    });
  });

  // A typed model has no entry in any list, so without this the trigger falls
  // back to the placeholder and reads as "nothing selected".
  it("attributes a hand-typed model to the provider it was typed against", () => {
    const wrapper = mount(PlaygroundVariantHeader, {
      props: { variant: emptyVariant("anthropic", "claude-opus-typed"), providers, label: "A" },
      global: {
        stubs: {
          OSelect,
          OButton: true,
          OInput: true,
          ODropdown: true,
          PlaygroundSchemaDialog: true,
        },
      },
    });

    expect(wrapper.findComponent(OSelect).props("options")).toContainEqual({
      label: "Anthropic : claude-opus-typed",
      value: "anthropic::claude-opus-typed",
    });
  });

  it("updates provider and model atomically", async () => {
    const variant = emptyVariant("openai", "gpt-4o-mini");
    const wrapper = mount(PlaygroundVariantHeader, {
      props: { variant, providers, label: "A" },
      global: {
        stubs: {
          OSelect,
          OButton: true,
          OInput: true,
          ODropdown: true,
        },
      },
    });

    wrapper.findComponent(OSelect).vm.$emit("update:model-value", "anthropic::claude-sonnet");
    await wrapper.vm.$nextTick();

    expect(wrapper.emitted("change")?.[0]?.[0]).toMatchObject({
      providerId: "anthropic",
      model: "claude-sonnet",
    });
  });
});

// Icon-only next to the gear, so the tint is the only thing that can say a
// schema is in force.
describe("PlaygroundVariantHeader — schema", () => {
  // The REAL OButton, not a stub: a stub proves the class was passed, which is
  // exactly what an earlier version of this test proved while the tint lost a
  // specificity fight with the variant's own `bg-transparent` on screen.
  const stubs = {
    OSelect,
    OInput: true,
    ODropdown: true,
    PlaygroundSchemaDialog: true,
  };

  function header(responseSchema: string | null, providerId = "openai") {
    return mount(PlaygroundVariantHeader, {
      props: {
        variant: { ...emptyVariant(providerId, "gpt-4o-mini"), responseSchema },
        providers,
        label: "A",
      },
      global: { stubs },
    });
  }

  function schemaBtn(responseSchema: string | null, providerId = "openai") {
    return header(responseSchema, providerId).get('[data-test^="ai-playground-schema-btn-"]');
  }

  it("reads as inactive with no schema set", () => {
    const button = schemaBtn(null);
    expect(button.classes()).toContain("bg-transparent");
    expect(button.classes()).not.toContain("bg-accent/12!");
    expect(button.findComponent({ name: "OTooltip" }).props("content")).toBe(
      "aiObservability.playground.schema",
    );
  });

  // Icon-only, so the tint is the ONLY thing that can say a schema is in force.
  it("tints itself once a schema is in force", () => {
    const button = schemaBtn('{"type":"object"}');
    expect(button.classes()).toContain("bg-accent/12!");
    expect(button.findComponent({ name: "OTooltip" }).props("content")).toBe(
      "aiObservability.playground.schemaOn",
    );
  });

  // The bug this guards: the accent tint read as "in force" on a provider whose
  // request never carries the schema, and the answer came back as prose with
  // nothing anywhere to explain why.
  it("warns instead of reading as on when the provider carries no schema", () => {
    const button = schemaBtn('{"type":"object"}', "anthropic");
    expect(button.classes()).toContain("bg-banner-warning-bg!");
    expect(button.classes()).not.toContain("bg-accent/12!");
    expect(button.findComponent({ name: "OTooltip" }).props("content")).toBe(
      "aiObservability.playground.schemaIgnored",
    );
  });

  // Nothing is being dropped until a schema exists to drop.
  it("stays inactive on such a provider while no schema is set", () => {
    const button = schemaBtn(null, "anthropic");
    expect(button.classes()).not.toContain("bg-banner-warning-bg!");
    expect(button.findComponent({ name: "OTooltip" }).props("content")).toBe(
      "aiObservability.playground.schema",
    );
  });

  // Guards the bug where DeepSeek got the OpenAI schema shape and died on a raw 400 unwarned.
  it("warns, rather than reading as on, when the provider only approximates the schema", () => {
    const button = schemaBtn('{"type":"object"}', "deepseek");
    expect(button.classes()).toContain("bg-banner-warning-bg!");
    expect(button.classes()).not.toContain("bg-accent/12!");
    expect(button.findComponent({ name: "OTooltip" }).props("content")).toBe(
      "aiObservability.playground.schemaApproximated",
    );
  });

  it("tells the dialog which providers drop or approximate the schema", () => {
    const dialog = (providerId: string) =>
      header('{"type":"object"}', providerId).getComponent({ name: "PlaygroundSchemaDialog" });

    expect(dialog("anthropic").props("dropped")).toBe(true);
    expect(dialog("anthropic").props("approximated")).toBe(false);
    expect(dialog("deepseek").props("dropped")).toBe(false);
    expect(dialog("deepseek").props("approximated")).toBe(true);
    expect(dialog("openai").props("dropped")).toBe(false);
    expect(dialog("openai").props("approximated")).toBe(false);
  });
});

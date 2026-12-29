// @vitest-environment jsdom
// Copyright 2026 OpenObserve Inc.
//
// Behavior tests for ProviderFormPage after the OForm + Zod migration
// (online-evals-migration.md row 67). At least one test mounts the REAL <OForm>
// and proves the schema actually gates an empty submit — so an unwired `:schema`
// (the AddToDashboard/AddRegexPattern class of bug) would be caught.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createStore } from "vuex";
import { nextTick } from "vue";
import ProviderFormPage from "./ProviderFormPage.vue";
import onlineEvalsService from "@/services/online-evals.service";
import analytics from "@/services/product_analytics";
import i18n from "@/locales";
import SecretPicker from "@/components/secrets/SecretPicker.vue";

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/services/online-evals.service", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      providers: {
        create: vi.fn(),
        update: vi.fn(),
        testConfig: vi.fn(),
      },
    },
  });
});

const store = createStore({
  state: { theme: "light", selectedOrganization: { identifier: "test-org" } },
});

function createWrapper(props: Record<string, any> = {}) {
  return mount(ProviderFormPage, {
    props: {
      orgId: "test-org",
      mode: "create",
      row: null,
      ...props,
    },
    global: { plugins: [store, i18n] },
  });
}

// Reach the real OForm instance (exposes `form` + `isSubmitting`).
function oform(w: any) {
  return w.findComponent({ name: "OForm" }).vm as any;
}

// Set a form field on the real form, then submit through the form so the schema
// runs and the awaited @submit handler resolves deterministically.
function setField(w: any, name: string, value: unknown) {
  oform(w).form.setFieldValue(name, value);
}
async function submit(w: any) {
  await oform(w).form.handleSubmit();
  await flushPromises();
}

describe("ProviderFormPage", () => {
  let wrapper: any;

  beforeEach(() => {
    vi.clearAllMocks();
    (onlineEvalsService.providers.create as any).mockResolvedValue({});
    (onlineEvalsService.providers.update as any).mockResolvedValue({});

    (onlineEvalsService.providers.testConfig as any).mockResolvedValue("Connection OK");
  });

  afterEach(() => {
    wrapper?.unmount();
  });

  it("renders the create form with all fields", () => {
    wrapper = createWrapper();
    expect(wrapper.find('[data-test="provider-form-name-input"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="provider-form-type-select"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="provider-form-endpoint-input"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="provider-form-default-model-input"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="provider-form-api-key-input"]').exists()).toBe(true);
  });

  it("keeps the Save button enabled and shows no errors before the first submit (R3)", () => {
    wrapper = createWrapper();
    const save = wrapper.find('[data-test="provider-form-save-btn"]');
    expect(save.attributes("disabled")).toBeUndefined();
    expect(oform(wrapper).form.state.isValid).toBe(true);
    // No error markers rendered before submit.
    expect(wrapper.find('[data-test="provider-form-name-input-error"]').exists()).toBe(false);
  });

  it("blocks submit and does NOT call the service when required fields are empty", async () => {
    wrapper = createWrapper();
    await submit(wrapper);
    expect(oform(wrapper).form.state.isValid).toBe(false);
    expect(onlineEvalsService.providers.create).not.toHaveBeenCalled();
  });

  it("allows create WITHOUT an API key (keyless self-hosted providers)", async () => {
    wrapper = createWrapper();
    setField(wrapper, "name", "Local Ollama");
    setField(wrapper, "providerType", "ollama");
    setField(wrapper, "defaultModel", "llama3");
    // apiKey left blank → still valid client-side (matches main, which never
    // enforced it). Self-hosted providers (Ollama/vLLM) run keyless; the
    // per-type requirement for cloud providers is owned by the backend.
    await submit(wrapper);
    expect(oform(wrapper).form.state.isValid).toBe(true);
    expect(onlineEvalsService.providers.create).toHaveBeenCalledTimes(1);
    expect(onlineEvalsService.providers.create).toHaveBeenCalledWith(
      "test-org",
      expect.objectContaining({ authConfig: { api_key: "" } }),
    );
  });

  it("creates a provider with the EXACT payload and emits saved when the schema passes", async () => {
    wrapper = createWrapper();
    setField(wrapper, "name", "  Prod OpenAI  ");
    setField(wrapper, "defaultModel", "gpt-4o-mini");
    setField(wrapper, "availableModels", "gpt-4o-mini, gpt-4.1");
    // Padded on purpose: the API key must be trimmed at save (parity with the
    // pre-migration `v-model.trim`), exactly like name/endpoint/defaultModel.
    setField(wrapper, "apiKey", "  sk-secret\n");
    await submit(wrapper);

    expect(oform(wrapper).form.state.isValid).toBe(true);
    expect(onlineEvalsService.providers.create).toHaveBeenCalledTimes(1);
    // EXACT payload (not objectContaining): asserts keys AND value types, so a
    // leaked schema-only `.optional()` field, a renamed/extra key, or a type
    // drift would be caught.
    expect(onlineEvalsService.providers.create).toHaveBeenCalledWith("test-org", {
      name: "Prod OpenAI", // trimmed at save
      providerType: "openai", // schema default
      endpoint: null, // blank endpoint → `"".trim() || null`
      defaultModel: "gpt-4o-mini",
      availableModels: ["gpt-4o-mini", "gpt-4.1"], // split + per-item trimmed
      authConfig: { api_key: "sk-secret" }, // trimmed
      isDefault: false,
    });
    expect(wrapper.emitted("saved")).toBeTruthy();
    expect(analytics.track).toHaveBeenCalledWith("llm_provider_created", {
      provider_type: "openai",
    });
  });

  it("clears a required error on change after the first submit", async () => {
    wrapper = createWrapper();
    await submit(wrapper);
    expect(oform(wrapper).form.state.isValid).toBe(false);

    setField(wrapper, "name", "Prod OpenAI");
    setField(wrapper, "defaultModel", "gpt-4o-mini");
    setField(wrapper, "apiKey", "sk-secret");
    await nextTick();
    await flushPromises();
    expect(oform(wrapper).form.state.isValid).toBe(true);
  });

  describe("opened on a provider type from Command K", () => {
    it("starts a new provider on the named type", () => {
      wrapper = createWrapper({ providerType: "ollama" });
      expect(oform(wrapper).form.state.values.providerType).toBe("ollama");
    });

    it("falls back to OpenAI for a type the form does not offer", () => {
      wrapper = createWrapper({ providerType: "nope" });
      expect(oform(wrapper).form.state.values.providerType).toBe("openai");
    });

    it("leaves an edited record on its own type", () => {
      wrapper = createWrapper({
        mode: "edit",
        providerType: "ollama",
        row: { id: "p", name: "Existing", provider_type: "anthropic", default_model: "m" },
      });
      expect(oform(wrapper).form.state.values.providerType).toBe("anthropic");
    });
  });

  describe("edit mode", () => {
    const row: any = {
      id: "prov-1",
      name: "Existing",
      provider_type: "anthropic",
      endpoint: "https://api.anthropic.com",
      default_model: "claude-3",
      available_models: ["claude-3", "claude-3-haiku"],
    };

    it("prefills the form from the record and locks name/type", () => {
      wrapper = createWrapper({ mode: "edit", row });
      expect(oform(wrapper).form.state.values.name).toBe("Existing");
      expect(oform(wrapper).form.state.values.providerType).toBe("anthropic");
      expect(oform(wrapper).form.state.values.defaultModel).toBe("claude-3");
      // apiKey is write-only → never seeded.
      expect(oform(wrapper).form.state.values.apiKey).toBe("");
    });

    it("saves on edit WITHOUT an API key (apiKey write-only on edit) using the EXACT payload", async () => {
      wrapper = createWrapper({ mode: "edit", row });
      await submit(wrapper);
      expect(oform(wrapper).form.state.isValid).toBe(true);
      expect(onlineEvalsService.providers.update).toHaveBeenCalledTimes(1);
      // EXACT payload: a blank apiKey must send `api_key: ""` (backend keeps the
      // stored secret) — the key is present, not omitted — and no field leaks.
      expect(onlineEvalsService.providers.update).toHaveBeenCalledWith("test-org", "prov-1", {
        name: "Existing", // locked on edit
        providerType: "anthropic",
        endpoint: "https://api.anthropic.com",
        defaultModel: "claude-3",
        availableModels: ["claude-3", "claude-3-haiku"],
        authConfig: { api_key: "" },
        isDefault: false,
      });
      expect(analytics.track).toHaveBeenCalledWith("llm_provider_updated", {
        provider_type: "anthropic",
      });
    });
  });

  describe("Test Connection", () => {
    const testBtn = (w: any) => w.find('[data-test="provider-form-test-btn"]');
    const result = (w: any) => w.find('[data-test="provider-form-test-result"]');

    it("tests the current (unsaved) form values, not a create call, in create mode", async () => {
      wrapper = createWrapper();
      setField(wrapper, "name", "Prod OpenAI");
      setField(wrapper, "defaultModel", "gpt-4o-mini");
      setField(wrapper, "apiKey", "sk-secret");
      await testBtn(wrapper).trigger("click");
      await flushPromises();

      expect(onlineEvalsService.providers.testConfig).toHaveBeenCalledWith(
        "test-org",
        expect.objectContaining({ name: "Prod OpenAI", authConfig: { api_key: "sk-secret" } }),
        undefined,
      );
      expect(onlineEvalsService.providers.create).not.toHaveBeenCalled();
    });

    it("shows the backend's message once the test passes", async () => {
      (onlineEvalsService.providers.testConfig as any).mockResolvedValue("Reached the endpoint.");
      wrapper = createWrapper();
      await testBtn(wrapper).trigger("click");
      await flushPromises();

      expect(result(wrapper).text()).toContain("Reached the endpoint.");
      expect(analytics.track).toHaveBeenCalledWith("llm_provider_tested", {
        provider_type: "openai",
      });
    });

    it("shows the backend's error once the test fails", async () => {
      (onlineEvalsService.providers.testConfig as any).mockRejectedValue({
        response: { data: { message: "401 Unauthorized" } },
      });
      wrapper = createWrapper();
      await testBtn(wrapper).trigger("click");
      await flushPromises();

      expect(result(wrapper).text()).toContain("401 Unauthorized");
    });

    describe("edit mode", () => {
      const row: any = {
        id: "prov-1",
        name: "Existing",
        provider_type: "anthropic",
        endpoint: "https://api.anthropic.com",
        default_model: "claude-3",
        available_models: ["claude-3", "claude-3-haiku"],
      };

      it("tests unsaved edits inline even when the API key is left blank", async () => {
        wrapper = createWrapper({ mode: "edit", row });
        setField(wrapper, "endpoint", "https://proxy.example.com/v1/messages");
        await testBtn(wrapper).trigger("click");
        await flushPromises();

        expect(onlineEvalsService.providers.testConfig).toHaveBeenCalledWith(
          "test-org",
          expect.objectContaining({
            endpoint: "https://proxy.example.com/v1/messages",
            authConfig: { api_key: "" },
          }),
          "prov-1",
        );
        expect(onlineEvalsService.providers.update).not.toHaveBeenCalled();
      });

      it("tests the current form values (including the rotated key) once a new API key is typed", async () => {
        wrapper = createWrapper({ mode: "edit", row });
        setField(wrapper, "apiKey", "sk-new-secret");
        await testBtn(wrapper).trigger("click");
        await flushPromises();

        expect(onlineEvalsService.providers.testConfig).toHaveBeenCalledWith(
          "test-org",
          expect.objectContaining({ authConfig: { api_key: "sk-new-secret" } }),
          "prov-1",
        );
      });
    });
  });
});

describe("ProviderFormPage secret refs", () => {
  let wrapper: any;
  beforeEach(() => {
    vi.clearAllMocks();
    (onlineEvalsService.providers.create as any).mockResolvedValue({});
  });
  afterEach(() => wrapper?.unmount());

  it("saves a picked API key as a reference checked against the endpoint", async () => {
    wrapper = createWrapper();
    setField(wrapper, "name", "Prod OpenAI");
    setField(wrapper, "defaultModel", "gpt-4o-mini");
    setField(wrapper, "endpoint", "https://api.openai.com/v1");
    await flushPromises();
    const p = wrapper.findComponent(SecretPicker);
    expect(p.props("dataTest")).toBe("provider-form-api-key-input-picker");
    expect(p.props("destinationUrl")).toBe("https://api.openai.com/v1");
    p.vm.$emit("pick", "OPENAI_KEY");
    await submit(wrapper);
    expect(onlineEvalsService.providers.create).toHaveBeenCalledWith(
      "test-org",
      expect.objectContaining({ authConfig: { api_key: "{{secrets.OPENAI_KEY}}" } }),
    );
  });
});

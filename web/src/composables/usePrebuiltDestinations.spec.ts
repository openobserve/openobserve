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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: vi.fn(),
}));

// Resolve against the real en.json rather than echoing the key, so these tests
// also prove the keys exist and interpolate.
vi.mock("vue-i18n", async () => {
  const en: any = (await import("@/locales/languages/en-US.json")).default;
  return {
    useI18n: vi.fn(() => ({
      t: (key: string, named?: Record<string, unknown>) => {
        const msg = key.split(".").reduce((a: any, k) => (a == null ? a : a[k]), en);
        if (typeof msg !== "string") return key;
        return named
          ? msg.replace(/\{(\w+)\}/g, (_: string, p: string) =>
              named[p] === undefined ? `{${p}}` : String(named[p]),
            )
          : msg;
      },
    })),
  };
});

vi.mock("vuex", () => ({
  useStore: vi.fn(() => ({
    state: {
      selectedOrganization: { identifier: "test-org" },
    },
  })),
}));

// The composable is setup-only in the app but called bare here, so `useMutation`
// has no injection context. Stub it to run the declared mutationFn directly —
// the write still reaches the mocked service, which is what the tests assert on.
vi.mock("@tanstack/vue-query", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    useMutation: (options: any) => ({
      mutateAsync: (vars: any) =>
        (typeof options === "function" ? options() : options).mutationFn(vars),
    }),
  };
});

const {
  mockGetSystemTemplates,
  mockGetByName,
  mockTemplatePreview,
  mockDestCreate,
  mockDestUpdate,
  mockDestTest,
  mockDestGetByName,
  mockJiraSetup,
} = vi.hoisted(() => ({
  mockGetSystemTemplates: vi.fn(),
  mockGetByName: vi.fn(),
  mockTemplatePreview: vi.fn(),
  mockDestCreate: vi.fn(),
  mockDestUpdate: vi.fn(),
  mockDestTest: vi.fn(),
  mockDestGetByName: vi.fn(),
  mockJiraSetup: vi.fn(),
}));

vi.mock("@/services/alert_templates", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      get_system_templates: mockGetSystemTemplates,
      get_by_name: mockGetByName,
      preview: mockTemplatePreview,
    },
  });
});

vi.mock("@/services/alert_destination", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      create: mockDestCreate,
      update: mockDestUpdate,
      test: mockDestTest,
      get_by_name: mockDestGetByName,
      jiraSetup: mockJiraSetup,
    },
  });
});

// The real prebuilt-templates utilities are lightweight and have no side
// effects, so we let them run. However we need to stub out the
// generateDestinationUrl / generateDestinationHeaders used inside tests.
vi.mock("@/utils/prebuilt-templates", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    generateDestinationUrl: vi.fn((type: string, credentials: Record<string, unknown>) =>
      type === "jira"
        ? actual.generateDestinationUrl(type, credentials)
        : type === "servicenow"
          ? String(credentials.instanceUrl ?? "")
          : String(credentials.webhookUrl ?? "https://generated.example.com"),
    ),
    generateDestinationHeaders: vi.fn((type: string, credentials: Record<string, unknown>) =>
      type === "jira"
        ? actual.generateDestinationHeaders(type, credentials)
        : { "Content-Type": "application/json" },
    ),
  };
});

import { toast } from "@/lib/feedback/Toast/useToast";
import { usePrebuiltDestinations, type SlackSetupMetadata } from "./usePrebuiltDestinations";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSlackCredentials() {
  return { webhookUrl: "https://hooks.slack.com/services/T000/B000/xxxx" };
}

// ---------------------------------------------------------------------------

describe("usePrebuiltDestinations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(toast).mockReturnValue(vi.fn());
    // Default template fetch: empty list (no cache)
    mockGetSystemTemplates.mockResolvedValue({ data: [] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // -------------------------------------------------------------------------
  // Return value structure
  // -------------------------------------------------------------------------
  describe("return value structure", () => {
    it("exposes reactive state, computed, and methods", () => {
      const inst = usePrebuiltDestinations();

      expect(inst).toHaveProperty("isLoading");
      expect(inst).toHaveProperty("isTestInProgress");
      expect(inst).toHaveProperty("lastTestResult");
      expect(inst).toHaveProperty("clearTestResult");
      expect(inst).toHaveProperty("availableTypes");
      expect(inst).toHaveProperty("popularTypes");
      expect(inst).toHaveProperty("typesByCategory");
      expect(inst).toHaveProperty("fetchSystemTemplates");
      expect(inst).toHaveProperty("validateCredentials");
      expect(inst).toHaveProperty("generatePreview");
      expect(inst).toHaveProperty("testDestination");
      expect(inst).toHaveProperty("createDestination");
      expect(inst).toHaveProperty("updateDestination");
      expect(inst).toHaveProperty("detectPrebuiltType");
      expect(inst).toHaveProperty("convertToPrebuilt");
    });

    it("initial state: isLoading false, isTestInProgress false, lastTestResult null", () => {
      const { isLoading, isTestInProgress, lastTestResult } = usePrebuiltDestinations();

      expect(isLoading.value).toBe(false);
      expect(isTestInProgress.value).toBe(false);
      expect(lastTestResult.value).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // availableTypes / popularTypes / typesByCategory
  // -------------------------------------------------------------------------
  describe("computed type lists", () => {
    it("availableTypes is a non-empty array of prebuilt type objects", () => {
      const { availableTypes } = usePrebuiltDestinations();
      expect(Array.isArray(availableTypes.value)).toBe(true);
      expect(availableTypes.value.length).toBeGreaterThan(0);
    });

    it("each available type has id, name, category fields", () => {
      const { availableTypes } = usePrebuiltDestinations();
      availableTypes.value.forEach((t: any) => {
        expect(t).toHaveProperty("id");
        expect(t).toHaveProperty("name");
        expect(t).toHaveProperty("category");
      });
    });

    it("popularTypes contains only entries with popular=true", () => {
      const { popularTypes, availableTypes } = usePrebuiltDestinations();
      const popularIds = popularTypes.value.map((t: any) => t.id);
      availableTypes.value
        .filter((t: any) => !t.popular)
        .forEach((t: any) => {
          expect(popularIds).not.toContain(t.id);
        });
    });

    it("typesByCategory groups types into messaging/incident/email categories", () => {
      const { typesByCategory } = usePrebuiltDestinations();
      expect(typesByCategory.value).toHaveProperty("messaging");
      expect(typesByCategory.value).toHaveProperty("incident");
      expect(typesByCategory.value).toHaveProperty("email");
    });
  });

  // -------------------------------------------------------------------------
  // fetchSystemTemplates
  // -------------------------------------------------------------------------
  describe("fetchSystemTemplates", () => {
    it("calls templatesService.get_system_templates with correct org", async () => {
      const { fetchSystemTemplates } = usePrebuiltDestinations();
      await fetchSystemTemplates();
      expect(mockGetSystemTemplates).toHaveBeenCalledWith({
        org_identifier: "test-org",
      });
    });

    it("does not throw when API returns empty list", async () => {
      mockGetSystemTemplates.mockResolvedValue({ data: [] });
      const { fetchSystemTemplates } = usePrebuiltDestinations();
      await expect(fetchSystemTemplates()).resolves.toBeUndefined();
    });

    it("does not throw when API call fails (graceful degradation)", async () => {
      mockGetSystemTemplates.mockRejectedValue(new Error("network error"));
      const { fetchSystemTemplates } = usePrebuiltDestinations();
      await expect(fetchSystemTemplates()).resolves.toBeUndefined();
    });

    it("handles array response format", async () => {
      mockGetSystemTemplates.mockResolvedValue({
        data: [{ name: "prebuilt_slack", body: "{}" }],
      });
      const { fetchSystemTemplates } = usePrebuiltDestinations();
      await expect(fetchSystemTemplates()).resolves.toBeUndefined();
    });

    it("handles list-wrapped response format", async () => {
      mockGetSystemTemplates.mockResolvedValue({
        data: { list: [{ name: "prebuilt_slack", body: "{}" }] },
      });
      const { fetchSystemTemplates } = usePrebuiltDestinations();
      await expect(fetchSystemTemplates()).resolves.toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // validateCredentials
  // -------------------------------------------------------------------------
  describe("validateCredentials", () => {
    it("returns isValid=true for valid slack webhook URL", () => {
      const { validateCredentials } = usePrebuiltDestinations();
      const result = validateCredentials("slack", makeSlackCredentials());
      expect(result.isValid).toBe(true);
      expect(result.errors).toEqual({});
    });

    it("returns isValid=false and error for missing required field", () => {
      const { validateCredentials } = usePrebuiltDestinations();
      const result = validateCredentials("slack", { webhookUrl: "" });
      expect(result.isValid).toBe(false);
      expect(Object.keys(result.errors).length).toBeGreaterThan(0);
    });

    it("returns isValid=false for unknown destination type", () => {
      const { validateCredentials } = usePrebuiltDestinations();
      const result = validateCredentials("unknownType" as any, {});
      expect(result.isValid).toBe(false);
      expect(result.errors).toHaveProperty("type");
    });
  });

  // -------------------------------------------------------------------------
  // testDestination
  // -------------------------------------------------------------------------
  describe("testDestination", () => {
    it("sets isTestInProgress to false after test completes", async () => {
      mockDestTest.mockResolvedValue({
        data: { success: true, statusCode: 200 },
      });

      const { testDestination, isTestInProgress } = usePrebuiltDestinations();
      await testDestination("slack", makeSlackCredentials());
      expect(isTestInProgress.value).toBe(false);
    });

    it("returns success result and stores in lastTestResult", async () => {
      mockDestTest.mockResolvedValue({
        data: { success: true, statusCode: 200 },
      });

      const { testDestination, lastTestResult } = usePrebuiltDestinations();
      const result = await testDestination("slack", makeSlackCredentials());

      expect(result.success).toBe(true);
      expect(lastTestResult.value?.success).toBe(true);
    });

    it("marks a test without a template as a generic sample, and one with a template not", async () => {
      mockDestTest.mockResolvedValue({ data: { success: true, statusCode: 200 } });
      const { testDestination } = usePrebuiltDestinations();
      expect((await testDestination("slack", makeSlackCredentials())).genericSample).toBe(true);

      mockGetByName.mockResolvedValue({
        data: { name: "mine", kind: "content", body: "{}" },
      });
      mockTemplatePreview.mockResolvedValue({ data: { payload: { text: "mine" } } });
      const picked = await testDestination("slack", makeSlackCredentials(), "mine");
      expect(picked.genericSample).toBe(false);
    });

    it("sends the opsgenie priority as metadata for the server to fill the body", async () => {
      mockGetByName.mockResolvedValue({
        data: { body: '{"message": "{alert_name}", "priority": "{credential_priority}"}' },
      });
      mockDestTest.mockResolvedValue({ data: { success: true, statusCode: 202 } });

      const { testDestination } = usePrebuiltDestinations();
      await testDestination("opsgenie", { apiKey: "x".repeat(40), priority: "P1" });

      const { body, metadata } = mockDestTest.mock.calls[0][0].data;
      expect(JSON.parse(body).priority).toBe("{credential_priority}");
      expect(metadata.credential_priority).toBe("P1");
    });

    it("defaults an omitted opsgenie priority to P3 in the test metadata", async () => {
      mockGetByName.mockResolvedValue({
        data: { body: '{"priority": "{credential_priority}"}' },
      });
      mockDestTest.mockResolvedValue({ data: { success: true, statusCode: 202 } });

      const { testDestination } = usePrebuiltDestinations();
      await testDestination("opsgenie", { apiKey: "x".repeat(40) });

      expect(mockDestTest.mock.calls[0][0].data.metadata.credential_priority).toBe("P3");
    });

    it("defaults a blank opsgenie priority to P3 in the test metadata", async () => {
      mockGetByName.mockResolvedValue({
        data: { body: '{"priority": "{credential_priority}"}' },
      });
      mockDestTest.mockResolvedValue({ data: { success: true, statusCode: 202 } });

      const { testDestination } = usePrebuiltDestinations();
      await testDestination("opsgenie", { apiKey: "x".repeat(40), priority: "  " });

      expect(mockDestTest.mock.calls[0][0].data.metadata.credential_priority).toBe("P3");
    });

    describe("with a picked template", () => {
      const contentTemplate = () =>
        mockGetByName.mockResolvedValue({
          data: { name: "prebuilt_default", kind: "content", body: "{}" },
        });

      it("slack: sends the template rendered for the slack channel", async () => {
        contentTemplate();
        mockTemplatePreview.mockResolvedValue({ data: { payload: { text: "unified" } } });
        mockDestTest.mockResolvedValue({ data: { success: true } });

        const { testDestination } = usePrebuiltDestinations();
        await testDestination("slack", makeSlackCredentials(), "prebuilt_default");

        expect(mockTemplatePreview.mock.calls[0][0].data.channel).toBe("slack");
        expect(JSON.parse(mockDestTest.mock.calls[0][0].data.body)).toEqual({ text: "unified" });
      });

      it("pagerduty: leaves the integration key to the server, which fills it from metadata", async () => {
        contentTemplate();
        mockTemplatePreview.mockResolvedValue({ data: { payload: { event_action: "trigger" } } });
        mockDestTest.mockResolvedValue({ data: { success: true } });

        const { testDestination } = usePrebuiltDestinations();
        await testDestination(
          "pagerduty",
          { integrationKey: "a".repeat(32), severity: "error" },
          "prebuilt_default",
        );

        expect(mockTemplatePreview.mock.calls[0][0].data.channel).toBe("pagerduty");
        const { body, metadata } = mockDestTest.mock.calls[0][0].data;
        expect(JSON.parse(body)).toEqual({ event_action: "trigger", routing_key: "{routing_key}" });
        expect(metadata.routing_key).toBe("a".repeat(32));
      });

      it("email: sends the rendered HTML as the body", async () => {
        contentTemplate();
        mockTemplatePreview.mockResolvedValue({
          data: { payload: { subject: "s", html: "<p>unified</p>", text: "unified" } },
        });
        mockDestTest.mockResolvedValue({ data: { success: true } });

        const { testDestination } = usePrebuiltDestinations();
        await testDestination("email", { recipients: ["a@acme.io"] }, "prebuilt_default");

        expect(mockTemplatePreview.mock.calls[0][0].data.channel).toBe("email");
        expect(mockDestTest.mock.calls[0][0].data.body).toBe("<p>unified</p>");
      });

      it("a ref in the integration key goes as metadata, never into the body", async () => {
        mockGetByName.mockResolvedValue({
          data: { name: "mine", kind: "custom", body: '{"key": "{routing_key}"}' },
        });
        mockDestTest.mockResolvedValue({ data: { success: true } });

        const { testDestination } = usePrebuiltDestinations();
        await testDestination(
          "pagerduty",
          { integrationKey: "{{secrets.PD_KEY}}", severity: "error" },
          "mine",
        );

        expect(mockTemplatePreview).not.toHaveBeenCalled();
        const { body, metadata } = mockDestTest.mock.calls[0][0].data;
        expect(body).toBe('{"key": "{routing_key}"}');
        expect(metadata.routing_key).toBe("{{secrets.PD_KEY}}");
      });
    });

    it("refuses a ServiceNow password ref before sending on an OSS build, which has no store", async () => {
      const { testDestination } = usePrebuiltDestinations();
      const result = await testDestination("servicenow", {
        instanceUrl: "https://acme.service-now.com/api/now/table/incident",
        username: "bot",
        password: "{{secrets.SNOW_PASSWORD}}",
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe("This field can't hold a secret.");
      expect(mockDestTest).not.toHaveBeenCalled();
    });

    it("refuses a ServiceNow username holding a ref before sending", async () => {
      const { testDestination } = usePrebuiltDestinations();
      const result = await testDestination("servicenow", {
        instanceUrl: "https://acme.service-now.com/api/now/table/incident",
        username: "{{secrets.SNOW_USER}}",
        password: "typed",
      });
      expect(result.error).toBe("This field can't hold a secret.");
      expect(mockDestTest).not.toHaveBeenCalled();
    });

    it("returns failure when credentials are invalid (validation short-circuit)", async () => {
      const { testDestination } = usePrebuiltDestinations();
      const result = await testDestination("slack", { webhookUrl: "" });
      expect(result.success).toBe(false);
      expect(result.error).toContain("Validation error");
    });

    it("returns failure when destination type is invalid", async () => {
      const { testDestination } = usePrebuiltDestinations();
      const result = await testDestination("unknownType" as any, {});
      expect(result.success).toBe(false);
    });

    it("sends the saved destination's name and names a refused secret ref", async () => {
      mockGetSystemTemplates.mockResolvedValue({ data: [] });
      mockDestTest.mockResolvedValue({ data: { success: true, statusCode: 200 } });
      const { testDestination } = usePrebuiltDestinations();

      await testDestination("slack", makeSlackCredentials(), undefined, "ops_slack");
      expect(mockDestTest.mock.calls[0][0].data.name).toBe("ops_slack");

      mockDestTest.mockRejectedValue({
        response: { status: 400, data: { message: "refused", secret_error: "secret_not_found" } },
      });
      const result = await testDestination("slack", makeSlackCredentials());
      expect(mockDestTest.mock.calls[1][0].data).not.toHaveProperty("name");
      expect(result.error).toBe("A referenced secret doesn't exist.");
    });

    it("returns failure and sets lastTestResult when test service throws", async () => {
      mockGetSystemTemplates.mockResolvedValue({ data: [] });
      mockDestTest.mockRejectedValue(new Error("connection refused"));

      const { testDestination, lastTestResult } = usePrebuiltDestinations();
      const result = await testDestination("slack", makeSlackCredentials());

      expect(result.success).toBe(false);
      expect(lastTestResult.value?.success).toBe(false);
    });

    it.each([
      ["insecure_transport", "A secret is sent only over https."],
      [undefined, "server text"],
      ["some_new_code", "server text"],
    ])("a Test refused with secret_error %s shows %s", async (secret_error, text) => {
      mockGetSystemTemplates.mockResolvedValue({ data: [] });
      mockDestTest.mockRejectedValue(
        Object.assign(new Error("Request failed with status code 400"), {
          response: { status: 400, data: { message: "server text", secret_error } },
        }),
      );

      const { testDestination } = usePrebuiltDestinations();
      const result = await testDestination("slack", makeSlackCredentials());

      expect(result).toMatchObject({ success: false, error: text });
    });

    it("sets isTestInProgress to false even when an error is thrown", async () => {
      mockDestTest.mockRejectedValue(new Error("timeout"));

      const { testDestination, isTestInProgress } = usePrebuiltDestinations();
      await testDestination("slack", makeSlackCredentials());
      expect(isTestInProgress.value).toBe(false);
    });

    it("calls email-specific test endpoint when type is email", async () => {
      mockDestTest.mockResolvedValue({
        data: { success: true },
      });

      const { testDestination } = usePrebuiltDestinations();
      await testDestination("email", {
        recipients: "user@example.com",
      });

      const callArg = mockDestTest.mock.calls[0][0];
      expect(callArg.data.type).toBe("email");
      expect(Array.isArray(callArg.data.recipients)).toBe(true);
    });

    it.each(["ops", undefined])("tests every type under the saved name %s", async (name) => {
      mockDestTest.mockResolvedValue({ data: { success: true } });
      mockJiraSetup.mockResolvedValue({ data: { key: "OPS-1", url: "https://jira/OPS-1" } });
      mockGetByName.mockResolvedValue({ data: { name: "raw", type: "http", body: "{}" } });
      const { testDestination, testCustomDestination } = usePrebuiltDestinations();
      const jira = {
        deployment: "data_center",
        url: "https://jira.example.com",
        token: "t",
        projectKey: "OPS",
        issueTypeId: "1",
      };

      await testDestination("slack", makeSlackCredentials(), undefined, name);
      await testDestination("email", { recipients: "a@example.com" }, undefined, name);
      await testDestination("jira", jira, undefined, name);
      await testCustomDestination({
        url: "https://hooks.example.com/in",
        method: "post",
        headers: {},
        skipTlsVerify: false,
        template: "raw",
        name,
      });

      expect(mockDestTest.mock.calls.map(([request]) => request.destination_name)).toEqual([
        name,
        name,
        name,
      ]);
      expect(mockJiraSetup.mock.calls.map((call) => call[2])).toEqual([name]);
    });

    it("clears a stale test result on demand", async () => {
      mockDestTest.mockResolvedValue({ data: { success: true, statusCode: 200 } });
      const { testDestination, clearTestResult, lastTestResult } = usePrebuiltDestinations();

      await testDestination("slack", makeSlackCredentials());
      expect(lastTestResult.value).not.toBeNull();

      clearTestResult();
      expect(lastTestResult.value).toBeNull();
    });

    it("does not republish an in-flight result after it is cleared", async () => {
      let resolveRequest:
        ((value: { data: { success: boolean; statusCode: number } }) => void) | null = null;
      mockDestTest.mockReturnValue(
        new Promise((resolve) => {
          resolveRequest = resolve;
        }),
      );
      const { testDestination, clearTestResult, lastTestResult, isTestInProgress } =
        usePrebuiltDestinations();

      const pending = testDestination("slack", makeSlackCredentials());
      await vi.waitFor(() => expect(mockDestTest).toHaveBeenCalledTimes(1));
      clearTestResult();
      resolveRequest?.({ data: { success: true, statusCode: 200 } });
      await pending;

      expect(lastTestResult.value).toBeNull();
      expect(isTestInProgress.value).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // createDestination
  // -------------------------------------------------------------------------
  describe("createDestination", () => {
    it("calls alertDestinationService.create with correct org_identifier", async () => {
      mockDestCreate.mockResolvedValue({ data: {} });

      const { createDestination } = usePrebuiltDestinations();
      await createDestination("slack", "my-slack", makeSlackCredentials());

      expect(mockDestCreate).toHaveBeenCalledWith(
        expect.objectContaining({ org_identifier: "test-org" }),
      );
    });

    it("throws and notifies negatively when validation fails", async () => {
      const { createDestination } = usePrebuiltDestinations();

      await expect(createDestination("slack", "my-slack", { webhookUrl: "" })).rejects.toThrow();

      expect(vi.mocked(toast)).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    });

    it("throws when destination type is unknown", async () => {
      const { createDestination } = usePrebuiltDestinations();

      // validateCredentials runs first and returns "Unknown destination type" error,
      // which is wrapped in a "Validation error:" prefix before reaching the type check.
      await expect(createDestination("unknownType" as any, "test", {})).rejects.toThrow();
    });

    it("shows positive notification on success", async () => {
      mockDestCreate.mockResolvedValue({ data: {} });

      const { createDestination } = usePrebuiltDestinations();
      await createDestination("slack", "my-slack", makeSlackCredentials());

      expect(vi.mocked(toast)).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "success" }),
      );
    });

    it("sets isLoading to false after successful creation", async () => {
      mockDestCreate.mockResolvedValue({ data: {} });

      const { createDestination, isLoading } = usePrebuiltDestinations();
      await createDestination("slack", "my-slack", makeSlackCredentials());

      expect(isLoading.value).toBe(false);
    });

    it("sets isLoading to false even when creation throws", async () => {
      mockDestCreate.mockRejectedValue(new Error("create failed"));

      const { createDestination, isLoading } = usePrebuiltDestinations();

      await expect(
        createDestination("slack", "my-slack", makeSlackCredentials()),
      ).rejects.toThrow();

      expect(isLoading.value).toBe(false);
    });

    it("creates email destination with emails array", async () => {
      mockDestCreate.mockResolvedValue({ data: {} });

      const { createDestination } = usePrebuiltDestinations();
      await createDestination("email", "email-dest", {
        recipients: "a@example.com, b@example.com",
      });

      const callArg = mockDestCreate.mock.calls[0][0];
      expect(callArg.data.type).toBe("email");
      expect(Array.isArray(callArg.data.emails)).toBe(true);
      expect(callArg.data.emails).toContain("a@example.com");
    });

    it("creates HTTP destination with url and method for slack", async () => {
      mockDestCreate.mockResolvedValue({ data: {} });

      const { createDestination } = usePrebuiltDestinations();
      await createDestination("slack", "slack-dest", makeSlackCredentials());

      const callArg = mockDestCreate.mock.calls[0][0];
      expect(callArg.data.type).toBe("http");
      expect(callArg.data.url).toBeDefined();
    });

    it("includes prebuilt_type in destination metadata", async () => {
      mockDestCreate.mockResolvedValue({ data: {} });

      const { createDestination } = usePrebuiltDestinations();
      await createDestination("slack", "slack-dest", makeSlackCredentials());

      const callArg = mockDestCreate.mock.calls[0][0];
      expect(callArg.data.metadata?.prebuilt_type).toBe("slack");
    });

    it("adds Basic Auth header for servicenow type", async () => {
      mockDestCreate.mockResolvedValue({ data: {} });

      const { createDestination } = usePrebuiltDestinations();
      // ServiceNow requires the service-now.com domain with the incident table path
      await createDestination("servicenow", "snow-dest", {
        instanceUrl: "https://myinstance.service-now.com/api/now/table/incident",
        username: "admin",
        password: "secret",
      });

      const callArg = mockDestCreate.mock.calls[0][0];
      expect(callArg.data.headers?.Authorization).toMatch(/^Basic /);
    });

    it("stores typed OAuth setup metadata without duplicating the webhook", async () => {
      mockDestCreate.mockResolvedValue({ data: {} });
      const secret = "https://hooks.slack.com/services/T000/B000/secret";

      const { createDestination } = usePrebuiltDestinations();
      const untrustedSetupMetadata = {
        setup_method: "oauth" as const,
        slack_team_id: "T000",
        slack_team_name: "Acme",
        slack_channel_id: "B000",
        prebuilt_type: "attacker-controlled",
        credential_webhookUrl: secret,
        arbitrary: "must-not-persist",
      };
      await createDestination(
        "slack",
        "slack-dest",
        { webhookUrl: secret, channel: "" },
        {},
        false,
        undefined,
        untrustedSetupMetadata,
      );

      const data = mockDestCreate.mock.calls[0][0].data;
      expect(data.url).toBe(secret);
      expect(data.metadata).toEqual({
        prebuilt_type: "slack",
        setup_method: "oauth",
        slack_team_id: "T000",
        slack_team_name: "Acme",
        slack_channel_id: "B000",
      });
      expect(JSON.stringify(data.metadata)).not.toContain(secret);
      expect(data.metadata).not.toHaveProperty("credential_webhookUrl");
      expect(data.metadata).not.toHaveProperty("credential_channel");
      expect(data.metadata).not.toHaveProperty("arbitrary");
      expect(JSON.stringify(data).split(secret)).toHaveLength(2);
    });

    it("stores allowlisted manifest metadata without duplicating the webhook", async () => {
      mockDestCreate.mockResolvedValue({ data: {} });
      const secret = "https://hooks.slack.com/services/T000/B000/secret";

      const { createDestination } = usePrebuiltDestinations();
      await createDestination(
        "slack",
        "slack-dest",
        { webhookUrl: secret, channel: "#operations" },
        {},
        false,
        undefined,
        {
          setup_method: "manifest",
          slack_app_name: "  Operations Alerts  ",
          arbitrary: "must-not-persist",
        } as SlackSetupMetadata & { arbitrary: string },
      );

      const data = mockDestCreate.mock.calls[0][0].data;
      expect(data.metadata).toEqual({
        prebuilt_type: "slack",
        credential_channel: "#operations",
        setup_method: "manifest",
        slack_app_name: "Operations Alerts",
      });
      expect(JSON.stringify(data.metadata)).not.toContain(secret);
      expect(data.metadata).not.toHaveProperty("arbitrary");
      expect(JSON.stringify(data).split(secret)).toHaveLength(2);
    });

    it("persists an explicitly entered Slack channel", async () => {
      mockDestCreate.mockResolvedValue({ data: {} });

      const { createDestination } = usePrebuiltDestinations();
      await createDestination(
        "slack",
        "slack-dest",
        { ...makeSlackCredentials(), channel: "#operations" },
        {},
        false,
        undefined,
        { setup_method: "webhook" },
      );

      const metadata = mockDestCreate.mock.calls[0][0].data.metadata;
      expect(metadata.credential_channel).toBe("#operations");
      expect(metadata).not.toHaveProperty("credential_webhookUrl");
      expect(metadata).not.toHaveProperty("slack_team_id");
    });

    it("does not flatten Discord or Teams webhook credentials", async () => {
      mockDestCreate.mockResolvedValue({ data: {} });
      const { createDestination } = usePrebuiltDestinations();

      await createDestination("discord", "discord-dest", {
        webhookUrl: "https://discord.com/api/webhooks/123/secret",
        username: "OpenObserve",
      });
      await createDestination("msteams", "teams-dest", {
        webhookUrl: "https://outlook.office.com/webhook/test",
      });

      const discordMetadata = mockDestCreate.mock.calls[0][0].data.metadata;
      const teamsMetadata = mockDestCreate.mock.calls[1][0].data.metadata;
      expect(discordMetadata.credential_username).toBe("OpenObserve");
      expect(discordMetadata).not.toHaveProperty("credential_webhookUrl");
      expect(teamsMetadata).not.toHaveProperty("credential_webhookUrl");
    });

    it("persists meaningful false toggles and the default for empty allowlisted text", async () => {
      mockDestCreate.mockResolvedValue({ data: {} });
      const { createDestination } = usePrebuiltDestinations();

      await createDestination("opsgenie", "opsgenie-dest", {
        apiKey: "x".repeat(40),
        euRegion: false,
        priority: "",
      });

      const metadata = mockDestCreate.mock.calls[0][0].data.metadata;
      expect(metadata.credential_euRegion).toBe("false");
      expect(metadata.credential_priority).toBe("P3");
      expect(metadata).not.toHaveProperty("credential_apiKey");
    });

    it("saves the same metadata the Test sends", async () => {
      mockDestCreate.mockResolvedValue({ data: {} });
      mockDestUpdate.mockResolvedValue({ data: {} });
      mockDestTest.mockResolvedValue({ data: { success: true } });
      const { createDestination, updateDestination, testDestination } = usePrebuiltDestinations();
      const credentials = { apiKey: "x".repeat(40), euRegion: false, priority: "" };

      await testDestination("opsgenie", credentials);
      await createDestination("opsgenie", "opsgenie-dest", credentials);
      await updateDestination("opsgenie", "opsgenie-dest", "opsgenie-dest", credentials);

      const tested = mockDestTest.mock.calls[0][0].data.metadata;
      expect(tested.credential_priority).toBe("P3");
      expect(mockDestCreate.mock.calls[0][0].data.metadata).toEqual(tested);
      expect(mockDestUpdate.mock.calls[0][0].data.metadata).toEqual(tested);
    });

    it("does not duplicate ServiceNow username outside the Authorization header", async () => {
      mockDestCreate.mockResolvedValue({ data: {} });
      const { createDestination } = usePrebuiltDestinations();

      await createDestination("servicenow", "snow-dest", {
        instanceUrl: "https://myinstance.service-now.com/api/now/table/incident",
        username: "admin",
        password: "secret",
        assignmentGroup: "Platform",
      });

      const metadata = mockDestCreate.mock.calls[0][0].data.metadata;
      expect(metadata.credential_assignmentGroup).toBe("Platform");
      expect(metadata).not.toHaveProperty("credential_username");
      expect(metadata).not.toHaveProperty("credential_password");
      expect(metadata).not.toHaveProperty("credential_instanceUrl");
    });

    it("keeps PagerDuty substitutions separate from generic credential metadata", async () => {
      mockDestCreate.mockResolvedValue({ data: {} });
      const { createDestination } = usePrebuiltDestinations();

      await createDestination("pagerduty", "pagerduty-dest", {
        integrationKey: "x".repeat(32),
        severity: "critical",
      });

      const metadata = mockDestCreate.mock.calls[0][0].data.metadata;
      expect(metadata.routing_key).toBe("x".repeat(32));
      expect(metadata.severity).toBe("critical");
      expect(metadata).not.toHaveProperty("credential_integrationKey");
      expect(metadata).not.toHaveProperty("credential_severity");
    });

    it("does not log an Axios error object containing the webhook on failure", async () => {
      const secret = "https://hooks.slack.com/services/T000/B000/private";
      const error = Object.assign(new Error("create failed"), {
        config: { data: JSON.stringify({ url: secret }) },
        response: { data: { message: "create failed" } },
      });
      mockDestCreate.mockRejectedValue(error);
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

      const { createDestination } = usePrebuiltDestinations();
      await expect(
        createDestination("slack", "slack-dest", { webhookUrl: secret }),
      ).rejects.toThrow("create failed");

      const logged = consoleError.mock.calls
        .flat()
        .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
        .join(" ");
      expect(consoleError.mock.calls.flat()).not.toContain(error);
      expect(logged).not.toContain(secret);
      consoleError.mockRestore();
    });
  });

  // -------------------------------------------------------------------------
  // updateDestination
  // -------------------------------------------------------------------------
  describe("updateDestination", () => {
    it("calls alertDestinationService.update with original name", async () => {
      mockDestUpdate.mockResolvedValue({ data: {} });

      const { updateDestination } = usePrebuiltDestinations();
      await updateDestination("slack", "original-name", "new-name", makeSlackCredentials());

      expect(mockDestUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ destination_name: "original-name" }),
      );
    });

    it("throws when destination type is unknown", async () => {
      const { updateDestination } = usePrebuiltDestinations();

      await expect(updateDestination("unknownType" as any, "orig", "new", {})).rejects.toThrow(
        "Invalid destination type",
      );
    });

    it("shows positive notification on success", async () => {
      mockDestUpdate.mockResolvedValue({ data: {} });

      const { updateDestination } = usePrebuiltDestinations();
      await updateDestination("slack", "orig", "new", makeSlackCredentials());

      expect(vi.mocked(toast)).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "success" }),
      );
    });

    it("sets isLoading to false after update", async () => {
      mockDestUpdate.mockResolvedValue({ data: {} });

      const { updateDestination, isLoading } = usePrebuiltDestinations();
      await updateDestination("slack", "orig", "new", makeSlackCredentials());
      expect(isLoading.value).toBe(false);
    });

    it("preserves OAuth setup metadata without flattening the webhook", async () => {
      mockDestUpdate.mockResolvedValue({ data: {} });
      const secret = "https://hooks.slack.com/services/T000/B000/secret";

      const { updateDestination } = usePrebuiltDestinations();
      const untrustedSetupMetadata = {
        setup_method: "oauth" as const,
        slack_team_id: "T000",
        slack_team_name: "Acme",
        slack_channel_id: "B000",
        prebuilt_type: "attacker-controlled",
        credential_webhookUrl: secret,
        arbitrary: "must-not-persist",
      };
      await updateDestination(
        "slack",
        "original",
        "renamed",
        { webhookUrl: secret, channel: "#alerts" },
        {},
        false,
        undefined,
        untrustedSetupMetadata,
      );

      const data = mockDestUpdate.mock.calls[0][0].data;
      expect(data.metadata).toEqual({
        prebuilt_type: "slack",
        credential_channel: "#alerts",
        setup_method: "oauth",
        slack_team_id: "T000",
        slack_team_name: "Acme",
        slack_channel_id: "B000",
      });
      expect(JSON.stringify(data.metadata)).not.toContain(secret);
      expect(data.metadata).not.toHaveProperty("credential_webhookUrl");
      expect(data.metadata).not.toHaveProperty("arbitrary");
      expect(JSON.stringify(data).split(secret)).toHaveLength(2);
    });

    it("preserves allowlisted manifest metadata without flattening the webhook", async () => {
      mockDestUpdate.mockResolvedValue({ data: {} });
      const secret = "https://hooks.slack.com/services/T000/B000/secret";

      const { updateDestination } = usePrebuiltDestinations();
      await updateDestination(
        "slack",
        "original",
        "renamed",
        { webhookUrl: secret, channel: "#alerts" },
        {},
        false,
        undefined,
        {
          setup_method: "manifest",
          slack_app_name: "  Operations Alerts  ",
          arbitrary: "must-not-persist",
        } as SlackSetupMetadata & { arbitrary: string },
      );

      const data = mockDestUpdate.mock.calls[0][0].data;
      expect(data.metadata).toEqual({
        prebuilt_type: "slack",
        credential_channel: "#alerts",
        setup_method: "manifest",
        slack_app_name: "Operations Alerts",
      });
      expect(JSON.stringify(data.metadata)).not.toContain(secret);
      expect(data.metadata).not.toHaveProperty("arbitrary");
      expect(JSON.stringify(data).split(secret)).toHaveLength(2);
    });

    it("uses the same credential allowlist when updating non-Slack destinations", async () => {
      mockDestUpdate.mockResolvedValue({ data: {} });
      const { updateDestination } = usePrebuiltDestinations();
      const secret = "https://discord.com/api/webhooks/123/private";

      await updateDestination("discord", "original", "renamed", {
        webhookUrl: secret,
        username: "OpenObserve",
      });

      const data = mockDestUpdate.mock.calls[0][0].data;
      expect(data.url).toBe(secret);
      expect(data.metadata.credential_username).toBe("OpenObserve");
      expect(data.metadata).not.toHaveProperty("credential_webhookUrl");
      expect(JSON.stringify(data.metadata)).not.toContain(secret);
    });

    it("keeps saved keys the form does not own, including empty values", async () => {
      mockDestUpdate.mockResolvedValue({ data: {} });
      const { updateDestination } = usePrebuiltDestinations();

      await updateDestination(
        "msteams",
        "teams",
        "teams",
        { webhookUrl: "https://example.logic.azure.com/workflows/1/triggers/manual/paths/invoke" },
        {},
        false,
        undefined,
        undefined,
        '"r1"',
        {
          prebuilt_type: "msteams",
          credential_webhookUrl: "https://redacted.example.com",
          setup_method: "webhook",
          slack_channel_id: "C1",
          render_format: "teams_adaptivecard",
          payload_format: "rendered",
          team: "",
        },
      );

      const call = mockDestUpdate.mock.calls[0][0];
      expect(call.revision).toBe('"r1"');
      expect(call.data.metadata).toEqual({
        prebuilt_type: "msteams",
        render_format: "teams_adaptivecard",
        payload_format: "rendered",
        team: "",
      });
    });

    it("keeps source and severity on non-PagerDuty destinations", async () => {
      mockDestUpdate.mockResolvedValue({ data: {} });
      const { updateDestination } = usePrebuiltDestinations();

      await updateDestination(
        "slack",
        "slack",
        "slack",
        { webhookUrl: "https://hooks.slack.com/services/T000/B000/xxxx" },
        {},
        false,
        undefined,
        undefined,
        undefined,
        {
          prebuilt_type: "slack",
          source: "custom-source",
          severity: "info",
          routing_key: "custom-key",
          render_format: "slack",
        },
      );

      expect(mockDestUpdate.mock.calls[0][0].data.metadata).toEqual({
        prebuilt_type: "slack",
        source: "custom-source",
        severity: "info",
        routing_key: "custom-key",
        render_format: "slack",
      });
    });

    it("lets PagerDuty form fields replace saved source, severity and routing_key", async () => {
      mockDestUpdate.mockResolvedValue({ data: {} });
      const { updateDestination } = usePrebuiltDestinations();
      const integrationKey = "n".repeat(32);

      await updateDestination(
        "pagerduty",
        "pagerduty",
        "pagerduty",
        { integrationKey },
        {},
        false,
        undefined,
        undefined,
        undefined,
        JSON.stringify({
          prebuilt_type: "pagerduty",
          source: "old-source",
          severity: "warning",
          routing_key: "old-key",
          render_format: "pagerduty",
        }),
      );

      expect(mockDestUpdate.mock.calls[0][0].data.metadata).toEqual({
        prebuilt_type: "pagerduty",
        routing_key: integrationKey,
        source: "openobserve",
        render_format: "pagerduty",
      });
    });
  });

  describe("jira", () => {
    const jiraCloud = {
      deployment: "cloud",
      url: "https://acme.atlassian.net/",
      email: "alerts-bot@example.com",
      token: "secret-token",
      projectKey: "OPS",
      issueTypeId: "10004",
      priorityId: "",
      fields: '{"customfield_10020":{"id":"10101"}}',
    };
    const jiraHeaders = (authorization: string) => ({
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: authorization,
    });
    const jiraMetadata = {
      prebuilt_type: "jira",
      jira_deployment: "cloud",
      jira_email: "alerts-bot@example.com",
      jira_project_key: "OPS",
      jira_issue_type_id: "10004",
      jira_priority_id: "",
      jira_fields: '{"customfield_10020":{"id":"10101"}}',
    };

    it("creates an Http destination with the Jira URL, headers and metadata", async () => {
      mockDestCreate.mockResolvedValue({ data: {} });
      const { createDestination } = usePrebuiltDestinations();
      await createDestination("jira", "jira-ops", jiraCloud);

      const { data } = mockDestCreate.mock.calls[0][0];
      expect(data).toMatchObject({
        name: "jira-ops",
        type: "http",
        url: "https://acme.atlassian.net",
        method: "post",
        template: "prebuilt_jira",
        destination_type_name: "jira",
      });
      expect(data.headers).toEqual(
        jiraHeaders(`Basic ${btoa("alerts-bot@example.com:secret-token")}`),
      );
      expect(data.metadata).toEqual(jiraMetadata);
    });

    it("updates with a Bearer token for Data Center and keeps custom headers", async () => {
      mockDestUpdate.mockResolvedValue({ data: {} });
      const { updateDestination } = usePrebuiltDestinations();
      await updateDestination(
        "jira",
        "jira-ops",
        "jira-ops-dc",
        { ...jiraCloud, deployment: "data_center", email: "", priorityId: "3" },
        { "X-Team": "sre" },
      );

      const call = mockDestUpdate.mock.calls[0][0];
      expect(call.destination_name).toBe("jira-ops");
      expect(call.data.headers).toEqual({
        ...jiraHeaders("Bearer secret-token"),
        "X-Team": "sre",
      });
      expect(call.data.metadata).toEqual({
        ...jiraMetadata,
        jira_deployment: "data_center",
        jira_email: "",
        jira_priority_id: "3",
      });
    });

    it("sends no Authorization header on edit when the token is empty", async () => {
      mockDestUpdate.mockResolvedValue({ data: {} });
      const { updateDestination } = usePrebuiltDestinations();
      await updateDestination("jira", "jira-ops", "jira-ops", { ...jiraCloud, token: "" }, {});

      const { headers } = mockDestUpdate.mock.calls[0][0].data;
      expect(headers).not.toHaveProperty("Authorization");
    });

    it("tests through the setup route and returns the created issue", async () => {
      mockJiraSetup.mockResolvedValue({
        data: { key: "OPS-141", url: "https://acme.atlassian.net/browse/OPS-141" },
      });
      const { testDestination, lastTestResult } = usePrebuiltDestinations();
      const result = await testDestination("jira", jiraCloud);

      expect(mockJiraSetup).toHaveBeenCalledWith(
        "test-org",
        expect.objectContaining({
          action: "test_issue",
          url: "https://acme.atlassian.net",
          project_key: "OPS",
          issue_type_id: "10004",
          fields: { customfield_10020: { id: "10101" } },
        }),
        undefined,
      );
      expect(mockDestTest).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        success: true,
        issue: { key: "OPS-141", url: "https://acme.atlassian.net/browse/OPS-141" },
      });
      expect(lastTestResult.value).toEqual(result);
    });

    it("tests a saved destination with an empty token and sends its name", async () => {
      mockJiraSetup.mockResolvedValue({
        data: { key: "OPS-142", url: "https://acme.atlassian.net/browse/OPS-142" },
      });
      const { testDestination } = usePrebuiltDestinations();
      const saved = { ...jiraCloud, token: "", savedDestination: "jira-ops" };
      const result = await testDestination("jira", saved, undefined, "jira-ops");

      expect(result).toMatchObject({ success: true });
      expect(mockJiraSetup).toHaveBeenCalledWith(
        "test-org",
        expect.objectContaining({ action: "test_issue", token: "", destination: "jira-ops" }),
        "jira-ops",
      );
    });

    it("still requires the token for a new account or after Change", async () => {
      mockJiraSetup.mockClear();
      const { testDestination } = usePrebuiltDestinations();
      const fresh = await testDestination("jira", { ...jiraCloud, token: "" });
      const changed = await testDestination("jira", {
        ...jiraCloud,
        token: "",
        savedDestination: "jira-ops",
        changing: true,
      });

      expect(fresh.success).toBe(false);
      expect(changed.success).toBe(false);
      expect(mockJiraSetup).not.toHaveBeenCalled();
    });

    it("shows the setup route's error message when the test fails", async () => {
      mockJiraSetup.mockRejectedValue({
        message: "Request failed with status code 400",
        response: { status: 400, data: { message: "Jira: Field 'Team' is required." } },
      });
      const { testDestination } = usePrebuiltDestinations();
      const result = await testDestination("jira", jiraCloud);

      expect(result).toMatchObject({
        success: false,
        error: "Jira: Field 'Team' is required.",
      });
    });
  });

  // -------------------------------------------------------------------------
  // detectPrebuiltType
  // -------------------------------------------------------------------------
  describe("detectPrebuiltType", () => {
    it.each([
      ["slack", { type: "http", destination_type_name: "slack" }],
      ["pagerduty", { type: "http", destination_type_name: "pagerduty", metadata: {} }],
      ["email", { type: "email", template: "prebuilt_email", metadata: {} }],
    ])("returns %s for a destination the server treats as prebuilt", (expected, destination) => {
      const { detectPrebuiltType } = usePrebuiltDestinations();
      expect(detectPrebuiltType(destination)).toBe(expected);
    });

    it.each([
      ["no indicators", { name: "custom-destination" }],
      ["a system-prebuilt- template", { type: "http", template: "system-prebuilt-discord" }],
      ["a prebuilt_ template", { type: "http", template: "prebuilt_msteams" }],
      ["only prebuilt_type metadata", { type: "http", metadata: { prebuilt_type: "slack" } }],
      ["an unknown destination_type_name", { type: "http", destination_type_name: "custom" }],
      ["a custom email template", { type: "email", template: "ops_mail" }],
      [
        "a prebuilt service URL",
        {
          type: "http",
          url: "https://acme.service-now.com/api/now/table/incident",
          metadata: {},
        },
      ],
    ])("returns null for a custom destination with %s", (_, destination) => {
      const { detectPrebuiltType } = usePrebuiltDestinations();
      expect(detectPrebuiltType(destination)).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // convertToPrebuilt
  // -------------------------------------------------------------------------
  describe("convertToPrebuilt", () => {
    it("fetches existing destination and updates it with prebuilt config", async () => {
      mockDestGetByName.mockResolvedValue({
        data: {
          name: "my-dest",
          url: "https://example.com",
          headers: {},
          metadata: {},
        },
      });
      mockDestUpdate.mockResolvedValue({ data: {} });

      const { convertToPrebuilt } = usePrebuiltDestinations();
      await convertToPrebuilt("my-dest", "slack");

      expect(mockDestUpdate).toHaveBeenCalled();
    });

    it("throws when target type is invalid", async () => {
      mockDestGetByName.mockResolvedValue({ data: {} });

      const { convertToPrebuilt } = usePrebuiltDestinations();
      await expect(convertToPrebuilt("my-dest", "unknownType" as any)).rejects.toThrow(
        "Invalid target type",
      );
    });

    it("shows negative notification when conversion fails", async () => {
      mockDestGetByName.mockRejectedValue(new Error("not found"));

      const { convertToPrebuilt } = usePrebuiltDestinations();
      await expect(convertToPrebuilt("missing", "slack")).rejects.toThrow();

      expect(vi.mocked(toast)).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    });

    it("sets isLoading to false after conversion", async () => {
      mockDestGetByName.mockResolvedValue({
        data: { name: "dest", url: "", headers: {}, metadata: {} },
      });
      mockDestUpdate.mockResolvedValue({ data: {} });

      const { convertToPrebuilt, isLoading } = usePrebuiltDestinations();
      await convertToPrebuilt("dest", "slack");
      expect(isLoading.value).toBe(false);
    });
  });

  describe("update on 412", () => {
    it("sends the form's ETag and rethrows a 412 for the form to reload, with no toast", async () => {
      const stale = { response: { status: 412, data: { message: "changed" } } };
      mockDestUpdate.mockRejectedValue(stale);
      const inst = usePrebuiltDestinations();

      await expect(
        inst.updateDestination(
          "slack",
          "s",
          "s",
          makeSlackCredentials(),
          {},
          false,
          undefined,
          undefined,
          '"r1"',
        ),
      ).rejects.toBe(stale);

      expect(mockDestUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ destination_name: "s", revision: '"r1"' }),
      );
      expect(vi.mocked(toast)).not.toHaveBeenCalledWith(
        expect.objectContaining({ variant: "error" }),
      );
    });
  });

  // The http interceptor already shows "Access Required" on a 403.
  describe("save errors", () => {
    describe.each([
      ["forbidden", { status: 403 }, false],
      ["header outage", { status: 503, headers: { "x-o2-authz": "unavailable" } }, false],
      ["body outage", { status: 503, data: { error_code: "authz_unavailable" } }, false],
      ["ordinary failure", { status: 503, data: { message: "busy" } }, true],
    ])("%s", (_, response, localToast) => {
      it.each([
        [
          "createDestination",
          (inst: any) => inst.createDestination("slack", "s", makeSlackCredentials()),
        ],
        [
          "updateDestination",
          (inst: any) => inst.updateDestination("slack", "s", "s", makeSlackCredentials()),
        ],
        ["convertToPrebuilt", (inst: any) => inst.convertToPrebuilt("s", "slack")],
      ])(
        "%s rethrows and only reports errors the interceptor leaves to the form",
        async (_name, save) => {
          const error = { response };
          mockDestCreate.mockRejectedValue(error);
          mockDestUpdate.mockRejectedValue(error);
          mockDestGetByName.mockResolvedValue({
            data: { name: "s", url: "", headers: {}, metadata: {} },
          });

          const inst = usePrebuiltDestinations();
          await expect(save(inst)).rejects.toBe(error);
          expect(inst.isLoading.value).toBe(false);
          const errors = vi
            .mocked(toast)
            .mock.calls.filter(([options]) => options.variant === "error");
          expect(errors.map(([options]) => options.message)).toEqual(localToast ? ["busy"] : []);
        },
      );
    });

    it.each([
      [
        "createDestination",
        (inst: any) => inst.createDestination("slack", "s", makeSlackCredentials()),
      ],
      [
        "updateDestination",
        (inst: any) => inst.updateDestination("slack", "s", "s", makeSlackCredentials()),
      ],
    ])("%s still toasts and rethrows a non-object rejection", async (_name, save) => {
      mockDestCreate.mockRejectedValue(undefined);
      mockDestUpdate.mockRejectedValue(undefined);

      await expect(save(usePrebuiltDestinations())).rejects.toBeUndefined();

      expect(vi.mocked(toast)).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    });
  });

  // -------------------------------------------------------------------------
  // generatePreview
  // -------------------------------------------------------------------------
  describe("generatePreview", () => {
    it("returns a non-empty string for a valid type", async () => {
      mockGetByName.mockResolvedValue({ data: { body: "Alert: {alert_name}" } });

      const { generatePreview } = usePrebuiltDestinations();
      const preview = await generatePreview("slack", makeSlackCredentials());
      expect(typeof preview).toBe("string");
    });

    it("returns empty string for unknown type", async () => {
      const { generatePreview } = usePrebuiltDestinations();
      const preview = await generatePreview("unknownType" as any);
      expect(preview).toBe("");
    });

    it("falls back gracefully when template fetch fails", async () => {
      mockGetByName.mockRejectedValue(new Error("not found"));

      const { generatePreview } = usePrebuiltDestinations();
      const preview = await generatePreview("slack", makeSlackCredentials());
      // Should return a string (fallback template), not throw
      expect(typeof preview).toBe("string");
    });

    it("fills the default priority in the fallback opsgenie template", async () => {
      mockGetByName.mockRejectedValue(new Error("not found"));

      const { generatePreview } = usePrebuiltDestinations();
      const preview = await generatePreview("opsgenie", { apiKey: "x".repeat(40) });

      expect(JSON.parse(preview).priority).toBe("P3");
    });

    it("fills server metadata placeholders for persisted credentials", async () => {
      mockGetByName.mockResolvedValue({
        data: {
          body: '{"assignment_group": "{credential_assignmentGroup}", "resolution_code": "{credential_resolutionCode}"}',
        },
      });

      const { generatePreview } = usePrebuiltDestinations();
      const preview = await generatePreview("servicenow", {
        assignmentGroup: "Platform",
        resolutionCode: "Solved",
      });

      expect(JSON.parse(preview)).toEqual({
        assignment_group: "Platform",
        resolution_code: "Solved",
      });
    });

    it("inserts credential values literally even when they contain $ patterns", async () => {
      mockGetByName.mockResolvedValue({
        data: { body: '{"assignment_group": "{credential_assignmentGroup}"}' },
      });

      const { generatePreview } = usePrebuiltDestinations();
      const preview = await generatePreview("servicenow", {
        assignmentGroup: "Ops $& Team $' $$ $1",
      });

      expect(JSON.parse(preview)).toEqual({ assignment_group: "Ops $& Team $' $$ $1" });
    });
  });

  // -------------------------------------------------------------------------
  // renderTemplateBody
  // -------------------------------------------------------------------------
  describe("renderTemplateBody", () => {
    const NEW_VARIABLES = [
      "org_name",
      "alert_type",
      "episode_id",
      "alert_period",
      "alert_agg_value",
      "alert_description",
      "alert_start_time",
      "alert_end_time",
      "alert_trigger_time",
      "alert_trigger_time_millis",
      "alert_trigger_time_seconds",
    ];
    // The template is always fetched by name; this is what the fetch returns.
    const fetchedTemplate = (body: string, kind: "custom" | "content" = "custom") =>
      mockGetByName.mockResolvedValue({ data: { name: "tmpl", type: "http", kind, body } });

    it("fills every documented variable with a JSON-string-safe value", async () => {
      const { renderTemplateBody } = usePrebuiltDestinations();
      fetchedTemplate(`{${NEW_VARIABLES.map((key) => `"${key}": "{${key}}"`).join(", ")}}`);

      const parsed = JSON.parse(await renderTemplateBody("tmpl"));

      expect(mockGetByName).toHaveBeenCalledWith({
        org_identifier: "test-org",
        template_name: "tmpl",
      });
      for (const key of NEW_VARIABLES) expect(parsed[key]).not.toBe(`{${key}}`);
      expect(parsed.org_name).toBe("test-org");
      // Same shape the server sends: %Y-%m-%dT%H:%M:%S.
      expect(parsed.alert_start_time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
      expect(parsed.alert_end_time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
      expect(mockTemplatePreview).not.toHaveBeenCalled();
    });

    it("fills the bar color of the prebuilt Slack body", async () => {
      const { renderTemplateBody } = usePrebuiltDestinations();
      fetchedTemplate('{"attachments": [{"color": "{status_color}"}]}');

      const parsed = JSON.parse(await renderTemplateBody("tmpl"));

      expect(parsed.attachments[0].color).toBe("danger");
    });

    it("fills numeric variables so an unquoted token still yields valid JSON", async () => {
      const { renderTemplateBody } = usePrebuiltDestinations();
      fetchedTemplate(
        '{"ts": {alert_trigger_time}, "ms": {alert_trigger_time_millis}, ' +
          '"s": {alert_trigger_time_seconds}, "period": {alert_period}, "value": {alert_agg_value}, ' +
          '"threshold": {alert_threshold}, "count": {alert_count}}',
      );

      const parsed = JSON.parse(await renderTemplateBody("tmpl"));

      expect(Object.values(parsed).every((value) => typeof value === "number")).toBe(true);
    });

    it("leaves unknown tokens and {rows} as written", async () => {
      const { renderTemplateBody } = usePrebuiltDestinations();
      fetchedTemplate("{alert_name} on {rows} with {not_a_variable}");

      const body = await renderTemplateBody("tmpl");

      expect(body).toContain("Test Alert - High CPU Usage");
      // {rows} is never faked (see useTemplatePreview).
      expect(body).toContain("{rows}");
      expect(body).toContain("{not_a_variable}");
    });

    it("renders a content template through the webhook channel", async () => {
      mockTemplatePreview.mockResolvedValue({ data: { payload: { text: "hello" } } });
      fetchedTemplate(JSON.stringify({ title: "CPU" }), "content");
      const { renderTemplateBody } = usePrebuiltDestinations();

      const body = await renderTemplateBody("tmpl");

      expect(mockTemplatePreview).toHaveBeenCalledWith({
        org_identifier: "test-org",
        data: { definition: { title: "CPU" }, channel: "webhook" },
      });
      expect(body).toBe(JSON.stringify({ text: "hello" }, null, 2));
    });
  });

  // -------------------------------------------------------------------------
  // testCustomDestination
  // -------------------------------------------------------------------------
  describe("testCustomDestination", () => {
    const customInput = (overrides: Record<string, unknown> = {}) => ({
      url: "  https://hooks.example.com/in  ",
      method: "put",
      headers: { "X-Token": "abc" } as Record<string, string>,
      skipTlsVerify: true,
      template: "raw",
      ...overrides,
    });
    const fetchedTemplate = (body: string, kind: "custom" | "content" = "custom") =>
      mockGetByName.mockResolvedValue({ data: { name: "raw", type: "http", kind, body } });

    beforeEach(() => {
      fetchedTemplate('{"alert": "{alert_name}"}');
    });

    it("posts the trimmed url, method, skipTlsVerify and rendered body", async () => {
      mockDestTest.mockResolvedValue({
        data: { success: true, statusCode: 200, responseBody: "ok" },
      });
      const { testCustomDestination, lastTestResult, isTestInProgress } = usePrebuiltDestinations();

      const result = await testCustomDestination(customInput());

      expect(mockDestTest).toHaveBeenCalledWith({
        org_identifier: "test-org",
        data: {
          url: "https://hooks.example.com/in",
          method: "put",
          headers: { "X-Token": "abc", "Content-Type": "application/json" },
          body: '{"alert": "Test Alert - High CPU Usage"}',
          skipTlsVerify: true,
        },
      });
      expect(result).toEqual(expect.objectContaining({ success: true, statusCode: 200 }));
      expect(result).not.toHaveProperty("responseBody");
      expect(lastTestResult.value).toEqual(result);
      expect(isTestInProgress.value).toBe(false);
    });

    it("sends the saved destination's name only when one is given", async () => {
      mockDestTest.mockResolvedValue({ data: { success: true, statusCode: 200 } });
      const { testCustomDestination } = usePrebuiltDestinations();

      await testCustomDestination(customInput({ name: "ops_hook" }));
      expect(mockDestTest.mock.calls[0][0].data.name).toBe("ops_hook");
      await testCustomDestination(customInput());
      expect(mockDestTest.mock.calls[1][0].data).not.toHaveProperty("name");
    });

    it("names a refused secret ref instead of the bare server text", async () => {
      mockDestTest.mockRejectedValue({
        response: { status: 400, data: { message: "refused", secret_error: "use_denied" } },
      });
      const { testCustomDestination } = usePrebuiltDestinations();

      const result = await testCustomDestination(customInput());
      expect(result.error).toContain("permission to use a referenced secret");
    });

    it("keeps a user content-type header in any case without adding a second", async () => {
      mockDestTest.mockResolvedValue({ data: { success: true, statusCode: 200 } });
      const { testCustomDestination } = usePrebuiltDestinations();

      await testCustomDestination(customInput({ headers: { "content-type": "text/plain" } }));

      expect(mockDestTest.mock.calls[0][0].data.headers).toEqual({
        "content-type": "text/plain",
      });
    });

    it("fails without a request when the url is empty", async () => {
      const { testCustomDestination, lastTestResult } = usePrebuiltDestinations();

      const result = await testCustomDestination(customInput({ url: "   " }));

      expect(result.success).toBe(false);
      expect(result.error).toBe("Validation error: URL is required");
      expect(lastTestResult.value).toEqual(result);
      expect(mockDestTest).not.toHaveBeenCalled();
    });

    it("fails without a request when no template is selected", async () => {
      const { testCustomDestination } = usePrebuiltDestinations();

      const result = await testCustomDestination(customInput({ template: undefined }));

      expect(result.success).toBe(false);
      expect(result.error).toBe("Validation error: Template is required");
      expect(mockDestTest).not.toHaveBeenCalled();
    });

    it("sends the webhook payload of a content template", async () => {
      mockTemplatePreview.mockResolvedValue({ data: { payload: { text: "hello" } } });
      mockDestTest.mockResolvedValue({ data: { success: true, statusCode: 200 } });
      fetchedTemplate(JSON.stringify({ title: "CPU" }), "content");
      const { testCustomDestination } = usePrebuiltDestinations();

      await testCustomDestination(customInput());

      expect(mockTemplatePreview).toHaveBeenCalledWith({
        org_identifier: "test-org",
        data: { definition: { title: "CPU" }, channel: "webhook" },
      });
      expect(mockDestTest.mock.calls[0][0].data.body).toBe(
        JSON.stringify({ text: "hello" }, null, 2),
      );
    });

    it("reports the backend message when the template cannot be fetched", async () => {
      mockGetByName.mockRejectedValue(
        Object.assign(new Error("Request failed with status code 404"), {
          response: { status: 404, data: { message: "Template not found" } },
        }),
      );
      const { testCustomDestination } = usePrebuiltDestinations();

      const result = await testCustomDestination(customInput({ template: "deleted" }));

      expect(result).toEqual(
        expect.objectContaining({ success: false, error: "Template not found" }),
      );
      expect(mockDestTest).not.toHaveBeenCalled();
    });

    it("fails without a test request when a content template body is not valid JSON", async () => {
      fetchedTemplate("{oops", "content");
      const { testCustomDestination, isTestInProgress } = usePrebuiltDestinations();

      const result = await testCustomDestination(customInput());

      expect(result.success).toBe(false);
      expect(mockTemplatePreview).not.toHaveBeenCalled();
      expect(mockDestTest).not.toHaveBeenCalled();
      expect(isTestInProgress.value).toBe(false);
    });

    it("prefers the backend message when the request fails", async () => {
      mockDestTest.mockRejectedValue(
        Object.assign(new Error("Request failed with status code 400"), {
          response: { data: { message: "Invalid destination URL" } },
        }),
      );
      const { testCustomDestination } = usePrebuiltDestinations();

      const result = await testCustomDestination(customInput());

      expect(result).toEqual(
        expect.objectContaining({ success: false, error: "Invalid destination URL" }),
      );
    });

    it("does not let a superseded call overwrite the latest result", async () => {
      let resolveFirst:
        ((value: { data: { success: boolean; statusCode: number } }) => void) | null = null;
      mockDestTest
        .mockReturnValueOnce(
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
        )
        .mockResolvedValueOnce({ data: { success: false, statusCode: 500 } });
      const { testCustomDestination, lastTestResult, isTestInProgress } = usePrebuiltDestinations();

      const first = testCustomDestination(customInput());
      await vi.waitFor(() => expect(mockDestTest).toHaveBeenCalledTimes(1));
      await testCustomDestination(customInput());
      resolveFirst?.({ data: { success: true, statusCode: 200 } });
      await first;

      expect(lastTestResult.value).toEqual(
        expect.objectContaining({ success: false, statusCode: 500 }),
      );
      expect(isTestInProgress.value).toBe(false);
    });
  });
});

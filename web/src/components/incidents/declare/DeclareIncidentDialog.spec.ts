import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { AxiosError } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "vuex";
import { queryClient } from "@/composables/query/queryClient";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import incidents, { type DeclarePreview } from "@/services/incidents";
import { incidentKeys } from "@/services/incidents.querykeys";
import oncallService from "@/services/oncall";
import serviceStreams from "@/services/service_streams";
import { axiosReply } from "@/test/unit/helpers/mockService";
import type { IncidentCapture } from "@/utils/incidents/declare/capture";
import DeclareIncidentDialog from "./DeclareIncidentDialog.vue";

enableAutoUnmount(afterEach);

const { push, toast } = vi.hoisted(() => ({ push: vi.fn(), toast: vi.fn() }));
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRouter: () => ({ push }),
  useRoute: () => ({ path: "/logs", query: {} }),
}));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast }));

const window = { start_us: 1_760_000_000_000_000, end_us: 1_760_003_600_000_000 };
const capture: IncidentCapture = {
  service: "checkout",
  rows: 1284,
  source: {
    kind: "logs",
    title: "checkout",
    origin: { route: "/logs" },
    target: { signal: "logs", streams: ["checkout"], sql: "SELECT * FROM checkout", ...window },
  },
};
const routed: DeclarePreview = {
  oncall_enabled: true,
  routing: { team: "team", no_route: false, responders: [] },
  onset: { at: window.start_us + 60_000_000, method: "detected" },
};

const apiError = (status: number, message: string) =>
  new AxiosError(message, undefined, undefined, undefined, {
    ...axiosReply({ message }),
    status,
  });

function dialog(captures = [capture], timezone = "UTC") {
  const wrapper = mount(DeclareIncidentDialog, {
    props: { org: "default", captures },
    global: {
      plugins: [createStore({ state: { timezone } })],
      stubs: {
        ODialog: {
          props: ["persistent", "primaryButtonDisabled", "primaryButtonDataTest"],
          template:
            '<div><slot /><button :data-test="primaryButtonDataTest" :disabled="primaryButtonDisabled" /></div>',
        },
      },
    },
  });
  return {
    wrapper,
    submit: async () => {
      await wrapper.get("form").trigger("submit");
      await vi.waitFor(() => expect(wrapper.getComponent(ODialog).props("persistent")).toBe(false));
    },
  };
}

describe("DeclareIncidentDialog", () => {
  beforeEach(() => {
    push.mockReset().mockResolvedValue(undefined);
    toast.mockReset();
    vi.spyOn(incidents, "declarePreview").mockResolvedValue(axiosReply(routed));
    vi.spyOn(oncallService, "listTeams").mockResolvedValue(
      axiosReply([
        {
          id: "team",
          org_id: "default",
          name: "Checkout SRE",
          timezone: "UTC",
          created_at: 0,
          updated_at: 0,
        },
      ]),
    );
  });
  afterEach(() => vi.restoreAllMocks());

  it("previews the captured request and shows the routed team and detected onset", async () => {
    const { wrapper } = dialog();
    await flushPromises();
    expect(incidents.declarePreview).toHaveBeenCalledWith(
      "default",
      expect.objectContaining({ source: capture.source, severity: "P2", service: "checkout" }),
      expect.any(AbortSignal),
    );
    expect(wrapper.get('[data-test="declare-consequence"]').text()).toContain("Checkout SRE");
    expect(wrapper.get('[data-test="declare-impact-start"]').text()).toContain("detected");
    expect(wrapper.get('[data-test="declare-attached-query"]').text()).toContain("1,284 rows");
  });

  it("uses the incident clock label for Kolkata", async () => {
    const { wrapper } = dialog([capture], "Asia/Kolkata");
    await flushPromises();
    expect(wrapper.get('[data-test="declare-impact-start"]').text()).toContain(" IST");
  });

  it("clears an earlier inferred service but keeps a manually entered service", async () => {
    vi.spyOn(serviceStreams, "getServicesList").mockResolvedValue(
      axiosReply([{ service_name: "checkout-api", logs_streams: ["checkout"] }]),
    );
    const discovered = { ...capture, service: undefined, allowServiceDiscovery: true };
    const orders = {
      ...capture,
      service: undefined,
      source: {
        ...capture.source,
        target: { ...capture.source.target, streams: ["orders"], sql: "SELECT * FROM orders" },
      },
    };
    const { wrapper } = dialog([discovered, orders]);
    await flushPromises();
    const service = wrapper.get<HTMLInputElement>('[data-test="declare-service-field"]');
    expect(service.element.value).toBe("checkout-api");
    wrapper.getComponent(OSelect).vm.$emit("update:modelValue", 1);
    await flushPromises();
    expect(service.element.value).toBe("");
    expect(incidents.declarePreview).toHaveBeenLastCalledWith(
      "default",
      expect.objectContaining({ service: undefined, source: orders.source }),
      expect.any(AbortSignal),
    );
    await service.setValue("manual-service");
    wrapper.getComponent(OSelect).vm.$emit("update:modelValue", 0);
    await flushPromises();
    expect(service.element.value).toBe("manual-service");
  });

  it("blocks a paging severity during preview errors and retries in place", async () => {
    vi.mocked(incidents.declarePreview).mockRejectedValueOnce(apiError(500, "Failed"));
    const { wrapper } = dialog();
    await flushPromises();
    expect(wrapper.get('[data-test="declare-submit"]').attributes("disabled")).toBeDefined();
    expect(wrapper.get('[data-test="declare-consequence"]').text()).toContain(
      "Could not check routing",
    );
    await wrapper.get('[data-test="declare-retry"]').trigger("click");
    await flushPromises();
    expect(wrapper.get('[data-test="declare-submit"]').attributes("disabled")).toBeUndefined();
  });

  it("blocks submission when a refetch fails after routing succeeded", async () => {
    const { wrapper, submit } = dialog();
    const write = vi.spyOn(incidents, "declare");
    await flushPromises();
    expect(wrapper.get('[data-test="declare-submit"]').attributes("disabled")).toBeUndefined();
    vi.mocked(incidents.declarePreview).mockRejectedValueOnce(apiError(500, "Failed"));
    await queryClient.invalidateQueries({ queryKey: incidentKeys.all("default") });
    await vi.waitFor(() => expect(wrapper.find('[data-test="declare-retry"]').exists()).toBe(true));
    expect(wrapper.get('[data-test="declare-submit"]').attributes("disabled")).toBeDefined();
    await submit();
    expect(write).not.toHaveBeenCalled();
  });

  it("allows P3 to submit when a fresh routing preview fails", async () => {
    vi.mocked(incidents.declarePreview).mockRejectedValue(apiError(500, "Failed"));
    const { wrapper } = dialog();
    await flushPromises();
    await wrapper.get('[data-test="declare-severity-P3"]').trigger("click");
    await flushPromises();
    expect(incidents.declarePreview).toHaveBeenLastCalledWith(
      "default",
      expect.objectContaining({ severity: "P3" }),
      expect.any(AbortSignal),
    );
    expect(wrapper.get('[data-test="declare-submit"]').attributes("disabled")).toBeUndefined();
  });

  it("requires a team when the preview has no route and sends the selected team", async () => {
    vi.mocked(incidents.declarePreview).mockImplementation(async (_org, request) =>
      axiosReply(
        request.page_team_id ? routed : { ...routed, routing: { no_route: true, responders: [] } },
      ),
    );
    const write = vi
      .spyOn(incidents, "declare")
      .mockResolvedValue(axiosReply({ incident_id: "new", created: true }));
    const { wrapper, submit } = dialog();
    await flushPromises();
    await submit();
    expect(write).not.toHaveBeenCalled();
    wrapper.getComponent(OSelect).vm.$emit("update:modelValue", "team");
    await flushPromises();
    expect(incidents.declarePreview).toHaveBeenLastCalledWith(
      "default",
      expect.objectContaining({ page_team_id: "team" }),
      expect.any(AbortSignal),
    );
    expect(wrapper.get('[data-test="declare-consequence"]').text()).toContain("Checkout SRE");
    await submit();
    expect(write).toHaveBeenCalledWith(
      "default",
      expect.objectContaining({ page_team_id: "team" }),
      expect.any(String),
    );
  });

  it("reuses the key after a failure and opens Respond for a 201", async () => {
    const write = vi
      .spyOn(incidents, "declare")
      .mockRejectedValueOnce(apiError(500, "Failed"))
      .mockResolvedValueOnce({
        ...axiosReply({ incident_id: "new", context_id: "context", created: true }),
        status: 201,
      });
    const { wrapper, submit } = dialog();
    await flushPromises();
    await submit();
    expect(wrapper.get('[data-test="declare-title-field"]').attributes("disabled")).toBeDefined();
    await submit();
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1]).toEqual(write.mock.calls[0]);
    expect(push).toHaveBeenCalledWith({
      name: "incidentDetail",
      params: { id: "new" },
      query: { org_identifier: "default", view: "respond", context: "context" },
    });
  });

  it("keeps the current page and gives the toast a link for a 200 attachment", async () => {
    vi.spyOn(incidents, "declare").mockResolvedValue(
      axiosReply({ incident_id: "existing", context_id: "context", created: false }),
    );
    vi.spyOn(incidents, "get").mockRejectedValue(apiError(403, "Unauthorized Access"));
    const { submit } = dialog();
    await flushPromises();
    await submit();
    expect(push).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Added to existing",
        action: expect.objectContaining({ handler: expect.any(Function) }),
      }),
    );
  });

  it("shows the team picker and its error on a 422 no-team response", async () => {
    vi.spyOn(incidents, "declare").mockRejectedValue(apiError(422, "No team to page"));
    const { wrapper, submit } = dialog();
    await flushPromises();
    expect(wrapper.find('[data-test="declare-team"]').exists()).toBe(false);
    await submit();
    expect(wrapper.get('[data-test="declare-team"]').text()).toContain("No team to page");
  });
});

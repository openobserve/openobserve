import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, expect, it, vi } from "vitest";
import type { IncidentWithAlerts } from "@/services/incidents";
import ResolveDialog from "./ResolveDialog.vue";

const { patch } = vi.hoisted(() => ({ patch: vi.fn() }));
vi.mock("@/services/http", () => ({ default: () => ({ patch }) }));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

const start = Date.parse("2026-11-30T13:57:00Z") * 1_000;
const end = Date.parse("2026-11-30T14:23:00Z") * 1_000;
const incident: IncidentWithAlerts = {
  id: "incident-1",
  org_id: "test-org",
  status: "acknowledged",
  phase: "mitigated",
  severity: "P2",
  customer_impact: "confirmed",
  impact_start_at: start,
  impact_end_at: end,
  first_alert_at: start,
  last_alert_at: end,
  created_at: start,
  updated_at: end,
  alert_count: 0,
  rca: null,
  alerts: [],
  triggers: [],
};
const url = "/api/v2/test-org/alerts/incidents/incident-1/update";

function render(phone = false) {
  return mount(ResolveDialog, {
    props: {
      open: true,
      incident,
      timezone: "UTC",
      phone,
      now: Date.parse("2026-11-30T14:36:00Z") * 1_000,
      soakUntil: Date.parse("2026-11-30T14:40:00Z") * 1_000,
    },
    global: { stubs: { DialogPortal: { template: "<slot />" } } },
  });
}

beforeEach(() => {
  patch.mockReset().mockResolvedValue({ data: { ...incident, status: "resolved" } });
});

it("keeps the monitoring consequence with the phone footer actions", () => {
  const wrapper = render(true);
  const submit = wrapper.get('[data-test="resolve-submit"]');
  expect(submit.element.closest(".shrink-0")?.textContent).toContain(
    "Monitoring continues for 4m, until 14:40. The incident reopens if errors return.",
  );
  expect(wrapper.get(".overflow-y-auto").text()).not.toContain("Monitoring continues");
  wrapper.unmount();
});

it("resolves with the edited window and details in one PATCH", async () => {
  const wrapper = render();
  expect(wrapper.text()).toContain("26 min");
  await wrapper.get('[aria-label^="Edit Impact end"]').trigger("click");
  await wrapper.get('input[type="datetime-local"]').setValue("2026-11-30T14:24");
  await wrapper.get('[data-test="resolve-cause-dependency_failure"]').trigger("click");
  await wrapper.get("textarea").setValue("Failed over to the replica.");
  await wrapper.get('[data-test="resolve-submit"]').trigger("click");
  await flushPromises();
  expect(patch.mock.calls).toEqual([
    [
      url,
      {
        status: "resolved",
        customer_impact: "confirmed",
        impact_start_at: start,
        impact_end_at: end + 60_000_000,
        resolution_cause: "dependency_failure",
        resolution_note: "Failed over to the replica.",
      },
      { skipAccessToast: true },
    ],
  ]);
  expect(wrapper.emitted("resolved")).toHaveLength(1);
  wrapper.unmount();
});

it("clears both stored impact timestamps when impact is None", async () => {
  const wrapper = render();
  await wrapper.get('[data-test="resolve-impact-none"]').trigger("click");
  expect(wrapper.find('[aria-label^="Edit Impact start"]').exists()).toBe(false);
  expect(wrapper.text()).toContain("The impact window will be cleared");
  await wrapper.get('[data-test="resolve-submit"]').trigger("click");
  await flushPromises();
  expect(patch.mock.calls).toEqual([
    [
      url,
      {
        status: "resolved",
        customer_impact: "none",
        impact_start_at: null,
        impact_end_at: null,
      },
      { skipAccessToast: true },
    ],
  ]);
  wrapper.unmount();
});

it("shows only matching no-impact counts and hides missing history", async () => {
  const wrapper = render();
  try {
    await wrapper.setProps({
      incident: {
        ...incident,
        alerts: [{ id: "checkout", name: "Checkout errors" }],
        no_impact_resolutions: [
          { alert_id: "checkout", count: 5 },
          { alert_id: "other", count: 10 },
        ],
      },
    });
    await wrapper.get('[data-test="resolve-impact-none"]').trigger("click");
    expect(wrapper.text()).toContain("Resolved as no impact 5 times in the last 90 days");
    await wrapper.setProps({ incident });
    expect(wrapper.text()).not.toContain("Resolved as no impact");
  } finally {
    wrapper.unmount();
  }
});

it("leaves the form open and displays the server message on conflict", async () => {
  patch.mockRejectedValueOnce({
    isAxiosError: true,
    response: { status: 409, data: { message: "Reload this incident and try again" } },
  });
  const wrapper = render();
  await wrapper.get('[data-test="resolve-submit"]').trigger("click");
  await flushPromises();
  expect(wrapper.get('[role="alert"]').text()).toBe("Reload this incident and try again");
  expect(wrapper.emitted("resolved")).toBeUndefined();
  expect(wrapper.emitted("update:open")).toBeUndefined();
  wrapper.unmount();
});

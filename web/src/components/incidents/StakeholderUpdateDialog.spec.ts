// Copyright 2026 OpenObserve Inc.

import { flushPromises, mount } from "@vue/test-utils";
import { expect, it, onTestFinished, vi } from "vitest";
import incidents from "@/services/incidents";
import { axiosReply } from "@/test/unit/helpers/mockService";
import StakeholderUpdateDialog from "./StakeholderUpdateDialog.vue";

vi.mock("@/services/incidents");

it("sends the edited stakeholder draft to the team channel", async () => {
  vi.mocked(incidents.draftStatusUpdate).mockResolvedValue(
    axiosReply({ text: "Checkout errors are falling." }),
  );
  vi.mocked(incidents.sendStatusUpdate).mockResolvedValue(
    axiosReply({ sent_at: 1_797_273_600_000_000, destination_id: "checkout-channel" }),
  );
  const wrapper = mount(StakeholderUpdateDialog, {
    props: { org: "org", incidentId: "incident-1", modelValue: true },
    global: { stubs: { DialogPortal: { template: "<slot />" } } },
  });
  onTestFinished(() => wrapper.unmount());
  await flushPromises();

  expect(vi.mocked(incidents.draftStatusUpdate).mock.calls[0]?.slice(0, 3)).toEqual([
    "org",
    "incident-1",
    { audience: "team" },
  ]);
  const draft = wrapper.get("textarea");
  expect(draft.element.value).toBe("Checkout errors are falling.");

  await draft.setValue("Checkout errors are back to baseline. Monitoring continues.");
  await wrapper.get('[data-test="stakeholder-update-send"]').trigger("click");
  await flushPromises();

  expect(incidents.sendStatusUpdate).toHaveBeenCalledExactlyOnceWith("org", "incident-1", {
    audience: "team",
    text: "Checkout errors are back to baseline. Monitoring continues.",
  });
  expect(wrapper.emitted("update:modelValue")).toContainEqual([false]);
});

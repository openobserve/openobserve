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

import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "vuex";

import i18n from "@/locales";
import destinationService from "@/services/alert_destination";
import secrets from "@/services/secrets";
import { toast } from "@/lib/feedback/Toast/useToast";
import { createTestQueryClient, withQueryClient } from "@/test/unit/helpers/queryClient";
import { secretItem } from "@/views/Secrets/secretStore.fixtures";
import SecretPicker from "@/components/secrets/SecretPicker.vue";
import CreateDestinationForm from "./CreateDestinationForm.vue";

vi.mock("@/aws-exports", () => ({ default: { isCloud: "false", isEnterprise: "true" } }));
vi.mock("@/services/secrets", () => ({ default: { list: vi.fn(), create: vi.fn() } }));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn(() => vi.fn()) }));
vi.mock("@/services/alert_destination", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { create: vi.fn(), update: vi.fn() },
  });
});

type Vm = {
  form: {
    state: { values: Record<string, unknown> };
    setFieldValue: (name: string, value: unknown) => void;
  };
  createDestination: () => Promise<void> | undefined;
};

const q = (id: string) => document.querySelector<HTMLElement>(`[data-test="${id}"]`);
let mounted: VueWrapper[] = [];

async function render(type: string, destination?: Record<string, unknown>) {
  const store = createStore({ state: { selectedOrganization: { identifier: "test-org" } } });
  const wrapper = mount(CreateDestinationForm, {
    props: { destination },
    global: { plugins: [store, i18n, withQueryClient(createTestQueryClient())] },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  if (!destination) {
    await wrapper.get(`[data-test="destination-type-card-${type}"]`).trigger("click");
    await wrapper.get('[data-test="step1-continue-btn"]').trigger("click");
  }
  await flushPromises();
  return { wrapper, vm: wrapper.vm as unknown as Vm };
}

async function pickIn(wrapper: VueWrapper, index: number, name: string) {
  const picker = wrapper.findAllComponents(SecretPicker)[index];
  (picker.vm as unknown as { open: boolean }).open = true;
  await flushPromises();
  document.querySelector<HTMLElement>(`[data-test$="-picker-row-${name}"]`)!.click();
  await flushPromises();
}

describe("CreateDestinationForm secret refs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(secrets.list).mockResolvedValue({
      data: { secrets: [secretItem({ name: "sink_token" })] },
    } as never);
  });
  afterEach(() => {
    mounted.forEach((w) => w.unmount());
    mounted = [];
    document.body.innerHTML = "";
  });

  it("offers the picker on a custom URL and on header values", async () => {
    await render("custom");
    expect(q("add-destination-url-input-picker-btn")).not.toBeNull();
    expect(q("add-destination-header--value-input-picker-btn")).not.toBeNull();
  });

  it("offers no picker on a typed base URL, which keeps only its origin", async () => {
    await render("splunk");
    expect(q("add-destination-url-input-picker-btn")).toBeNull();
    expect(q("add-destination-header-Authorization-value-input-picker-btn")).not.toBeNull();
  });

  it("saves a picked header ref as {{secrets.NAME}}, upper-cased even for an older lower-case name", async () => {
    vi.mocked(destinationService.create).mockResolvedValue({ data: {} } as never);
    const { wrapper, vm } = await render("custom");
    vm.form.setFieldValue("name", "sink");
    vm.form.setFieldValue("url", "https://logs.example.com/ingest");
    vm.form.setFieldValue("headers", [{ key: "Authorization", value: "Bearer " }]);
    await flushPromises();
    await pickIn(wrapper, 1, "sink_token");
    expect(vm.form.state.values.headers).toEqual([
      { key: "Authorization", value: "Bearer {{secrets.SINK_TOKEN}}" },
    ]);
    await vm.createDestination();
    await flushPromises();
    expect(destinationService.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          headers: { Authorization: "Bearer {{secrets.SINK_TOKEN}}" },
        }),
      }),
    );
  });

  it("an edit keeps a ref in the saved endpoint as typed, not percent-encoded", async () => {
    vi.mocked(destinationService.update).mockResolvedValue({ data: {} } as never);
    const url =
      "https://logs.example.com/services/collector/{{secrets.SINK_TOKEN}}?k={{secrets.SINK_TOKEN}}";
    const { vm } = await render("splunk", {
      name: "sink",
      url,
      method: "post",
      destination_type_name: "splunk",
      headers: {},
      output_format: "json",
    });
    expect(vm.form.state.values.url).toBe("https://logs.example.com");
    expect(vm.form.state.values.url_endpoint).toBe(
      "/services/collector/{{secrets.SINK_TOKEN}}?k={{secrets.SINK_TOKEN}}",
    );
    await vm.createDestination();
    await flushPromises();
    expect(destinationService.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ url }) }),
    );
  });

  it("shows the refusal copy when the server refuses a ref", async () => {
    vi.mocked(destinationService.create).mockRejectedValue({
      response: { status: 400, data: { secret_error: "use_denied", message: "denied" } },
    });
    const { vm } = await render("custom");
    vm.form.setFieldValue("name", "sink");
    vm.form.setFieldValue("url", "https://logs.example.com/ingest");
    await vm.createDestination();
    await flushPromises();
    expect(vi.mocked(toast)).toHaveBeenCalledWith({
      variant: "error",
      message: "You don't have permission to use a referenced secret. Ask an admin for access.",
    });
  });
});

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

import i18n from "@/locales";
import secrets from "@/services/secrets";
import { createTestQueryClient, withQueryClient } from "@/test/unit/helpers/queryClient";
import store from "@/test/unit/helpers/store";
import { secretItem } from "@/views/Secrets/secretStore.fixtures";
import SecretPicker from "./SecretPicker.vue";

vi.mock("@/aws-exports", () => ({ default: { isCloud: "false", isEnterprise: "true" } }));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));
vi.mock("@/services/secrets", () => ({
  default: { list: vi.fn(), create: vi.fn() },
}));

const api = vi.mocked(secrets);
const q = (id: string) => document.querySelector<HTMLElement>(`[data-test="${id}"]`);
const text = (id: string) => q(id)?.textContent?.replace(/\s+/g, " ").trim() ?? "";
let mounted: VueWrapper[] = [];
type FormLike = {
  state: { values: { name: string } };
  setFieldValue: (name: string, value: string) => void;
  handleSubmit: () => Promise<void>;
};

async function open(
  props: Record<string, unknown> = {},
  list = [secretItem()],
  canCreate?: boolean,
) {
  api.list.mockResolvedValue({ data: { secrets: list, can_create: canCreate } } as never);
  const wrapper = mount(SecretPicker, {
    props: { dataTest: "p", destinationUrl: "https://ops:@hooks.example.com/v1", ...props },
    global: { plugins: [i18n, store, withQueryClient(createTestQueryClient())] },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  (wrapper.vm as unknown as { open: boolean }).open = true;
  await flushPromises();
  return wrapper;
}

describe("SecretPicker", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    mounted.forEach((w) => w.unmount());
    mounted = [];
    document.body.innerHTML = "";
  });

  it("disables rows with one reason each and keeps usable ones first", async () => {
    await open({}, [
      secretItem({ id: "b", name: "billing_key", can_use: false }),
      secretItem({ id: "c", name: "HOOK_PASSWORD" }),
    ]);
    expect(q("p-row-HOOK_PASSWORD")?.textContent).toContain("HOOK_PASSWORD");
    expect(q("p-row-HOOK_PASSWORD-note")).toBeNull();
    expect(text("p-row-billing_key-note")).toBe("You can't use this secret");
    expect(q("p-row-billing_key")?.getAttribute("aria-disabled")).toBe("true");
    const order = [...document.querySelectorAll('[data-test^="p-row-"]:not([data-test$="-note"])')];
    expect(order[0].getAttribute("data-test")).toBe("p-row-HOOK_PASSWORD");
  });

  it("refuses every row for an http destination", async () => {
    await open({ destinationUrl: "http://hooks.example.com/v1" });
    expect(text("p-row-pagerduty_routing_key-note")).toBe("Sent only over https");
  });

  it("emits the picked name upper-cased and closes", async () => {
    const wrapper = await open({}, [secretItem({ name: "hook_password" })]);
    q("p-row-hook_password")!.click();
    await flushPromises();
    expect(wrapper.emitted("pick")).toEqual([["HOOK_PASSWORD"]]);
    expect((wrapper.vm as unknown as { open: boolean }).open).toBe(false);
  });

  it("does not pick a disabled row", async () => {
    const wrapper = await open({}, [secretItem({ name: "denied", can_use: false })]);
    q("p-row-denied")!.click();
    await flushPromises();
    expect(wrapper.emitted("pick")).toBeUndefined();
  });

  it("asks for a destination before it can check https", async () => {
    await open({ destinationUrl: "" });
    expect(q("p-incomplete")).not.toBeNull();
    expect(q("p-row-pagerduty_routing_key-note")).toBeNull();
  });

  it("replaces the destination hint where a field has no single destination", async () => {
    await open({ destinationUrl: "", uncheckedHint: "No single destination" });
    expect(text("p-incomplete")).toBe("No single destination");
  });

  it("shows one empty state when the list is empty", async () => {
    await open({}, []);
    expect(text("p-empty")).toContain("No secrets to show");
  });

  it("disables the key button with the slot's reason", async () => {
    await open({ block: "slotRefused" });
    expect(q("p-btn")?.getAttribute("aria-disabled")).toBe("true");
  });

  it("hides New secret when the list says the caller may not create", async () => {
    await open({}, [secretItem()], false);
    expect(q("p-row-pagerduty_routing_key")).not.toBeNull();
    expect(q("p-new")).toBeNull();
  });

  it("shows New secret only once the list has answered", async () => {
    let answer: (v: unknown) => void = () => {};
    api.list.mockReturnValue(new Promise((resolve) => (answer = resolve)) as never);
    const wrapper = mount(SecretPicker, {
      props: { dataTest: "p", destinationUrl: "https://ops:@hooks.example.com/v1" },
      global: { plugins: [i18n, store, withQueryClient(createTestQueryClient())] },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    (wrapper.vm as unknown as { open: boolean }).open = true;
    await flushPromises();
    expect(q("p-new")).toBeNull();
    answer({ data: { secrets: [] } });
    await flushPromises();
    expect(q("p-new")).not.toBeNull();
  });

  it("creates a secret under an upper-cased name, then picks it", async () => {
    api.create.mockResolvedValue({ data: {} } as never);
    const wrapper = await open({ suggestedName: "ops_webhook_url" });
    q("p-new")!.click();
    await flushPromises();
    const vm = wrapper.vm as unknown as { mode: string };
    expect(vm.mode).toBe("create");
    const form = (wrapper.vm as unknown as { form: FormLike }).form;
    expect(form.state.values.name).toBe("OPS_WEBHOOK_URL");
    form.setFieldValue("name", "ops_hook");
    await flushPromises();
    expect(form.state.values.name).toBe("OPS_HOOK");
    form.setFieldValue("value", "s3cr3t-value");
    await form.handleSubmit();
    await flushPromises();
    expect(api.create).toHaveBeenCalledWith("default", {
      name: "OPS_HOOK",
      description: "",
      local: { value: "s3cr3t-value" },
    });
    expect(wrapper.emitted("pick")).toEqual([["OPS_HOOK"]]);
  });
});

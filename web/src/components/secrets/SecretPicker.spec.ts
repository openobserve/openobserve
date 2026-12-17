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
import { hostPortDestination } from "./secretRefs";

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
  state: { values: { allowed_hosts: string[] } };
  setFieldValue: (name: string, value: string) => void;
  handleSubmit: () => Promise<void>;
};

async function open(props: Record<string, unknown> = {}, list = [secretItem()]) {
  api.list.mockResolvedValue({ data: { secrets: list } } as never);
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
      secretItem({ id: "a", name: "slack_token", allowed_hosts: ["slack.com"] }),
      secretItem({ id: "b", name: "billing_key", can_use: false }),
      secretItem({ id: "c", name: "hook_password", allowed_hosts: ["hooks.example.com"] }),
    ]);
    expect(q("p-row-hook_password")?.textContent).toContain("hook_password");
    expect(text("p-row-hook_password-note")).toBe("Allows hooks.example.com");
    expect(text("p-row-slack_token-note")).toBe("Doesn't allow hooks.example.com");
    expect(text("p-row-billing_key-note")).toBe("You can't use this secret");
    expect(q("p-row-slack_token")?.getAttribute("aria-disabled")).toBe("true");
    const order = [...document.querySelectorAll('[data-test^="p-row-"][data-test$="-note"]')];
    expect(order[0].getAttribute("data-test")).toBe("p-row-hook_password-note");
  });

  it("emits the picked name and closes", async () => {
    const wrapper = await open({}, [
      secretItem({ name: "hook_password", allowed_hosts: ["hooks.example.com"] }),
    ]);
    q("p-row-hook_password")!.click();
    await flushPromises();
    expect(wrapper.emitted("pick")).toEqual([["hook_password"]]);
    expect((wrapper.vm as unknown as { open: boolean }).open).toBe(false);
  });

  it("does not pick a disabled row", async () => {
    const wrapper = await open({}, [secretItem({ name: "denied", can_use: false })]);
    q("p-row-denied")!.click();
    await flushPromises();
    expect(wrapper.emitted("pick")).toBeUndefined();
  });

  it("asks for a destination instead of declaring a mismatch", async () => {
    await open({ destinationUrl: "" }, [secretItem({ allowed_hosts: ["api.example.org"] })]);
    expect(q("p-incomplete")).not.toBeNull();
    expect(text("p-row-pagerduty_routing_key-note")).toBe("api.example.org");
  });

  it("replaces the destination hint where a field has no single destination", async () => {
    await open({ destinationUrl: "", uncheckedHint: "No single destination" });
    expect(text("p-incomplete")).toBe("No single destination");
  });

  it("checks rows against a host:port target and prefills it on create", async () => {
    const wrapper = await open(
      { destinationUrl: "", destination: hostPortDestination("box.example.com", 22) },
      [
        secretItem({ id: "a", name: "ssh_ok", allowed_hosts: ["box.example.com:22"] }),
        secretItem({ id: "b", name: "ssh_other", allowed_hosts: ["box.example.com"] }),
      ],
    );
    expect(q("p-incomplete")).toBeNull();
    expect(text("p-row-ssh_ok-note")).toBe("Allows box.example.com:22");
    expect(q("p-row-ssh_other")?.getAttribute("aria-disabled")).toBe("true");
    q("p-new")!.click();
    await flushPromises();
    const form = (wrapper.vm as unknown as { form: FormLike }).form;
    expect(form.state.values.allowed_hosts).toEqual(["box.example.com:22"]);
  });

  it("shows one empty state when the list is empty", async () => {
    await open({}, []);
    expect(text("p-empty")).toContain("No secrets to show");
  });

  it("disables the key button with the slot's reason", async () => {
    await open({ block: "slotRefused" });
    expect(q("p-btn")?.getAttribute("aria-disabled")).toBe("true");
  });

  it("creates a secret with hosts from the URL, then picks it", async () => {
    api.create.mockResolvedValue({ data: {} } as never);
    const wrapper = await open({ suggestedName: "ops_webhook_url" });
    q("p-new")!.click();
    await flushPromises();
    const vm = wrapper.vm as unknown as { mode: string };
    expect(vm.mode).toBe("create");
    const form = (wrapper.vm as unknown as { form: FormLike }).form;
    expect(form.state.values.allowed_hosts).toEqual(["hooks.example.com"]);
    form.setFieldValue("value", "s3cr3t-value");
    await form.handleSubmit();
    await flushPromises();
    expect(api.create).toHaveBeenCalledWith("default", {
      name: "ops_webhook_url",
      description: "",
      allowed_hosts: ["hooks.example.com"],
      local: { value: "s3cr3t-value" },
    });
    expect(wrapper.emitted("pick")).toEqual([["ops_webhook_url"]]);
  });
});

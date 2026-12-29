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
import { createTestQueryClient, withQueryClient } from "@/test/unit/helpers/queryClient";
import store from "@/test/unit/helpers/store";
import secrets from "@/services/secrets";
import SecretRefInput from "./SecretRefInput.vue";

vi.mock("@/aws-exports", () => ({ default: { isCloud: "false", isEnterprise: "true" } }));
vi.mock("@/services/secrets", () => ({ default: { list: vi.fn(), create: vi.fn() } }));

let mounted: VueWrapper[] = [];
const q = (id: string) => document.querySelector<HTMLElement>(`[data-test="${id}"]`);

function render(props: Record<string, unknown>) {
  const wrapper = mount(SecretRefInput, {
    props: { dataTest: "f", kind: "url", ...props },
    global: { plugins: [i18n, store, withQueryClient(createTestQueryClient())] },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  return wrapper;
}

async function caretAt(at: number) {
  const input = q("f-field") as HTMLInputElement;
  input.focus();
  input.setSelectionRange(at, at);
  input.dispatchEvent(new Event("keyup", { bubbles: true }));
  await flushPromises();
}

type Exposed = { block: string | null; insertRef: (n: string) => Promise<void> };

describe("SecretRefInput", () => {
  beforeEach(() =>
    vi.mocked(secrets.list).mockResolvedValue({
      data: { secrets: [{ name: "api_token" }] },
    } as never),
  );
  afterEach(() => {
    mounted.forEach((w) => w.unmount());
    mounted = [];
    document.body.innerHTML = "";
  });

  it("inserts the ref at the caret in the URL password", async () => {
    const url = "https://ops:@hooks.example.com/v1";
    const wrapper = render({ modelValue: url });
    await caretAt(url.indexOf("@"));
    expect((wrapper.vm as unknown as Exposed).block).toBeNull();
    await (wrapper.vm as unknown as Exposed).insertRef("hook_password");
    expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual([
      "https://ops:{{secrets.HOOK_PASSWORD}}@hooks.example.com/v1",
    ]);
  });

  it("blocks the key button while the caret sits in the host", async () => {
    const url = "https://hooks.example.com/v1";
    const wrapper = render({ modelValue: url });
    await caretAt(url.indexOf("example"));
    expect((wrapper.vm as unknown as Exposed).block).toBe("slotRefused");
    expect(q("f-picker-btn")?.getAttribute("aria-disabled")).toBe("true");
  });

  it("names the secret a ref uses only once the secrets list holds its name", async () => {
    vi.mocked(secrets.list).mockResolvedValue({
      data: { secrets: [{ name: "hook_token" }] },
    } as never);
    const wrapper = render({
      kind: "text",
      modelValue: "Bearer {{secrets.DOES_NOT_EXIST}}",
      destinationUrl: "https://localhost:9443/hook",
      helpText: "Field help",
    });
    await flushPromises();
    expect(secrets.list).toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("Uses ");
    expect(document.body.textContent).toContain("Field help");

    await wrapper.setProps({ modelValue: "Bearer {{secrets.hook_token}}" });
    await flushPromises();
    expect(document.body.textContent).toContain("Uses HOOK_TOKEN.");
  });

  it("blocks refs on a text slot when TLS verification is skipped", () => {
    const wrapper = render({ kind: "text", modelValue: "Bearer ", skipTlsVerify: true });
    expect((wrapper.vm as unknown as Exposed).block).toBe("skipTlsVerify");
  });

  it("paints refs in the mirror and names the secrets they use", async () => {
    render({
      kind: "text",
      modelValue: "Bearer {{secrets.api_token}}",
      destinationUrl: "https://api.example.com/v1",
    });
    await flushPromises();
    expect(q("f-token-api_token")?.textContent).toBe("{{secrets.api_token}}");
    expect(document.body.textContent).toContain("Uses API_TOKEN.");
  });

  it("keeps the native value as typed text", () => {
    render({ modelValue: "https://ops:{{secrets.p}}@h.example.com/" });
    expect((q("f-field") as HTMLInputElement).value).toBe(
      "https://ops:{{secrets.p}}@h.example.com/",
    );
  });

  it("names the secrets even when the field has its own help text", async () => {
    render({
      kind: "text",
      modelValue: "Bearer {{secrets.api_token}}",
      destinationUrl: "https://api.example.com/v1",
      helpText: "Field help",
    });
    await flushPromises();
    expect(document.body.textContent).toContain("Uses API_TOKEN.");
  });

  it("keeps the help text while the value holds no ref", () => {
    render({ modelValue: "https://hooks.example.com/v1", helpText: "Field help" });
    expect(document.body.textContent).toContain("Field help");
  });

  it("masks a value until it holds a ref", async () => {
    const wrapper = render({ modelValue: "https://hooks.example.com/s3cr3t", masked: true });
    expect(q("f-field")?.getAttribute("type")).toBe("password");
    await wrapper.setProps({ modelValue: "https://hooks.example.com/{{secrets.p}}" });
    expect(q("f-field")?.getAttribute("type")).toBe("text");
  });
});

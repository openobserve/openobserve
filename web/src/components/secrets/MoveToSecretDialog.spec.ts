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
import destination from "@/services/alert_destination";
import { createTestQueryClient, withQueryClient } from "@/test/unit/helpers/queryClient";
import store from "@/test/unit/helpers/store";
import MoveToSecretDialog from "./MoveToSecretDialog.vue";

vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));
vi.mock("@/services/alert_destination", () => ({
  default: { getWithRevision: vi.fn(), moveToSecret: vi.fn() },
}));

const api = vi.mocked(destination);
const q = (id: string) => document.querySelector<HTMLElement>(`[data-test="${id}"]`);
let mounted: VueWrapper[] = [];

const SAVED = "Bearer sk_live_9f3a";

async function render(server: Record<string, unknown> = { headers: { Authorization: SAVED } }) {
  api.getWithRevision.mockResolvedValue({ destination: server, revision: '"r1"' });
  const wrapper = mount(MoveToSecretDialog, {
    props: {
      open: true,
      destinationName: "ops-webhook",
      slotPath: "headers.Authorization",
      savedValue: SAVED,
      destinationUrl: "https://api.example.com/v1/alerts",
    },
    global: { plugins: [i18n, store, withQueryClient(createTestQueryClient())] },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  await flushPromises();
  return wrapper;
}

type Exposed = {
  form: { handleSubmit: () => Promise<void>; state: { values: { name: string } } };
  stale: boolean;
  preview: string;
};

describe("MoveToSecretDialog", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    mounted.forEach((w) => w.unmount());
    mounted = [];
    document.body.innerHTML = "";
  });

  it("prefills the token after Bearer, a name and the URL host", async () => {
    const wrapper = await render();
    const vm = wrapper.vm as unknown as Exposed;
    expect(vm.form.state.values.name).toBe("ops_webhook_authorization");
    expect(vm.preview).toBe("Bearer {{secrets.ops_webhook_authorization}}");
    expect(q("move-to-secret-stale")).toBeNull();
  });

  it("sends one request with If-Match and UTF-8 byte offsets, then emits the new value", async () => {
    api.moveToSecret.mockResolvedValue({
      data: {
        secret_id: "s9",
        name: "ops_webhook_authorization",
        slot: "headers.Authorization",
        reference: "{{secrets.ops_webhook_authorization}}",
        revision: '"r2"',
      },
    } as never);
    const wrapper = await render();
    await (wrapper.vm as unknown as Exposed).form.handleSubmit();
    await flushPromises();
    expect(api.moveToSecret).toHaveBeenCalledWith("default", "ops-webhook", '"r1"', {
      slot: "headers.Authorization",
      selection: { start: 7, end: 19 },
      name: "ops_webhook_authorization",
      description: "",
      allowed_hosts: ["api.example.com"],
    });
    const moved = wrapper.emitted("moved")?.[0]?.[0] as { value: string };
    expect(moved.value).toBe("Bearer {{secrets.ops_webhook_authorization}}");
  });

  it("turns stale when the server holds another value, and never sends the move", async () => {
    const wrapper = await render({ headers: { Authorization: "Bearer rotated" } });
    expect((wrapper.vm as unknown as Exposed).stale).toBe(true);
    expect(q("move-to-secret-stale")).not.toBeNull();
    expect(api.moveToSecret).not.toHaveBeenCalled();
  });

  it("turns stale on 412", async () => {
    api.moveToSecret.mockRejectedValue({ response: { status: 412, data: {} } });
    const wrapper = await render();
    await (wrapper.vm as unknown as Exposed).form.handleSubmit();
    await flushPromises();
    expect((wrapper.vm as unknown as Exposed).stale).toBe(true);
    expect(wrapper.emitted("moved")).toBeUndefined();
  });

  it("says the caller can't create secrets when the move is refused with a bare 403", async () => {
    api.moveToSecret.mockRejectedValue({ response: { status: 403, data: "" } });
    const wrapper = await render();
    await (wrapper.vm as unknown as Exposed).form.handleSubmit();
    await flushPromises();
    expect(q("move-to-secret-error")?.textContent).toContain(
      i18n.global.t("secrets.move.forbidden"),
    );
    expect(q("move-to-secret-error")?.textContent).not.toContain(
      i18n.global.t("secrets.errors.forbiddenLead"),
    );
  });

  it("warns that Reload discards unsaved edits", async () => {
    await render({ headers: { Authorization: "Bearer rotated" } });
    expect(q("move-to-secret-stale")?.textContent).toContain("discards your unsaved changes");
  });
});

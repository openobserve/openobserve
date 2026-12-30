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
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import store from "@/test/unit/helpers/store";
import { withQueryClient } from "@/test/unit/helpers/queryClient";
import securitySources from "@/services/securitySources";
import { okResponse } from "@/views/Security/__fixtures__/securityFixtures";

const toastMock = vi.hoisted(() => vi.fn());

vi.mock("@/services/securitySources", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/securitySources")>());
});
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>()),
  toast: (...args: unknown[]) => toastMock(...args),
}));
vi.mock("@/lib/overlay/Dialog/ODialog.vue", () => ({
  default: {
    name: "ODialog",
    props: ["open"],
    template: `<div v-if="open" class="o-dialog-stub"><slot /></div>`,
  },
}));

import SecuritySourceCadenceDialog from "./SecuritySourceCadenceDialog.vue";

let wrapper: VueWrapper | null = null;

const mountDialog = async (props: Record<string, unknown> = {}) => {
  wrapper = mount(SecuritySourceCadenceDialog, {
    props: { open: true, stream: "cloudtrail", ...props },
    global: { provide: { store }, plugins: [store, withQueryClient()] },
  });
  await flushPromises();
  return wrapper;
};

const pick = async (w: VueWrapper, mode: "learned" | "override") => {
  await w.find(`button[data-test="security-source-cadence-${mode}"]`).trigger("click");
};
const minutes = (w: VueWrapper) => w.find('[data-test="security-source-cadence-minutes"] input');
const submit = async (w: VueWrapper) => {
  await w.find("form").trigger("submit");
  await flushPromises();
};

beforeEach(() => {
  vi.mocked(securitySources.setCadence).mockResolvedValue(okResponse({ setting: {} }) as never);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("SecuritySourceCadenceDialog", () => {
  it("saves an override in whole minutes", async () => {
    const w = await mountDialog();
    await pick(w, "override");
    await minutes(w).setValue("30");
    await submit(w);
    await vi.waitFor(() => expect(w.emitted("update:open")?.at(-1)).toEqual([false]));
    expect(securitySources.setCadence).toHaveBeenCalledWith(expect.any(String), "cloudtrail", 30);
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
  });

  it("hands a stored override back to learning with null", async () => {
    const w = await mountDialog({ gapMinutes: 45 });
    expect((minutes(w).element as HTMLInputElement).value).toBe("45");
    await pick(w, "learned");
    await submit(w);
    await vi.waitFor(() => expect(securitySources.setCadence).toHaveBeenCalled());
    expect(securitySources.setCadence).toHaveBeenCalledWith(expect.any(String), "cloudtrail", null);
  });

  it("refuses an override outside the server's bounds without saving", async () => {
    const w = await mountDialog();
    await pick(w, "override");
    await minutes(w).setValue("2");
    await submit(w);
    expect(securitySources.setCadence).not.toHaveBeenCalled();
    expect(w.text()).toContain("Enter whole minutes from 5 to 10080.");
  });

  it("shows the server's refusal and stays open", async () => {
    vi.mocked(securitySources.setCadence).mockRejectedValue(
      Object.assign(new Error("no"), { response: { status: 400, data: { message: "nope" } } }),
    );
    const w = await mountDialog();
    await pick(w, "override");
    await minutes(w).setValue("30");
    await submit(w);
    await vi.waitFor(() =>
      expect(w.find('[data-test="security-source-cadence-error"]').text()).toBe("nope"),
    );
    expect(w.emitted("update:open")).toBeUndefined();
  });
});

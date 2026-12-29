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
import securityCases from "@/services/securityCases";
import incidents from "@/services/incidents";
import { okResponse } from "@/views/Security/__fixtures__/securityFixtures";

const toastMock = vi.hoisted(() => vi.fn());

vi.mock("@/services/securityCases", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/securityCases")>());
});
vi.mock("@/services/incidents", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/incidents")>());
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

import SecurityCaseEscalateDialog from "./SecurityCaseEscalateDialog.vue";

let wrapper: VueWrapper | null = null;

const incident = (id: string, status: string) => ({
  id,
  status,
  severity: "P2",
  title: `Incident ${id}`,
});

const mountDialog = async (grants: { canOpenNew?: boolean; canLink?: boolean } = {}) => {
  wrapper = mount(SecurityCaseEscalateDialog, {
    props: {
      open: true,
      caseId: "case-1",
      title: "Known-bad IP got a response",
      priority: "P1",
      ...grants,
    },
    global: { provide: { store }, plugins: [store, withQueryClient()] },
  });
  await flushPromises();
  return wrapper;
};

const submit = async (w: VueWrapper) => {
  await w.find("form").trigger("submit");
  await flushPromises();
};

const linkRadio = (w: VueWrapper) => w.find('button[data-test="security-case-escalate-link"]');

const httpError = (status: number) =>
  Object.assign(new Error(String(status)), { response: { status, data: {} } });

beforeEach(() => {
  vi.mocked(incidents.list).mockImplementation(((_org: string, status?: string) =>
    Promise.resolve(
      okResponse(
        status === "open"
          ? { incidents: [incident("inc-1", "open")], total: 1 }
          : { incidents: [], total: 0 },
      ),
    )) as never);
  vi.mocked(securityCases.escalate).mockResolvedValue(
    okResponse({ incident_id: "inc-9", created: true }) as never,
  );
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("SecurityCaseEscalateDialog", () => {
  it("offers only linking, preselected, to a user who may update but not create incidents", async () => {
    const w = await mountDialog({ canOpenNew: false });
    expect(w.find('[data-test="security-case-escalate-new"]').exists()).toBe(false);
    expect(linkRadio(w).exists()).toBe(true);
    expect(w.find('[data-test="security-case-escalate-incident"]').exists()).toBe(true);
    expect(w.find('[data-test="security-case-escalate-title"]').exists()).toBe(false);
  });

  it("offers only a new incident, without listing incidents, to a user who may not link", async () => {
    const w = await mountDialog({ canLink: false });
    expect(w.find('[data-test="security-case-escalate-new"]').exists()).toBe(true);
    expect(linkRadio(w).exists()).toBe(false);
    expect(w.find('[data-test="security-case-escalate-title"]').exists()).toBe(true);
    expect(incidents.list).not.toHaveBeenCalled();
  });

  it("opens a new incident with the case's title and priority, edited by the user", async () => {
    const w = await mountDialog();
    const title = w.find('[data-test="security-case-escalate-title"] input');
    expect((title.element as HTMLInputElement).value).toBe("Known-bad IP got a response");
    const severity = w.findComponent({ name: "OSelect" });
    expect(severity.props("modelValue")).toBe("P1");
    await title.setValue("  ");
    await submit(w);
    await vi.waitFor(() =>
      expect(w.find('[data-test="security-case-escalate-title"]').text()).toContain(
        "Enter a title for the incident",
      ),
    );
    expect(securityCases.escalate).not.toHaveBeenCalled();
    await title.setValue(" Response from known-bad IP ");
    severity.vm.$emit("update:modelValue", "P2");
    await submit(w);
    await vi.waitFor(() =>
      expect(securityCases.escalate).toHaveBeenCalledWith(expect.any(String), "case-1", {
        incident_id: null,
        title: "Response from known-bad IP",
        severity: "P2",
      }),
    );
    expect(w.emitted("escalated")?.[0]).toEqual([{ incident_id: "inc-9", created: true }]);
    expect(w.emitted("update:open")?.at(-1)).toEqual([false]);
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
  });

  it("links an incident the user picks, asking the server for every open and acknowledged page", async () => {
    const open = Array.from({ length: 101 }, (_, i) => incident(`inc-${i + 1}`, "open"));
    vi.mocked(incidents.list).mockImplementation(((
      _org: string,
      status: string,
      limit: number,
      offset: number,
    ) =>
      Promise.resolve(
        okResponse(
          status === "open"
            ? { incidents: open.slice(offset, offset + limit), total: open.length }
            : { incidents: [incident("inc-ack", "acknowledged")], total: 1 },
        ),
      )) as never);
    const w = await mountDialog();
    expect(vi.mocked(incidents.list).mock.calls.map((c) => [c[1], c[3]])).toEqual(
      expect.arrayContaining([
        ["open", 0],
        ["open", 100],
        ["acknowledged", 0],
      ]),
    );
    expect(w.find('[data-test="security-case-escalate-link-hint"]').text()).toContain("102");
    await linkRadio(w).trigger("click");
    await flushPromises();
    await submit(w);
    await vi.waitFor(() =>
      expect(w.find('[data-test="security-case-escalate-incident"]').text()).toContain(
        "Choose an incident to link",
      ),
    );
    expect(securityCases.escalate).not.toHaveBeenCalled();
    const select = w.findComponent({ name: "OFormSelect" });
    expect(select.props("options")).toHaveLength(102);
    w.findComponent({ name: "OSelect" }).vm.$emit("update:modelValue", "inc-1");
    await submit(w);
    await vi.waitFor(() =>
      expect(securityCases.escalate).toHaveBeenCalledWith(expect.any(String), "case-1", {
        incident_id: "inc-1",
      }),
    );
  });

  it("moves to linking when the create grant goes away, and never sends a new incident", async () => {
    const w = await mountDialog();
    expect(w.find('[data-test="security-case-escalate-title"]').exists()).toBe(true);
    await w.setProps({ canOpenNew: false });
    await flushPromises();
    expect(w.find('[data-test="security-case-escalate-new"]').exists()).toBe(false);
    expect(w.find('[data-test="security-case-escalate-title"]').exists()).toBe(false);
    expect(w.find('[data-test="security-case-escalate-incident"]').exists()).toBe(true);
    await submit(w);
    await vi.waitFor(() =>
      expect(w.find('[data-test="security-case-escalate-incident"]').text()).toContain(
        "Choose an incident to link",
      ),
    );
    expect(securityCases.escalate).not.toHaveBeenCalled();
  });

  it("refuses to submit a mode whose grant is gone when no other mode is left", async () => {
    const w = await mountDialog({ canLink: false });
    await w.setProps({ canOpenNew: false });
    await flushPromises();
    await submit(w);
    await vi.waitFor(() =>
      expect(w.find('[data-test="security-case-escalate-error"]').exists()).toBe(true),
    );
    expect(securityCases.escalate).not.toHaveBeenCalled();
  });

  it("cannot link when no incident is open", async () => {
    vi.mocked(incidents.list).mockResolvedValue(okResponse({ incidents: [], total: 0 }) as never);
    const w = await mountDialog();
    expect(linkRadio(w).attributes("disabled")).toBeDefined();
  });

  it.each([403, 404, 409, 500])(
    "keeps the dialog open and says what failed on a %i",
    async (status) => {
      vi.mocked(securityCases.escalate).mockRejectedValue(httpError(status));
      const w = await mountDialog();
      await submit(w);
      await vi.waitFor(() =>
        expect(w.find('[data-test="security-case-escalate-error"]').exists()).toBe(true),
      );
      expect(w.emitted("update:open")).toBeUndefined();
    },
  );
});

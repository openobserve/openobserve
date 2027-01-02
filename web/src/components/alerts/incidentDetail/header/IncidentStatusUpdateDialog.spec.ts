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
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import i18n from "@/locales";
import incidents from "@/services/incidents";
import { axiosReply } from "@/test/unit/helpers/mockService";
import store from "@/test/unit/helpers/store";
import { copyToClipboard } from "@/utils/clipboard";
import IncidentStatusUpdateDialog from "./IncidentStatusUpdateDialog.vue";
import { byTest, incidentFixture, OPENED_AT, spyOnErrors } from "./incidentHeader.fixtures";

vi.mock("@/services/incidents", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: {} });
});
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));
vi.mock("@/utils/clipboard", () => ({ copyToClipboard: vi.fn() }));
vi.mock("@/composables/useAnnouncementBanners", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  serverNowMs: () => 1_796_832_180_000.4,
}));

describe("IncidentStatusUpdateDialog", () => {
  let wrapper: VueWrapper;

  const openDialog = async () => {
    wrapper = mount(IncidentStatusUpdateDialog, {
      props: {
        orgId: "default",
        incident: incidentFixture(),
        zone: "UTC",
        link: "https://o2.example/i/inc-1",
        open: true,
      },
      global: { plugins: [i18n, store] },
      attachTo: document.body,
    });
    await flushPromises();
  };
  const message = () => String(wrapper.findComponent(OTextarea).props("modelValue"));
  const write = async (text: string) => {
    wrapper.findComponent(OTextarea).vm.$emit("update:modelValue", text);
    await flushPromises();
  };
  const post = async () => {
    byTest("o-dialog-primary-btn")!.click();
    await flushPromises();
  };
  const toasted = () => vi.mocked(toast).mock.lastCall![0];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(incidents.postStatusUpdate).mockResolvedValue(axiosReply({}));
    vi.mocked(copyToClipboard).mockResolvedValue(true);
  });
  afterEach(() => {
    wrapper.unmount();
    document.body.innerHTML = "";
  });

  it("starts from the incident and keeps what was typed when the incident refreshes", async () => {
    await openDialog();
    expect(message()).toContain("pod_oom_killed");
    await write("We are rolling back.");
    await wrapper.setProps({ incident: incidentFixture({ title: "Renamed" }) });
    expect(message()).toBe("We are rolling back.");
  });

  it("posts without a next update unless one is chosen, then copies the text", async () => {
    await openDialog();
    await write(" We are rolling back. ");
    await post();
    expect(incidents.postStatusUpdate).toHaveBeenCalledWith("default", "inc-1", {
      message: "We are rolling back.",
    });
    expect(vi.mocked(copyToClipboard).mock.calls[0][0]).toBe("We are rolling back.");
    expect(toasted()).toMatchObject({ variant: "success" });
    expect(wrapper.emitted("posted")).toHaveLength(1);
    expect(wrapper.emitted("update:open")).toEqual([[false]]);
  });

  it("sends the next update in microseconds on the server's clock, and names it in the copy", async () => {
    await openDialog();
    wrapper.findComponent(OSelect).vm.$emit("update:modelValue", 30);
    await write("Rolling back.");
    await post();
    const { next_update_at: at } = vi.mocked(incidents.postStatusUpdate).mock.calls[0][2];
    expect(at).toBe(OPENED_AT + 400 + 30 * 60_000_000);
    expect(vi.mocked(copyToClipboard).mock.calls[0][0]).toMatch(
      /^Rolling back\.\nNext update: .*16:33.*\(UTC\)\.$/,
    );
  });

  it("does not claim a copy that failed", async () => {
    vi.mocked(copyToClipboard).mockResolvedValue(false);
    await openDialog();
    await post();
    expect(toasted()).toMatchObject({ variant: "warning" });
    expect(String(toasted().message)).toContain("Copying failed");
    expect(wrapper.emitted("posted")).toHaveLength(1);
  });

  it("keeps the dialog and its text when the post fails", async () => {
    const errors = spyOnErrors();
    vi.mocked(incidents.postStatusUpdate).mockRejectedValue(new Error(""));
    await openDialog();
    await write("Rolling back.");
    await post();
    expect(toasted()).toMatchObject({ variant: "error" });
    expect(copyToClipboard).not.toHaveBeenCalled();
    expect(wrapper.emitted("posted")).toBeUndefined();
    expect(wrapper.emitted("update:open")).toBeUndefined();
    expect(message()).toBe("Rolling back.");
    errors.mockRestore();
  });

  it("cannot post an empty update", async () => {
    await openDialog();
    await write("  ");
    expect((byTest("o-dialog-primary-btn") as HTMLButtonElement).disabled).toBe(true);
  });
});

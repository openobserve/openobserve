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
import { describe, it, expect, vi } from "vitest";
import { mount } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import { toast } from "@/lib/feedback/Toast/useToast";
import SearchBar from "@/plugins/logs/SearchBar.vue";

vi.mock("json-2-csv", () => {
  throw new Error("chunk failed");
});
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  toast: vi.fn(),
}));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

describe("SearchBar - CSV library that fails to load", () => {
  it("shows the download error toast, closes the menu and keeps the JSON download working", async () => {
    (URL as any).createObjectURL = vi.fn(() => "blob:test");
    (URL as any).revokeObjectURL = vi.fn();
    const wrapper: any = mount(SearchBar, {
      global: { provide: { store }, plugins: [i18n, router], stubs: { QueryEditor: true } },
    });
    const rows = [{ level: "info" }];
    wrapper.vm.searchObj.data.stream.selectedStream = ["app"];
    wrapper.vm.searchObj.data.queryResults = { hits: rows };
    wrapper.vm.searchObj.meta.executed = {
      generation: 1,
      signature: wrapper.vm.autoRun.readSignature(),
      req: {},
      complete: true,
    };
    wrapper.vm.searchObj.meta.editorDirty = false;
    wrapper.vm.showDownloadMenu = true;

    await wrapper.vm.downloadLogs(rows, "csv");

    expect(toast).toHaveBeenCalledWith({
      variant: "error",
      message: i18n.global.t("logs.searchBar.errorDownloadingLogs"),
    });
    expect(wrapper.vm.showDownloadMenu).toBe(false);
    expect((URL as any).createObjectURL).not.toHaveBeenCalled();

    await wrapper.vm.downloadLogs(rows, "json");
    expect((URL as any).createObjectURL).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });
});

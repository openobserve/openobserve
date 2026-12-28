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
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { mount, VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import SearchBar from "@/plugins/logs/SearchBar.vue";

const loads = vi.hoisted(() => ({ csv: 0 }));
vi.mock("json-2-csv", async (importOriginal) => {
  loads.csv++;
  return importOriginal();
});
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

// Read before any download: a static import would already have loaded it.
const csvLoadedWithBar = loads.csv;

const rows = [
  { level: "info", body: 'said "hi", then left', n: 1 },
  { level: "error", body: "line one\nline two", extra: null },
  { body: "ünïcödé 日本語", nested: { a: 1, b: [1, 2] } },
];
// The bytes the bar produced before the library moved to a lazy load (BOM + json-2-csv output).
const EXPECTED =
  "﻿level,body,n,extra,nested.a,nested.b\n" +
  'info,"said ""hi"", then left",1,,,\n' +
  'error,"line one\nline two",,,,\n' +
  ',ünïcödé 日本語,,,1,"[1,2]"';

describe("SearchBar - CSV library loads on first CSV download", () => {
  let wrapper: VueWrapper<any> | undefined;

  beforeEach(() => {
    (URL as any).createObjectURL = vi.fn(() => "blob:test");
    (URL as any).revokeObjectURL = vi.fn();
    wrapper = mount(SearchBar, {
      global: { provide: { store }, plugins: [i18n, router], stubs: { QueryEditor: true } },
    });
    wrapper.vm.searchObj.data.stream.selectedStream = ["app"];
    wrapper.vm.searchObj.data.queryResults = { hits: rows };
    wrapper.vm.searchObj.meta.executed = {
      generation: 1,
      signature: wrapper.vm.autoRun.readSignature(),
      req: {},
      complete: true,
    };
    wrapper.vm.searchObj.meta.editorDirty = false;
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
  });

  it("does not load the CSV library with the search bar", () => {
    expect(csvLoadedWithBar).toBe(0);
  });

  it("writes the same CSV file as before", async () => {
    await wrapper!.vm.downloadLogs(rows, "csv");

    const file = vi.mocked((URL as any).createObjectURL).mock.calls[0][0] as File;
    expect(file.name).toBe("logs-data.csv");
    expect(file.type).toBe("text/csv");
    const bytes = await new Promise<Uint8Array>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
      reader.readAsArrayBuffer(file);
    });
    expect(Array.from(bytes)).toEqual(Array.from(new TextEncoder().encode(EXPECTED)));
    expect(loads.csv).toBe(1);
  });
});

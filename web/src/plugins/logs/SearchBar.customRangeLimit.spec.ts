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
import searchService from "@/services/search";
import SearchBar from "@/plugins/logs/SearchBar.vue";

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/services/search", () => ({ default: { search: vi.fn() } }));

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i + 1 }));

describe("SearchBar custom range download with a SQL LIMIT or OFFSET", () => {
  let wrapper: VueWrapper<any> | undefined;
  let downloaded: any[] | undefined;

  const run = async (
    sql: string,
    server: { from: number; rows: number },
    initial: number,
    range: number,
  ) => {
    vi.mocked(searchService.search).mockResolvedValue({
      data: { from: server.from, hits: rows(server.rows) },
    } as any);
    wrapper!.vm.searchObj.data.customDownloadQueryObj = {
      query: { sql, from: 0, size: 50 },
    };
    wrapper!.vm.downloadCustomInitialNumber = initial;
    wrapper!.vm.downloadCustomRange = range;
    wrapper!.vm.downloadRangeData();
    await vi.waitFor(() => expect(searchService.search).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    return vi.mocked(searchService.search).mock.calls[0][0].query.query;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    downloaded = undefined;
    wrapper = mount(SearchBar, {
      global: { provide: { store }, plugins: [i18n, router], stubs: { QueryEditor: true } },
    });
    wrapper.vm.downloadLogs = vi.fn(async (hits: any[]) => {
      downloaded = hits;
    });
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
  });

  it("cuts the range in the browser when the SQL pages itself, even if it does not parse here", async () => {
    await run('select * from "app" offset 5 rows', { from: 0, rows: 2000 }, 101, 500);
    expect(downloaded).toHaveLength(500);
    expect(downloaded![0].id).toBe(101);
  });

  it("keeps the rows the server paged", async () => {
    const sent = await run('select * from "app"', { from: 10, rows: 500 }, 11, 500);
    expect(sent).toMatchObject({ from: 10, size: 500 });
    expect(downloaded).toHaveLength(500);
    expect(downloaded![0].id).toBe(1);
  });
});

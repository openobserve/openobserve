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
import { mount, type VueWrapper } from "@vue/test-utils";
import { nextTick } from "vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import SearchBar from "@/plugins/logs/SearchBar.vue";

const FIELDS = [
  { name: "_timestamp", dataType: "Int64" },
  { name: "level", isInterestingField: true, dataType: "Utf8" },
];

describe("SearchBar — the query editor placeholder", () => {
  let wrapper: VueWrapper<any> | undefined;

  const overlay = () => wrapper!.find(".query-editor-placeholder-overlay");
  // Synchronous on purpose: the async form yields a real event-loop turn and a re-render per timer,
  // and over the ~800 typing timers of a run that alone neared the 5 s test timeout on loaded runners.
  const settle = async (ms: number) => {
    await nextTick();
    vi.advanceTimersByTime(ms);
    await nextTick();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    wrapper = mount(SearchBar, {
      global: { provide: { store }, plugins: [i18n, router], stubs: { QueryEditor: true } },
    });
    const { searchObj } = wrapper.vm;
    // Filter mode shows the chip bar, so the query editor and its placeholder are SQL mode's.
    searchObj.meta.sqlMode = true;
    searchObj.meta.nlpMode = false;
    searchObj.data.stream.selectedStream = ["e2e_automate"];
    searchObj.data.stream.selectedStreamFields = FIELDS;
    searchObj.data.query = "";
    searchObj.data.editorValue = "";
    searchObj.meta.queryEditorPlaceholderFlag = true;
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("types the examples again when a query is written and erased after they came to rest", async () => {
    await settle(60_000);
    const resting = overlay().text();
    expect(resting.length, "precondition: the examples came to rest").toBeGreaterThan(0);

    wrapper!.vm.searchObj.meta.queryEditorPlaceholderFlag = false;
    wrapper!.vm.searchObj.data.editorValue = "abc";
    await settle(100);
    expect(overlay().exists()).toBe(false);

    wrapper!.vm.searchObj.data.editorValue = "";
    wrapper!.vm.searchObj.meta.queryEditorPlaceholderFlag = true;
    await settle(100);
    const early = overlay().text();
    await settle(200);
    expect(early).not.toBe(resting);
    expect(overlay().text()).not.toBe(early);

    await settle(60_000);
    expect(overlay().text()).toBe(resting);
  });
});

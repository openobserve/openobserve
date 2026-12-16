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

import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";

import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import i18n from "@/locales";
import { liveRegions } from "@/test/unit/helpers/liveRegions";

import OverviewSkeleton from "./OverviewSkeleton.vue";

describe("OverviewSkeleton", () => {
  it.each(["incidents", "services", "anomalies", "recentEvents"] as const)(
    "says Loading once for the %s section, not once per placeholder (#34)",
    (section) => {
      const wrapper = mount(OverviewSkeleton, {
        props: { section },
        global: { plugins: [i18n] },
      });
      expect(wrapper.findAllComponents(OSkeleton).length).toBeGreaterThan(3);
      expect(liveRegions(wrapper.element)).toHaveLength(1);
    },
  );
});

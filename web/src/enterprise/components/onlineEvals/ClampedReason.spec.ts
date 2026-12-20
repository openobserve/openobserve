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

// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import ClampedReason from "./ClampedReason.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";

describe("ClampedReason", () => {
  it("shows the reason on one line with the full text as its tooltip", () => {
    const wrapper = mount(ClampedReason, { props: { text: "a long judge reason" } });
    const truncated = wrapper.findComponent(OTruncatedText);
    expect(truncated.text()).toBe("a long judge reason");
    expect(truncated.props("lines")).toBe(1);
    expect(truncated.props("tooltip")).toBeUndefined();
  });
});

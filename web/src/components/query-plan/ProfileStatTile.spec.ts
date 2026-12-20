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
import { describe, it, expect } from "vitest";
import { mount } from "@vue/test-utils";
import ProfileStatTile from "./ProfileStatTile.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { raw } from "@/types/i18n";

const stream = "explain_test_stream_with_a_long_name";

describe("ProfileStatTile", () => {
  it("cuts the value by default", () => {
    const wrapper = mount(ProfileStatTile, { props: { label: raw("Stream"), value: stream } });
    expect(wrapper.findComponent(OTruncatedText).exists()).toBe(true);
  });

  it("wraps a long value instead of cutting it when wrap is set", () => {
    const wrapper = mount(ProfileStatTile, {
      props: { label: raw("Stream"), value: stream, wrap: true },
    });
    expect(wrapper.findComponent(OTruncatedText).exists()).toBe(false);
    expect(wrapper.text()).toContain(stream);
  });
});

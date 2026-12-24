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
import { defineComponent, h } from "vue";

vi.mock("@/components/ai-assistant/shared/SharedChatPage.vue", () => ({
  default: defineComponent({
    name: "SharedChatPage",
    props: { token: String, isPublic: Boolean },
    setup: (props) => () =>
      h("div", { "data-test": "shared-chat-page-stub" }, `${props.token}:${props.isPublic}`),
  }),
}));

import SharedChatView from "./SharedChatView.vue";

describe("SharedChatView", () => {
  it("hands an org link to the shared chat page", () => {
    const wrapper = mount(SharedChatView, { props: { token: "tok" } });
    expect(wrapper.find('[data-test="shared-chat-page-stub"]').text()).toBe("tok:false");
  });

  it("hands a public link to the shared chat page", () => {
    const wrapper = mount(SharedChatView, { props: { token: "pub", isPublic: true } });
    expect(wrapper.find('[data-test="shared-chat-page-stub"]').text()).toBe("pub:true");
  });
});

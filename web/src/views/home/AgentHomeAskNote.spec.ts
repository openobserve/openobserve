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
import { beforeEach, describe, expect, it } from "vitest";

import { queryClient } from "@/composables/query/queryClient";
import i18n from "@/locales";
import { orgUsersQuery } from "@/services/users.queries";

import AgentHomeAskNote from "./AgentHomeAskNote.vue";

function mountNote(members?: unknown[]) {
  if (members) queryClient.setQueryData(orgUsersQuery("acme").queryKey, members as never);
  return mount(AgentHomeAskNote, {
    props: { reason: "off_for_org", org: "acme" },
    global: { plugins: [i18n] },
  });
}

describe("AgentHomeAskNote", () => {
  beforeEach(() => queryClient.clear());

  it("says what to do next when it does not know the admins", () => {
    expect(mountNote().get('[data-test="agent-home-ask-note-admins"]').text()).toBe(
      "· Ask an admin of acme",
    );
  });

  it("names the admins when the member list is already loaded", () => {
    const wrapper = mountNote([{ email: "ada@example.com", role: "admin" }]);
    expect(wrapper.get('[data-test="agent-home-ask-note-admins"]').text()).toBe(
      "· Admins: ada@example.com",
    );
  });
});

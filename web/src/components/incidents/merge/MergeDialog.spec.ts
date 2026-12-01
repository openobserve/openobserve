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

import { DOMWrapper, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import { axiosReply } from "@/test/unit/helpers/mockService";
import type { MoveIncident } from "@/utils/incidents/incidentMoves";
import MergeDialog from "./MergeDialog.vue";

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("@/services/http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/http")>()),
  default: () => ({ post }),
}));
vi.mock("@/services/oncall.queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/oncall.queries")>()),
  oncallTeamsQuery: () => ({
    queryKey: ["test-teams"],
    queryFn: async () => [
      { id: "team-payments", name: "Payments" },
      { id: "team-checkout", name: "Checkout SRE" },
    ],
  }),
}));

const target: MoveIncident = {
  id: "older",
  title: "Checkout incident",
  phase: "open",
  severity: "P2",
  first_alert_at: 1,
};
const source: MoveIncident = {
  id: "newer",
  title: "Payments incident",
  phase: "mitigated",
  severity: "P1",
  first_alert_at: 2,
};
const primary = () => new DOMWrapper(document.querySelector('[data-test="o-dialog-primary-btn"]')!);

describe("MergeDialog", () => {
  it("defaults to the older incident and confirms both teams before retrying a 409", async () => {
    post
      .mockRejectedValueOnce({
        isAxiosError: true,
        response: { status: 409, data: { teams: ["team-payments", "team-checkout"] } },
      })
      .mockResolvedValueOnce(axiosReply({ into: target.id, moved_alerts: 3 }));
    const wrapper = mount(MergeDialog, {
      props: { open: true, org: "org", incidents: [source, target] },
      attachTo: document.body,
    });
    try {
      await vi.waitFor(() => expect(primary().attributes("disabled")).toBeUndefined());
      expect(document.body.textContent).toContain("Severity P1 kept");
      await primary().trigger("click");
      await vi.waitFor(() => {
        const confirm = document.querySelector('[data-test="incident-merge-cross-team"]');
        expect(confirm?.textContent).toContain("The source team is Payments");
        expect(confirm?.textContent).toContain("The target team is Checkout SRE");
      });
      expect(post).toHaveBeenCalledExactlyOnceWith(
        "/api/v2/org/alerts/incidents/newer/merge",
        { into: "older", confirm_cross_team: false },
        expect.any(Object),
      );
      expect(primary().text()).toBe("Confirm merge");
      await primary().trigger("click");
      await vi.waitFor(() => expect(wrapper.emitted("merged")).toEqual([["older"]]));
      expect(post).toHaveBeenLastCalledWith(
        "/api/v2/org/alerts/incidents/newer/merge",
        { into: "older", confirm_cross_team: true },
        expect.any(Object),
      );
    } finally {
      wrapper.unmount();
    }
  });
});

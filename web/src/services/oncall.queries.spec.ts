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

import { describe, it, expect, vi, beforeEach } from "vitest";
import { queryClient } from "@/composables/query/queryClient";
import { LIVE_STALE_TIME, NORMAL_STALE_TIME } from "@/composables/query/cachePolicy";
import {
  addTeamMembersMutation,
  applySchedulePresetMutation,
  confirmCodeMutation,
  contactQuery,
  createTeamMutation,
  createOverrideMutation,
  createOwnershipRuleMutation,
  deleteOverrideMutation,
  deleteOwnershipRuleMutation,
  deleteTeamMutation,
  deleteTelephonyMutation,
  deliveryAnalyticsQuery,
  oncallTeamsQuery,
  pagedResponsesQuery,
  responsesQuery,
  routingConfigQuery,
  removeTeamMemberMutation,
  saveTelephonyMutation,
  setContactMutation,
  setTeamChannelMutation,
  setTeamPolicyMutation,
  setTeamScheduleMutation,
  teamContextQuery,
  telephonyQuery,
  testTeamSlackChannelMutation,
  updateOwnershipRuleMutation,
  updateTeamMutation,
} from "./oncall.queries";
import { oncallKeys } from "./oncall.querykeys";
import { configKeys } from "./config.querykeys";
import oncallService from "./oncall";

vi.mock("./oncall", () => ({
  RESPONSE_PAGE_LIMIT: 200,
  default: {
    listTeams: vi.fn().mockResolvedValue({ data: [{ id: "t1", name: "Payments" }] }),
    getRoutingConfig: vi.fn().mockResolvedValue({ data: { default_team_id: "t1" } }),
    listResponses: vi.fn().mockResolvedValue({ data: [{ id: "r1" }] }),
    analyticsDeliveries: vi.fn().mockResolvedValue({ data: { pages: 3 } }),
    setTeamChannel: vi.fn().mockResolvedValue({ data: {} }),
    testTeamSlackChannel: vi.fn().mockResolvedValue({ data: {} }),
  },
}));

const ORG = "test-org";

describe("oncallTeamsQuery", () => {
  beforeEach(() => {
    queryClient.clear();
    vi.mocked(oncallService.listTeams).mockClear();
  });

  it("is org-rooted so the org-switch purge reaches it", () => {
    expect(oncallTeamsQuery(ORG).queryKey).toEqual(oncallKeys.teams(ORG));
    expect(oncallTeamsQuery(ORG).queryKey.slice(0, 3)).toEqual(["org", ORG, "oncall"]);
  });

  it("serves every screen from one entry — nine consumers, one request", async () => {
    // The alert list, the incident drawer and the alert editor each ask independently.
    const [list, drawer, editor] = await Promise.all([
      queryClient.fetchQuery(oncallTeamsQuery(ORG)),
      queryClient.fetchQuery(oncallTeamsQuery(ORG)),
      queryClient.fetchQuery(oncallTeamsQuery(ORG)),
    ]);
    // A later screen, after the first three settled.
    const fourth = await queryClient.fetchQuery(oncallTeamsQuery(ORG));

    expect(oncallService.listTeams).toHaveBeenCalledTimes(1);
    expect(list).toEqual([{ id: "t1", name: "Payments" }]);
    expect(drawer).toEqual(list);
    expect(editor).toEqual(list);
    expect(fourth).toEqual(list);
  });

  it("keeps one org's teams out of another's entry", async () => {
    await queryClient.fetchQuery(oncallTeamsQuery(ORG));
    await queryClient.fetchQuery(oncallTeamsQuery("other-org"));
    expect(oncallService.listTeams).toHaveBeenCalledTimes(2);
  });

  it("unwraps to a list, so a team-less org is an empty array rather than undefined", async () => {
    vi.mocked(oncallService.listTeams).mockResolvedValueOnce({ data: undefined } as any);
    await expect(queryClient.fetchQuery(oncallTeamsQuery(ORG))).resolves.toEqual([]);
  });
});

describe("routingConfigQuery", () => {
  beforeEach(() => {
    queryClient.clear();
    vi.mocked(oncallService.getRoutingConfig).mockClear();
  });

  it("shares one read across the card, the ownership table and the policy editor", async () => {
    await Promise.all([
      queryClient.fetchQuery(routingConfigQuery(ORG)),
      queryClient.fetchQuery(routingConfigQuery(ORG)),
      queryClient.fetchQuery(routingConfigQuery(ORG)),
    ]);
    expect(oncallService.getRoutingConfig).toHaveBeenCalledTimes(1);
  });

  it("reads null for an org that never nominated a catch-all", async () => {
    vi.mocked(oncallService.getRoutingConfig).mockResolvedValueOnce({ data: undefined } as any);
    await expect(queryClient.fetchQuery(routingConfigQuery(ORG))).resolves.toBeNull();
  });
});

describe("editing a team", () => {
  /// The name and timezone are echoed by three org-wide answers, so a rename
  /// or a timezone change has to expire them along with the teams.
  it("expires the coverage, my-on-call and routing-config answers too", () => {
    const scopes = updateTeamMutation(ORG, "t1").meta?.invalidates ?? [];
    for (const key of [
      oncallKeys.teamsAll(ORG),
      oncallKeys.coverageGaps(ORG),
      oncallKeys.myAll(ORG),
      oncallKeys.routingConfig(ORG),
    ]) {
      expect(scopes).toContainEqual(key);
    }
  });
});

describe("the Pages list's team context", () => {
  beforeEach(() => queryClient.clear());

  // One entry for many teams, so it sits outside every per-team prefix those writes drop.
  it.each([
    ["a policy write", setTeamPolicyMutation],
    ["a schedule write", setTeamScheduleMutation],
    ["a schedule preset", applySchedulePresetMutation],
    ["an override", createOverrideMutation],
    ["an override removal", deleteOverrideMutation],
    ["adding members", addTeamMembersMutation],
    ["removing a member", removeTeamMemberMutation],
    ["a channel write", setTeamChannelMutation],
  ])("is marked stale by %s", async (_, mutation) => {
    const key = teamContextQuery(ORG, ["t1", "t2"], true).queryKey;
    queryClient.setQueryData(key, []);

    for (const scope of mutation(ORG, "t1").meta?.invalidates ?? []) {
      await queryClient.invalidateQueries({ queryKey: scope, refetchType: "none" });
    }

    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
  });
});

describe("ownership rule writes", () => {
  /// A rule's "never matched" finding lives in its team's risk list, so a
  /// deleted rule kept warning from the team page for the risk tier.
  it.each([
    ["create", createOwnershipRuleMutation(ORG)],
    ["update", updateOwnershipRuleMutation(ORG)],
    ["delete", deleteOwnershipRuleMutation(ORG)],
  ])("expires every team's reads on %s", (_name, mutation) => {
    expect(mutation.meta?.invalidates).toContainEqual(oncallKeys.teamsAll(ORG));
  });
});

describe("the team page's pages and the Pages list", () => {
  // What the team page asks for, and what Pages asks for with that team picked.
  const FILTERS = { team_id: "t1", include_resolved: true };

  beforeEach(() => {
    queryClient.clear();
    vi.mocked(oncallService.listResponses).mockClear();
  });

  it("keep separate entries, so neither is handed the other's shape", async () => {
    await queryClient.fetchQuery(responsesQuery(ORG, FILTERS));
    const walk = await queryClient.fetchQuery(pagedResponsesQuery(ORG, FILTERS));
    const list = await queryClient.fetchQuery(responsesQuery(ORG, FILTERS));

    expect(walk).toEqual({ rows: [{ id: "r1" }], truncated: false });
    expect(list).toEqual([{ id: "r1" }]);
    expect(oncallService.listResponses).toHaveBeenCalledTimes(2);
  });

  it("both expire with the scope a page write drops", async () => {
    await queryClient.fetchQuery(responsesQuery(ORG, FILTERS));
    await queryClient.fetchQuery(pagedResponsesQuery(ORG, FILTERS));

    await queryClient.invalidateQueries({
      queryKey: oncallKeys.responsesAll(ORG),
      refetchType: "none",
    });

    expect(queryClient.getQueryState(responsesQuery(ORG, FILTERS).queryKey)?.isInvalidated).toBe(
      true,
    );
    expect(
      queryClient.getQueryState(pagedResponsesQuery(ORG, FILTERS).queryKey)?.isInvalidated,
    ).toBe(true);
  });
});

describe("the caller's phone", () => {
  // Provider presence and another org's verification both change it without a write from this page.
  it("reads on the live tier", () => {
    expect(contactQuery(ORG, "ana@o2.ai").staleTime).toBe(LIVE_STALE_TIME);
  });

  it.each([
    ["saving a number", setContactMutation],
    ["confirming a code", confirmCodeMutation],
  ])("%s expires every team's reachability and the contact", (_, mutation) => {
    const scopes = mutation(ORG, "ana@o2.ai").meta?.invalidates ?? [];
    const covers = (key: readonly unknown[]) =>
      scopes.some((scope) => scope.every((part, i) => part === key[i]));
    expect(covers(oncallKeys.teamReachability(ORG, "any-team"))).toBe(true);
    expect(covers(oncallKeys.contact(ORG, "ana@o2.ai"))).toBe(true);
  });
});

describe("the org's phone provider", () => {
  it("reads on the settings tier", () => {
    expect(telephonyQuery(ORG).staleTime).toBe(NORMAL_STALE_TIME);
  });

  it.each([
    ["saving the account", saveTelephonyMutation],
    ["disconnecting it", deleteTelephonyMutation],
  ])(
    "%s expires the telephony read, every member's contact and every team's reachability",
    (_, mutation) => {
      const scopes = mutation(ORG).meta?.invalidates ?? [];
      const covers = (key: readonly unknown[]) =>
        scopes.some((scope) => scope.every((part, i) => part === key[i]));
      expect(covers(oncallKeys.telephony(ORG))).toBe(true);
      expect(covers(oncallKeys.contact(ORG, "ana@o2.ai"))).toBe(true);
      expect(covers(oncallKeys.contact(ORG, "bob@o2.ai"))).toBe(true);
      expect(covers(oncallKeys.teamReachability(ORG, "any-team"))).toBe(true);
    },
  );

  // The save carries the plaintext token, so its mutation must not outlive the dialog.
  it("drops a save from the mutation cache as soon as nothing observes it", () => {
    expect(saveTelephonyMutation(ORG).gcTime).toBe(0);
  });
});

describe("the team's Slack channel", () => {
  // The Slack fields ride in the same PUT as the destinations; an omitted same-room destination keeps it.
  it("sends the body whole and re-reads the team", async () => {
    const mutation = setTeamChannelMutation(ORG, "t1");
    const body = { destinations: null, slack_same_room_destination: "" };
    await mutation.mutationFn!(body, undefined as any);

    expect(oncallService.setTeamChannel).toHaveBeenCalledWith({
      org_identifier: ORG,
      team_id: "t1",
      data: body,
    });
    expect(mutation.meta?.invalidates).toContainEqual(oncallKeys.team(ORG, "t1"));
  });

  // RO-6: the test writes no row, so it expires nothing; the card renders its own refusals.
  it("tests the channel without expiring anything", async () => {
    const mutation = testTeamSlackChannelMutation(ORG, "t1");
    await mutation.mutationFn!(undefined, undefined as any);

    expect(oncallService.testTeamSlackChannel).toHaveBeenCalledWith({
      org_identifier: ORG,
      team_id: "t1",
    });
    expect(mutation.meta?.invalidates).toBeUndefined();
    expect(mutation.meta?.silentError).toBe(true);
  });
});

describe("an org's first or last team", () => {
  it("refreshes the org config, whose incidents_page_oncall says whether an incident pages anyone (C21)", () => {
    for (const mutation of [createTeamMutation(ORG), deleteTeamMutation(ORG)]) {
      expect(mutation.meta?.invalidates).toContainEqual(configKeys.full(ORG));
    }
  });
});

describe("deliveryAnalyticsQuery", () => {
  const MINUTE_US = 60_000_000;
  const to = 1_700_000_000 * 1_000_000;

  it("shares one answer within a minute and sends the exact window", async () => {
    queryClient.clear();
    const start = Math.floor(to / MINUTE_US) * MINUTE_US;
    await queryClient.fetchQuery(deliveryAnalyticsQuery(ORG, start - 9 * MINUTE_US, start + 5));
    await queryClient.fetchQuery(deliveryAnalyticsQuery(ORG, start - 9 * MINUTE_US, start + 9));
    expect(vi.mocked(oncallService.analyticsDeliveries).mock.calls).toEqual([
      [{ org_identifier: ORG, from: start - 9 * MINUTE_US, to: start + 5 }],
    ]);
  });
});

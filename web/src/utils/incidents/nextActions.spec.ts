import { describe, expect, it } from "vitest";
import type { ChangeRow, SimilarIncident } from "@/services/incidents";
import { gt } from "@/types/i18n";
import { rankNextActions } from "./nextActions";
import { formatRespondMessage } from "./respondRules";

const rollback: ChangeRow = {
  at_us: 99,
  kind: "deploy",
  service: "checkout",
  onset_relation: "about",
  verdict: "regressed",
  ref: "v2",
  from_ref: "v1",
  env: "prod",
  region: "east",
  rollback: "kubectl set image deployment/checkout checkout=checkout:v1",
};
const scope = { affectedServices: ["checkout", "orders"], env: "prod", region: "east", onset: 100 };
const runbook = { href: "https://docs.example.com/checkout", alert: "Checkout errors" };
const proposal = { title: "Check DB pressure", kind: "other" as const, detail: "Read pool usage" };
const after: ChangeRow = { ...rollback, onset_relation: "after", at_us: 101, ref: "v3" };
const similar: SimilarIncident = {
  incident_id: "past-1",
  number: 2311,
  title: "Checkout errors",
  first_alert_at: 20,
  kind: "similar",
  status: "resolved",
  score: 0.6,
  reasons: ["same_fingerprint"],
  past_fix: {
    summary: "Fail over checkout",
    kind: "failover",
    verified: true,
    at: 25,
    command: "kubectl get deployments",
    source_ref: "checkout-east",
  },
};

describe("rankNextActions", () => {
  it("fills three slots in fact-tier order when the brief has no past fixes", () => {
    const options = rankNextActions({
      ...scope,
      changes: [after, rollback],
      runbook,
      proposals: [proposal],
      canFillPrimary: true,
    });
    expect(options.map(({ tier, filled }) => [tier, filled])).toEqual([
      [1, true],
      [3, false],
      [4, false],
    ]);
    expect(options[0].rollbackTarget).toMatchObject({
      service: "checkout",
      ref: "v1",
      env: "prod",
      region: "east",
    });
  });

  it("ranks a matching past fix above the firing runbook without deriving a copy command", () => {
    const options = rankNextActions({
      ...scope,
      changes: [rollback],
      runbook,
      similar: [similar],
    });
    expect(options.map((option) => option.tier)).toEqual([1, 2, 3]);
    const past = options[1];
    expect(formatRespondMessage(gt, past.label, "UTC")).toBe("Fail over checkout");
    expect(past.reason && formatRespondMessage(gt, past.reason, "UTC")).toBe(
      "Past fix for Checkout errors",
    );
    expect(past.source && formatRespondMessage(gt, past.source, "UTC")).toBe("Used on INC-2311");
    expect(past.pastFix).toEqual({
      command: "kubectl get deployments",
      source_ref: "checkout-east",
    });
    expect(past.command).toBeUndefined();
  });

  it("keeps the higher tier for the same scoped rollback and skips cause-only matches", () => {
    const options = rankNextActions({
      ...scope,
      changes: [rollback],
      similar: [
        {
          ...similar,
          past_fix: {
            summary: "Roll back checkout",
            kind: "rollback",
            verified: true,
            at: 25,
            option_key: 'deploy-scope:["checkout","v1","prod","east"]',
          },
        },
        { ...similar, incident_id: "past-2", reasons: ["same_reviewed_cause:capacity_or_load"] },
        { ...similar, incident_id: "past-3", reasons: ["services:1/2"] },
      ],
    });
    expect(options.map(({ tier, pastIncidentId }) => [tier, pastIncidentId])).toEqual([
      [1, undefined],
      [2, "past-3"],
    ]);
  });

  it("uses service overlap, distance and source order to break ties", () => {
    const rows: ChangeRow[] = [
      { ...after, at_us: 101, service: "unaffected", ref: "v4" },
      { ...after, at_us: 110, ref: "v5" },
      { ...after, at_us: 104, ref: "v6" },
      { ...after, at_us: 104, ref: "v7" },
    ];
    expect(rankNextActions({ ...scope, changes: rows }).map(({ change }) => change?.ref)).toEqual([
      "v6",
      "v7",
      "v5",
    ]);
  });

  it("deduplicates the same rollback effect and keeps distinct regions", () => {
    const changes = [
      rollback,
      { ...rollback, at_us: 92, ref: "v3" },
      { ...rollback, region: "west" },
    ];
    const options = rankNextActions({ ...scope, changes });
    expect(options.map(({ rollbackTarget }) => rollbackTarget?.region)).toEqual(["east", "west"]);
    expect(options[0].change).toEqual(rollback);
  });

  it("never fills an AI primary and appends proposals into empty slots", () => {
    const proposals = [proposal, proposal, { ...proposal, title: "Read logs" }];
    expect(
      rankNextActions({ ...scope, changes: [], proposals, canFillPrimary: true }).map(
        ({ tier, filled }) => [tier, filled],
      ),
    ).toEqual([
      [5, false],
      [5, false],
    ]);
    expect(
      rankNextActions({ ...scope, changes: [], runbook, proposals }).map(({ tier }) => tier),
    ).toEqual([3, 5, 5]);
  });

  it("keeps a failed rollback visible and puts the alternative first", () => {
    const options = rankNextActions({
      ...scope,
      changes: [rollback],
      runbook,
      failedRollbackKey: "deploy:checkout:v1",
    });
    expect(options.map((option) => option.tier)).toEqual([3, 1]);
    expect(options[0].reason?.key).toBe("alerts.incidents.v2.respond.next.reason.runbook");
  });

  it("offers the change link when no wire mapping verifies a rollout revision", () => {
    const url = "https://docs.example.com/changes/v2";
    const [option] = rankNextActions({
      ...scope,
      changes: [
        {
          ...rollback,
          url,
          rollback: "kubectl rollout undo deployment/checkout --to-revision=7",
        },
      ],
    });
    expect(option.label.params?.ref).toBe("v1");
    expect(option.href).toBe(url);
    expect(option.command).toBeUndefined();
  });

  const copyCases: [ChangeRow, string | undefined][] = [
    [rollback, rollback.rollback],
    [{ ...rollback, env: undefined }, undefined],
    [{ ...rollback, env: "staging" }, undefined],
    [{ ...rollback, region: "west" }, undefined],
    [{ ...rollback, region: undefined }, undefined],
    [
      { ...rollback, rollback: "kubectl set image deployment/checkout checkout=checkout:v10" },
      undefined,
    ],
    [{ ...rollback, rollback: "kubectl rollout undo deployment/checkout" }, undefined],
    [
      { ...rollback, rollback: "kubectl rollout undo deployment/checkout --to-revision=7" },
      undefined,
    ],
    [
      {
        ...rollback,
        from_ref: "7",
        rollback: "kubectl rollout undo deployment/checkout --to-revision 7",
      },
      undefined,
    ],
  ];
  it.each(copyCases)(
    "copies only a pinned command with matching destination %#",
    (row, expected) => {
      expect(rankNextActions({ ...scope, changes: [row] })[0].command).toBe(expected);
    },
  );
});

import { describe, expect, it } from "vitest";
import type { Incident, IncidentEvent, IncidentRecoveryCheck } from "@/services/incidents";
import {
  activeFixClaims,
  appliedMitigationOption,
  mitigationOptionKey,
  retractEligible,
} from "./recordRecovery";

import type { NextActionOption } from "./nextActions";

const at = 1_700_000_000_000_000;
const recorder = "priya@example.com";
const lead = "marcus@example.com";
const other = "ana@example.com";
const incident: Incident = {
  id: "incident",
  org_id: "org",
  status: "acknowledged",
  phase: "open",
  severity: "P2",
  first_alert_at: at,
  last_alert_at: at,
  created_at: at,
  updated_at: at,
  alert_count: 0,
  rca: null,
  assigned_to: lead,
  fix_attempt_id: "current",
  fix_applied_by: recorder,
  fix_applied_at: at,
};
const applied: IncidentEvent = {
  type: "FixApplied",
  timestamp: at,
  data: { attempt_id: "current", actor: recorder },
};
const verified: IncidentRecoveryCheck = {
  check_id: "verified",
  attempt_id: "current",
  state: "soaking",
  timestamps: {
    created_at: at,
    updated_at: at + 1,
    trigger_at: at,
    effect_from_at: at,
    deadline_at: at + 2,
    verified_at: at + 1,
    soak_until: at + 2,
    last_checked_at: at + 1,
    pass_started_at: at,
  },
};

describe("M55 Retract", () => {
  it.each([
    [recorder, false, true],
    [lead, false, true],
    [other, true, true],
    [other, false, false],
    [undefined, false, false],
  ] as const)("viewer %s, admin %s permits Retract = %s", (viewer, admin, expected) => {
    expect(retractEligible(incident, [], [applied], viewer, admin)).toBe(expected);
  });

  it.each<{
    reason: string;
    row?: Partial<Incident>;
    checks?: IncidentRecoveryCheck[];
    events?: IncidentEvent[];
  }>([
    { reason: "no current attempt", row: { fix_attempt_id: undefined } },
    { reason: "resolved", row: { phase: "resolved" } },
    { reason: "already latched", row: { not_recovering_at: at + 1 } },
    { reason: "verified scope", checks: [verified] },
    {
      reason: "formerly verified scope",
      events: [{ type: "RecoveryVerified", timestamp: at + 1 }],
    },
    {
      reason: "observed rollback",
      events: [{ type: "RollbackObserved", timestamp: at + 1, data: { attempt_id: "current" } }],
    },
  ])("refuses $reason", ({ row, checks = [], events = [] }) => {
    expect(retractEligible({ ...incident, ...row }, checks, [applied, ...events], lead)).toBe(
      false,
    );
  });

  it("allows a pending attempt after its due time and ignores a different attempt’s verification", () => {
    expect(
      retractEligible(
        { ...incident, recovery_due_at: at - 1 },
        [{ ...verified, attempt_id: "previous" }],
        [{ type: "RecoveryVerified", timestamp: at - 1 }, applied],
        recorder,
      ),
    ).toBe(true);
  });
});

describe("rollback option identities", () => {
  const rollback: NextActionOption = {
    key: "change-row-1",
    tier: 1,
    filled: false,
    label: { key: "alerts.incidents.v2.respond.summary.value" },
    rollbackTarget: {
      key: "change-row-1",
      service: "orders",
      ref: "v1",
      env: "prod",
      region: "east",
    },
  };

  it("distinguishes environments and regions and matches only the scoped option", () => {
    const west = {
      ...rollback,
      rollbackTarget: { ...rollback.rollbackTarget!, region: "west" },
    };
    const dev = {
      ...rollback,
      rollbackTarget: { ...rollback.rollbackTarget!, env: "dev" },
    };
    const options = [rollback, west, dev];
    expect(new Set(options.map(mitigationOptionKey)).size).toBe(3);
    expect(appliedMitigationOption(options, mitigationOptionKey(west))).toBe(west);
    expect(appliedMitigationOption(options, "deploy:orders:v1")).toBeUndefined();
    expect(appliedMitigationOption([west], "deploy:orders:v1")).toBe(west);
  });

  it("sends the complete long target and stays stable when the brief row changes", () => {
    const target = { ...rollback.rollbackTarget!, ref: "a".repeat(80) };
    const long = { ...rollback, rollbackTarget: target };
    const key = mitigationOptionKey(long);
    expect(key).toBe(`deploy-scope:${JSON.stringify(["orders", target.ref, "prod", "east"])}`);
    expect(appliedMitigationOption([long], "option:a47c4409ee2b2e84")).toBe(long);
    expect(
      mitigationOptionKey({
        ...long,
        key: "change-row-2",
        rollbackTarget: { ...target, key: "change-row-2" },
      }),
    ).toBe(key);
    expect(
      mitigationOptionKey({
        ...long,
        rollbackTarget: { ...target, region: "west" },
      }),
    ).not.toBe(key);
  });

  it("encodes an unscoped dimension as null", () => {
    const option = {
      ...rollback,
      rollbackTarget: { key: rollback.key, service: "orders", ref: "v1" },
    };
    expect(mitigationOptionKey(option)).toBe('deploy-scope:["orders","v1",null,null]');
  });
});

it("writes a plain AI option key and reads both current and legacy records and claims", () => {
  const option: NextActionOption = {
    key: "Roll back Checkout",
    tier: 5,
    filled: false,
    label: { key: "alerts.incidents.v2.respond.summary.value" },
    mitigationKind: "rollback",
  };
  const legacyKey = "option:5a3da15a7e146437";
  expect(mitigationOptionKey(option)).toBe(option.key);
  expect(mitigationOptionKey({ ...option, key: "a".repeat(1_024) })).toBe("a".repeat(1_024));
  expect(appliedMitigationOption([option], option.key)).toBe(option);
  expect(appliedMitigationOption([option], legacyKey)).toBe(option);

  const claims: IncidentEvent[] = [legacyKey, option.key].map((option_key, index) => ({
    type: "FixClaimed",
    timestamp: at + index,
    data: { actor: index === 0 ? recorder : lead, option_key, expires_at: at + 10 },
  }));
  expect(activeFixClaims(claims, option, at + 2)).toEqual([
    { actor: lead, at: at + 1 },
    { actor: recorder, at },
  ]);
});

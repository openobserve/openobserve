// Copyright 2026 OpenObserve Inc.

import { expect, it } from "vitest";
import { gt } from "@/types/i18n";
import { reviewPolicySchema } from "./ReviewPolicyTab.schema";

const schema = reviewPolicySchema(gt);
const validPolicy = {
  requiredSeverities: ["P1", "P2"],
  dueDays: "5",
  approvers: "owner@example.org",
  recipients: "stakeholder@example.org",
  customerStatement: true,
  autoResolve: false,
  autoResolveAgentFixes: false,
  replanOnRelapse: true,
  approveInIncidentChannel: true,
  passWindowMultiplier: "2",
  monitoringMinutes: "15",
  perScope: true,
  updateInterval: "30",
};

it.each([
  ["dueDays", "1.5", "Enter a whole number from 1 to 30."],
  ["dueDays", "31", "Enter a whole number from 1 to 30."],
  ["approvers", "owner", "Enter valid email addresses."],
  ["recipients", "owner@example.org, stakeholder", "Enter valid email addresses."],
  ["passWindowMultiplier", "0", "Enter a positive whole number."],
  ["monitoringMinutes", "0", "Enter positive monitoring minutes."],
  ["updateInterval", "4", "Enter a whole number from 5 to 240."],
  ["updateInterval", "241", "Enter a whole number from 5 to 240."],
])("shows the field validation message for %s = %s", (field, value, message) => {
  const result = schema.safeParse({ ...validPolicy, [field]: value });

  expect(result.error?.issues).toEqual([expect.objectContaining({ path: [field], message })]);
});

it.each([
  ["1", "5"],
  ["30", "240"],
])("allows due-day and reminder interval boundaries (%s, %s)", (dueDays, updateInterval) => {
  expect(schema.safeParse({ ...validPolicy, dueDays, updateInterval }).success).toBe(true);
});

// Copyright 2026 OpenObserve Inc.

import { z } from "zod";
import type { TranslateFn } from "@/types/i18n";

const email = z.string().email();

export function policyEmails(text: string) {
  return Array.from(
    new Set(
      text
        .split(/[\s,;]+/)
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  );
}

export function reviewPolicySchema(t: TranslateFn) {
  const ints = (min: number, max: number, message: string) =>
    z
      .string()
      .trim()
      .refine(
        (value) => /^\d+$/.test(value) && Number(value) >= min && Number(value) <= max,
        message,
      );
  const emails = z
    .string()
    .refine(
      (text) => policyEmails(text).every((entry) => email.safeParse(entry).success),
      t("settings.incidents.policy.emailValidation"),
    );
  return z.object({
    requiredSeverities: z.array(z.enum(["P1", "P2", "P3", "P4"])),
    dueDays: ints(1, 30, t("settings.incidents.policy.dueValidation")),
    approvers: emails,
    recipients: emails,
    customerStatement: z.boolean(),
    autoResolve: z.boolean(),
    autoResolveAgentFixes: z.boolean(),
    replanOnRelapse: z.boolean(),
    approveInIncidentChannel: z.boolean(),
    passWindowMultiplier: ints(
      1,
      4_294_967_295,
      t("settings.incidents.policy.multiplierValidation"),
    ),
    monitoringMinutes: z
      .string()
      .trim()
      .refine((value) => {
        const seconds = Number(value) * 60;
        return (
          /^\d+(\.\d+)?$/.test(value) &&
          seconds > 0 &&
          seconds <= 2_147_483_647 &&
          Math.abs(seconds - Math.round(seconds)) < 0.000001
        );
      }, t("settings.incidents.policy.monitoringValidation")),
    perScope: z.boolean(),
    updateInterval: ints(5, 240, t("settings.incidents.policy.intervalValidation")),
  });
}

export type ReviewPolicyForm = z.infer<ReturnType<typeof reviewPolicySchema>>;

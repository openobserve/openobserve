// Copyright 2026 OpenObserve Inc.

import { DateTime } from "luxon";
import { z } from "zod";
import type { TranslateFn } from "@/types/i18n";
import { isSafeNavigableUrl } from "@/utils/safeUrl";

export const actionKinds = ["investigate", "mitigate", "repair", "detect", "prevent"] as const;
export const actionPriorities = ["P1", "P2", "P3", "P4"] as const;
const actionStates = ["proposed", "open", "in_progress", "done", "wont_do"] as const;

export function actionItemSchema(t: TranslateFn, requireAssignment: boolean) {
  return z
    .object({
      title: z.string().trim().min(1, t("alerts.incidents.review.actions.titleRequired")),
      kind: z.enum(actionKinds),
      priority: z.enum(actionPriorities),
      ownerEmail: z.union([
        z.literal(""),
        z.string().trim().email(t("alerts.incidents.review.actions.invalidEmail")),
      ]),
      ownerTeam: z.string().nullish(),
      due: z.string(),
      state: z.enum(actionStates),
      proof: z.string(),
      detail: z.string(),
    })
    .superRefine((value, ctx) => {
      if (requireAssignment && !value.ownerEmail && !value.ownerTeam) {
        ctx.addIssue({
          code: "custom",
          path: ["ownerEmail"],
          message: t("alerts.incidents.review.actions.ownerRequired"),
        });
      }
      if ((requireAssignment || value.due) && !DateTime.fromISO(value.due).isValid) {
        ctx.addIssue({
          code: "custom",
          path: ["due"],
          message: t("alerts.incidents.review.actions.dueRequired"),
        });
      }
      if (
        value.state === "done" &&
        ["detect", "prevent"].includes(value.kind) &&
        !value.proof.trim()
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["proof"],
          message: t("alerts.incidents.review.actions.proofRequired"),
        });
      }
    });
}

export type ActionItemForm = z.infer<ReturnType<typeof actionItemSchema>>;

export function trackerSchema(t: TranslateFn, siteOf: (name: string) => string | undefined) {
  return z
    .object({
      mode: z.enum(["link", "create"]),
      url: z.string().trim(),
      key: z.string().trim(),
      destination: z.string().nullable(),
    })
    .superRefine((value, ctx) => {
      if (value.mode === "create") {
        if (!value.destination) {
          ctx.addIssue({
            code: "custom",
            path: ["destination"],
            message: t("alerts.incidents.review.actions.destinationRequired"),
          });
        }
        return;
      }
      const url = trackerIssueUrl(value, siteOf);
      if (!url) {
        ctx.addIssue({
          code: "custom",
          path: [value.url ? "url" : "destination"],
          message: value.url
            ? t("alerts.incidents.review.actions.invalidUrl")
            : t("alerts.incidents.review.actions.issueLocationRequired"),
        });
      }
      if (!value.key && !trackerKey(url)) {
        ctx.addIssue({
          code: "custom",
          path: ["key"],
          message: t("alerts.incidents.review.actions.keyRequired"),
        });
      }
    });
}

export type TrackerForm = z.infer<ReturnType<typeof trackerSchema>>;

export function trackerUrl(value: string | null): URL | undefined {
  if (!value || !isSafeNavigableUrl(value)) return;
  const url = new URL(value.trim());
  if (!url.username && !url.password) return url;
  return undefined;
}

export function trackerKey(url?: URL) {
  return url?.pathname.match(/\/browse\/([A-Za-z][A-Za-z0-9_]*-\d+)\/?$/)?.[1];
}

export function trackerIssueUrl(value: TrackerForm, siteOf: (name: string) => string | undefined) {
  const enteredUrl = value.url.trim();
  if (enteredUrl) return trackerUrl(enteredUrl);
  const site = value.destination && siteOf(value.destination);
  const key = value.key.trim();
  if (site && key) {
    return trackerUrl(`${site.trim().replace(/\/+$/, "")}/browse/${encodeURIComponent(key)}`);
  }
  return undefined;
}

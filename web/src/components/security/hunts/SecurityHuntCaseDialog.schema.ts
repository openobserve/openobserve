// Copyright 2026 OpenObserve Inc.
//
// Validation for SecurityHuntCaseDialog.vue, with the server's limits.

import { z } from "zod";

import {
  CASE_PRIORITIES,
  MAX_NOTE_CHARS,
  MAX_TITLE_CHARS,
  NEW_CASE,
} from "@/components/security/SecurityOpenCaseDialog.schema";

type Translate = (key: string, named?: Record<string, unknown>) => string;

/** Most bookmarks one promote sends; the server refuses more. */
export const MAX_PROMOTED_BOOKMARKS = 200;

export type HuntCaseValues = {
  target: string;
  title: string;
  priority: (typeof CASE_PRIORITIES)[number];
  bookmarkIds: string[];
  note: string;
};

export const makeHuntCaseSchema = (t: Translate) =>
  z
    .object({
      target: z.string().min(1),
      title: z
        .string()
        .trim()
        .max(MAX_TITLE_CHARS, t("siem.hunts.promote.titleTooLong", { max: MAX_TITLE_CHARS })),
      priority: z.enum(CASE_PRIORITIES),
      bookmarkIds: z
        .array(z.string())
        .min(1, t("siem.hunts.promote.bookmarksRequired"))
        .max(
          MAX_PROMOTED_BOOKMARKS,
          t("siem.hunts.promote.tooManyBookmarks", { max: MAX_PROMOTED_BOOKMARKS }),
        ),
      note: z
        .string()
        .max(MAX_NOTE_CHARS, t("siem.hunts.promote.noteTooLong", { max: MAX_NOTE_CHARS })),
    })
    .superRefine((v, ctx) => {
      if (v.target === NEW_CASE && !v.title) {
        ctx.addIssue({
          code: "custom",
          path: ["title"],
          message: t("siem.hunts.promote.titleRequired"),
        });
      }
    });

// Copyright 2026 OpenObserve Inc.
//
// Validation for SecurityHuntBookmarkDialog.vue, with the server's limits.

import { z } from "zod";

import { MAX_BOOKMARK_FIELDS, MAX_BOOKMARK_NOTE_CHARS } from "@/services/securityHunts";

type Translate = (key: string, named?: Record<string, unknown>) => string;

export type BookmarkFormValues = {
  huntId: string;
  fields: string[];
  note: string;
};

export const makeBookmarkSchema = (t: Translate) =>
  z.object({
    huntId: z.string().min(1, t("siem.hunts.bookmark.huntRequired")),
    fields: z
      .array(z.string())
      .min(1, t("siem.hunts.bookmark.fieldsRequired"))
      .max(
        MAX_BOOKMARK_FIELDS,
        t("siem.hunts.bookmark.tooManyFields", { max: MAX_BOOKMARK_FIELDS }),
      ),
    note: z
      .string()
      .max(
        MAX_BOOKMARK_NOTE_CHARS,
        t("siem.hunts.bookmark.noteTooLong", { max: MAX_BOOKMARK_NOTE_CHARS }),
      ),
  });

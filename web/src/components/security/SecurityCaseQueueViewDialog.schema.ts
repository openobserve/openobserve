// Copyright 2026 OpenObserve Inc.
//
// Validation for the save-view dialog of SecurityCaseQueueBar.vue.

import { z } from "zod";

type Translate = (key: string, named?: Record<string, unknown>) => string;

/** Mirrors the server's `MAX_NAME_CHARS`. */
export const MAX_VIEW_NAME_CHARS = 64;

export type QueueViewValues = { name: string; shared: boolean };

export const makeQueueViewSchema = (t: Translate) =>
  z.object({
    name: z
      .string()
      .trim()
      .min(1, t("siem.queue.views.nameRequired"))
      .max(MAX_VIEW_NAME_CHARS, t("siem.queue.views.nameTooLong", { max: MAX_VIEW_NAME_CHARS })),
    shared: z.boolean(),
  });

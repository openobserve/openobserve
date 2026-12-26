// Copyright 2026 OpenObserve Inc.
//
// Validation for SecurityCaseHandoffDialog.vue: a move between two owners needs a note.

import { z } from "zod";

type Translate = (key: string, named?: Record<string, unknown>) => string;

/** Mirrors the server's `MAX_HANDOFF_NOTE_CHARS`. */
export const MAX_HANDOFF_NOTE_CHARS = 4000;

export type CaseHandoffValues = { assigned_to: string; team: string; note: string };

/** Whether moving an owner from `current` to `next` hands the case off, as the server decides. */
export const handsOff = (current: string | null | undefined, next: string) =>
  !!current && !!next && current.toLowerCase() !== next.toLowerCase();

export const makeCaseHandoffSchema = (
  t: Translate,
  current: { assigned_to?: string | null; team?: string | null },
) =>
  z
    .object({
      assigned_to: z.string(),
      team: z.string(),
      note: z
        .string()
        .trim()
        .max(
          MAX_HANDOFF_NOTE_CHARS,
          t("siem.queue.handoff.noteTooLong", { max: MAX_HANDOFF_NOTE_CHARS }),
        ),
    })
    .superRefine((val, ctx) => {
      const moved =
        handsOff(current.assigned_to, val.assigned_to) || handsOff(current.team, val.team);
      if (moved && !val.note) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["note"],
          message: t("siem.queue.handoff.noteRequired"),
        });
      }
      if (
        (val.assigned_to || "") === (current.assigned_to ?? "") &&
        val.team === (current.team ?? "")
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["assigned_to"],
          message: t("siem.queue.handoff.nothingChanged"),
        });
      }
    });

export type CaseHandoffForm = z.infer<ReturnType<typeof makeCaseHandoffSchema>>;

export type BulkHandoffValues = { note: string };

/** A bulk assign that moves any case off another analyst always carries its note. */
export const makeBulkHandoffSchema = (t: Translate) =>
  z.object({
    note: z
      .string()
      .trim()
      .min(1, t("siem.queue.handoff.noteRequired"))
      .max(
        MAX_HANDOFF_NOTE_CHARS,
        t("siem.queue.handoff.noteTooLong", { max: MAX_HANDOFF_NOTE_CHARS }),
      ),
  });

// Copyright 2026 OpenObserve Inc.
//
// Validation for SecurityTeamsDialog.vue, within the bounds the server enforces.

import { z } from "zod";

type Translate = (key: string, named?: Record<string, unknown>) => string;

/** Mirror the server's `MAX_TEAMS`, `MAX_TEAM_MEMBERS` and `MAX_NAME_CHARS`. */
export const MAX_TEAMS = 50;
export const MAX_TEAM_MEMBERS = 200;
export const MAX_TEAM_NAME_CHARS = 64;

export type TeamRow = { id: string; name: string; members: string[] };
export type TeamsValues = { teams: TeamRow[] };

export const makeTeamsSchema = (t: Translate) =>
  z
    .object({
      teams: z
        .array(
          z.object({
            id: z.string(),
            name: z
              .string()
              .trim()
              .min(1, t("siem.queue.teams.nameRequired"))
              .max(
                MAX_TEAM_NAME_CHARS,
                t("siem.queue.teams.nameTooLong", { max: MAX_TEAM_NAME_CHARS }),
              ),
            members: z
              .array(z.string())
              .max(
                MAX_TEAM_MEMBERS,
                t("siem.queue.teams.tooManyMembers", { max: MAX_TEAM_MEMBERS }),
              ),
          }),
        )
        .max(MAX_TEAMS, t("siem.queue.teams.tooMany", { max: MAX_TEAMS })),
    })
    .superRefine((val, ctx) => {
      const seen = new Set<string>();
      val.teams.forEach((team, i) => {
        const name = team.name.trim().toLowerCase();
        if (name && seen.has(name)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["teams", i, "name"],
            message: t("siem.queue.teams.nameTaken"),
          });
        }
        seen.add(name);
      });
    });

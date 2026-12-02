// Copyright 2026 OpenObserve Inc.
//
// Validation schema for AddAiToolset.vue. The form is keyed on `kind`
// (mcp / skill): a few fields are always validated (name, kind) and the
// rest are conditional on the selected kind. Built as a base object +
// `superRefine` (rather than a discriminated union) so all kind-specific fields
// can coexist in one flat record — the template only renders the subset for the
// active kind, but switching kind never reshapes the form data. Factory keeps
// the messages i18n-driven (pass useI18n's `t`).
//
// Validation timing is owned by OForm (submit-then-change via revalidateLogic);
// this file only describes what is valid.

import { z } from "zod";
import {
  emptyAuth,
  isAuthorizationHeader,
  isHttpsUrl,
  REDACTED,
  sameUrl,
  usesClientCredentials,
  type ToolsetAuth,
} from "./toolsetAuth";

// The server's create rule: the name the agent sees, so normalization never changes it.
export const aiToolsetNameRegex = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const AI_TOOLSET_NAME_MAX = 64;

// One row of a key/value secret list (mcp headers). All fields are
// free-form and optional (a blank starter row is valid — only non-empty rows are
// persisted on save). `visible` is the per-row password-visibility UI flag; it is
// form-owned bookkeeping excluded from the saved payload.
// `set` and `replaced` track a write-only value the server kept (V37); never sent as is.
const setMetaSchema = z.object({ updated_at: z.number(), updated_by: z.string() });

export const secretRowSchema = z.object({
  key: z.string().optional(),
  value: z.string().optional(),
  visible: z.boolean().optional(),
  set: setMetaSchema.optional(),
  replaced: z.boolean().optional(),
});

// Saved toolsets keep legacy names (names are immutable), so the name rule only gates a create.
export const makeAddAiToolsetSchema = (
  t: (_key: string) => string,
  isEditing: () => boolean = () => false,
  // A row replicated without this region's secret takes edits that leave its credentials alone.
  missingSecretOk: (_mcp: { url?: string; auth: ToolsetAuth }) => boolean = () => false,
  // What an edit started from; a stored secret is kept only for the URLs it was entered for.
  loaded: () => { url?: string; auth: ToolsetAuth } | null = () => null,
) =>
  z
    .object({
      // ── Always validated ────────────────────────────────────────────────
      name: z.string().min(1, t("aiToolset.nameRequired")),
      kind: z.string().min(1, t("aiToolset.kindRequired")),
      description: z.string().optional(),
      region_only: z.boolean().optional(),
      automation_allowed: z.boolean().optional(),

      // Validated only when kind === "mcp" (see superRefine); number inputs emit strings.
      mcp: z.object({
        url: z.string().optional(),
        // A preset's URL-template fields; the URL is rebuilt from them, so none is saved or drafted.
        preset_params: z.record(z.string(), z.string()).optional().default({}),
        timeout_seconds: z.coerce.number().optional(),
        headers: z.array(secretRowSchema).optional().default([]),
        auth: z
          .object({
            token_url: z.string().optional(),
            client_id: z.string().optional(),
            client_secret: z.string().optional(),
            scope: z.string().optional(),
            extra: z.record(z.string(), z.any()).optional().default({}),
          })
          .optional()
          .default(emptyAuth()),
        // `null` is an absent key, so the agent's default for that list applies.
        allowed_tools: z.array(z.string()).nullable().default(null),
        blocked_tools: z.array(z.string()).nullable().default(null),
        write_tools: z.array(z.string()).nullable().default(null),
        // Stored keys this form doesn't edit (e.g. `tool_classes`), sent back as they are.
        extra: z.record(z.string(), z.any()).optional().default({}),
      }),

      // ── Skill fields (content validated only when kind === "skill") ───────
      // The editor is a Monaco widget (no OForm* equivalent) bridged into the
      // form via setFieldValue, so the value is form-owned and the required rule
      // lives here (superRefine) like every other field — no @submit gate.
      skill: z.object({
        content: z.string().optional(),
      }),
    })
    .superRefine((val, ctx) => {
      if (!isEditing() && val.name) {
        if (!aiToolsetNameRegex.test(val.name)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["name"],
            message: t("aiToolset.nameInvalid"),
          });
        }
        if (val.name.length > AI_TOOLSET_NAME_MAX) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["name"],
            message: t("aiToolset.nameTooLong"),
          });
        }
      }
      // mcp.url required when kind === "mcp". Bare empty check (NO trim): a
      // whitespace-only url is accepted. (Note the asymmetry: skill.content below
      // DOES trim; url does not.)
      if (val.kind === "mcp" && !String(val.mcp?.url ?? "")) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["mcp", "url"],
          message: t("aiToolset.mcpUrlRequired"),
        });
      }
      if (val.kind === "mcp") {
        const auth = val.mcp.auth;
        const refuse = (path: (string | number)[], message: string) =>
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["mcp", ...path],
            message: t(message),
          });
        const stored = loaded();
        const urlChanged = !!stored && !sameUrl(val.mcp.url, stored.url);
        val.mcp.headers.forEach((row, index) => {
          if (urlChanged && row.value === REDACTED) {
            refuse(["headers", index, "value"], "aiToolset.reenterSecretForUrl");
          }
        });
        for (const [param, value] of Object.entries(val.mcp.preset_params)) {
          if (!value.trim()) refuse(["preset_params", param], "aiToolset.presetParamRequired");
        }
        if (usesClientCredentials(auth)) {
          if (!auth.token_url?.trim()) {
            refuse(["auth", "token_url"], "aiToolset.tokenUrlRequired");
          } else if (!isHttpsUrl(auth.token_url)) {
            refuse(["auth", "token_url"], "aiToolset.tokenUrlHttps");
          }
          if (!auth.client_secret?.trim() && !missingSecretOk(val.mcp)) {
            refuse(["auth", "client_secret"], "aiToolset.clientSecretRequired");
          } else if (
            auth.client_secret === REDACTED &&
            stored &&
            (urlChanged || !sameUrl(auth.token_url, stored.auth.token_url))
          ) {
            refuse(["auth", "client_secret"], "aiToolset.reenterSecretForUrl");
          }
          val.mcp.headers.forEach((row, index) => {
            if (isAuthorizationHeader(row) && row.value) {
              refuse(["headers", index, "key"], "aiToolset.authorizationWithOauth");
            }
          });
        } else if (auth.client_secret?.trim()) {
          // Without a client id the secret would be dropped without a word.
          refuse(["auth", "client_id"], "aiToolset.clientIdRequired");
        }
      }
      // skill.content required when kind === "skill". Trim IS applied here —
      // unlike url above.
      if (val.kind === "skill" && !String(val.skill?.content ?? "").trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["skill", "content"],
          message: t("aiToolset.skillContentRequired"),
        });
      }
    });

export type AddAiToolsetForm = z.infer<ReturnType<typeof makeAddAiToolsetSchema>>;

// Static (create-only) defaults for the form. Every value the form collects —
// including the dynamic arrays and the (Monaco-edited) skill content — is
// form-owned and seeded here.
export const addAiToolsetDefaults = (): AddAiToolsetForm => ({
  name: "",
  kind: "mcp",
  description: "",
  region_only: false,
  // A new custom MCP starts with every tool off; the picker turns tools on.
  mcp: {
    url: "",
    preset_params: {},
    timeout_seconds: 30,
    headers: [],
    auth: emptyAuth(),
    allowed_tools: [],
    blocked_tools: null,
    write_tools: null,
    extra: {},
  },
  skill: { content: "" },
});

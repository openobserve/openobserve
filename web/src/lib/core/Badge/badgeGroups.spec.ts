// Copyright 2026 OpenObserve Inc.

import { describe, it, expect } from "vitest";
import { resolveBadge, normalizeKey, BADGE_GROUPS } from "./badgeGroups";
import enUS from "@/locales/languages/en-US.json";

describe("badgeGroups", () => {
  it("resolves cwvBand wire values to the compare band labels", () => {
    expect(resolveBadge("cwvBand", "good")).toMatchObject({
      variant: "success-soft",
      labelKey: "serviceVersions.compare.cwv.good",
    });
    expect(resolveBadge("cwvBand", "needs_improvement")).toMatchObject({
      variant: "warning-soft",
      labelKey: "serviceVersions.compare.cwv.ni",
    });
    expect(resolveBadge("cwvBand", "poor")).toMatchObject({
      variant: "error-soft",
      labelKey: "serviceVersions.compare.cwv.poor",
    });
  });

  it("normalizes separators and case", () => {
    expect(normalizeKey("Real-Time")).toBe("realtime");
    expect(normalizeKey("real_time")).toBe("realtime");
    expect(normalizeKey("realTime")).toBe("realtime");
  });

  it("resolves alertType to icon mode with the right colour + icon", () => {
    const r = resolveBadge("alertType", "realTime");
    expect(r.mode).toBe("icon");
    expect(r.variant).toBe("blue-soft");
    expect(r.icon).toBe("bolt");
    expect(r.dot).toBe(false);
    expect(r.labelKey).toBe("components.badge.alertType.realtime");
  });

  it("resolves oncallResponseState exhausted to Nobody answered", () => {
    const r = resolveBadge("oncallResponseState", "exhausted");
    expect(r.variant).toBe("error-soft");
    expect(r.labelKey).toBe("oncall.state_exhausted");
  });

  it("resolves the on-call routing groups as pills", () => {
    expect(resolveBadge("oncallRuleHealth", "shadowed").variant).toBe("warning-soft");
    expect(resolveBadge("oncallUnroutedOutcome", "nobody").labelKey).toBe(
      "oncall.unroutedPagedNobody",
    );
    for (const group of ["oncallRuleHealth", "oncallUnroutedOutcome"] as const) {
      expect(BADGE_GROUPS[group].shape).toBe("pill");
    }
  });

  it("resolves alertStatus to dot mode (no icon)", () => {
    const r = resolveBadge("alertStatus", "active");
    expect(r.mode).toBe("dot");
    expect(r.variant).toBe("success-soft");
    expect(r.dot).toBe(true);
    expect(r.icon).toBeUndefined();
  });

  it("resolves licenseWaiverStatus", () => {
    expect(resolveBadge("licenseWaiverStatus", "active").variant).toBe("success-soft");
    expect(resolveBadge("licenseWaiverStatus", "scheduled").variant).toBe("blue-soft");
    const past = resolveBadge("licenseWaiverStatus", "past");
    expect(past.variant).toBe("default-soft");
    expect(past.labelKey).toBe("components.badge.licenseWaiverStatus.past");
    const ended = resolveBadge("licenseWaiverStatus", "ended");
    expect(ended.variant).toBe("default-soft");
    expect(ended.labelKey).toBe("components.badge.licenseWaiverStatus.ended");
  });

  it("resolves downtimeStatus to dot mode with an amber active state", () => {
    expect(resolveBadge("downtimeStatus", "active").variant).toBe("warning-soft");
    expect(resolveBadge("downtimeStatus", "scheduled").variant).toBe("blue-soft");
    expect(resolveBadge("downtimeStatus", "ended").variant).toBe("default-soft");
    const cancelled = resolveBadge("downtimeStatus", "cancelled");
    expect(cancelled.variant).toBe("default-outline");
    expect(cancelled.dot).toBe(true);
    expect(cancelled.labelKey).toBe("components.badge.downtimeStatus.cancelled");
    const early = resolveBadge("downtimeStatus", "ended_early");
    expect(early.variant).toBe("default-soft");
    expect(early.labelKey).toBe("components.badge.downtimeStatus.endedEarly");
  });

  it("resolves logLevel to plain mode (no dot, no icon)", () => {
    const r = resolveBadge("logLevel", "error");
    expect(r.mode).toBe("plain");
    expect(r.variant).toBe("error-soft");
    expect(r.dot).toBe(false);
    expect(r.icon).toBeUndefined();
  });

  it("uses generic semantic mapping for unknown group", () => {
    expect(resolveBadge(undefined, "failed").variant).toBe("error-soft");
    expect(resolveBadge("nope", "active").variant).toBe("success-soft");
  });

  it("resolves enrichmentJobStatus 1:1 (dot, solid)", () => {
    expect(resolveBadge("enrichmentJobStatus", "completed").variant).toBe("success");
    expect(resolveBadge("enrichmentJobStatus", "failed").variant).toBe("error");
    expect(resolveBadge("enrichmentJobStatus", "processing").variant).toBe("primary");
    expect(resolveBadge("enrichmentJobStatus", "whatever").variant).toBe("default");
    expect(resolveBadge("enrichmentJobStatus", "completed").dot).toBe(true);
  });
  it("resolves backfillJobStatus 1:1 (plain, solid, deletion overlay)", () => {
    const cases: Record<string, string> = {
      running: "success",
      completed: "success",
      failed: "error",
      pending: "warning",
      canceled: "default",
      deletionfailed: "error",
      weird: "default",
    };
    for (const [v, variant] of Object.entries(cases)) {
      expect(resolveBadge("backfillJobStatus", v).variant, v).toBe(variant);
      expect(resolveBadge("backfillJobStatus", v).dot, `${v} dot`).toBe(false);
    }
  });
  it("resolves fieldNameChip (highlight→primary, muted→default-soft, pill, sm)", () => {
    expect(resolveBadge("fieldNameChip", "highlight").variant).toBe("primary");
    expect(resolveBadge("fieldNameChip", "muted").variant).toBe("default-soft");
    expect(resolveBadge("fieldNameChip", "highlight").shape).toBe("pill");
    expect(resolveBadge("fieldNameChip", "highlight").size).toBe("sm");
  });

  it("resolves diffCategory (new→success, modified→warning, unchanged→default)", () => {
    expect(resolveBadge("diffCategory", "new").variant).toBe("success");
    expect(resolveBadge("diffCategory", "modified").variant).toBe("warning");
    expect(resolveBadge("diffCategory", "unchanged").variant).toBe("default");
    expect(resolveBadge("diffCategory", "new").shape).toBe("pill");
  });

  it("resolves normalizeState boolean → primary/Normalized, default/Not Normalized", () => {
    const t = resolveBadge("normalizeState", true);
    expect(t.variant).toBe("primary");
    expect(t.labelKey).toBe("components.badge.normalizeState.true");
    const f = resolveBadge("normalizeState", false);
    expect(f.variant).toBe("default");
    expect(f.labelKey).toBe("components.badge.normalizeState.false");
  });

  it("resolves fieldDiffStatus (new→success, existing→default, sm)", () => {
    expect(resolveBadge("fieldDiffStatus", "new").variant).toBe("success");
    expect(resolveBadge("fieldDiffStatus", "existing").variant).toBe("default");
    expect(resolveBadge("fieldDiffStatus", "new").size).toBe("sm");
  });

  it("resolves templateDefaultFlag (default, pill, md, no dot)", () => {
    const r = resolveBadge("templateDefaultFlag", "default");
    expect(r.variant).toBe("default");
    expect(r.shape).toBe("pill");
    expect(r.size).toBe("md");
    expect(r.dot).toBe(false);
  });

  it("resolves readonlyFlag (default, pill, sm, no dot)", () => {
    const r = resolveBadge("readonlyFlag", "readonly");
    expect(r.variant).toBe("default");
    expect(r.shape).toBe("pill");
    expect(r.size).toBe("sm");
    expect(r.dot).toBe(false);
  });

  it("resolves destinationKind 1:1 (prebuilt→primary, custom→default, pill)", () => {
    expect(resolveBadge("destinationKind", "prebuilt").variant).toBe("primary");
    expect(resolveBadge("destinationKind", "custom").variant).toBe("default");
    expect(resolveBadge("destinationKind", "prebuilt").shape).toBe("pill");
    expect(resolveBadge("destinationKind", "prebuilt").dot).toBe(false);
  });

  it("resolves modelSource 1:1 (org/meta_org/builtin)", () => {
    expect(resolveBadge("modelSource", "org").variant).toBe("primary");
    expect(resolveBadge("modelSource", "meta_org").variant).toBe("default-outline");
    expect(resolveBadge("modelSource", "builtin").variant).toBe("default");
  });

  it("resolves observationType 1:1 with main's solid variant map (pill, no dot)", () => {
    const cases: Record<string, string> = {
      chat: "success",
      text_completion: "success",
      generate_content: "success",
      embeddings: "primary",
      invoke_agent: "primary",
      execute_tool: "warning",
      guardrail: "error",
      span: "default",
      event: "warning",
      somethingUnknown: "default", // fallback
    };
    for (const [value, variant] of Object.entries(cases)) {
      const r = resolveBadge("observationType", value);
      expect(r.variant, `${value} variant`).toBe(variant);
      expect(r.mode, `${value} mode`).toBe("plain");
      expect(r.dot, `${value} dot`).toBe(false);
      expect(r.shape, `${value} shape`).toBe("pill");
    }
  });

  it("resolves assistantContext by chip state, with no icon of its own (rounded, sm)", () => {
    const sent = resolveBadge("assistantContext", "sent");
    expect(sent).toMatchObject({
      variant: "default-soft",
      shape: "rounded",
      size: "sm",
      mode: "plain",
    });
    expect(sent.icon).toBeUndefined();
    expect(sent.class).toBeUndefined();
    for (const state of ["custom", "truncated", "in_chat"]) {
      expect(resolveBadge("assistantContext", state).variant).toBe("default-soft");
    }
    expect(resolveBadge("assistantContext", "not_read")).toMatchObject({
      variant: "default-outline",
      class: expect.stringContaining("border-dotted"),
    });
    expect(resolveBadge("assistantContext", "ghost").class).toContain("border-dashed");
    expect(resolveBadge("assistantContext", "used").variant).toBe("default-outline");
    expect(resolveBadge("assistantContext", "hidden").variant).toBe("default-outline");
  });

  it("falls back to generic engine for unknown value in a known group", () => {
    const r = resolveBadge("alertStatus", "weird");
    expect(r.mode).toBe("dot");
    expect(r.variant).toBe("default-soft");
  });

  it("invoice 'open' is informational (blue), not a warning", () => {
    expect(resolveBadge("invoiceStatus", "open").variant).toBe("blue-soft");
  });

  it("every registry value config has a variant", () => {
    for (const group of Object.values(BADGE_GROUPS)) {
      for (const cfg of Object.values(group.values)) {
        expect(cfg.variant).toBeTruthy();
      }
    }
  });

  it("every registry value key is already normalised", () => {
    for (const [groupName, group] of Object.entries(BADGE_GROUPS)) {
      for (const key of Object.keys(group.values)) {
        expect(
          key,
          `key "${key}" in group "${groupName}" is not normalised (should be "${normalizeKey(key)}")`,
        ).toBe(normalizeKey(key));
      }
    }
  });

  // Legacy `condition_not_satisfied` and current `normal` are the same state,
  // so they must render with the same word — otherwise history rows read
  // differently depending on whether they predate the RunOutcome rename.
  // `normal` carries no explicit label: it falls back to the humanised value,
  // which is the same word the `.normal` key holds.
  it("alert 'condition_not_satisfied' resolves to the Normal label", () => {
    expect(resolveBadge("alertState", "condition_not_satisfied").labelKey).toBe(
      "components.badge.alertState.normal",
    );
    expect(resolveBadge("alertState", "Condition Not Satisfied").labelKey).toBe(
      "components.badge.alertState.normal",
    );
  });

  // The backend's `completed` meant "the alert fired". Rendering it green
  // contradicted both the backend and the timeline's own aggregation.
  it("alert 'completed' is a FIRING state, not a success state", () => {
    const r = resolveBadge("alertState", "completed");
    expect(r.variant).toBe("error-soft");
    expect(r.labelKey).toBe("components.badge.alertState.firing");
  });

  it("alert 'notify_failed' renders as a firing state", () => {
    const r = resolveBadge("alertState", "notify_failed");
    expect(r.variant).toBe("error-soft");
    expect(r.labelKey).toBe("components.badge.alertState.notifyfailed");
  });

  it("alert 'acknowledged' is blue with a person, apart from firing red and muted amber", () => {
    const r = resolveBadge("alertState", "acknowledged");
    expect(r.variant).toBe("blue-soft");
    expect(r.icon).toBe("person");
    expect(r.labelKey).toBe("components.badge.alertState.acknowledged");
  });

  it("an ack event history row is a quiet person badge", () => {
    const r = resolveBadge("alertState", "ack_event");
    expect(r.variant).toBe("default-soft");
    expect(r.icon).toBe("person");
    expect(r.labelKey).toBe("components.badge.alertState.ackevent");
  });

  it("alert 'firing' and 'normal' resolve to opposite tones", () => {
    expect(resolveBadge("alertState", "firing").variant).toBe("error-soft");
    expect(resolveBadge("alertState", "normal").variant).toBe("success-soft");
    expect(resolveBadge("alertState", "succeeded").variant).toBe("success-soft");
  });

  it("pipeline run outcomes support current and legacy trigger vocabularies", () => {
    for (const value of [
      "firing",
      "normal",
      "succeeded",
      "completed",
      "condition_not_satisfied",
      "success",
      "ok",
    ]) {
      expect(resolveBadge("pipelineRunOutcome", value).variant, value).toBe("success-soft");
    }

    for (const value of ["error", "notify_failed", "failed"]) {
      expect(resolveBadge("pipelineRunOutcome", value).variant, value).toBe("error-soft");
    }

    for (const value of ["skipped", "warning"]) {
      expect(resolveBadge("pipelineRunOutcome", value).variant, value).toBe("warning-soft");
    }
  });

  it("pipeline run outcome firing is labelled Succeeded", () => {
    const firing = resolveBadge("pipelineRunOutcome", "firing");
    expect(firing.labelKey).toBe("components.badge.pipelineRunOutcome.succeeded");
    expect(enUS.components.badge.pipelineRunOutcome.succeeded).toBe("Succeeded");
    expect(resolveBadge("pipelineRunOutcome", "succeeded").labelKey).toBe(firing.labelKey);
    expect(resolveBadge("alertState", "firing").labelKey).not.toBe(firing.labelKey);
  });

  it("resolves the groups added in the OTag type/value sweep", () => {
    expect(resolveBadge("billingTag", "discount").variant).toBe("primary-soft");
    expect(resolveBadge("billingTag", "subscribed").variant).toBe("primary-soft");

    expect(resolveBadge("tabChip", "active").variant).toBe("primary");
    expect(resolveBadge("tabChip", "inactive").variant).toBe("default");

    expect(resolveBadge("userStatus", "invited").variant).toBe("warning-soft");
    expect(resolveBadge("userStatus", "invited").label).toBe("Invited");

    expect(resolveBadge("evalBadge", "weakest").variant).toBe("warning");
    expect(resolveBadge("evalBadge", "template").variant).toBe("primary-outline");

    expect(resolveBadge("featureStatus", "enabled").variant).toBe("success");
    expect(resolveBadge("featureStatus", "disabled").variant).toBe("error");

    expect(resolveBadge("toolMeta", "tool").variant).toBe("warning");
    expect(resolveBadge("toolMeta", "callid").variant).toBe("default");

    expect(resolveBadge("exampleChip", "dim").variant).toBe("primary");
    expect(resolveBadge("exampleChip", "value").variant).toBe("success");

    expect(resolveBadge("reportTag", "png").variant).toBe("primary-outline");
    expect(resolveBadge("reportTag", "preview").variant).toBe("default-outline");
  });

  it("correlationChip: overflow plain, subject amber-outline WITH dot, md", () => {
    expect(resolveBadge("correlationChip", "overflow").variant).toBe("default-soft");
    expect(resolveBadge("correlationChip", "overflow").dot).toBe(false);
    expect(resolveBadge("correlationChip", "subject").variant).toBe("amber-outline");
    expect(resolveBadge("correlationChip", "subject").dot).toBe(true);
    expect(resolveBadge("correlationChip", "subject").size).toBe("md");
  });

  it("wildcardChip is a bare sm shell (colour comes from a dynamic class)", () => {
    expect(resolveBadge("wildcardChip", "anything").variant).toBe("default");
    expect(resolveBadge("wildcardChip", "anything").size).toBe("sm");
  });

  it("resolves the per-value additions (fieldTag / countChip / logsResultChip)", () => {
    expect(resolveBadge("fieldTag", "primary").variant).toBe("primary");
    expect(resolveBadge("fieldTag", "primarysoft").variant).toBe("primary-soft");
    expect(resolveBadge("countChip", "errorstrong").variant).toBe("error");
    expect(resolveBadge("logsResultChip", "error").variant).toBe("error-soft");
    expect(resolveBadge("logsResultChip", "error").shape).toBe("rounded");
  });
});

describe("aiMode", () => {
  it("renders consent-required as a warning instead of free usage", () => {
    const result = resolveBadge("aiMode", "consent_required");
    expect(result.variant).toBe("warning-soft");
    expect(result.labelKey).toBe("paidUsage.modeConsentRequired");
  });

  it("does not label an unknown backend mode as free usage", () => {
    const result = resolveBadge("aiMode", "future_mode");
    expect(result.variant).toBe("default-soft");
    expect(result.labelKey).toBe("paidUsage.modeUnknown");
  });
});

// "waiting" is the status every anomaly config carries until its first model
// trains. Without a registry entry it fell through to genericEntry, whose label
// is humanize() — English in every locale, and unstyled.
describe("alertStatus: waiting", () => {
  it("resolves from the registry, not the humanize fallback", () => {
    const r = resolveBadge("alertStatus", "waiting");
    expect(r.labelKey).toBe("components.badge.alertStatus.waiting");
    expect(r.variant).toBe("default-soft");
  });
});

describe("slackInstallStatus", () => {
  it("AC-12.4 maps every installation status to a coloured, translated badge", () => {
    const expected = {
      healthy: "success-soft",
      degraded: "warning-soft",
      pending: "blue-soft",
      revoked: "error-soft",
    };
    for (const [status, variant] of Object.entries(expected)) {
      const r = resolveBadge("slackInstallStatus", status);
      expect(r.variant).toBe(variant);
      expect(r.labelKey).toBe(`components.badge.slackInstallStatus.${status}`);
    }
  });
});

describe("hookRunStatus", () => {
  it("maps every stored run status to a coloured, translated dot pill", () => {
    const expected = {
      queued: ["warning-soft", "workflow.history.statusQueued"],
      running: ["blue-soft", "workflow.history.statusRunning"],
      succeeded: ["success-soft", "workflow.history.success"],
      failed: ["error-soft", "workflow.history.failed"],
      expired: ["default-soft", "workflow.history.statusExpired"],
    };
    for (const [status, [variant, labelKey]] of Object.entries(expected)) {
      const r = resolveBadge("hookRunStatus", status);
      expect(r.variant).toBe(variant);
      expect(r.labelKey).toBe(labelKey);
      expect(r.mode).toBe("dot");
      expect(r.shape).toBe("pill");
    }
  });
});

describe("autoresolveRunState", () => {
  it("shows a run that waits for the incident's analysis like the other live states", () => {
    const waiting = resolveBadge("autoresolveRunState", "waiting_analysis");

    expect(waiting.labelKey).toBe("autoresolve.state.waitingAnalysis");
    expect(enUS.autoresolve.state.waitingAnalysis).toBe("Waits for the incident analysis");
    expect(waiting.variant).toBe(resolveBadge("autoresolveRunState", "investigating").variant);
  });
});

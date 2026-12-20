// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { describe, expect, it } from "vitest";
import i18n from "@/locales";
import {
  NOTIFICATION_KINDS,
  asNotificationKind,
  isGenericWebhook,
  kindsSkippingLimited,
  limitedKinds,
  limitedNoteText,
  resolveEffectiveTemplate,
  sendsLegacyPayload,
  sentTemplatesText,
  templateFitsTransport,
  type ResolvableTemplate,
  type TemplateSource,
} from "./notificationKinds";

describe("limitedKinds", () => {
  it("returns [] for an empty, missing or all-six list", () => {
    expect(limitedKinds([])).toEqual([]);
    expect(limitedKinds(undefined)).toEqual([]);
    expect(limitedKinds(null)).toEqual([]);
    expect(limitedKinds([...NOTIFICATION_KINDS].reverse())).toEqual([]);
  });

  it("returns two stored kinds in the fixed kind order", () => {
    expect(limitedKinds(["downtime", "synthetics"])).toEqual(["synthetics", "downtime"]);
  });

  it("drops unknown values, and a list of only unknown values is not limited", () => {
    expect(limitedKinds(["bogus", "anomaly"])).toEqual(["anomaly"]);
    expect(limitedKinds(["bogus"])).toEqual([]);
  });
});

describe("kindsSkippingLimited and limitedNoteText", () => {
  const t = i18n.global.t as any;

  it("names the kinds that skip a limited template, never alert", () => {
    expect(kindsSkippingLimited(["synthetics", "downtime"])).toEqual([
      "incident",
      "anomaly",
      "on_call",
    ]);
    expect(kindsSkippingLimited([])).toEqual([]);
  });

  it("writes the note with the stored and the skipped kinds", () => {
    const note = limitedNoteText(["synthetics", "downtime"], t);
    expect(note).toContain("Limited to Synthetics and Downtime");
    expect(note).toContain("Incident, Anomaly, and On-call");
    expect(note).toContain("prebuilt_default");
  });

  it("uses the alert-only note when every other kind is stored", () => {
    const note = limitedNoteText(["anomaly", "incident", "synthetics", "downtime", "on_call"], t);
    expect(note).toContain("Alert messages on its destinations still use this template.");
    expect(note).not.toContain("prebuilt_default");
  });
});

describe("asNotificationKind", () => {
  it("parses a known kind and rejects anything else", () => {
    expect(asNotificationKind("anomaly")).toBe("anomaly");
    expect(asNotificationKind("bogus")).toBeUndefined();
    expect(asNotificationKind(["anomaly"])).toBeUndefined();
    expect(asNotificationKind(undefined)).toBeUndefined();
  });
});

describe("templateFitsTransport", () => {
  it("matches a Custom template only to its own transport", () => {
    expect(templateFitsTransport("http", "http")).toBe(true);
    expect(templateFitsTransport("http", "email")).toBe(false);
    expect(templateFitsTransport("email", "email")).toBe(true);
    expect(templateFitsTransport("sns", "http")).toBe(false);
  });
});

describe("resolveEffectiveTemplate", () => {
  const templates: ResolvableTemplate[] = [
    { name: "hook_all", kind: "custom", type: "http", applies_to: [] },
    { name: "hook_alert", kind: "custom", type: "http", applies_to: ["alert"] },
    { name: "mail", kind: "custom", type: "email", applies_to: [] },
    { name: "card", kind: "content", applies_to: [] },
    { name: "prebuilt_slack", kind: "content", isPrebuilt: true, applies_to: [] },
  ];
  const resolve = (
    kind: any,
    override: string | null,
    destination: { type?: string; template?: string | null },
  ) => resolveEffectiveTemplate({ kind, override, destination, templates });

  it("takes the override when it fits the destination", () => {
    expect(resolve("anomaly", "hook_all", { type: "http", template: "card" })).toEqual({
      name: "hook_all",
      source: "explicit",
    });
  });

  it("skips an override that does not fit and keeps the destination template", () => {
    expect(resolve("anomaly", "mail", { type: "http", template: "card" })).toEqual({
      name: "card",
      source: "destination",
    });
  });

  it("falls to the built-in default when the destination template does not apply to the kind", () => {
    expect(resolve("anomaly", null, { type: "http", template: "hook_alert" })).toEqual({
      name: null,
      source: "compiled",
    });
  });

  it("skips a prebuilt destination template for other kinds but keeps it for alerts", () => {
    expect(resolve("synthetics", null, { type: "http", template: "prebuilt_slack" })).toEqual({
      name: null,
      source: "compiled",
    });
    expect(resolve("alert", null, { type: "http", template: "prebuilt_slack" })).toEqual({
      name: "prebuilt_slack",
      source: "destination",
    });
  });

  it("never reports an org default, even for a template still flagged as the old default", () => {
    const legacy = [...templates, { name: "legacy", kind: "content", isDefault: true }];
    for (const kind of ["alert", "incident", "anomaly"] as const) {
      expect(
        resolveEffectiveTemplate({
          kind,
          override: null,
          destination: { type: "http" },
          templates: legacy,
        }),
      ).toEqual({ name: null, source: "compiled" });
    }
  });
});

describe("sentTemplatesText", () => {
  const t = i18n.global.t as any;

  it("still labels a stored org_default row and passes an unknown source through", () => {
    expect(
      sentTemplatesText(
        [
          { destination: "slack", template_name: "card", template_source: "org_default" },
          { destination: "hook", template_name: "", template_source: "something_new" },
        ],
        t,
      ),
    ).toBe("slack: card (org default), hook: something_new");
  });
});

describe("sendsLegacyPayload (the server's legacy_body)", () => {
  const hook = { type: "http" };

  it("keeps the kind's JSON on a generic webhook with only the built-in message", () => {
    for (const kind of ["anomaly", "synthetics", "on_call", "downtime"] as const) {
      expect(sendsLegacyPayload({ kind, destination: hook, source: "compiled" })).toBe(true);
    }
  });

  it("renders once a user template applies, and never for alerts or incidents", () => {
    expect(sendsLegacyPayload({ kind: "anomaly", destination: hook, source: "explicit" })).toBe(
      false,
    );
    expect(sendsLegacyPayload({ kind: "anomaly", destination: hook, source: "destination" })).toBe(
      false,
    );
    expect(sendsLegacyPayload({ kind: "alert", destination: hook, source: "compiled" })).toBe(
      false,
    );
    expect(sendsLegacyPayload({ kind: "incident", destination: hook, source: "compiled" })).toBe(
      false,
    );
  });

  it("follows payload_format over the template source", () => {
    const legacy = (payload_format: string, source: TemplateSource) =>
      sendsLegacyPayload({
        kind: "anomaly",
        destination: { type: "http", metadata: { payload_format } },
        source,
      });
    expect(legacy("rendered", "compiled")).toBe(false);
    expect(legacy("legacy", "explicit")).toBe(true);
    expect(legacy("", "compiled")).toBeUndefined();
  });

  it("leaves named channels, Jira, email, SNS and Slack app destinations out", () => {
    for (const destination of [
      { type: "http", destination_type_name: "slack" },
      { type: "http", destination_type_name: "pagerduty" },
      { type: "http", destination_type_name: "jira" },
      { type: "http", metadata: { render_format: "teams_adaptivecard" } },
      { type: "email" },
      { type: "sns" },
      { type: "slack_app" },
      {},
    ]) {
      expect(sendsLegacyPayload({ kind: "anomaly", destination, source: "compiled" })).toBe(false);
    }
  });

  it("treats custom-like types and a webhook render_format as generic webhooks", () => {
    expect(isGenericWebhook({ type: "http", destination_type_name: "openobserve" })).toBe(true);
    expect(isGenericWebhook({ type: "http", destination_type_name: "splunk" })).toBe(true);
    expect(
      isGenericWebhook({
        type: "http",
        destination_type_name: "slack",
        metadata: { render_format: "webhook" },
      }),
    ).toBe(true);
    expect(
      isGenericWebhook({
        type: "http",
        destination_type_name: "custom",
        metadata: { render_format: "auto" },
      }),
    ).toBe(true);
  });
});

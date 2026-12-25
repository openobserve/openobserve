// Copyright 2026 OpenObserve Inc.
//
// Validation for SecurityIntelFeedDialog.vue, with the server's limits. Numbers arrive as strings and are coerced at submit.

import { z } from "zod";
import { raw, type I18nText } from "@/types/i18n";
import {
  FEED_KINDS,
  FEED_SEVERITIES,
  FEED_TLPS,
  type Feed,
  type FeedInput,
  type FeedKind,
} from "@/services/securityIntelFeeds";

type Translate = (key: string, named?: Record<string, unknown>) => string;

export const MIN_CADENCE_MINUTES = 15;
export const MAX_CADENCE_MINUTES = 10_080;
export const DEFAULT_CADENCE_MINUTES = 60;
export const DEFAULT_JITTER_MINUTES = 5;
export const SECRET_REFERENCE = "{{secrets.";

// Product names have one correct form worldwide, so they stay out of the locale catalogue.
export const FEED_KIND_LABELS: Record<FeedKind, I18nText> = {
  taxii21: raw("TAXII 2.1"),
  misp: raw("MISP"),
  otx: raw("AlienVault OTX"),
  threatfox: raw("abuse.ch ThreatFox"),
  urlhaus: raw("abuse.ch URLhaus"),
  feodo: raw("abuse.ch Feodo Tracker"),
  cisa_kev: raw("CISA KEV"),
};

export const FEED_TLP_LABELS: Record<Feed["tlp"], I18nText> = {
  clear: raw("TLP:CLEAR"),
  green: raw("TLP:GREEN"),
  amber: raw("TLP:AMBER"),
  "amber+strict": raw("TLP:AMBER+STRICT"),
  red: raw("TLP:RED"),
};

/** What each source expects: the header its API key travels in, its public URL and a reference example. */
export const FEED_KIND_DEFAULTS: Record<
  FeedKind,
  { header: string; url: string; example: string }
> = {
  taxii21: { header: "Authorization", url: "", example: "Bearer {{secrets.TAXII_TOKEN}}" },
  misp: { header: "Authorization", url: "", example: "{{secrets.MISP_KEY}}" },
  otx: {
    header: "X-OTX-API-KEY",
    url: "https://otx.alienvault.com",
    example: "{{secrets.OTX_KEY}}",
  },
  threatfox: {
    header: "Auth-Key",
    url: "https://threatfox.abuse.ch/export/csv/recent/",
    example: "{{secrets.ABUSECH_KEY}}",
  },
  urlhaus: {
    header: "Auth-Key",
    url: "https://urlhaus.abuse.ch/downloads/csv_recent/",
    example: "{{secrets.ABUSECH_KEY}}",
  },
  feodo: {
    header: "Auth-Key",
    url: "https://feodotracker.abuse.ch/downloads/ipblocklist.csv",
    example: "{{secrets.ABUSECH_KEY}}",
  },
  cisa_kev: {
    header: "",
    url: "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json",
    example: "{{secrets.CISA_KEY}}",
  },
};

// RFC 9110 token characters, the only ones a header name may hold.
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

const isWholeNumber = (v: unknown) => /^\d+$/.test(String(v ?? "").trim());

const isHttpUrl = (value: string) => {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
};

export const makeFeedSchema = (t: Translate, takenNames: () => readonly string[] = () => []) =>
  z
    .object({
      name: z.string().trim().min(1, t("siem.intel.feeds.form.nameRequired")),
      kind: z.enum(FEED_KINDS),
      url: z.string().trim(),
      collection: z.string(),
      credentialHeader: z.string(),
      credentialValue: z.string(),
      cadence: z.any(),
      jitter: z.any(),
      enabled: z.boolean(),
      confidence: z.any(),
      severity: z.enum(FEED_SEVERITIES),
      tlp: z.enum(FEED_TLPS),
    })
    .superRefine((val, ctx) => {
      const issue = (path: string, message: string) =>
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
      const name = val.name.trim().toLowerCase();
      if (takenNames().some((n) => n.toLowerCase() === name)) {
        issue("name", t("siem.intel.feeds.form.nameTaken"));
      }
      if (!isHttpUrl(val.url)) issue("url", t("siem.intel.feeds.form.urlInvalid"));
      else if (val.url.includes(SECRET_REFERENCE)) {
        issue("url", t("siem.intel.feeds.form.urlHoldsSecret"));
      }
      const header = val.credentialHeader.trim();
      const secret = val.credentialValue.trim();
      if (header && !HEADER_NAME.test(header)) {
        issue("credentialHeader", t("siem.intel.feeds.form.headerInvalid"));
      }
      if (secret && !header) issue("credentialHeader", t("siem.intel.feeds.form.headerRequired"));
      if (header && !secret) issue("credentialValue", t("siem.intel.feeds.form.valueRequired"));
      if (secret && !secret.includes(SECRET_REFERENCE)) {
        issue(
          "credentialValue",
          t("siem.intel.feeds.form.valueNotReference", { example: "{{secrets.NAME}}" }),
        );
      }
      const cadence = Number(val.cadence);
      const cadenceOk =
        isWholeNumber(val.cadence) &&
        cadence >= MIN_CADENCE_MINUTES &&
        cadence <= MAX_CADENCE_MINUTES;
      if (!cadenceOk) {
        issue(
          "cadence",
          t("siem.intel.feeds.form.cadenceRange", {
            min: MIN_CADENCE_MINUTES,
            max: MAX_CADENCE_MINUTES,
          }),
        );
      }
      const maxJitter = Math.floor((cadenceOk ? cadence : MIN_CADENCE_MINUTES) / 2);
      if (!isWholeNumber(val.jitter) || Number(val.jitter) > maxJitter) {
        issue("jitter", t("siem.intel.feeds.form.jitterRange", { max: maxJitter }));
      }
      if (!isWholeNumber(val.confidence) || Number(val.confidence) > 100) {
        issue("confidence", t("siem.intel.feeds.form.confidenceRange"));
      }
    });

export type FeedFormValues = {
  name: string;
  kind: FeedKind;
  url: string;
  collection: string;
  credentialHeader: string;
  credentialValue: string;
  cadence: string;
  jitter: string;
  enabled: boolean;
  confidence: string;
  severity: Feed["severity"];
  tlp: Feed["tlp"];
};

export const feedDefaults = (feed?: Feed | null): FeedFormValues => {
  const kind = feed?.kind ?? "urlhaus";
  return {
    name: feed?.name ?? "",
    kind,
    url: feed?.url ?? FEED_KIND_DEFAULTS[kind].url,
    collection: feed?.collection ?? "",
    credentialHeader: feed ? (feed.credential?.header ?? "") : FEED_KIND_DEFAULTS[kind].header,
    credentialValue: feed?.credential?.value ?? "",
    cadence: String(feed?.cadence_minutes ?? DEFAULT_CADENCE_MINUTES),
    jitter: String(feed?.jitter_minutes ?? DEFAULT_JITTER_MINUTES),
    enabled: feed?.enabled ?? true,
    confidence: String(feed?.confidence ?? 75),
    severity: feed?.severity ?? "medium",
    tlp: feed?.tlp ?? "clear",
  };
};

/** The request body, with explicit keys; a credential with no value is no credential. */
export function feedPayload(value: FeedFormValues): FeedInput {
  const header = value.credentialHeader.trim();
  const secret = value.credentialValue.trim();
  const collection = value.collection.trim();
  return {
    name: value.name.trim(),
    kind: value.kind,
    url: value.url.trim(),
    collection: value.kind === "taxii21" && collection ? collection : null,
    credential: header && secret ? { header, value: secret } : null,
    cadence_minutes: Number(value.cadence),
    jitter_minutes: Number(value.jitter),
    enabled: value.enabled,
    confidence: Number(value.confidence),
    severity: value.severity,
    tlp: value.tlp,
  };
}

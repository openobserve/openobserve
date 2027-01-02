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

import { liveQuery } from "@/components/autoobserve/v2/autoobserveRoute";
import type { RouteLocationRaw } from "vue-router";
import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";
import type {
  AutoObserveCell,
  AutoObserveCellState,
  AutoObserveCoverageRow,
  AutoObserveEvidence,
  AutoObserveQuality,
  AutoObserveQuietReason,
  AutoObserveIncidentItem,
  AutoObserveIncidentMember,
  AutoObserveServiceFindingKind,
  AutoObserveSuggestion,
} from "@/services/autoobserve";
import { NAMES_SHOWN, formatWhen, placeLabels, placeOf } from "../live/liveCopy";
import { pageOutcomeCopy, type PageTone } from "../live/incidentsCopy";
import {
  heartbeatAlert,
  noDataAlert,
  sourceNoDataAlert,
} from "@/utils/alerts/prefill/fromAutoObserve";
import { draftTarget } from "./targets/alertDraft";
import { logsForSources } from "./targets/logsTargets";
import { notifyOf, teamOf } from "./targets/ownership";
import { wasPassed, type BulkKind, type BulkRow } from "./bulk/useBulkReview";
import { addedNote, serviceKeyOf, useRecentlyCreated } from "./bulk/useRecentlyCreated";
import { noMatchLine } from "./bulk/bulkCopy";
import { knownMatch, knownRate } from "./targets/scopeMatch";
import { serviceFieldKey, type ServiceScope } from "./bulk/bulkTargets";
import { insightCtaLabel, type AiFinding, type CtaAction } from "./insightCta";
import {
  destinationsTarget,
  type InsightCta,
  type InsightTarget,
  type InsightTone,
  type InsightZone,
  type TypedAction,
  windowText,
} from "./insightCopy";

/** What the page already holds that a CTA can prefill from: the coverage rows with each service's streams. */
export interface CtaContext {
  rows?: AutoObserveCoverageRow[];
  quality?: AutoObserveQuality | null;
  /** Each service's own name fields per stream, from `serviceFieldsOf`. */
  serviceFields?: ReadonlyMap<string, readonly string[]>;
}

/** A kind's own copy and actions; a field left out keeps what the list row already says. */
export interface KindCopy {
  chip?: { label: I18nText; tone: InsightTone };
  headline?: I18nText;
  why: I18nText | null;
  whyDetail: I18nText | null;
  next: I18nText | null;
  cta: InsightCta | null;
  secondary: InsightCta[];
  ai: AiFinding | null;
  /** The card's one line under its actions when it has no CTA to carry one. */
  note?: I18nText | null;
}

/** Who a paged finding reached; `routing` asks for the on-call routing CTA. */
export interface PageLine {
  tone: PageTone;
  text: I18nText;
  routing: boolean;
  /** The incident whose page covers this one. */
  coveredBy?: string;
}

/** A paged finding's own lines: a grouped headline, who was paged, why and next. */
export interface PagedFindingCopy {
  headline: I18nText | null;
  page: PageLine | null;
  why: I18nText | null;
  next: I18nText | null;
}

type GapClass = "errors" | "latency" | "absence";

// Standard view has nothing to say about these yet (Q6), so they never render there.
export const HIDDEN_KINDS: ReadonlySet<string> = new Set(["protect_evidence"]);

const GAP_CLASSES: GapClass[] = ["errors", "latency", "absence"];

/** Six or more coverage gaps fold into one card, so a long rail never repeats one sentence per service. */
export const GAP_GROUP_AT = 6;

const NO_DATA_MINUTES = 15;
// Names the coverage Add alert batch, so only its own reviews move it on.
const COVERAGE_BATCH = "coverage-gaps";

const recently = useRecentlyCreated();

const str = (value: unknown) => (typeof value === "string" ? value : "");
const num = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const count = (value: number, locale: string): I18nText =>
  raw(new Intl.NumberFormat(locale).format(Math.round(value)));

const listOf = (locale: string, items: string[], type: "conjunction" | "disjunction") =>
  raw(new Intl.ListFormat(locale, { type }).format(items));

const timeText = (micros: number, zone: InsightZone): I18nText =>
  raw(
    new Intl.DateTimeFormat(zone.locale, {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: zone.timeZone,
    }).format(micros / 1000),
  );

const ctaOf = (
  t: TranslateFn,
  action: CtaAction,
  target: InsightTarget,
  note: I18nText | null = null,
  key: string = action,
): InsightCta => ({ key, action, label: insightCtaLabel(t, action), target, note });

const serviceOf = (s: AutoObserveSuggestion): string =>
  str(s.evidence.service_name) ||
  s.subject.key_dims.service_name ||
  s.subject.key_dims.entity_id ||
  "";

const cellsOf = (s: AutoObserveSuggestion) =>
  (s.evidence.cells ?? {}) as Partial<Record<GapClass, AutoObserveCell>>;

const labelled = new WeakMap<AutoObserveCoverageRow[], TranslateFn>();
const rowLabel = new WeakMap<AutoObserveCoverageRow, string>();

// Drafts carry the coverage page's own label, so review and Add alert name a service as the map does.
const labelRows = (t: TranslateFn, rows: AutoObserveCoverageRow[]) => {
  if (labelled.get(rows) === t) return;
  placeLabels(t, rows.map(placeOf)).forEach((label, i) => rowLabel.set(rows[i], label));
  labelled.set(rows, t);
};

const rowOf = (
  t: TranslateFn,
  s: AutoObserveSuggestion,
  ctx: CtaContext,
): AutoObserveCoverageRow | null => {
  const rows = ctx.rows ?? [];
  labelRows(t, rows);
  const dims = s.subject.key_dims;
  // The entity id names one coverage row; a name alone also matches its namesakes in other namespaces.
  const byId = dims.entity_id ? rows.find((r) => r.service_id === dims.entity_id) : undefined;
  if (byId) return byId;
  const service = serviceOf(s);
  const cluster = dims.k8s_cluster_name ?? null;
  const namespace = dims.k8s_namespace_name ?? null;
  const matches = rows.filter(
    (r) =>
      r.service_name === service &&
      (!cluster || r.cluster === cluster) &&
      (!namespace || r.namespace === namespace),
  );
  const exact = matches.find(
    (r) => (r.cluster ?? null) === cluster && (r.namespace ?? null) === namespace,
  );
  return exact ?? matches[0] ?? null;
};

const streamOf = (row: AutoObserveCoverageRow, type: string) =>
  row.streams.find((s) => s.type === type) ?? null;

// Errors and no-data read rows, so a logs stream comes first and traces stand in when there are no logs.
const rowStream = (row: AutoObserveCoverageRow) => streamOf(row, "logs") ?? streamOf(row, "traces");

// Latency reads spans; errors and no-data read the row stream.
const draftStream = (row: AutoObserveCoverageRow, kind: BulkKind) =>
  kind === "latency" ? streamOf(row, "traces")! : rowStream(row)!;

type ServiceFields = ReadonlyMap<string, readonly string[]> | undefined;

const scopeOf = (
  row: AutoObserveCoverageRow,
  stream: { type: string; name: string },
  fields?: ServiceFields,
) => {
  const serviceFields = fields?.get(serviceFieldKey(row.service_name, stream));
  return {
    service: row.service_name,
    ...(rowLabel.has(row) ? { label: rowLabel.get(row) } : {}),
    cluster: row.cluster,
    namespace: row.namespace,
    stream,
    ...(serviceFields?.length ? { serviceFields } : {}),
  };
};

/** The stream's rows an hour that name this service, once the probe counted them; a shared stream's total overstates it. */
const trafficOf = (
  s: AutoObserveSuggestion,
  row: AutoObserveCoverageRow | null,
  fields?: ServiceFields,
): number | null => {
  const stream = row ? rowStream(row) : null;
  const probed = row && stream ? knownRate(s.org, scopeOf(row, stream, fields)) : undefined;
  return probed ?? num(s.evidence.traffic_per_hour);
};

/** The service's own alerts coverage matched on any check, including ones that lost to another monitor. */
const alertIdsOf = (row: AutoObserveCoverageRow): string[] => {
  const evidence = Object.values(row.cells).flatMap((c) => c?.all_evidence ?? c?.evidence ?? []);
  const ids = evidence.filter((e) => e.monitor_kind === "alert").map((e) => e.monitor_id);
  return [...new Set(ids)].sort();
};

// Drafts start in the org default folder; the review list fills team and destination from the service's own alerts.
const ownership = (service: string) => ({
  team: teamOf(service, []),
  notify: notifyOf(service, []),
});

const serviceRoute = (s: AutoObserveSuggestion): InsightTarget => ({
  type: "route",
  to: {
    name: "autoobserve",
    query: liveQuery({ org_identifier: s.org, page: "coverage", service: serviceOf(s) }),
  },
});

const DRAFT_ORDER: BulkKind[] = ["errors", "latency", "no_data"];

/** The alerts a gap service needs drafted: errors and no-data on its rows, latency on its traces. */
const allDraftsOf = (row: AutoObserveCoverageRow, missing: GapClass[]): BulkKind[] => {
  if (!rowStream(row)) return [];
  const kinds: BulkKind[] = [];
  if (missing.includes("errors")) kinds.push("errors");
  if (missing.includes("latency") && streamOf(row, "traces")) kinds.push("latency");
  if (missing.includes("absence")) kinds.push("no_data");
  return DRAFT_ORDER.filter((k) => kinds.includes(k));
};

interface DraftSplit {
  open: BulkKind[];
  added: BulkKind[];
  /** Drafts whose filter keeps none of their stream's rows, so the alert could never fire. */
  unmatched: BulkKind[];
}

const NO_DRAFTS: DraftSplit = { open: [], added: [], unmatched: [] };

/** A service's drafts split into those still to add, those added here that no pass has counted yet, and those that match no rows. */
const draftsOf = (
  org: string,
  row: AutoObserveCoverageRow,
  missing: GapClass[],
  fields?: ServiceFields,
): DraftSplit => {
  const key = serviceKeyOf(org, row.service_name, row.cluster, row.namespace);
  const all = allDraftsOf(row, missing);
  const added = all.filter((kind) => recently.has(key, kind));
  const unmatched = all.filter(
    (kind) =>
      !added.includes(kind) &&
      knownMatch(org, scopeOf(row, draftStream(row, kind), fields)) === "none",
  );
  const open = all.filter((kind) => !added.includes(kind) && !unmatched.includes(kind));
  return { open, added, unmatched };
};

const addedChip = (t: TranslateFn): NonNullable<KindCopy["chip"]> => ({
  label: t("autoobserveLive.cell.added"),
  tone: "info",
});

const bulkKey = (row: AutoObserveCoverageRow, kind: BulkKind): string =>
  `${row.service_id}:${kind}`;

const bulkRow = (row: AutoObserveCoverageRow, kind: BulkKind, fields?: ServiceFields): BulkRow => ({
  key: bulkKey(row, kind),
  kind,
  scope: scopeOf(row, draftStream(row, kind), fields),
  usually: null,
  ...ownership(row.service_name),
  ...(alertIdsOf(row).length ? { alertIds: alertIdsOf(row) } : {}),
  ...(kind === "latency" ? { inputs: { durationField: "duration", p95Ms: null } } : {}),
});

const addOne = (
  t: TranslateFn,
  row: AutoObserveCoverageRow,
  fields?: ServiceFields,
): InsightCta | null => {
  const stream = rowStream(row);
  const own = ownership(row.service_name);
  const target = stream
    ? draftTarget(scopeOf(row, stream, fields), (s) => noDataAlert(s, own), own.team.folderId)
    : null;
  return target ? ctaOf(t, "addAlert", target, t("insight.note.addAlert")) : null;
};

const draftCta = (
  t: TranslateFn,
  row: AutoObserveCoverageRow,
  drafts: BulkKind[],
  fields?: ServiceFields,
) => {
  if (drafts.length === 1 && drafts[0] === "no_data") return addOne(t, row, fields);
  const rows = drafts.map((kind) => bulkRow(row, kind, fields));
  return ctaOf(
    t,
    drafts.length === 1 ? "addAlert" : "reviewAndAddAlerts",
    {
      type: "bulk",
      request: {
        kind: drafts[0],
        rows,
        title: String(insightCtaLabel(t, "reviewAndAddAlerts")),
      },
    },
    drafts.length === 1
      ? t("insight.note.addAlert")
      : t("insight.note.reviewAndAdd", { count: drafts.length }, drafts.length),
  );
};

const trafficWhy = (
  t: TranslateFn,
  locale: string,
  traffic: number | null,
  key: "handles" | "usually",
): string => {
  return traffic === null
    ? ""
    : ` ${t(`insight.kind.traffic.${key}`, { count: count(traffic, locale) })}`;
};

const QUIET_HEADLINE: Record<AutoObserveQuietReason | "unknown", I18nKey> = {
  alerting_off: "insight.kind.coverage_gap.headlineAlertsOff",
  no_destination: "insight.kind.coverage_gap.headlineNotifiesNoOne",
  undeliverable: "insight.kind.coverage_gap.headlineNotifiesNoOne",
  unknown: "insight.kind.coverage_gap.headlineQuiet",
};

const MONITOR_WORD: Record<string, I18nKey> = {
  anomaly_detector: "insight.kind.monitorKind.anomaly_detector",
  alert: "insight.kind.monitorKind.alert",
  slo: "insight.kind.monitorKind.slo",
};

const monitorWord = (t: TranslateFn, kind: string | undefined): I18nText =>
  t(MONITOR_WORD[kind ?? ""] ?? "insight.kind.monitorKind.other");

/** The quiet monitor a gap's silent cells name, and the detector to open when its alerts are off. */
const silentMonitor = (
  evidence: AutoObserveEvidence[],
): {
  reason: AutoObserveQuietReason | undefined;
  kind: string;
  open: AutoObserveEvidence | null;
} | null => {
  if (!evidence.length) return null;
  const named = evidence.find((e) => e.quiet_reason) ?? evidence[0];
  const reason = named.quiet_reason;
  const open =
    reason === "alerting_off"
      ? (evidence.find((e) => e.quiet_reason === reason && e.monitor_kind === "anomaly_detector") ??
        null)
      : null;
  return { reason, kind: named.monitor_kind, open };
};

const detectorTarget = (org: string, monitor: AutoObserveEvidence): InsightTarget => ({
  type: "route",
  to: {
    name: "editAnomalyDetection",
    params: { anomaly_id: monitor.monitor_id },
    query: { org_identifier: org },
  },
});

const classWords = (t: TranslateFn, missing: GapClass[], form: "why" | "ai") =>
  missing.map((c) => String(t(`insight.kind.classes.${form}.${c}`)));

const gapCopy = (
  t: TranslateFn,
  zone: InsightZone,
  s: AutoObserveSuggestion,
  ctx: CtaContext,
): KindCopy => {
  const service = serviceOf(s);
  const cells = cellsOf(s);
  const missing = GAP_CLASSES.filter((c) => cells[c]?.state !== "covered");
  const silent = missing.filter((c) => cells[c]?.state === "silent");
  const row = rowOf(t, s, ctx);
  const split = row
    ? draftsOf(
        s.org,
        row,
        missing.filter((c) => !silent.includes(c)),
        ctx.serviceFields,
      )
    : NO_DRAFTS;
  const quiet = silentMonitor(silent.flatMap((c) => cells[c]?.evidence ?? []));
  const drafts = split.open;
  // Every draft was just added, so the card says so instead of offering them again.
  const added = !drafts.length && split.added.length > 0;
  const traces = row ? !!streamOf(row, "traces") : true;
  const latencyBlocked = missing.includes("latency") && !traces;
  const stream = row ? rowStream(row) : null;
  const traffic = trafficOf(s, row, ctx.serviceFields);
  const unwatched = missing.filter((c) => !silent.includes(c));
  const detail = gapDetail(t, missing, latencyBlocked, service, cells);
  // A check whose detector is quiet has an alert, so only the checks with none are "no alert".
  const why = unwatched.length
    ? raw(
        `${t("insight.kind.coverage_gap.why", { classes: listOf(zone.locale, classWords(t, unwatched, "why"), "disjunction") })}${trafficWhy(t, zone.locale, traffic, "handles")}`,
      )
    : detail;
  const nextParts = [
    drafts.length
      ? String(t("insight.kind.coverage_gap.next", { count: drafts.length }, drafts.length))
      : "",
    latencyBlocked ? String(t("insight.kind.coverage_gap.needsTraces")) : "",
    row && split.unmatched.length
      ? String(
          noMatchLine(t, draftStream(row, split.unmatched[0]).name, rowLabel.get(row) ?? service),
        )
      : "",
  ].filter(Boolean);
  const detector = quiet?.open ? ctaOf(t, "openAlert", detectorTarget(s.org, quiet.open)) : null;
  const cta = added
    ? null
    : row && drafts.length
      ? draftCta(t, row, drafts, ctx.serviceFields)
      : (detector ?? ctaOf(t, "openService", serviceRoute(s)));
  const secondary = [
    ...(detector && cta !== detector ? [detector] : []),
    ...(cta?.action === "openService" ? [] : [ctaOf(t, "openService", serviceRoute(s))]),
    ...(latencyBlocked ? [setUpTraces(t, s)] : []),
  ];
  return {
    chip: added ? addedChip(t) : { label: t("insight.kind.chip.notWatched"), tone: "gap" },
    headline: quiet
      ? t(QUIET_HEADLINE[quiet.reason ?? "unknown"], {
          service: raw(service),
          monitor: monitorWord(t, quiet.kind),
        })
      : t("insight.kind.coverage_gap.headline", { service: raw(service) }),
    why,
    whyDetail: detail,
    next: !added && nextParts.length ? raw(nextParts.join(" ")) : null,
    cta,
    note: added ? addedNote(t, split.added.length) : null,
    secondary,
    ai: {
      kind: s.kind,
      subject: service,
      request: raw(
        [
          t("insight.ai.coverage_gap.ask", {
            service: raw(service),
            classes: listOf(zone.locale, classWords(t, missing, "ai"), "disjunction"),
          }),
          traffic !== null && stream
            ? t("insight.ai.coverage_gap.volume", {
                count: count(traffic, zone.locale),
                stream: raw(stream.name),
              })
            : "",
          t("insight.ai.coverage_gap.draft"),
        ]
          .filter(Boolean)
          .join(" "),
      ),
      facts: [
        ["Service", service],
        ["Coverage gap", missing.join(", ")],
        ...(traffic !== null
          ? ([["Events an hour", String(Math.round(traffic))]] as [string, string][])
          : []),
        ...(stream ? ([["Stream", `${stream.type}/${stream.name}`]] as [string, string][]) : []),
      ],
    },
  };
};

const gapDetail = (
  t: TranslateFn,
  missing: GapClass[],
  latencyBlocked: boolean,
  service: string,
  cells: Partial<Record<GapClass, AutoObserveCell>>,
): I18nText =>
  raw(
    missing
      .map((c) => {
        const check = t(`insight.kind.classes.name.${c}`);
        if (c === "latency" && latencyBlocked)
          return t("insight.kind.detail.cantMeasure", { check, service: raw(service) });
        if (cells[c]?.state !== "silent") return t("insight.kind.detail.noAlert", { check });
        const off = cells[c]?.evidence.some((e) => e.quiet_reason === "alerting_off");
        return t(off ? "insight.kind.detail.alertsOff" : "insight.kind.detail.notifiesNoOne", {
          check,
          monitor: monitorWord(t, cells[c]?.evidence[0]?.monitor_kind),
        });
      })
      .join(" "),
  );

const setUpTraces = (t: TranslateFn, s: AutoObserveSuggestion): InsightCta =>
  ctaOf(
    t,
    "setUpData",
    { type: "route", to: { name: "ingestion", query: { org_identifier: s.org } } },
    null,
    "setUpTraces",
  );

const monitorOf = (cell: AutoObserveCell | undefined) => cell?.evidence?.[0] ?? null;

const noDataAi = (t: TranslateFn, zone: InsightZone, s: AutoObserveSuggestion): AiFinding => {
  const service = serviceOf(s);
  const traffic = num(s.evidence.traffic_per_hour);
  return {
    kind: s.kind,
    subject: service,
    request: raw(
      [
        t("insight.ai.no_data.ask", { service: raw(service), minutes: NO_DATA_MINUTES }),
        traffic !== null
          ? t("insight.ai.no_data.volume", { count: count(traffic, zone.locale) })
          : "",
      ]
        .filter(Boolean)
        .join(" "),
    ),
    facts: [
      ["Service", service],
      ...(traffic !== null
        ? ([["Events an hour", String(Math.round(traffic))]] as [string, string][])
        : []),
    ],
  };
};

const silentCheckCopy = (
  t: TranslateFn,
  s: AutoObserveSuggestion,
  monitor: NonNullable<ReturnType<typeof monitorOf>>,
): KindCopy => {
  const service = serviceOf(s);
  const name = raw(monitor.monitor_name);
  const cta =
    monitor.monitor_kind === "alert"
      ? ctaOf(
          t,
          "chooseWhoGetsNotified",
          destinationsTarget(monitor.monitor_id, monitor.monitor_name),
          t("insight.note.chooseWho"),
        )
      : null;
  return {
    chip: { label: t("insight.kind.chip.notifiesNoOne"), tone: "gap" },
    why: t("insight.kind.no_absence_check.whySilent", { monitor: name, service: raw(service) }),
    whyDetail: null,
    next: t("insight.kind.no_absence_check.nextSilent"),
    cta,
    secondary: [],
    ai: {
      kind: s.kind,
      subject: monitor.monitor_name,
      request: t("insight.ai.silent.ask", { monitor: name }),
      facts: [
        ["Alert", monitor.monitor_name],
        ["Service", service],
      ],
    },
  };
};

const noAbsenceCopy = (
  t: TranslateFn,
  zone: InsightZone,
  s: AutoObserveSuggestion,
  ctx: CtaContext,
): KindCopy => {
  const service = serviceOf(s);
  const cell = cellsOf(s).absence;
  const monitor = monitorOf(cell);
  if (cell?.state === "silent" && monitor) return silentCheckCopy(t, s, monitor);
  const row = rowOf(t, s, ctx);
  const add = row ? addOne(t, row, ctx.serviceFields) : null;
  const params = { service: raw(service), monitor: raw(monitor?.monitor_name ?? "") };
  const lead =
    (cell?.state === "weak" || cell?.state === "blind") && monitor
      ? String(t(`insight.kind.no_absence_check.why_${cell.state}`, params))
      : `${t("insight.kind.no_absence_check.why", params)}${trafficWhy(t, zone.locale, num(s.evidence.traffic_per_hour), "usually")}`;
  return {
    chip: { label: t("insight.kind.chip.missingAlert"), tone: "gap" },
    why: raw(lead),
    whyDetail: null,
    next: t("insight.kind.no_absence_check.next", {
      service: raw(service),
      minutes: NO_DATA_MINUTES,
    }),
    cta: add ?? ctaOf(t, "openService", serviceRoute(s)),
    secondary: add ? [ctaOf(t, "openService", serviceRoute(s))] : [],
    ai: noDataAi(t, zone, s),
  };
};

const reviewOf = (
  t: TranslateFn,
  s: AutoObserveSuggestion,
  actions: TypedAction[],
  action: CtaAction,
  note: I18nText,
): InsightCta | null => {
  const review = actions.find((a) => a.type === "review_alert");
  if (!review || review.type !== "review_alert") return null;
  return ctaOf(
    t,
    action,
    {
      type: "review_alert",
      action: review,
      alertName: str(s.evidence.alert_name) || str(s.evidence.monitor_name),
      findingId: "",
    },
    note,
  );
};

const silentCoverageCopy = (
  t: TranslateFn,
  s: AutoObserveSuggestion,
  actions: TypedAction[],
): Partial<KindCopy> => {
  const monitor = str(s.evidence.monitor_name);
  const review = actions.find((a) => a.type === "review_alert");
  const id = s.subject.key_dims.entity_id;
  // A detector's destinations live in its own editor, so it opens there whatever made it quiet.
  const detector =
    s.subject.kind === "anomaly_detector" && id
      ? ctaOf(t, "openAlert", detectorTarget(s.org, { monitor_id: id } as AutoObserveEvidence))
      : null;
  if (s.evidence.quiet_reason === "alerting_off")
    return {
      chip: { label: t("insight.kind.chip.alertsOff"), tone: "gap" },
      cta: detector,
      ai: {
        kind: s.kind,
        subject: monitor,
        request: t("insight.ai.silent.ask", { monitor: raw(monitor) }),
        facts: [["Alert", monitor]],
      },
    };
  return {
    chip: { label: t("insight.kind.chip.notifiesNoOne"), tone: "gap" },
    cta:
      review?.type === "review_alert"
        ? ctaOf(
            t,
            "chooseWhoGetsNotified",
            destinationsTarget(review.alert_id, str(s.evidence.alert_name) || monitor),
            t("insight.note.chooseWho"),
          )
        : detector,
    ai: {
      kind: s.kind,
      subject: monitor,
      request: t("insight.ai.silent.ask", { monitor: raw(monitor) }),
      facts: [["Alert", monitor]],
    },
  };
};

const LOST_STATE: Partial<Record<AutoObserveCellState, I18nKey>> = {
  silent: "insight.kind.coverage_lost.silent",
  weak: "insight.kind.coverage_lost.weak",
  unmapped: "insight.kind.coverage_lost.weak",
};

/** One sentence per alert that used to cover a lost class, from that alert's state now. */
const lostWhy = (
  t: TranslateFn,
  zone: InsightZone,
  lost: Record<string, { was_covered_by?: string[] }>,
  row: AutoObserveCoverageRow | null,
): I18nText => {
  const cells = Object.values(row?.cells ?? {});
  // Without the row's full evidence an absent alert proves nothing, so the generic line stays.
  if (!cells.some((cell) => cell?.all_evidence)) return t("insight.kind.coverage_lost.why");
  const now = new Map(
    cells.flatMap((cell) => (cell?.all_evidence ?? []).map((e) => [e.monitor_id, e] as const)),
  );
  const ids = [...new Set(Object.values(lost).flatMap((l) => l.was_covered_by ?? []))];
  const lines = ids.map((id) => {
    const e = now.get(id);
    if (!e) return String(t("insight.kind.coverage_lost.removed", { alert: raw(id) }));
    const alert = raw(e.monitor_name || id);
    if (e.state === "blind")
      return String(
        e.last_data_at
          ? t("insight.kind.coverage_lost.blind", {
              alert,
              time: formatWhen(e.last_data_at / 1000, zone.locale, zone.timeZone),
            })
          : t("insight.kind.coverage_lost.blindNever", { alert }),
      );
    const key = LOST_STATE[e.state];
    return key ? String(t(key, { alert })) : "";
  });
  const text = lines.filter(Boolean).join(" ");
  return text ? raw(text) : t("insight.kind.coverage_lost.why");
};

const lostCopy = (
  t: TranslateFn,
  zone: InsightZone,
  s: AutoObserveSuggestion,
  ctx: CtaContext,
): Partial<KindCopy> => {
  const service = serviceOf(s);
  const lostBy = (s.evidence.lost ?? {}) as Record<string, { was_covered_by?: string[] }>;
  const lost = Object.keys(lostBy);
  const row = rowOf(t, s, ctx);
  const add = lost.includes("absence") && row ? addOne(t, row, ctx.serviceFields) : null;
  return {
    why: lostWhy(t, zone, lostBy, row),
    whyDetail: null,
    next: t("insight.kind.coverage_lost.next"),
    cta: add ?? ctaOf(t, "openService", serviceRoute(s)),
    secondary: add ? [ctaOf(t, "openService", serviceRoute(s))] : [],
    ai: {
      kind: s.kind,
      subject: service,
      request: t("insight.ai.coverage_lost.ask", { service: raw(service) }),
      facts: [
        ["Service", service],
        ["Lost", lost.join(", ")],
      ],
    },
  };
};

const BLIND_NEXT: Record<string, string> = {
  stream_missing: "insight.kind.blind_guardrail.nextStream",
  no_data: "insight.kind.blind_guardrail.nextStream",
  empty_scope: "insight.kind.blind_guardrail.nextScope",
  unknown_field: "insight.kind.blind_guardrail.nextField",
  ignored_matcher: "insight.kind.blind_guardrail.nextScope",
};

const blindCopy = (
  t: TranslateFn,
  zone: InsightZone,
  s: AutoObserveSuggestion,
  actions: TypedAction[],
): Partial<KindCopy> => {
  const reason = s.evidence.reason;
  const key = typeof reason === "string" ? reason : (Object.keys(reason ?? {})[0] ?? "");
  const monitor = str(s.evidence.monitor_name);
  const detail = str(s.evidence.detail);
  const fired = num(s.evidence.last_fired_at);
  const time = fired ? formatWhen(fired / 1000, zone.locale, zone.timeZone) : "";
  // A filter that matched before only went quiet; the sentence says so with the window searched.
  const quietScope = key === "empty_scope" && !!fired;
  const searched = num(s.evidence.searched_us);
  const why =
    quietScope && searched
      ? {
          why: t("insight.alert.whyEmptyScopeFired", {
            window: windowText(searched / 1_000_000, zone.locale),
            time: raw(time),
          }),
        }
      : {};
  return {
    chip: { label: t("insight.chip.notWorking"), tone: "failure" },
    ...why,
    whyDetail:
      fired && !why.why ? t("insight.kind.blind_guardrail.lastFired", { time: raw(time) }) : null,
    next: quietScope
      ? t("insight.kind.blind_guardrail.nextScopeFired")
      : BLIND_NEXT[key]
        ? t(BLIND_NEXT[key], { detail: raw(detail) })
        : null,
    cta: reviewOf(t, s, actions, "reviewAlert", t("insight.note.reviewQuery")),
    ai: {
      kind: s.kind,
      subject: monitor,
      request: t("insight.ai.blind_guardrail.ask", { monitor: raw(monitor), detail: raw(detail) }),
      facts: [
        ["Alert", monitor],
        ["Reads", detail],
        ["Reason", key],
      ],
    },
  };
};

// The route drops deleted services from its header, so the header counts beat the finding's.
export const discoveryCounts = (
  s: AutoObserveSuggestion,
  quality: AutoObserveQuality | null | undefined,
): { good: number; active: number } => ({
  good: quality?.good ?? num(s.evidence.good) ?? 0,
  active: quality?.active ?? num(s.evidence.active) ?? 0,
});

const discoveryCopy = (
  t: TranslateFn,
  s: AutoObserveSuggestion,
  ctx: CtaContext,
): Partial<KindCopy> => {
  const { good, active } = discoveryCounts(s, ctx.quality);
  return discoveryWords(t, s, good, active);
};

const discoveryWords = (
  t: TranslateFn,
  s: AutoObserveSuggestion,
  good: number,
  active: number,
): Partial<KindCopy> => ({
  chip: { label: t("insight.kind.chip.dataQuality"), tone: "info" },
  headline: t("insight.kind.discovery_unusable.headline", { good, active }),
  why: t("insight.kind.discovery_unusable.why", { count: Math.max(0, active - good) }),
  whyDetail: null,
  next: t("insight.kind.discovery_unusable.next"),
  cta: ctaOf(t, "setUpData", {
    type: "route",
    to: { name: "ingestion", query: { org_identifier: s.org } },
  }),
  ai: {
    kind: s.kind,
    subject: "service.name",
    request: t("insight.ai.discovery_unusable.ask"),
    facts: [
      ["Usable services", String(good)],
      ["Services found", String(active)],
    ],
  },
});

interface SourceMember {
  field: string;
  value: string;
  stream: { type: string; name: string };
}

const membersOf = (s: AutoObserveSuggestion): SourceMember[] =>
  (Array.isArray(s.evidence.sources) ? (s.evidence.sources as Record<string, unknown>[]) : [])
    .map((m) => ({
      field: str(m.source_field),
      value: str(m.source_value),
      stream: { type: str(m.stream_type) || "logs", name: str(m.stream_name) },
    }))
    .filter((m) => m.field && m.value && m.stream.name);

const sourceLogs = (t: TranslateFn, actions: TypedAction[], nowMs: number): InsightCta | null => {
  const inspect = actions.find((a) => a.type === "inspect_source");
  if (!inspect || inspect.type !== "inspect_source") return null;
  const to = logsForSources({
    stream_type: inspect.stream_type,
    stream_name: inspect.stream_name,
    field: inspect.field,
    values: [inspect.value],
    // The server's from already leads the stop; the builder adds its own lead, so it is taken back out.
    from: inspect.from + 6 * 3_600_000_000,
    to: inspect.to ?? null,
    now: nowMs * 1000,
  });
  return to
    ? ctaOf(
        t,
        "openInLogs",
        { type: "route", to: to as RouteLocationRaw },
        t("insight.note.openSourceLogs", { source: raw(inspect.value) }),
      )
    : null;
};

const sourceAdd = (t: TranslateFn, s: AutoObserveSuggestion, members: SourceMember[]) => {
  const total = num(s.evidence.source_count) ?? members.length;
  const own = ownership(members[0]?.value ?? "");
  if (total <= 1 && members[0]) {
    const prefill = sourceNoDataAlert({ ...members[0], cohortSize: 1 }, own);
    return prefill
      ? ctaOf(
          t,
          "addAlert",
          { type: "create_alert", prefill, folder: own.team.folderId },
          t("insight.note.addAlert"),
        )
      : null;
  }
  if (!members.length) return null;
  return ctaOf(
    t,
    "reviewAndAddAlerts",
    {
      type: "bulk",
      request: {
        kind: "source",
        title: String(insightCtaLabel(t, "reviewAndAddAlerts")),
        rows: members.map((m) => ({
          key: `${m.stream.name}:${m.field}:${m.value}`,
          scope: { ...m, cohortSize: total },
          usually: null,
          ...ownership(m.value),
        })),
      },
    },
    t("insight.note.reviewAndAdd", { count: members.length }, members.length),
  );
};

const sourceCopy = (
  t: TranslateFn,
  zone: InsightZone,
  s: AutoObserveSuggestion,
  actions: TypedAction[],
  nowMs: number,
): KindCopy => {
  const source = str(s.evidence.source_value);
  const stream = str(s.evidence.stream_name) || s.subject.key_dims.stream_name || "";
  const signal = num(s.evidence.signal_at);
  const perDay = num(s.evidence.rows_per_day);
  const total = num(s.evidence.source_count) ?? 1;
  const streams = num(s.evidence.stream_count) ?? 1;
  const params = { source: raw(source), stream: raw(stream) };
  const why = [
    signal !== null ? t("insight.kind.source_silence.since", { time: timeText(signal, zone) }) : "",
    perDay !== null
      ? t("insight.kind.source_silence.usual", {
          count: count(perDay, zone.locale),
          stream: raw(stream),
        })
      : "",
    total > 1 ? t("insight.kind.source_silence.more", { count: total - 1, streams }, streams) : "",
  ].filter(Boolean);
  const advice = s.advice === "see_source_gap" ? "nextGap" : "nextSender";
  const logs = sourceLogs(t, actions, nowMs);
  const add = sourceAdd(t, s, membersOf(s));
  return {
    chip: { label: t("insight.kind.chip.stoppedSending"), tone: "failure" },
    headline: t("insight.kind.source_silence.headline", params),
    why: why.length ? raw(why.join(" ")) : null,
    whyDetail: null,
    next: t(`insight.kind.source_silence.${advice}`, params),
    cta: logs ?? add,
    secondary: logs && add ? [add] : [],
    ai: {
      kind: s.kind,
      subject: source,
      request: t("insight.ai.source_silence.ask", {
        ...params,
        time: signal !== null ? timeText(signal, zone) : raw(""),
      }),
      facts: [
        ["Source", source],
        ["Stream", stream],
        ...(perDay !== null
          ? ([["Rows a day", String(Math.round(perDay))]] as [string, string][])
          : []),
        ["Sources stopped", String(total)],
      ],
    },
  };
};

const heartbeatCopy = (
  t: TranslateFn,
  s: AutoObserveSuggestion,
  actions: TypedAction[],
): KindCopy => {
  const job = s.subject.key_dims.service_name || str(s.evidence.anchor);
  const days = num(s.evidence.present_days);
  const create = actions.find((a) => a.type === "create_alert");
  const own = ownership(job);
  const prefill =
    create && create.type === "create_alert" ? heartbeatAlert(create, job, own) : null;
  return {
    chip: { label: t("insight.kind.chip.missingAlert"), tone: "gap" },
    headline: t("insight.kind.heartbeat_on_success.headline", { job: raw(job) }),
    why: days !== null ? t("insight.kind.heartbeat_on_success.why", { days }, days) : null,
    whyDetail: null,
    next: t("insight.kind.heartbeat_on_success.next"),
    cta: prefill
      ? ctaOf(
          t,
          "addAlert",
          { type: "create_alert", prefill, folder: own.team.folderId },
          t("insight.note.addHeartbeat"),
        )
      : null,
    secondary: [],
    ai: {
      kind: s.kind,
      subject: job,
      request: t("insight.ai.heartbeat_on_success.ask", { job: raw(job) }),
      facts: [
        ["Job", job],
        ["Success line", str(s.evidence.anchor)],
        ...(days !== null ? ([["Days seen", String(days)]] as [string, string][]) : []),
      ],
    },
  };
};

/** The first few gap services by name, then "and N more" up to `count`. */
const groupNames = (
  t: TranslateFn,
  zone: InsightZone,
  gaps: { s: AutoObserveSuggestion }[],
  count: number,
): { shown: string[]; named: I18nText } => {
  const names = gaps.map(({ s }) => {
    const namespace = s.subject.key_dims.k8s_namespace_name;
    return namespace ? `${serviceOf(s)} (${namespace})` : serviceOf(s);
  });
  const shown = names.slice(0, NAMES_SHOWN);
  const rest = count - shown.length;
  const more =
    rest > 0 ? [String(t("autoobserveLive.suggestions.moreNames", { count: rest }, rest))] : [];
  return { shown, named: listOf(zone.locale, [...shown, ...more], "conjunction") };
};

/** The coverage page's Add alert: no-data drafts for the next `size` gaps, busiest first, skipping ones just added or passed over. */
export const gapNoDataReview = (
  t: TranslateFn,
  org: string,
  all: AutoObserveCoverageRow[],
  gaps: AutoObserveCoverageRow[],
  size: number,
  fields?: ServiceFields,
): InsightCta | null => {
  labelRows(t, all);
  const splits = gaps.map((row) => ({ row, ...draftsOf(org, row, ["absence"], fields) }));
  const open = splits.filter((d) => d.open.length);
  const fresh = open.filter((d) => !wasPassed(org, COVERAGE_BATCH, bulkKey(d.row, "no_data")));
  const next = fresh.length < open.length || splits.some((d) => d.added.length > 0);
  // Once every gap was passed over, the list starts again from the busiest.
  const batch = (fresh.length ? fresh : open).slice(0, size);
  if (!batch.length) return null;
  const rows = batch.map(({ row }) => bulkRow(row, "no_data", fields));
  const count = rows.length;
  const name = raw(rowLabel.get(batch[0].row) ?? batch[0].row.service_name);
  const target: InsightTarget = {
    type: "bulk",
    request: {
      kind: "no_data",
      rows,
      title: String(insightCtaLabel(t, "reviewAndAddAlerts")),
      batch: COVERAGE_BATCH,
    },
  };
  const note = next
    ? t("autoobserve.coverageLive.verdict.nextNote", { count })
    : t("autoobserve.coverageLive.verdict.note", { count, name }, count);
  const cta = ctaOf(t, "addAlert", target, note);
  return next ? { ...cta, label: t("autoobserve.coverageLive.verdict.next", { count }) } : cta;
};

/** Every scope the gap cards would draft an alert on, so their rows can be checked before the cards count them. */
export const gapDraftScopes = (
  t: TranslateFn,
  gaps: AutoObserveSuggestion[],
  ctx: CtaContext,
): ServiceScope[] =>
  gaps.flatMap((s) => {
    const row = s.kind === "coverage_gap" ? rowOf(t, s, ctx) : null;
    if (!row) return [];
    const missing = GAP_CLASSES.filter((c) => cellsOf(s)[c]?.state !== "covered");
    return allDraftsOf(row, missing).map((kind) =>
      scopeOf(row, draftStream(row, kind), ctx.serviceFields),
    );
  });

/** The one card for many coverage gaps: three names and a count, one review list, Review services and Ask AI. */
export const gapGroupCopy = (
  t: TranslateFn,
  zone: InsightZone,
  gaps: AutoObserveSuggestion[],
  ctx: CtaContext,
  total: number = gaps.length,
): KindCopy => {
  const drafted = gaps.map((s) => {
    const row = rowOf(t, s, ctx);
    const missing = GAP_CLASSES.filter((c) => cellsOf(s)[c]?.state !== "covered");
    return { s, row, ...(row ? draftsOf(s.org, row, missing, ctx.serviceFields) : NO_DRAFTS) };
  });
  // A service with a just-added alert reads as watched on the coverage page, so the card stops counting it.
  const pending = drafted.filter((d) => !d.added.length);
  const addedAlerts = drafted.reduce((sum, d) => sum + d.added.length, 0);
  const left = Math.max(total, gaps.length) - (drafted.length - pending.length);
  if (left <= 0 && addedAlerts > 0) {
    const all = groupNames(t, zone, drafted, drafted.length);
    return groupAddedCopy(t, drafted.length, addedAlerts, all.named);
  }
  const { shown, named } = groupNames(t, zone, pending, left);
  const traffic = pending.reduce(
    (sum, { s, row }) => sum + (trafficOf(s, row, ctx.serviceFields) ?? 0),
    0,
  );
  const rows = drafted.flatMap(({ row, open }) =>
    row ? open.map((kind) => bulkRow(row, kind, ctx.serviceFields)) : [],
  );
  // Two suggestions can resolve to one coverage row, and a review row's key must stay unique.
  const unique = [...new Map(rows.map((r) => [r.key, r])).values()];
  const review = ctaOf(t, "reviewServices", {
    type: "route",
    to: {
      name: "autoobserve",
      query: liveQuery({ org_identifier: gaps[0]?.org, page: "coverage" }),
    },
  });
  const cta = unique.length
    ? ctaOf(
        t,
        "reviewAndAddAlerts",
        {
          type: "bulk",
          request: {
            kind: unique[0].kind!,
            rows: unique,
            title: String(insightCtaLabel(t, "reviewAndAddAlerts")),
          },
        },
        t("insight.note.reviewAndAdd", { count: unique.length }, unique.length),
      )
    : null;
  return {
    chip: { label: t("insight.kind.chip.notWatched"), tone: "gap" },
    headline: t("insight.kind.coverage_gap.groupHeadline", { count: left }),
    why: raw(
      [
        `${named}.`,
        traffic > 0
          ? String(
              t("insight.kind.coverage_gap.groupTraffic", { count: count(traffic, zone.locale) }),
            )
          : "",
      ]
        .filter(Boolean)
        .join(" "),
    ),
    whyDetail: null,
    next: unique.length
      ? t("insight.kind.coverage_gap.groupNext", { count: unique.length }, unique.length)
      : null,
    cta: cta ?? review,
    secondary: cta ? [review] : [],
    ai: {
      kind: "coverage_gap",
      subject: String(named),
      request: t("insight.ai.coverage_gap.groupAsk", {
        count: left,
        names: listOf(zone.locale, shown, "conjunction"),
      }),
      facts: [
        ["Services not watched", String(left)],
        ["First services", shown.join(", ")],
      ],
    },
  };
};

/** The group card once every gap service has a just-added alert: no Review button until a pass counts them. */
const groupAddedCopy = (
  t: TranslateFn,
  services: number,
  alerts: number,
  named: I18nText,
): KindCopy => ({
  chip: addedChip(t),
  headline: t("insight.kind.coverage_gap.groupAdded", { count: services }, services),
  why: raw(`${named}.`),
  whyDetail: null,
  next: null,
  cta: null,
  note: addedNote(t, alerts),
  secondary: [],
  ai: null,
});

const PAGED_KINDS = ["stream_silence", "stream_drop", "stream_rise"] as const;

export const SERVICE_ERRORS_KIND: AutoObserveServiceFindingKind = "service_errors";

type PagedKind = (typeof PAGED_KINDS)[number];

const pagedKindOf = (kind: string | null): PagedKind | null =>
  PAGED_KINDS.find((k) => k === kind) ?? null;

const pageLine = (t: TranslateFn, item: AutoObserveIncidentItem): PageLine | null => {
  const copy = pageOutcomeCopy(t, item.page, item.members?.length);
  const coveredBy =
    item.page?.outcome === "covered" ? item.page.covered_by?.incident_id : undefined;
  return copy && { tone: copy.tone, text: copy.sentence, routing: copy.routing, coveredBy };
};

/** A service finding's members carry no stream name, so its copy names only the lead service. */
const servicePagedCopy = (
  t: TranslateFn,
  zone: InsightZone,
  item: AutoObserveIncidentItem,
  nowMs: number,
  page: PageLine | null,
): PagedFindingCopy => {
  const { service, first_seen_at } = item.finding;
  const time = formatWhen(first_seen_at / 1000, zone.locale, zone.timeZone, nowMs);
  const members = item.members ?? [];
  const headline =
    members.length > 1
      ? t("insight.kind.paged.service_errors.headline", {
          count: count(members.length, zone.locale),
        })
      : null;
  const resolved = item.incident.status === "resolved";
  if (resolved && members.every((m) => m.recovered_at != null)) {
    const backAt = Math.max(0, ...members.map((m) => m.recovered_at ?? 0));
    const at = backAt
      ? ` ${t("insight.kind.paged.recoveredAt", {
          time: formatWhen(backAt / 1000, zone.locale, zone.timeZone, nowMs),
        })}`
      : "";
    const why = service
      ? raw(
          `${t("insight.kind.paged.service_errors.recovered", { service: raw(service), time })}${at}`,
        )
      : null;
    return { headline, page, why, next: null };
  }
  const why = service
    ? t("insight.kind.paged.service_errors.why", { service: raw(service), time })
    : null;
  // Already resolved, so the open copy's "resolves once" promise is left out.
  const next = String(
    t(
      resolved
        ? "insight.kind.paged.service_errors.nextStillOut"
        : "insight.kind.paged.service_errors.next",
    ),
  );
  return {
    headline,
    page,
    why,
    next: raw(page?.routing ? `${next} ${t("insight.kind.paged.nextRouting")}` : next),
  };
};

/** The one copy for a paged finding's card row, for one stream or a group of many. */
export const pagedFindingCopy = (
  t: TranslateFn,
  zone: InsightZone,
  item: AutoObserveIncidentItem,
  nowMs: number,
  routingSet = false,
): PagedFindingCopy => {
  const kind = pagedKindOf(item.finding.kind);
  const line = pageLine(t, item);
  // Once the org has a default team the next stop is routed, so the card stops asking for setup.
  const page = line && routingSet ? { ...line, routing: false } : line;
  if (item.finding.kind === SERVICE_ERRORS_KIND)
    return servicePagedCopy(t, zone, item, nowMs, page);
  const { stream_name, stream_type, first_seen_at } = item.finding;
  if (!kind || !stream_name || !stream_type) return { headline: null, page, why: null, next: null };
  const time = formatWhen(first_seen_at / 1000, zone.locale, zone.timeZone, nowMs);
  const members = item.members ?? [];
  const many = members.length > 1;
  const names = (list: AutoObserveIncidentMember[]) => {
    const shown = list.flatMap((m) => m.stream_name ?? []).slice(0, NAMES_SHOWN);
    const rest = list.length - shown.length;
    return listOf(
      zone.locale,
      [
        ...shown,
        ...(rest > 0
          ? [String(t("autoobserveLive.suggestions.moreNames", { count: rest }, rest))]
          : []),
      ],
      "conjunction",
    );
  };
  const headline = many
    ? t(`insight.kind.paged.${kind}.headline`, { count: count(members.length, zone.locale) })
    : null;
  // Resolved reads as back only once every stream recovered; one still out keeps the open copy.
  const resolved = item.incident.status === "resolved";
  if (resolved && members.every((m) => m.recovered_at != null)) {
    const backAt = Math.max(0, ...members.map((m) => m.recovered_at ?? 0));
    const why = many
      ? t(`insight.kind.paged.${kind}.recoveredMany`, { streams: names(members), time })
      : t(`insight.kind.paged.${kind}.recovered`, {
          stream: raw(stream_name),
          type: raw(stream_type),
          time,
        });
    const at = backAt
      ? ` ${t("insight.kind.paged.recoveredAt", {
          time: formatWhen(backAt / 1000, zone.locale, zone.timeZone, nowMs),
        })}`
      : "";
    return { headline, page, why: raw(`${why}${at}`), next: null };
  }
  const stopped = members.filter((m) => m.recovered_at == null);
  const back = members.filter((m) => m.recovered_at != null);
  const still = back.length && stopped.length ? stopped : members;
  const whyBase = many
    ? t(`insight.kind.paged.${kind}.${still.length > 1 ? "whyMany" : "whyOne"}`, {
        streams: names(still),
        stream: raw(still[0]?.stream_name ?? stream_name),
        time,
      })
    : t(`insight.kind.paged.${kind}.why`, {
        stream: raw(stream_name),
        type: raw(stream_type),
        time,
      });
  const why =
    many && back.length && stopped.length
      ? raw(`${whyBase} ${t(`insight.kind.paged.${kind}.recoveredSome`, { streams: names(back) })}`)
      : whyBase;
  const next = String(
    resolved && !many && kind === "stream_silence"
      ? t("insight.kind.paged.stream_silence.nextStillOut")
      : t(`insight.kind.paged.${kind}.${many ? "nextMany" : "next"}`),
  );
  return {
    headline,
    page,
    why,
    next: raw(page?.routing ? `${next} ${t("insight.kind.paged.nextRouting")}` : next),
  };
};

/** The kind's why, next, fix and AI request; null for a kind the list row already words in full. */
export const kindCopy = (
  t: TranslateFn,
  zone: InsightZone,
  s: AutoObserveSuggestion,
  actions: TypedAction[],
  nowMs: number,
  ctx: CtaContext,
): Partial<KindCopy> | null => {
  switch (s.kind) {
    case "coverage_gap":
      return gapCopy(t, zone, s, ctx);
    case "no_absence_check":
      return noAbsenceCopy(t, zone, s, ctx);
    case "silent_coverage":
      return silentCoverageCopy(t, s, actions);
    case "coverage_lost":
      return lostCopy(t, zone, s, ctx);
    case "blind_guardrail":
      return blindCopy(t, zone, s, actions);
    case "discovery_unusable":
      return discoveryCopy(t, s, ctx);
    case "source_silence":
      return sourceCopy(t, zone, s, actions, nowMs);
    case "heartbeat_on_success":
      return heartbeatCopy(t, s, actions);
    default:
      return null;
  }
};

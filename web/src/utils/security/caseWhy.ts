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

// Why a case stands apart from its detection's one case, as the list's reason line and the drawer's box read it.

import type { CaseOrigin, DetectionGone, Incident, OlderCase } from "@/services/incidents";
import type { I18nText, TranslateFn } from "@/types/i18n";
import { MAX_SPLIT_LINKS } from "./caseGrouping";
import { caseEntities, type CaseEntitySource } from "./cases";

/** The fields of a case row or detail the reasons are read from. */
export interface CaseWhySource extends CaseEntitySource {
  status?: Incident["status"];
  first_alert_at?: number;
  last_alert_at?: number;
  origin?: CaseOrigin | null;
  detection_gone?: DetectionGone | null;
  older_case?: OlderCase | null;
}

export interface CaseReason {
  tag: I18nText | null;
  text: I18nText;
  link: CaseReasonLink | null;
  // The link's label omits the title, as replaced and newer cases often share it.
  full: I18nText;
}

export interface CaseReasonLink {
  id: string;
  title: string;
  label: I18nText;
}

/** A case the drawer's box links to, with what tells it apart. */
export interface CaseWhyLink {
  id: string;
  title: string;
  meta: I18nText | null;
}

/** One reason in the drawer's box: its lead sentence, then the sentences that explain it. */
export interface CaseWhySection {
  lead: I18nText;
  rest: I18nText[];
}

export interface CaseWhy {
  sections: CaseWhySection[];
  links: CaseWhyLink[];
}

/** A case moved out of this one: the entity the sentence names, and the title its link shows. */
export interface MovedOutCase {
  id: string;
  name: string | null;
  title: string | null;
}

/** The reason line a list row shows, or null for a normal one-per-detection case. */
export function caseReason(t: TranslateFn, c: CaseWhySource): CaseReason | null {
  const gone = c.detection_gone;
  if (!c.origin && !gone) return null;
  const tag = gone ? t(gone.replaced ? "siem.cases.why.replaced" : "siem.cases.why.ended") : null;
  const newer = gone?.replaced ? gone.newer_case : undefined;
  const key = !gone?.replaced ? "ended" : newer ? "newerCase" : "replacedNoCase";
  const text = c.origin ? originReason(t, c, c.origin) : t(`siem.cases.why.reason.${key}`);
  let link: CaseReasonLink | null = null;
  let line = text;
  if (newer) {
    const meta = metaText(t, newer.alert_count, t(`siem.caseStatus.${newer.status}`));
    link = {
      id: newer.id,
      title: newer.title ?? "",
      label: t("siem.cases.why.newerLink", { meta }),
    };
    const goesTo = t("siem.cases.why.reason.newerCaseFull", {
      title: newer.title || t("siem.overview.untitledCase"),
      meta,
    });
    line = c.origin ? t("siem.cases.why.sentences", { first: text, second: goesTo }) : goesTo;
  }
  return { tag, text, link, full: tag ? t("siem.cases.why.tagged", { tag, text: line }) : line };
}

/** The drawer's "Why this case" box, or null when the case needs no explaining. */
export function caseWhy(
  t: TranslateFn,
  locale: string,
  c: CaseWhySource,
  movedOut: MovedOutCase[] = [],
): CaseWhy | null {
  const why: CaseWhy = { sections: [], links: [] };
  if (c.origin) originWhy(t, locale, c, c.origin, why);
  if (c.detection_gone) goneWhy(t, locale, c, c.detection_gone, why);
  if (c.older_case) olderWhy(t, locale, c, c.older_case, why);
  if (movedOut.length) movedOutWhy(t, locale, movedOut, why);
  return why.sections.length ? why : null;
}

/** The entity a case is about: the one its origin names, else the case's first. */
function entityOf(c: CaseWhySource, origin: CaseOrigin) {
  return origin.entity ?? caseEntities(c)[0] ?? null;
}

function nounOf(t: TranslateFn, origin: CaseOrigin, c: CaseWhySource): I18nText {
  const kind = entityOf(c, origin)?.kind;
  return kind ? t(`siem.cases.why.noun.${kind}`) : t("siem.cases.why.anyNoun");
}

function originReason(t: TranslateFn, c: CaseWhySource, origin: CaseOrigin): I18nText {
  if (origin.kind === "came_back") return t("siem.cases.why.reason.cameBack");
  if (origin.kind === "own_case_by_setting")
    return t("siem.cases.why.reason.ownCase", { label: nounOf(t, origin, c) });
  const entity = entityOf(c, origin)?.value;
  return entity
    ? t("siem.cases.why.reason.movedOut", { entity })
    : t("siem.cases.why.reason.movedOutUnnamed");
}

function originWhy(
  t: TranslateFn,
  locale: string,
  c: CaseWhySource,
  origin: CaseOrigin,
  why: CaseWhy,
) {
  if (origin.from_case) {
    const meta = t(
      origin.kind === "came_back" ? "siem.cases.why.closedCase" : "siem.cases.why.mainCase",
    );
    why.links.push({ id: origin.from_case.id, title: origin.from_case.title ?? "", meta });
  }
  if (origin.kind === "came_back") {
    why.sections.push({ lead: t("siem.cases.why.cameBack"), rest: [] });
    return;
  }
  if (origin.kind === "own_case_by_setting") {
    why.sections.push({
      lead: t("siem.cases.why.ownCase", { label: nounOf(t, origin, c) }),
      rest: [],
    });
    return;
  }
  const entity = entityOf(c, origin)?.value;
  const n = origin.alert_count ?? 0;
  const count = !n
    ? []
    : origin.span_secs
      ? [t("siem.cases.why.alerted", { n, span: spanText(locale, origin.span_secs) }, n)]
      : [t("siem.cases.why.alertedNoSpan", { n }, n)];
  why.sections.push({
    lead: entity ? t("siem.cases.why.movedOut", { entity }) : t("siem.cases.why.movedOutUnnamed"),
    rest: [...count, t("siem.cases.why.earlierInMain"), t("siem.cases.why.changeInSettings")],
  });
}

function goneWhy(
  t: TranslateFn,
  locale: string,
  c: CaseWhySource,
  gone: DetectionGone,
  why: CaseWhy,
) {
  const date = dayText(locale, c.last_alert_at);
  const close = c.status === "resolved" ? [] : [t("siem.cases.why.canClose")];
  if (!gone.replaced) {
    why.sections.push({ lead: t("siem.cases.why.stoppedEnded", { date }), rest: close });
    return;
  }
  const newer = gone.newer_case;
  if (newer)
    why.links.push({
      id: newer.id,
      title: newer.title ?? "",
      meta: metaText(t, newer.alert_count, t(`siem.caseStatus.${newer.status}`)),
    });
  why.sections.push({
    lead: t(newer ? "siem.cases.why.stoppedReplaced" : "siem.cases.why.stopped", { date }),
    rest: [
      t("siem.cases.why.reimported"),
      ...(newer ? [t("siem.cases.why.newAlertsBelow")] : []),
      ...close,
    ],
  });
}

function olderWhy(
  t: TranslateFn,
  locale: string,
  c: CaseWhySource,
  older: OlderCase,
  why: CaseWhy,
) {
  const range = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).formatRange(
    new Date(older.first_alert_at / 1000),
    new Date(Math.max(older.first_alert_at, older.last_alert_at) / 1000),
  );
  why.links.push({
    id: older.id,
    title: older.title ?? "",
    meta: metaText(t, older.alert_count, range),
  });
  why.sections.push({
    lead: t("siem.cases.why.olderCase", { date: dayText(locale, c.first_alert_at) }),
    rest: [t("siem.cases.why.olderCaseWhy")],
  });
}

/** Names and links the first two named moved-out cases and counts every other one. */
function movedOutWhy(t: TranslateFn, locale: string, moved: MovedOutCase[], why: CaseWhy) {
  const n = moved.length;
  const named = moved.filter((m) => m.name).slice(0, MAX_SPLIT_LINKS);
  const more = n - named.length;
  const linked = named.length ? named : moved.slice(0, MAX_SPLIT_LINKS);
  why.links.push(...linked.map((m) => ({ id: m.id, title: m.title ?? "", meta: null })));
  const shown = named.map((m) => m.name as string);
  const names = new Intl.ListFormat(locale, { type: "conjunction" }).format(
    more ? [...shown, t("siem.cases.why.more", { n: more })] : shown,
  );
  why.sections.push({
    lead: shown.length
      ? t("siem.cases.why.movedOutCases", { names }, n)
      : t("siem.cases.why.movedOutCasesUnnamed", { n }, n),
    rest: [t("siem.cases.why.earlierInThis", n)],
  });
}

function metaText(t: TranslateFn, alerts: number, detail: string): I18nText {
  return t("siem.cases.why.meta", {
    alerts: t("siem.cases.why.alerts", { n: alerts }, alerts),
    detail,
  });
}

function dayText(locale: string, us: number | undefined): string {
  return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(
    new Date((Number(us) || 0) / 1000),
  );
}

/** A span in the largest whole unit that reads naturally: minutes under an hour, days from two. */
function spanText(locale: string, secs: number): string {
  const [value, unit] =
    secs < 3600
      ? [Math.max(1, Math.round(secs / 60)), "minute"]
      : secs < 48 * 3600
        ? [Math.round(secs / 3600), "hour"]
        : [Math.round(secs / 86_400), "day"];
  return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long" }).format(value);
}

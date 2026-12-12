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

import { stripVerdictFence } from "@/utils/incidents/rcaReportMarkdown";

export interface ReportField {
  key: string;
  value: string;
}

export interface ReportTimelineEvent {
  /** "10:50:03", "~20:24:00", "22:45 → 04:45"; empty when the line carries no time. */
  time: string;
  /** "2026-11-12" when the line names a day, else null. */
  date: string | null;
  text: string;
  fires: boolean;
}

/** `skipped`: not applicable / not queried; `none`: checked, nothing found. */
export type EvidenceEmptiness = "skipped" | "none" | null;

/** The evidence subsections the agent always writes, named so the page can label them in any language. */
export type EvidenceKind =
  "dependencies" | "traces" | "logs" | "metrics" | "changes" | "factors" | "earlierFaults";

export interface ReportEvidence {
  title: string;
  /** Null for a subsection the agent named itself; the page shows its title as written. */
  kind: EvidenceKind | null;
  body: string;
  empty: EvidenceEmptiness;
}

export interface ReportSection {
  title: string;
  body: string;
}

export interface ParsedReport {
  /** The cause's opening clause, short enough to read as a headline. */
  causeLead: string;
  causeRest: string;
  impact: string | null;
  resolution: string | null;
  summary: ReportField[];
  impactFields: ReportField[];
  evidence: ReportEvidence[];
  timeline: ReportTimelineEvent[];
  timeZone: string | null;
  immediate: string[];
  future: string[];
  /** Sections and stray text the layout has no place for, kept so nothing the agent wrote is lost. */
  extra: ReportSection[];
}

export interface ReportFacts {
  status: "ongoing" | "resolved" | null;
  duration: string | null;
  recurrence: string | null;
  services: string | null;
  dataLoss: boolean;
  slaBreach: boolean;
}

interface Block {
  title: string;
  lines: string[];
}

const FENCE = /^\s*(`{3,}|~{3,})/;

// Splits on headings of exactly `depth` hashes, ignoring "#" lines inside code fences.
const splitHeadings = (lines: string[], depth: number): { preamble: string[]; blocks: Block[] } => {
  const heading = new RegExp(`^#{${depth}}\\s+(.+?)\\s*#*\\s*$`);
  const preamble: string[] = [];
  const blocks: Block[] = [];
  let fence: string | null = null;
  for (const line of lines) {
    const run = line.match(FENCE);
    if (run) {
      if (!fence) fence = run[1][0];
      else if (run[1][0] === fence) fence = null;
    }
    const match = fence || run ? null : line.match(heading);
    if (match) blocks.push({ title: match[1].trim(), lines: [] });
    else (blocks.at(-1)?.lines ?? preamble).push(line);
  }
  return { preamble, blocks };
};

const ITEM = /^( {0,3})(?:[-*+]|\d+[.)])\s+(.*)$/;

/** Top-level list items, each with its continuation lines folded in. */
export const listItems = (lines: string[]): string[] => {
  const items: string[] = [];
  let current: string[] | null = null;
  // The first item sets the list's own indent; a deeper item is nested under the one before it.
  let baseIndent: number | null = null;
  for (const line of lines) {
    const match = line.match(ITEM);
    if (match && current && baseIndent !== null && match[1].length > baseIndent) {
      current.push(line.replace(/^ {2,4}/, ""));
    } else if (match) {
      baseIndent ??= match[1].length;
      if (current) items.push(current.join("\n").trim());
      current = [match[2]];
    } else if (current && line.trim()) {
      // Nested items and wrapped lines keep their indent relative to the item.
      current.push(line.replace(/^ {2,4}/, ""));
    } else if (current && !line.trim()) {
      current.push("");
    }
  }
  if (current) items.push(current.join("\n").trim());
  return items.filter(Boolean);
};

const KEY_VALUE = /^\*\*([^*]+?):?\*\*\s*:?\s*([\s\S]*)$/;

const body = (lines: string[]): string => lines.join("\n").trim();

/** The text before a block's first list item, which listItems leaves out. */
const textBeforeItems = (lines: string[]): string => {
  const first = lines.findIndex((line) => ITEM.test(line));
  return body(first < 0 ? lines : lines.slice(0, first));
};

/** `**Key**: value` items as table rows; any other text in the block comes back as `rest`. */
const fields = (lines: string[]): { fields: ReportField[]; rest: string } => {
  const rows: ReportField[] = [];
  const others: string[] = [];
  for (const item of listItems(lines)) {
    const match = item.match(KEY_VALUE);
    if (match) rows.push({ key: match[1].trim(), value: match[2].trim() });
    else others.push(`- ${item}`);
  }
  return { fields: rows, rest: [textBeforeItems(lines), ...others].filter(Boolean).join("\n") };
};

const norm = (title: string): string =>
  title
    .toLowerCase()
    .replace(/[^a-z]+/g, " ")
    .trim();

const findBlock = (blocks: Block[], pattern: RegExp): Block | undefined =>
  blocks.find((b) => pattern.test(norm(b.title)));

// Labels in the executive summary, e.g. "**Potential Cause**:" or "**Root cause:**".
const SUMMARY_LABEL = /^\*\*([^*]+?):?\*\*\s*:?\s*/;

type SummaryPart = "cause" | "impact" | "resolution";

const summaryPartOf = (label: string): SummaryPart | null => {
  if (/cause/.test(label)) return "cause";
  if (/impact/.test(label)) return "impact";
  return /resolution|remediation|fix|next step/.test(label) ? "resolution" : null;
};

/** The executive summary's cause, impact and resolution; every other line comes back as `rest`, as written. */
const executiveParts = (lines: string[]): { parts: Map<SummaryPart, string>; rest: string } => {
  const parts = new Map<SummaryPart, string>();
  const rest: string[] = [];
  let key: SummaryPart | null = null;
  let raw: string[] = [];
  let text: string[] = [];
  const flush = () => {
    if (key && text.join(" ").trim() && !parts.has(key)) parts.set(key, text.join("\n").trim());
    else rest.push(...raw);
    raw = [];
    text = [];
  };
  for (const line of lines) {
    const match = line.replace(/^\s*[-*]\s+/, "").match(SUMMARY_LABEL);
    if (match) {
      flush();
      key = summaryPartOf(match[1].toLowerCase());
      text = [line.replace(/^\s*[-*]\s+/, "").slice(match[0].length)];
    } else {
      text.push(line);
    }
    raw.push(line);
  }
  flush();
  return { parts, rest: body(rest) };
};

const splitParagraph = (paragraph: string): { lead: string; rest: string } => {
  const flat = paragraph.replace(/\s+/g, " ").trim();
  const seams = [
    /\s[—–]\s/,
    /(?<=[^.]{20}[a-z)`'"]\.)\s(?=[A-Z])/,
    /;\s/,
    /,\s(?=(?:and|while|separately|compounded|producing)\b)/,
  ];
  for (const seam of seams) {
    const match = flat.match(seam);
    if (match?.index !== undefined && match.index >= 20 && match.index <= 200) {
      let lead = flat.slice(0, match.index).replace(/[.;:,]$/, "");
      let rest = flat.slice(match.index + match[0].length).trim();
      // A seam inside **bold** closes it in the lead and reopens it in the rest.
      if ((lead.match(/\*\*/g)?.length ?? 0) % 2) {
        lead = `${lead}**`;
        rest = `**${rest}`;
      }
      return { lead, rest: rest.charAt(0).toUpperCase() + rest.slice(1) };
    }
  }
  return { lead: flat, rest: "" };
};

// Long causes read better as a headline plus detail; the agent's own dash or sentence break is the seam.
export const splitLead = (cause: string): { lead: string; rest: string } => {
  // Only the opening paragraph is split; later paragraphs and lists keep their markdown.
  const lines = cause.trim().split("\n");
  const end = lines.findIndex((line, i) => i > 0 && (!line.trim() || ITEM.test(line)));
  const after = end < 0 ? "" : body(lines.slice(end));
  const { lead, rest } = splitParagraph(lines.slice(0, end < 0 ? undefined : end).join(" "));
  return { lead, rest: [rest, after].filter(Boolean).join("\n\n") };
};

const EMPTY_EVIDENCE =
  /^(?:not applicable|n\/a|not queried|not investigated|not checked|not available|no data|change history (?:was )?not (?:investigated|applicable|available)|none)\b/i;

// "None of the pods restarted, but memory doubled" reports a finding, so only a lone statement folds away.
const GOES_ON = /\n|\b(?:but|however|except|although|though|while|yet)\b|[.!?;]\s+\S/i;

const evidenceEmptiness = (text: string): EvidenceEmptiness => {
  const flat = text.trim();
  if (!flat) return "skipped";
  if (!EMPTY_EVIDENCE.test(flat) || GOES_ON.test(flat)) return null;
  return /^none\b/i.test(flat) ? "none" : "skipped";
};

const EVIDENCE_KINDS: Record<string, EvidenceKind> = {
  "service dependencies": "dependencies",
  "distributed traces": "traces",
  "log patterns": "logs",
  "metrics analysis": "metrics",
  "recent changes": "changes",
  "contributing factors": "factors",
  "earlier faults": "earlierFaults",
};

const evidenceKind = (title: string): EvidenceKind | null => EVIDENCE_KINDS[norm(title)] ?? null;

// "2026-11-12 04:45:15 UTC", "~20:24:00 UTC", "08:10:21", "22:45 → 04:45 UTC".
const TIMELINE_LINE = /^(.{0,60}?\d{1,2}:\d{2}.*?)\s+[—–-]\s+([\s\S]+)$/;
const DATE = /^(?:(\d{4}-\d{2}-\d{2})|(\d{2}-\d{2}))[ T]/;

const timelineEvent = (item: string): { event: ReportTimelineEvent; zone: string | null } => {
  const match = item.match(TIMELINE_LINE);
  if (!match) return { event: { time: "", date: null, text: item, fires: false }, zone: null };
  let time = match[1].replace(/\*\*/g, "").trim();
  const zone = time.match(/\b(UTC|GMT|IST|PST|PDT|EST|EDT|CET|CEST)\b/)?.[1] ?? null;
  if (zone) time = time.replace(new RegExp(`\\s*\\b${zone}\\b`, "g"), "").trim();
  const date = time.match(DATE);
  if (date) time = time.slice(date[0].length).trim();
  // Seconds are noise on an approximate time or a whole minute.
  time = time.replace(/(\d{1,2}:\d{2}):\d{2}\b/g, (whole, minute: string) =>
    time.startsWith("~") || whole.endsWith(":00") ? minute : whole,
  );
  const text = match[2].trim();
  return {
    event: {
      time,
      date: date ? (date[1] ?? date[2]) : null,
      text,
      fires: /\balert\b/i.test(text) && /\b(fires|fired|firing)\b/i.test(text),
    },
    zone,
  };
};

/** Splits a structured agent report into its parts; null when the report is not in that shape. */
export const parseReport = (markdown: string): ParsedReport | null => {
  const { preamble, blocks } = splitHeadings(stripVerdictFence(markdown).split("\n"), 2);
  const executive = findBlock(blocks, /^executive summary$|^summary$/);
  if (!executive) return null;
  const { parts, rest: executiveRest } = executiveParts(executive.lines);
  const cause = parts.get("cause");
  if (!cause) return null;

  const subject = findBlock(blocks, /^subject summary$/);
  const impactBlock = findBlock(blocks, /^impact assessment$|^impact$/);
  const evidenceBlock = findBlock(blocks, /^evidence$|^findings$/);
  const timelineBlock = findBlock(blocks, /^timeline$/);
  const actionsBlock = findBlock(blocks, /^actions$|^recommended actions$|^recommendations$/);
  const known = new Set([
    subject,
    impactBlock,
    evidenceBlock,
    timelineBlock,
    actionsBlock,
    executive,
  ]);

  const evidence: ReportEvidence[] = [];
  if (evidenceBlock) {
    const split = splitHeadings(evidenceBlock.lines, 3);
    if (body(split.preamble)) {
      evidence.push({ title: "", kind: null, body: body(split.preamble), empty: null });
    }
    for (const sub of split.blocks) {
      const text = body(sub.lines);
      evidence.push({
        title: sub.title,
        kind: evidenceKind(sub.title),
        body: text,
        empty: evidenceEmptiness(text),
      });
    }
  }

  // Text the layout has no slot for is kept as untitled or block-titled notes, so nothing the agent wrote is lost.
  const leftovers: ReportSection[] = [];
  const keep = (title: string, text: string) => {
    if (text) leftovers.push({ title, body: text });
  };
  // The document's own title line repeats what the answer says; anything else before the first section is kept.
  const firstLine = preamble.findIndex((line) => line.trim());
  keep("", body(/^#\s/.test(preamble[firstLine] ?? "") ? preamble.slice(firstLine + 1) : preamble));
  keep(executive.title, executiveRest);
  const summary = subject ? fields(subject.lines) : { fields: [], rest: "" };
  keep(subject?.title ?? "", summary.rest);
  const impactTable = impactBlock ? fields(impactBlock.lines) : { fields: [], rest: "" };
  keep(impactBlock?.title ?? "", impactTable.rest);
  if (timelineBlock) keep(timelineBlock.title, textBeforeItems(timelineBlock.lines));

  let timeZone: string | null = null;
  const timeline = timelineBlock
    ? listItems(timelineBlock.lines).map((item) => {
        const { event, zone } = timelineEvent(item);
        timeZone ??= zone;
        return event;
      })
    : [];

  const immediate: string[] = [];
  const future: string[] = [];
  if (actionsBlock) {
    const split = splitHeadings(actionsBlock.lines, 3);
    immediate.push(...listItems(split.preamble));
    keep(actionsBlock.title, textBeforeItems(split.preamble));
    for (const sub of split.blocks) {
      const later = /future|later|long|follow|prevent/.test(norm(sub.title));
      (later ? future : immediate).push(...listItems(sub.lines));
      keep(sub.title, textBeforeItems(sub.lines));
    }
  }

  const { lead, rest } = splitLead(cause);
  return {
    causeLead: lead,
    causeRest: rest,
    impact: parts.get("impact") ?? null,
    resolution: parts.get("resolution") ?? null,
    summary: summary.fields,
    impactFields: impactTable.fields,
    evidence,
    timeline,
    timeZone,
    immediate,
    future,
    extra: [
      ...leftovers,
      ...blocks
        .filter((b) => !known.has(b) && body(b.lines))
        .map((b) => ({ title: b.title, body: body(b.lines) })),
    ],
  };
};

const fieldValue = (list: ReportField[], pattern: RegExp): string | null =>
  list.find((f) => pattern.test(norm(f.key)))?.value ?? null;

const plain = (text: string): string => text.replace(/`|\*\*/g, "").trim();

const firstClause = (text: string): string => text.split(/\s[—–]\s|;\s|\s\(/)[0].trim();

/** "N/A", "None", "No", "0", alone or with only a parenthetical aside. */
export const isEmptyValue = (value: string): boolean =>
  /^(?:n\/a|none|no|0|-|—)(?:\s*\([^)]*\))?\.?$/i.test(plain(value));

/** The few facts worth a glance above the fold, derived from the subject and impact fields. */
export const reportFacts = (report: ParsedReport): ReportFacts => {
  const all = [...report.summary, ...report.impactFields];
  const resolved = fieldValue(all, /^resolved$|^status$/) ?? "";
  const durationValue = fieldValue(all, /^duration$/) ?? "";
  const servicesValue = fieldValue(report.summary, /affected services?/) ?? "";
  const recurrence = `${resolved} ${durationValue}`.match(/recur\w*\s+every\s+~?[\d.]+\s*[a-z]+/i);
  const duration = firstClause(plain(durationValue));
  const services = firstClause(plain(servicesValue));
  return {
    status: /^ongoing/i.test(plain(resolved))
      ? "ongoing"
      : /^\d{4}-\d{2}-\d{2}|^resolved/i.test(plain(resolved))
        ? "resolved"
        : null,
    duration:
      duration.length <= 32 && /\d\s*(?:h|m|s|min|sec|second|minute|hour|day)/i.test(duration)
        ? duration
        : null,
    recurrence: recurrence ? recurrence[0].replace(/^recur\w*/i, "recurs") : null,
    services:
      services && !/^(?:none|no|unknown)\b/i.test(services) && !isEmptyValue(services)
        ? services
        : null,
    dataLoss: /^yes\b/i.test(plain(fieldValue(all, /data loss/) ?? "")),
    slaBreach: /^yes\b/i.test(plain(fieldValue(all, /sla breach/) ?? "")),
  };
};

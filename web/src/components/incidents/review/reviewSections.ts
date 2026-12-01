// Copyright 2026 OpenObserve Inc.

import type { PutReview, Review, ReviewTimelineEntry } from "@/ts/interfaces/incidentReview";

export const reviewSections = [
  "leadership_summary",
  "impact",
  "timeline",
  "trigger",
  "contributing",
  "ruled_out",
  "went_well",
  "action_items",
  "recurrence",
  "customer_statement",
  "open_questions",
  "addendum",
] as const;

export type ReviewSectionKey = (typeof reviewSections)[number];
export type ReviewTextSection = Exclude<
  ReviewSectionKey,
  "action_items" | "recurrence" | "timeline"
>;

export type ReviewEdit =
  | { section: ReviewTextSection; text: string; hard?: string }
  | { section: "timeline"; timeline: ReviewTimelineEntry[] };

export function sectionText(review: Review, section: ReviewTextSection): string {
  switch (section) {
    case "leadership_summary":
    case "customer_statement":
      return review[section] ?? "";
    case "contributing":
    case "ruled_out":
      return review.sections[section].join("\n");
    default:
      return review.sections[section] ?? "";
  }
}

export function putReviewEdit(review: Review, edit: ReviewEdit): PutReview {
  const { version } = review;
  if (edit.section === "timeline") return { version, timeline: edit.timeline };
  const { section, text } = edit;
  switch (section) {
    case "leadership_summary":
      return { version, leadership_summary: text };
    case "customer_statement":
      return { version, customer_statement: text };
    case "contributing":
    case "ruled_out":
      return {
        version,
        sections: {
          ...review.sections,
          [section]: text
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean),
        },
      };
    case "went_well":
      return { version, sections: { ...review.sections, went_well: text, hard: edit.hard ?? "" } };
    default:
      return { version, sections: { ...review.sections, [section]: text } };
  }
}

export function timelineHasHiddenContext(timeline: ReviewTimelineEntry[]) {
  // A full timeline PUT would replace the stored title with the viewer's masked text.
  return timeline.some(({ text }) => text === "Context attached · Restricted context");
}

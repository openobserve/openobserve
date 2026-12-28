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

/**
 * The exceptions to the contrast rule.
 *
 * `contrast.spec.ts` judges every foreground token against `--color-surface-base`,
 * because that is what the page is painted with. This file names the pairs where
 * that default is wrong — a badge label sits on the badge, not on the page — and
 * the pairs a success criterion does not reach.
 *
 * There is deliberately no entry per token. A token the default rule already
 * judges correctly, on a background it is really painted on, does not belong
 * here; nor does one that passes.
 *
 * `exempt` claims a success criterion does not apply, so its `why` names the
 * criterion. There is no category for a colour that fails: change the colour.
 *
 * Token names only, never a literal colour: `scripts/check-design-consistency.mjs`
 * fails the build on a hex in a non-spec `.ts`, and a copied hex would silently
 * stop tracking the token it came from.
 */

export type Category = "text" | "large-text" | "non-text" | "exempt";

export interface ContrastPair {
  /** Token drawn on top. */
  fg: string;
  /** Token painted beneath `fg`; the page surface when omitted. */
  bg?: string;
  /** Opaque backdrop chain under a translucent `bg`, nearest first. */
  under?: string[];
  category: Category;
  /** For `exempt`, this must name the success criterion or the reason. */
  why: string;
  /** Both themes when omitted; a theme-scoped entry wins over an unscoped one. */
  themes?: ("light" | "dark")[];
}

export const CONTRAST_PAIRS: readonly ContrastPair[] = [
  {
    fg: "--color-banner-error-soft-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-banner-info-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-banner-success-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-banner-warning-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-border-tint-error",
    category: "exempt",
    why: "SC 1.4.11 decorative: the hairline of a tinted chip whose danger state is already carried by its fill (bg-surface-tint-error) and its text, so the border is not the sole state indicator",
  },
  {
    fg: "--color-border-tint-neutral",
    category: "exempt",
    why: "SC 1.4.11 decorative: the hairline of a tinted chip whose state is already carried by its fill and text, so the border is not the sole state indicator",
  },
  {
    fg: "--color-border-default",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-border-subtle",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-brand-msg-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-brand-msg-border-2",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-brand-msg-divider",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-card-glass-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-trace-thread-user-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-datepicker-inner-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-dialog-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-dialog-footer-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-dialog-header-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-dialog-header-border-accent",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-input-label-text-disabled",
    category: "exempt",
    why: "SC 1.4.3 exempts text and boundaries that belong to a disabled, inactive control",
  },
  {
    fg: "--color-log-table-row-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-menu-badge-ring",
    bg: "--color-surface-chrome",
    category: "exempt",
    why: "SC 1.4.11 decorative: a ring offset is the gap that separates the badge from the chrome behind it, and is meant to match that chrome",
  },
  {
    fg: "--color-panel-bar-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-pivot-header-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-radio-disabled-border",
    category: "exempt",
    why: "SC 1.4.3 exempts text and boundaries that belong to a disabled, inactive control",
  },
  {
    fg: "--color-switch-border-off-neutral",
    category: "non-text",
    why: "SC 1.4.11: the solid grey outline is what identifies an Off switch on the page surface",
  },
  {
    fg: "--color-switch-disabled-border",
    category: "exempt",
    why: "SC 1.4.3 exempts text and boundaries that belong to a disabled, inactive control",
  },
  {
    fg: "--color-table-row-text-secondary-tinted",
    bg: "--color-table-row-selected-bg",
    category: "text",
    why: "secondary text inside a selected row sits on the selected fill, the lower-contrast of the two row fills in both themes",
  },
  {
    fg: "--color-table-row-divider",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-tabs-bar-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-text-disabled",
    category: "exempt",
    why: "SC 1.4.3 exempts text and boundaries that belong to a disabled, inactive control",
  },
  {
    fg: "--color-thread-bubble-border-dark",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-toast-error-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-toast-info-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-toast-success-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-toast-warning-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-toggle-item-active-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: the selected segment is identified by its fill and text colour; the hairline is a quiet edge on that fill, not the state cue",
  },
  {
    fg: "--color-tooltip-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-trace-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-usage-banner-error-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-usage-banner-warning-border",
    category: "exempt",
    why: "SC 1.4.11 decorative: a container hairline, not information required to identify a component or its state",
  },
  {
    fg: "--color-select-header-count-text",
    bg: "--color-select-header-bg",
    category: "text",
    why: "an OSelect action header's count is painted on the header's accent tint",
  },
  {
    fg: "--color-select-header-action-text",
    bg: "--color-select-header-bg",
    category: "text",
    why: "an OSelect header action's label is painted on the header's accent tint",
  },
  {
    fg: "--color-select-header-count-text",
    bg: "--color-select-item-hover-bg",
    category: "text",
    why: "an OSelect action header's count stays on screen while the arrow keys highlight its row",
  },
  {
    fg: "--color-select-header-action-text",
    bg: "--color-select-header-action-hover-bg",
    category: "text",
    why: "an OSelect header action's label sits on its hover fill under the pointer or the arrow-key highlight",
  },
  {
    fg: "--color-slider-thumb-border",
    bg: "--color-slider-track-fill",
    category: "non-text",
    why: "the thumb rides on the filled part of its own track",
  },
  {
    fg: "--color-stepper-indicator-default",
    category: "exempt",
    why: "SC 1.4.11 not required: the number and title identify a step not reached yet, the quiet circle behind it does not",
  },
  {
    fg: "--color-stepper-indicator-default-text",
    bg: "--color-stepper-indicator-default",
    category: "text",
    why: "the number of a step not reached yet is drawn inside its indicator",
  },
  {
    fg: "--color-stepper-indicator-error-fg",
    bg: "--color-stepper-indicator-error",
    category: "text",
    why: "the red circle does not follow the accent, so its icon must not either",
  },
  {
    fg: "--color-timeline-dot-fg",
    bg: "--color-timeline-dot-primary",
    category: "text",
    why: "a timeline label pill draws its time inside the dot",
  },
  {
    fg: "--color-timeline-dot-fg",
    bg: "--color-timeline-dot-success",
    category: "text",
    why: "a timeline label pill draws its time inside the dot",
  },
  {
    fg: "--color-timeline-dot-fg",
    bg: "--color-timeline-dot-warning",
    category: "text",
    why: "a timeline label pill draws its time inside the dot",
  },
  {
    fg: "--color-timeline-dot-fg",
    bg: "--color-timeline-dot-info",
    category: "text",
    why: "a timeline label pill draws its time inside the dot",
  },
  {
    fg: "--color-badge-amber-solid-text",
    bg: "--color-badge-amber-solid-bg",
    category: "text",
    why: "a badge label is painted on the badge's own solid fill, never on the page",
  },
  {
    fg: "--color-badge-cyan-solid-text",
    bg: "--color-badge-cyan-solid-bg",
    category: "text",
    why: "a badge label is painted on the badge's own solid fill, never on the page",
  },
  {
    fg: "--color-badge-lime-solid-text",
    bg: "--color-badge-lime-solid-bg",
    category: "text",
    why: "a badge label is painted on the badge's own solid fill, never on the page",
  },
  {
    fg: "--color-badge-orange-solid-text",
    bg: "--color-badge-orange-solid-bg",
    category: "text",
    why: "a badge label is painted on the badge's own solid fill, never on the page",
  },
  {
    fg: "--color-badge-success-solid-text",
    bg: "--color-badge-success-solid-bg",
    category: "text",
    why: "a badge label is painted on the badge's own solid fill, never on the page",
  },
  {
    fg: "--color-badge-teal-solid-text",
    bg: "--color-badge-teal-solid-bg",
    category: "text",
    why: "a badge label is painted on the badge's own solid fill, never on the page",
  },
  {
    fg: "--color-button-on-dark-primary-text",
    bg: "--color-white",
    category: "text",
    why: "the on-dark button is a white button in both themes (OButton.vue), so its label never sits on the page",
  },
  {
    fg: "--color-flame-tooltip-label",
    bg: "--color-flame-tooltip-bg",
    under: ["--color-surface-base"],
    category: "text",
    why: "a flame graph tooltip is a fixed dark glass in both themes (FlameGraphView.vue)",
  },
  {
    fg: "--color-lang-sql-text",
    bg: "--color-lang-sql-bg",
    under: ["--color-surface-base"],
    category: "text",
    why: "a language pill's label is painted on the translucent pill",
  },
  {
    fg: "--color-progress-bar-label",
    bg: "--color-progress-bar-default",
    category: "text",
    why: "the percentage is drawn inside the bar's fill (OProgressBar.vue); only the default variant is given a label; in light it is --color-text-on-primary",
    themes: ["dark"],
  },
  {
    fg: "--color-promo-webinar-link",
    bg: "--color-promo-webinar-accent",
    category: "text",
    why: "the webinar top bar is an OBanner painted in the fixed amber accent (OBanner.vue, WebinarBanner.vue)",
  },
  {
    fg: "--color-promo-webinar-link-hover",
    bg: "--color-promo-webinar-accent",
    category: "text",
    why: "the webinar top bar is an OBanner painted in the fixed amber accent (OBanner.vue, WebinarBanner.vue)",
  },
  {
    fg: "--color-schedule-band-solid-text",
    bg: "--color-schedule-band-1-solid-bg",
    category: "text",
    why: "a rotation's name is painted on its band's own solid fill (OScheduleBand.vue)",
  },
  {
    fg: "--color-schedule-band-solid-text",
    bg: "--color-schedule-band-2-solid-bg",
    category: "text",
    why: "a rotation's name is painted on its band's own solid fill (OScheduleBand.vue)",
  },
  {
    fg: "--color-schedule-band-solid-text",
    bg: "--color-schedule-band-3-solid-bg",
    category: "text",
    why: "a rotation's name is painted on its band's own solid fill (OScheduleBand.vue)",
  },
  {
    fg: "--color-schedule-band-solid-text",
    bg: "--color-schedule-band-4-solid-bg",
    category: "text",
    why: "a rotation's name is painted on its band's own solid fill (OScheduleBand.vue)",
  },
  {
    fg: "--color-schedule-band-solid-text",
    bg: "--color-schedule-band-5-solid-bg",
    category: "text",
    why: "a rotation's name is painted on its band's own solid fill (OScheduleBand.vue)",
  },
  {
    fg: "--color-schedule-band-solid-text",
    bg: "--color-schedule-band-6-solid-bg",
    category: "text",
    why: "a rotation's name is painted on its band's own solid fill (OScheduleBand.vue)",
  },
  {
    fg: "--color-status-info-text",
    bg: "--color-status-info-bg",
    category: "text",
    why: "a chip/badge label painted on its own -bg sibling (AlertInsights.vue filter chips, TraceTree.vue HTTP-status legend), not the page — the real backdrop is darker than --color-surface-base, so it is the pair that must clear 4.5:1",
  },
  {
    fg: "--color-text-inverse",
    bg: "--color-accent",
    category: "text",
    why: "the inverse foreground marks filled accent circles and chips (ExtensionSetupChecklist.vue, AddUser.vue); filled buttons have their own foreground token",
  },
  {
    fg: "--color-badge-blue-solid-text",
    bg: "--color-badge-blue-solid-bg",
    category: "text",
    why: "a badge label is painted on the badge's own solid fill, never on the page",
  },
  {
    fg: "--color-badge-default-solid-text",
    bg: "--color-badge-default-solid-bg",
    category: "text",
    why: "a badge label is painted on the badge's own solid fill, never on the page",
  },
  {
    fg: "--color-badge-error-solid-text",
    bg: "--color-badge-error-solid-bg",
    category: "text",
    why: "a badge label is painted on the badge's own solid fill, never on the page",
  },
  {
    fg: "--color-badge-indigo-solid-text",
    bg: "--color-badge-indigo-solid-bg",
    category: "text",
    why: "a badge label is painted on the badge's own solid fill, never on the page",
  },
  {
    fg: "--color-badge-primary-solid-text",
    bg: "--color-badge-primary-solid-bg",
    category: "text",
    why: "a badge label is painted on the badge's own solid fill, never on the page",
  },
  {
    fg: "--color-badge-purple-solid-text",
    bg: "--color-badge-purple-solid-bg",
    category: "text",
    why: "a badge label is painted on the badge's own solid fill, never on the page",
  },
  {
    fg: "--color-badge-warning-solid-text",
    bg: "--color-badge-warning-solid-bg",
    category: "text",
    why: "a badge label is painted on the badge's own solid fill, never on the page",
  },
  {
    fg: "--color-banner-error-text",
    bg: "--color-banner-error-bg",
    category: "text",
    why: "an error banner paints its text on the banner fill",
  },
  {
    fg: "--color-brand-email-foreground",
    bg: "--color-brand-email",
    category: "text",
    why: "a destination-preview CTA label sits on its fixed brand fill",
  },
  {
    fg: "--color-brand-email-ink-foreground",
    bg: "--color-brand-email-ink",
    category: "text",
    why: "a destination-preview CTA label sits on its fixed brand fill",
  },
  {
    fg: "--color-brand-msg-text",
    bg: "--color-brand-msg-bg",
    category: "text",
    why: "a chat-preview message renders on the mock message surface",
  },
  {
    fg: "--color-brand-msg-text-dark",
    bg: "--color-brand-msg-bg",
    category: "text",
    why: "a chat-preview message renders on the mock message surface",
  },
  {
    fg: "--color-brand-msg-text-strong",
    bg: "--color-brand-msg-bg",
    category: "text",
    why: "a chat-preview message renders on the mock message surface",
  },
  {
    fg: "--color-brand-slack-foreground",
    bg: "--color-brand-slack",
    category: "text",
    why: "a destination-preview CTA label sits on its fixed brand fill",
  },
  {
    fg: "--color-brand-slack-link",
    bg: "--color-brand-msg-bg",
    category: "text",
    why: "the Slack preview renders on the mock message surface",
  },
  {
    fg: "--color-brand-slack-text",
    bg: "--color-brand-msg-bg",
    category: "text",
    why: "the Slack preview renders on the mock message surface",
  },
  {
    fg: "--color-brand-teams-foreground",
    bg: "--color-brand-teams",
    category: "text",
    why: "a destination-preview CTA label sits on its fixed brand fill",
  },
  {
    fg: "--color-brand-teams-text",
    bg: "--color-brand-teams-bg",
    category: "text",
    why: "the Teams preview renders on the Teams surface",
  },
  {
    fg: "--color-button-destructive-foreground",
    bg: "--color-button-destructive",
    category: "text",
    why: "a filled button's label sits on the button",
  },
  {
    fg: "--color-cancel-query-foreground",
    bg: "--color-cancel-query-bg",
    category: "text",
    why: "a Cancel button's label sits on the button",
  },
  {
    fg: "--color-button-primary-foreground",
    bg: "--color-button-primary",
    category: "text",
    why: "a filled button's label sits on the button",
  },
  {
    fg: "--color-button-warning-foreground",
    bg: "--color-button-warning",
    category: "text",
    why: "a filled button's label sits on the button",
  },
  {
    fg: "--color-button-pending-text",
    bg: "--color-button-pending-bg",
    category: "text",
    why: "a filled button's label sits on the button",
  },
  {
    fg: "--color-checkbox-checked-fg",
    bg: "--color-checkbox-checked-bg",
    category: "text",
    why: "the tick is drawn inside the checked box; in dark it is the primary button's foreground, judged on the button",
    themes: ["light"],
  },
  {
    fg: "--color-checkbox-checked-disabled-fg",
    bg: "--color-checkbox-checked-disabled-bg",
    category: "text",
    why: "the tick of a disabled checked box is drawn inside that box's own fill; in dark it aliases the secondary text colour, judged on the page",
    themes: ["light"],
  },
  {
    fg: "--color-copy-confirm-text",
    bg: "--color-copy-confirm-bg",
    category: "text",
    why: "the copy bubble's label is painted on the bubble's own inverse fill",
  },
  {
    fg: "--color-dag-node-agent-text",
    bg: "--color-dag-node-agent-bg",
    category: "text",
    why: "a DAG node's label is painted on that node's fill inside the graph",
  },
  {
    fg: "--color-dag-node-chain-text",
    bg: "--color-dag-node-chain-bg",
    category: "text",
    why: "a DAG node's label is painted on that node's fill inside the graph",
  },
  {
    fg: "--color-dag-node-default-text",
    bg: "--color-dag-node-default-bg",
    category: "text",
    why: "a DAG node's label is painted on that node's fill inside the graph",
  },
  {
    fg: "--color-dag-node-embedding-text",
    bg: "--color-dag-node-embedding-bg",
    category: "text",
    why: "a DAG node's label is painted on that node's fill inside the graph",
  },
  {
    fg: "--color-dag-node-evaluator-text",
    bg: "--color-dag-node-evaluator-bg",
    category: "text",
    why: "a DAG node's label is painted on that node's fill inside the graph",
  },
  {
    fg: "--color-dag-node-event-text",
    bg: "--color-dag-node-event-bg",
    category: "text",
    why: "a DAG node's label is painted on that node's fill inside the graph",
  },
  {
    fg: "--color-dag-node-generation-text",
    bg: "--color-dag-node-generation-bg",
    category: "text",
    why: "a DAG node's label is painted on that node's fill inside the graph",
  },
  {
    fg: "--color-dag-node-guardrail-text",
    bg: "--color-dag-node-guardrail-bg",
    category: "text",
    why: "a DAG node's label is painted on that node's fill inside the graph",
  },
  {
    fg: "--color-dag-node-rerank-text",
    bg: "--color-dag-node-rerank-bg",
    category: "text",
    why: "a DAG node's label is painted on that node's fill inside the graph",
  },
  {
    fg: "--color-dag-node-retriever-text",
    bg: "--color-dag-node-retriever-bg",
    category: "text",
    why: "a DAG node's label is painted on that node's fill inside the graph",
  },
  {
    fg: "--color-dag-node-task-text",
    bg: "--color-dag-node-task-bg",
    category: "text",
    why: "a DAG node's label is painted on that node's fill inside the graph",
  },
  {
    fg: "--color-dag-node-tool-text",
    bg: "--color-dag-node-tool-bg",
    category: "text",
    why: "a DAG node's label is painted on that node's fill inside the graph",
  },
  {
    fg: "--color-dag-node-workflow-text",
    bg: "--color-dag-node-workflow-bg",
    category: "text",
    why: "a DAG node's label is painted on that node's fill inside the graph",
  },
  {
    fg: "--color-datepicker-clock-header-text",
    bg: "--color-datepicker-clock-header-bg",
    category: "text",
    why: "the clock header carries its own fill",
  },
  {
    fg: "--color-datepicker-clock-selected-text",
    bg: "--color-datepicker-clock-selected-bg",
    category: "text",
    why: "a selected clock number sits on the selection fill; in dark it is the primary button's foreground, judged on the button",
    themes: ["light"],
  },
  {
    fg: "--color-datepicker-day-selected-text",
    bg: "--color-datepicker-day-selected-bg",
    category: "text",
    why: "a selected day sits on the selection fill; in dark it is the primary button's foreground, judged on the button",
    themes: ["light"],
  },
  {
    fg: "--color-datepicker-relative-btn-selected-text",
    bg: "--color-datepicker-relative-btn-selected-bg",
    category: "text",
    why: "a selected preset sits on the selection fill; in dark it is the primary button's foreground, judged on the button",
    themes: ["light"],
  },
  {
    fg: "--color-text-on-primary",
    bg: "--color-primary-600",
    category: "text",
    why: "step numbers, focused date digits and the light progress percentage sit on the brand fill; brandThemes.spec.ts judges every preset",
  },
  {
    fg: "--color-error-tag-text",
    bg: "--color-error-tag-bg",
    category: "text",
    why: "an error tag is a filled pill",
  },
  {
    fg: "--color-field-type-boolean-text",
    bg: "--color-field-type-boolean-bg",
    category: "text",
    why: "a field-type tag is a filled chip in the field list",
  },
  {
    fg: "--color-field-type-float-text",
    bg: "--color-field-type-float-bg",
    category: "text",
    why: "a field-type tag is a filled chip in the field list",
  },
  {
    fg: "--color-field-type-number-text",
    bg: "--color-field-type-number-bg",
    category: "text",
    why: "a field-type tag is a filled chip in the field list",
  },
  {
    fg: "--color-field-type-string-text",
    bg: "--color-field-type-string-bg",
    category: "text",
    why: "a field-type tag is a filled chip in the field list",
  },
  {
    fg: "--color-field-type-timestamp-text",
    bg: "--color-field-type-timestamp-bg",
    category: "text",
    why: "a field-type tag is a filled chip in the field list",
  },
  {
    fg: "--color-flame-frame-text",
    bg: "--color-chart-series-1",
    category: "text",
    why: "a flame graph frame label is painted on the frame fill (FlameGraphView.vue: chart series 1, 5, 7, 9, or the grouped fill), never on the page; series 1 is the darkest of the four series, so it is the series pair that must clear 4.5:1",
  },
  {
    fg: "--color-flame-frame-text",
    bg: "--color-flame-grouped-fill",
    category: "text",
    why: "the root, grouped frames and unchanged Compare frames paint the frame label on the grouped fill (FlameGraphView.vue)",
  },
  {
    fg: "--color-icon-chip-error-text",
    bg: "--color-icon-chip-error-bg",
    under: ["--color-surface-base"],
    category: "text",
    why: "an icon chip's glyph is painted on the chip's fill",
  },
  {
    fg: "--color-icon-chip-info-text",
    bg: "--color-icon-chip-info-bg",
    under: ["--color-surface-base"],
    category: "text",
    why: "an icon chip's glyph is painted on the chip's fill",
  },
  {
    fg: "--color-icon-chip-orange-text",
    bg: "--color-icon-chip-orange-bg",
    under: ["--color-surface-base"],
    category: "text",
    why: "an icon chip's glyph is painted on the chip's fill",
  },
  {
    fg: "--color-icon-chip-purple-text",
    bg: "--color-icon-chip-purple-bg",
    under: ["--color-surface-base"],
    category: "text",
    why: "an icon chip's glyph is painted on the chip's fill",
  },
  {
    fg: "--color-icon-chip-primary-text",
    bg: "--color-icon-chip-primary-bg",
    under: ["--color-surface-base"],
    category: "text",
    why: "an icon chip's glyph is painted on the chip's fill",
  },
  {
    fg: "--color-icon-chip-success-text",
    bg: "--color-icon-chip-success-bg",
    under: ["--color-surface-base"],
    category: "text",
    why: "an icon chip's glyph is painted on the chip's fill",
  },
  {
    fg: "--color-icon-chip-warning-text",
    bg: "--color-icon-chip-warning-bg",
    under: ["--color-surface-base"],
    category: "text",
    why: "an icon chip's glyph is painted on the chip's fill",
  },
  {
    fg: "--color-icon-chip-warning-text",
    bg: "--color-field-list-expansion-bg",
    category: "text",
    why: "the note that a field's counts are old is painted on the open field's body",
  },
  {
    fg: "--color-icon-chip-warning-text",
    bg: "--color-field-list-row-hover-bg",
    category: "non-text",
    why: "a field row's refresh icon is painted on the hovered row",
  },
  {
    fg: "--color-label-chip-default-text",
    bg: "--color-label-chip-default-bg",
    category: "text",
    why: "a value chip's label is painted on the chip",
  },
  {
    fg: "--color-label-chip-email-text",
    bg: "--color-label-chip-email-bg",
    category: "text",
    why: "a value chip's label is painted on the chip",
  },
  {
    fg: "--color-label-chip-float-text",
    bg: "--color-label-chip-float-bg",
    category: "text",
    why: "a value chip's label is painted on the chip",
  },
  {
    fg: "--color-label-chip-hex-text",
    bg: "--color-label-chip-hex-bg",
    category: "text",
    why: "a value chip's label is painted on the chip",
  },
  {
    fg: "--color-label-chip-id-text",
    bg: "--color-label-chip-id-bg",
    category: "text",
    why: "a value chip's label is painted on the chip",
  },
  {
    fg: "--color-label-chip-ip-text",
    bg: "--color-label-chip-ip-bg",
    category: "text",
    why: "a value chip's label is painted on the chip",
  },
  {
    fg: "--color-label-chip-method-text",
    bg: "--color-label-chip-method-bg",
    category: "text",
    why: "a value chip's label is painted on the chip",
  },
  {
    fg: "--color-label-chip-num-text",
    bg: "--color-label-chip-num-bg",
    category: "text",
    why: "a value chip's label is painted on the chip",
  },
  {
    fg: "--color-label-chip-pattern-text",
    bg: "--color-label-chip-pattern-bg",
    category: "text",
    why: "a value chip's label is painted on the chip",
  },
  {
    fg: "--color-label-chip-str-text",
    bg: "--color-label-chip-str-bg",
    category: "text",
    why: "a value chip's label is painted on the chip",
  },
  {
    fg: "--color-label-chip-ts-text",
    bg: "--color-label-chip-ts-bg",
    category: "text",
    why: "a value chip's label is painted on the chip",
  },
  {
    fg: "--color-label-chip-url-text",
    bg: "--color-label-chip-url-bg",
    category: "text",
    why: "a value chip's label is painted on the chip",
  },
  {
    fg: "--color-lang-promql-text",
    bg: "--color-lang-promql-bg",
    under: ["--color-surface-base"],
    category: "text",
    why: "a language pill's label is painted on the translucent pill",
  },
  {
    fg: "--color-nav-label-accent",
    bg: "--color-tabs-hover-bg",
    category: "text",
    why: "the hover label is painted on the tile's hover tint, which is darker than the page",
    themes: ["light"],
  },
  {
    fg: "--color-lang-vrl-text",
    bg: "--color-lang-vrl-bg",
    under: ["--color-surface-base"],
    category: "text",
    why: "a language pill's label is painted on the translucent pill",
  },
  {
    fg: "--color-pagination-item-active-text",
    bg: "--color-pagination-item-active-bg",
    category: "text",
    why: "the current page number sits on the active fill; in dark it is the primary button's foreground, judged on the button",
    themes: ["light"],
  },
  {
    fg: "--color-promo-webinar-text",
    bg: "--color-promo-webinar-accent",
    category: "text",
    why: "the promo bar paints its text on the accent fill",
  },
  {
    fg: "--color-syntax-builtin",
    bg: "--color-syntax-bg",
    category: "text",
    why: "syntax colours are painted on the code block, not the page",
  },
  {
    fg: "--color-syntax-comment",
    bg: "--color-code-bg",
    category: "text",
    why: "code snippets paint this syntax colour on the code well, their strictest surface",
  },
  {
    fg: "--color-syntax-keyword",
    bg: "--color-code-bg",
    category: "text",
    why: "code snippets paint this syntax colour on the code well, their strictest surface",
  },
  {
    fg: "--color-syntax-tag",
    bg: "--color-code-bg",
    category: "text",
    why: "code snippets paint this syntax colour on the code well, their strictest surface",
  },
  {
    fg: "--color-syntax-addition-fg",
    bg: "--color-syntax-addition-bg",
    category: "text",
    why: "an added line paints its text on the addition fill",
  },
  {
    fg: "--color-query-syntax-keyword",
    bg: "--color-surface-subtle",
    category: "text",
    why: "colorized queries are painted on the surface-subtle query well (DbmQueryText, SearchHistory)",
  },
  {
    fg: "--color-query-syntax-function",
    bg: "--color-surface-subtle",
    category: "text",
    why: "colorized queries are painted on the surface-subtle query well (DbmQueryText, SearchHistory)",
  },
  {
    fg: "--color-query-syntax-string",
    bg: "--color-surface-subtle",
    category: "text",
    why: "colorized queries are painted on the surface-subtle query well (DbmQueryText, SearchHistory)",
  },
  {
    fg: "--color-query-syntax-number",
    bg: "--color-surface-subtle",
    category: "text",
    why: "colorized queries are painted on the surface-subtle query well (DbmQueryText, SearchHistory)",
  },
  {
    fg: "--color-query-syntax-comment",
    bg: "--color-surface-subtle",
    category: "text",
    why: "colorized queries are painted on the surface-subtle query well (DbmQueryText, SearchHistory)",
  },
  {
    fg: "--color-onboarding-panel-text",
    bg: "--color-onboarding-choice-active-bg",
    category: "text",
    why: "onboarding text sits on the brand panel top and the brand-filled option; the option fill is as light as or lighter than the panel top in both themes. Panel text stays in the top part; the lighter end stop carries only the example screen",
  },
  {
    fg: "--color-toast-action-fg",
    bg: "--color-toast-action-bg",
    category: "text",
    why: "the toast action button paints its label on its own solid fill, never on the page",
  },
  {
    fg: "--color-assistant-mark-fg",
    bg: "--color-assistant-mark-bg",
    category: "non-text",
    why: "the assistant mark is a glyph drawn on its own tinted tile, never on the page",
  },
  {
    fg: "--color-ingest-accent-purple",
    bg: "--color-ingest-tint-purple",
    under: ["--color-surface-chrome-deeper"],
    category: "text",
    why: "the header's starter-pack and sample-data chips read in this accent on its own tint",
  },
  {
    fg: "--color-ingest-accent-blue",
    bg: "--color-ingest-tint-blue",
    under: ["--color-surface-base"],
    category: "non-text",
    why: "an ingestion card's icon is drawn on a tile in its own tint (EmptyStateIngestionCard.vue)",
  },
  {
    fg: "--color-ingest-accent-teal",
    bg: "--color-ingest-tint-teal",
    under: ["--color-surface-base"],
    category: "non-text",
    why: "an ingestion card's icon is drawn on a tile in its own tint (EmptyStateIngestionCard.vue)",
  },
  {
    fg: "--color-ingest-accent-amber",
    bg: "--color-ingest-tint-amber",
    under: ["--color-surface-base"],
    category: "non-text",
    why: "an ingestion card's icon is drawn on a tile in its own tint (EmptyStateIngestionCard.vue)",
  },
  {
    fg: "--color-ingest-accent-orange",
    bg: "--color-ingest-tint-orange",
    under: ["--color-surface-base"],
    category: "non-text",
    why: "an ingestion card's icon is drawn on a tile in its own tint (EmptyStateIngestionCard.vue)",
  },
  {
    fg: "--color-status-warning-text",
    bg: "--color-status-warning-bg",
    under: ["--color-surface-base"],
    category: "text",
    why: "a status chip or callout paints its text on its own tint",
  },
  {
    fg: "--color-status-error-text",
    bg: "--color-status-error-bg",
    under: ["--color-surface-base"],
    category: "text",
    why: "a status chip or callout paints its text on its own tint",
  },
  {
    fg: "--color-status-success-text",
    bg: "--color-status-success-bg",
    under: ["--color-surface-base"],
    category: "text",
    why: "a status chip or callout paints its text on its own tint",
  },
];

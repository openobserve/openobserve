/**
 * Button.types.ts — single source of truth for all OButton public types.
 * No types should be defined inline in Button.vue.
 */

import type { PrimitiveProps } from "reka-ui";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";

/** Visual style variant — design is baked in, no style override props */
export type ButtonVariant =
  | "primary"
  | "secondary"
  | "outline"
  | "ghost"
  | "ghost-primary"
  | "ghost-muted"
  | "ghost-subtle"
  | "ghost-destructive"
  // Flat + positive green text — play/resume (enable) actions, mirror of ghost-destructive
  | "ghost-success"
  | "ghost-warning"
  | "ghost-neutral"
  | "outline-destructive"
  // Solid "stop this running operation" red — distinct from destructive
  // (delete/danger): a query/task actively in flight that a click will abort
  | "cancel-query"
  | "sidebar-toggle"
  // Dedicated variant for sidebar panel collapse/expand icon button
  | "panel-collapse"
  // Primary-colored tall-narrow vertical rectangle — for splitter collapse/expand buttons
  | "sidebar-button"
  | "destructive"
  // Icon-only exclude-filter toggle (≠) — lighter red than destructive; glyph-on-fill, so 3:1 non-text contrast applies
  | "filter-exclude"
  // AI-themed gradient — purple→pink gradient background, white text (AI send/generate buttons)
  | "ai-gradient"
  // Soft AI tint, full AI gradient on hover (AI icon buttons: header AI button, editor AI toggles)
  | "ai-subtle"
  // Use on dark gradient backgrounds — white background with primary text
  | "on-dark-primary"
  // Use on dark gradient backgrounds — transparent with white border/text
  | "on-dark-ghost"
  // Solid warning (yellow) background — use to draw attention to a required action
  | "warning"
  // Solid amber for a Run/Apply button whose result is behind unapplied edits; never the theme accent (light amber-400, dark amber-500)
  | "pending"
  // Destination preview buttons — brand-colored CTAs inside alert destination preview cards
  | "preview-slack"
  | "preview-teams"
  | "preview-email"
  | "preview-opsgenie"
  // Generic preview action button — for destination previews with no specific brand color
  | "preview-action"
  // Webinar banner dismiss — inline text-link style button for the top bar banner
  | "webinar-dismiss"
  // Banner action — inline text-link style button for actions inside an OBanner bar
  | "banner-dismiss"
  // Text link inside running copy (a description, a help line); keeps the surrounding font size
  | "link"
  // Words of a read-back sentence that are themselves an action: plain text until hover or focus
  | "phrase"
  // Pricing template chip — pill-shaped toggle chip for quick-setup template selection
  | "pricing-chip"
  | "section-chip"
  // Outline with primary color text + border — for "always highlighted" branded badges (e.g. edition indicator)
  | "outline-primary"
  // A button that opens a search or picker, e.g. the header Ctrl K trigger
  | "field"
  // Dashed outline "add tile" — transparent bg, dashed muted border + muted icon.
  // For the small "+" add-affordance buttons in the query builder (add join / filter / condition).
  | "dashed"
  // Soft categorical badge fill (bg + text) for colour-coded identity tiles, e.g. a cluster code in a hot bar
  | "tint-teal"
  | "tint-purple"
  | "tint-blue"
  | "tint-orange"
  // Table-cell content that is itself the action: no chrome, full cell width, stacked lines.
  | "cell"
  // Borderless list row whose whole content is the action.
  | "row"
  // Outlined prompt whose message is the action, e.g. a locked section.
  | "locked-body";

/** Size controls height, padding, font-size, and border-radius */
export type ButtonSize =
  | "xs"
  | "chip"
  | "sm"
  | "sm-action"
  | "md"
  | "cta"
  | "lg"
  | "icon"
  | "icon-xs"
  | "icon-xs-circle"
  | "icon-xs-sq"
  | "icon-chip"
  | "icon-sm"
  | "icon-md"
  | "icon-lg"
  | "icon-circle"
  | "icon-circle-sm"
  // 30×30px square — matches toolbar icon button height (share/hamburger/auto-refresh)
  | "icon-toolbar"
  // 26px rounded-default — compact modern icon button for panel header collapse/expand
  | "icon-panel"
  // Tall narrow vertical rectangle — 32×20px for splitter collapse/expand buttons
  | "sidebar-button"
  // 30px labeled button — matches toolbar icon height for labeled outline toolbar buttons
  | "sm-toolbar"
  | "xs-grouped"
  // Chip with fixed 12px font — for dashboard query builder axis field chips
  | "chip-12";

export interface ButtonProps extends PrimitiveProps {
  /** Visual style variant */
  variant?: ButtonVariant;
  /** Component size */
  size?: ButtonSize;
  /** Disables the button and all interaction */
  disabled?: boolean;
  /** Keeps an unavailable button focusable so its reason can be reached. */
  focusableUnavailable?: boolean;
  /** Associates the unavailable button with its reason. */
  descriptionId?: string;
  /** Shows loading state and disables interaction */
  loading?: boolean;
  /** `false` keeps the busy state but never spins, for a control whose region already shows one spinner. */
  spinner?: boolean;
  /** Applies active/selected state styling (overrides variant to primary appearance) */
  active?: boolean;
  /** Native button type attribute — only meaningful when as="button" */
  type?: "button" | "submit" | "reset";
  /** Makes the button a block-level element ( full width, flex instead of inline-flex ) */
  block?: boolean; /**
   * Renders an OIcon to the left of the label.
   * If the #icon-left slot is also provided, the slot takes precedence.
   */
  iconLeft?: IconName;
  /**
   * Renders an OIcon to the right of the label.
   * If the #icon-right slot is also provided, the slot takes precedence.
   */
  iconRight?: IconName;
}

export interface ButtonEmits {
  (e: "click", event: MouseEvent): void;
}

export interface ButtonSlots {
  /** Main label / content */
  default?: () => unknown;
  /** Explains why the focusable button cannot perform its action. */
  "unavailable-reason"?: () => unknown;
  /** Icon placed before the label */
  "icon-left"?: () => unknown;
  /** Icon placed after the label */
  "icon-right"?: () => unknown;
}

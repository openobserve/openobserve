/**
 * ODrawer.types.ts — public types for ODrawer.
 *
 * ODrawer is a slide-in panel anchored to the left or right edge of the
 * viewport. It shares the same visual surface tokens as ODialog but differs
 * in positioning and transition (slide instead of zoom/fade).
 */

import type { I18nText } from "@/types/i18n";

import type { ButtonVariant } from "@/lib/core/Button/OButton.types";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";

/** Which viewport edge the drawer slides in from. */
export type DrawerSide = "right" | "left";

/**
 * Panel width presets.
 * sm=360px | md=480px (default) | lg=640px | xl=800px | xxl=1000px | full=100vw
 */
export type DrawerSize = "sm" | "md" | "lg" | "xl" | "xxl" | "full";

export interface DrawerProps {
  /** Controlled open state — use with v-model:open */
  open?: boolean;

  /**
   * Edge the drawer slides in from.
   * @default "right"
   */
  side?: DrawerSide;

  /**
   * Prevents the drawer from closing when the user clicks the overlay
   * or presses Escape.
   * @default false
   */
  persistent?: boolean;

  /**
   * Panel width preset.
   * sm=360px | md=480px (default) | lg=640px | xl=800px | full=100vw
   * @default "md"
   */
  size?: DrawerSize;

  /**
   * Explicit panel width in rem or as a percentage of the viewport width (1–100).
   * When provided, overrides the `size` preset entirely.
   */
  width?: number | string;

  /**
   * Full-bleed body (SPACING_AUDIT.md §7/§8). By default the drawer body owns a
   * single, fixed inset — the same `--spacing-dialog-content-*` token ODialog
   * uses — so every drawer's content lines up identically and consumers never
   * hand-roll their own body padding. Set `bleed` for the exceptions that must
   * reach the edges: code/JSON editors, embedded dashboards, and full-width
   * tables/detail views that supply their own inset. This is the only body-
   * spacing knob, on purpose — a fixed default with one escape hatch, not a
   * size scale.
   */
  bleed?: boolean;

  /**
   * Convenience prop: plain-text title rendered in the header.
   * Ignored when the `header` slot is provided.
   */
  title?: I18nText;

  /**
   * Optional data-test attribute rendered on the structured title element,
   * so consumers using the `title`/`subTitle` props keep a stable test hook.
   */
  titleDataTest?: string;

  /**
   * Whether to render a built-in × close button in the header.
   * Only applies when `persistent` is false.
   * @default true
   */
  showClose?: boolean;

  /**
   * When true, the backdrop overlay is hidden so the rest of the page remains
   * interactive and visually unobscured (a seamless dialog).
   * @default false
   */
  seamless?: boolean;

  /** Accessible name for a drawer that renders its own header (no `title`). */
  ariaLabel?: string;

  // ── Header subtitle ────────────────────────────────────────────────────

  /**
   * Optional subtitle rendered below the title in the header, left-aligned.
   * Ignored when the `header` slot is provided.
   */
  subTitle?: I18nText;

  /** Optional data-test attribute rendered on the structured subtitle element. */
  subTitleDataTest?: string;

  // ── Inbuilt footer buttons ──────────────────────────────────────────────

  /**
   * When provided, the built-in primary button becomes type="submit" associated
   * with this form id. Enables Enter-key submission for forms in the drawer body.
   */
  formId?: string;

  /** Label for the primary action button (right side). Omit to hide. */
  primaryButtonLabel?: I18nText;
  /** data-test for the primary button. @default "o-drawer-primary-btn" */
  primaryButtonDataTest?: string;
  primaryButtonIconLeft?: IconName;
  /** Label for the secondary action button (right of neutral, left of primary). Omit to hide. */
  secondaryButtonLabel?: I18nText;
  /** Label for the neutral action button (left side). Omit to hide. */
  neutralButtonLabel?: I18nText;

  /** OButton variant for the primary button. @default "primary" */
  primaryButtonVariant?: ButtonVariant;
  /** OButton variant for the secondary button. @default "secondary" */
  secondaryButtonVariant?: ButtonVariant;
  /** OButton variant for the neutral button. @default "ghost" */
  neutralButtonVariant?: ButtonVariant;

  /** Explicitly disables the primary button. Auto-disabled when any button is loading. */
  primaryButtonDisabled?: boolean;
  /** Explicitly disables the secondary button. Auto-disabled when any button is loading. */
  secondaryButtonDisabled?: boolean;
  /** Explicitly disables the neutral button. Auto-disabled when any button is loading. */
  neutralButtonDisabled?: boolean;

  /** Shows loading spinner on primary button (also disables all buttons). */
  primaryButtonLoading?: boolean;
  /** Shows loading spinner on secondary button (also disables all buttons). */
  secondaryButtonLoading?: boolean;
  /** Shows loading spinner on neutral button (also disables all buttons). */
  neutralButtonLoading?: boolean;

  /**
   * When true (default), the default slot content is only rendered while the
   * drawer is open and destroyed when it closes. Set to false for drawers that
   * must preserve component state between open/close cycles.
   * @default true
   */
  lazy?: boolean;

  /**
   * When provided, portals the drawer into this element and uses `position:
   * absolute` so the panel is scoped to the element's bounds rather than the
   * full viewport. The target element must have `position: relative` and
   * `overflow: hidden`.
   * Accepts an HTMLElement reference or a CSS selector string.
   * @default undefined  (portals to document.body with fixed positioning)
   */
  portalTarget?: string | HTMLElement | null;

  /** Element (or CSS selector) the drawer starts from, so app chrome above it stays visible; re-measured on resize. */
  anchor?: string | HTMLElement | null;

  /** Which edge of `anchor` the drawer starts at. Default: "top". */
  anchorEdge?: "top" | "bottom";

  /** Render the portal in place for a contained drawer surface. Default: false. */
  inline?: boolean;

  /** Called before the close button, Escape or an outside click closes the drawer; return false to keep it open. */
  closeGuard?: () => boolean;

  /** When false, the page behind stays interactive and only the close button or Escape outside a field closes it. Default: true. */
  modal?: boolean;

  /** Stops at a column pinned at the viewport end (the assistant panel), which stays usable beside the drawer. Default: false. */
  insetBeside?: boolean;

  returnFocusTo?: () => HTMLElement | null;
}

export interface DrawerEmits {
  /** Fires whenever the open state changes — use with v-model:open */
  (e: "update:open", value: boolean): void;
  /** Fires when the primary inbuilt button is clicked. */
  (e: "click:primary"): void;
  /** Fires when the secondary inbuilt button is clicked. */
  (e: "click:secondary"): void;
  /** Fires when the neutral inbuilt button is clicked. */
  (e: "click:neutral"): void;
  (e: "after-close"): void;
}

export interface DrawerSlots {
  /**
   * Element that opens the drawer.
   * Rendered as-child into Reka's DialogTrigger.
   * Omit when controlling open state via v-model:open.
   */
  trigger?: () => unknown;

  /**
   * Header section at the top of the drawer, above the scrollable body.
   * When provided, the `title` prop is ignored and sub-slots are also ignored.
   */
  header?: () => unknown;

  /**
   * Optional left sub-slot in the header row.
   * Rendered between the title/subtitle block and `#header-right`.
   * Ignored when the `#header` full-override slot is provided.
   */
  "header-left"?: () => unknown;

  /**
   * Optional right sub-slot in the header row.
   * Rendered between `#header-left` (or the title block) and the close button.
   * Ignored when the `#header` full-override slot is provided.
   */
  "header-right"?: () => unknown;

  /**
   * Body / content — the main scrollable area.
   */
  default?: () => unknown;

  /** Supporting text beside the built-in footer actions. */
  "footer-left"?: () => unknown;

  /**
   * Footer section — always visible above the bottom edge; never scrolls.
   */
  footer?: () => unknown;
}

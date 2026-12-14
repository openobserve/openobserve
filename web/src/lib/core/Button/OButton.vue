<script setup lang="ts">
import type { ButtonProps, ButtonEmits, ButtonSlots } from "./OButton.types";
import { Primitive } from "reka-ui";
import {
  computed,
  getCurrentInstance,
  ref,
  onMounted,
  onBeforeUnmount,
  useAttrs,
  useId,
} from "vue";
import { UNNAMED_ICON_ONLY_DELAY_MS, warnIfUnnamedIconOnly } from "./iconOnlyName";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { useFeatureLock } from "@/composables/useFeatureLock";
import { useDelayedFlag } from "@/composables/shared/useDelayedFlag";
import { LOADER_DELAY_MS } from "@/lib/styles/motion";
import { activates } from "./activation";

defineOptions({ inheritAttrs: false });

const props = withDefaults(defineProps<ButtonProps>(), {
  as: "button",
  variant: "primary",
  size: "md",
  type: "button",
  disabled: false,
  focusableUnavailable: false,
  loading: false,
  spinner: true,
  active: false,
  block: false,
});

const emit = defineEmits<ButtonEmits>();
const attrs = useAttrs();
const id = useId();
const { locked } = useFeatureLock();
const isDisabled = computed(() => props.disabled || locked.value);
// No native `disabled` reaches an anchor or a slotted child, so a locked one is styled and blocked by hand.
const lockedLink = computed(() => locked.value && (props.as !== "button" || !!props.asChild));
const unavailable = computed(() => isDisabled.value && props.focusableUnavailable);
// A busy button stays focusable (no native disabled), so it looks and acts unavailable without losing focus.
const inactive = computed(() => unavailable.value || props.loading);
// The button is busy at once; the spinner waits so a fast action never flashes one.
const showSpinner = useDelayedFlag(() => props.loading && props.spinner, LOADER_DELAY_MS);
const reasonId = computed(() => props.descriptionId ?? `${id}-reason`);
const rootRef = ref<{ $el?: Element } | null>(null);
// Labels that arrive with data are not unnamed, so the dev check waits for them.
let nameCheckTimer: ReturnType<typeof setTimeout> | undefined;
onMounted(() => {
  if (!import.meta.env.DEV || import.meta.env.MODE === "test") return;
  nameCheckTimer = setTimeout(
    () => warnIfUnnamedIconOnly(rootRef.value?.$el),
    UNNAMED_ICON_ONLY_DELAY_MS,
  );
});
onBeforeUnmount(() => clearTimeout(nameCheckTimer));

defineSlots<ButtonSlots>();

// Variant class map - every entry is a full token-based class string
// Inside a hovered table row a neutral ghost hover would match the row fill, so it steps up to the row-action fill.
const variantClasses: Record<NonNullable<ButtonProps["variant"]>, string> = {
  primary: [
    "bg-button-primary text-button-primary-foreground",
    "enabled:hover:bg-button-primary-hover",
    "enabled:active:bg-button-primary-active",
    "focus-visible:ring-3 focus-visible:ring-button-primary-hover",
    "disabled:bg-button-primary-disabled disabled:text-button-primary-foreground",
  ].join(" "),
  secondary: [
    "bg-button-secondary text-button-secondary-foreground",
    "enabled:hover:bg-button-secondary-hover",
    "group-hover/row:enabled:hover:not-active:bg-table-row-action-hover-bg",
    "enabled:active:bg-button-secondary-active",
    "focus-visible:ring-3 focus-visible:ring-button-secondary-focus-ring",
    "disabled:bg-button-secondary-disabled disabled:text-text-disabled",
  ].join(" "),
  outline: [
    "bg-transparent text-button-outline-text border border-button-outline-border",
    "enabled:hover:bg-button-outline-hover-bg enabled:hover:border-button-outline-hover-border",
    "enabled:active:bg-button-outline-active-bg",
    "focus-visible:ring-3 focus-visible:ring-button-outline-hover-border",
    "disabled:opacity-50",
  ].join(" "),
  ghost: [
    "bg-transparent text-button-ghost-text border-0",
    "enabled:hover:bg-button-ghost-hover-bg",
    "group-hover/row:enabled:hover:not-active:bg-table-row-action-hover-bg",
    "enabled:active:bg-button-ghost-active-bg",
    "focus-visible:ring-3 focus-visible:ring-button-ghost-focus-ring",
    "disabled:text-text-disabled",
  ].join(" "),
  "ghost-primary": [
    "bg-transparent text-button-ghost-primary-text border-0",
    "enabled:hover:text-button-ghost-primary-hover-text enabled:hover:bg-button-ghost-primary-hover-bg",
    "group-hover/row:enabled:hover:not-active:bg-table-row-action-hover-bg",
    "enabled:active:bg-button-ghost-primary-active-bg",
    "focus-visible:ring-3 focus-visible:ring-button-ghost-primary-focus-ring",
    "disabled:text-text-disabled",
  ].join(" "),
  "ghost-muted": [
    "bg-transparent text-button-ghost-muted-text border-0",
    "enabled:hover:text-button-ghost-muted-hover-text enabled:hover:bg-button-ghost-muted-hover-bg",
    "group-hover/row:enabled:hover:not-active:bg-table-row-action-hover-bg",
    "enabled:active:bg-button-ghost-muted-active-bg",
    "focus-visible:ring-3 focus-visible:ring-button-ghost-muted-focus-ring",
    "disabled:text-text-disabled",
  ].join(" "),
  "ghost-subtle": [
    "bg-transparent text-button-ghost-subtle-text border-0 opacity-60",
    "enabled:hover:opacity-100 enabled:hover:bg-button-ghost-subtle-hover-bg",
    "group-hover/row:enabled:hover:not-active:bg-table-row-action-hover-bg",
    "enabled:active:bg-button-ghost-subtle-active-bg",
    "focus-visible:ring-3 focus-visible:ring-button-ghost-subtle-focus-ring",
    "disabled:text-text-disabled disabled:opacity-30",
  ].join(" "),
  "ghost-destructive": [
    "bg-transparent text-button-ghost-destructive-text border-0",
    "enabled:hover:bg-button-ghost-destructive-hover-bg",
    "enabled:active:bg-button-ghost-destructive-active-bg",
    "focus-visible:ring-3 focus-visible:ring-button-ghost-destructive-focus-ring",
    "disabled:opacity-60",
  ].join(" "),
  "ghost-success": [
    "bg-transparent text-button-ghost-success-text border-0",
    "enabled:hover:bg-button-ghost-success-hover-bg",
    "enabled:active:bg-button-ghost-success-active-bg",
    "focus-visible:ring-3 focus-visible:ring-button-ghost-success-focus-ring",
    "disabled:opacity-60",
  ].join(" "),
  destructive: [
    "bg-button-destructive text-button-destructive-foreground",
    "enabled:hover:bg-button-destructive-hover",
    "enabled:active:bg-button-destructive-hover",
    "focus-visible:ring-3 focus-visible:ring-button-destructive-hover",
    "disabled:opacity-60",
  ].join(" "),
  "filter-exclude": [
    "bg-error-500 text-button-destructive-foreground border-0",
    "enabled:hover:bg-error-600",
    "enabled:active:bg-error-600",
    "focus-visible:ring-3 focus-visible:ring-error-600",
    "disabled:opacity-60",
  ].join(" "),
  "ghost-warning": [
    "bg-transparent text-button-ghost-warning-text border-0",
    "enabled:hover:bg-button-ghost-warning-hover-bg",
    "enabled:active:bg-button-ghost-warning-active-bg",
    "focus-visible:ring-3 focus-visible:ring-button-ghost-warning-focus-ring",
    "disabled:opacity-60",
  ].join(" "),
  warning: [
    "bg-button-warning text-button-warning-foreground border border-button-warning-border",
    "enabled:hover:bg-button-warning-hover",
    "enabled:active:bg-button-warning-active",
    "focus-visible:ring-3 focus-visible:ring-button-warning-focus-ring",
    "disabled:opacity-60",
  ].join(" "),
  // A stale result awaiting a re-run is not an alert, so it stays off the solid warning fill.
  pending: [
    "bg-button-pending-bg text-button-pending-text border border-button-pending-bg",
    "enabled:hover:bg-button-pending-hover-bg enabled:hover:border-button-pending-hover-bg",
    "enabled:active:bg-button-pending-active-bg enabled:active:border-button-pending-active-bg",
    "focus-visible:ring-3 focus-visible:ring-button-pending-focus-ring",
    "disabled:opacity-60",
  ].join(" "),
  // Neutral ghost: inherits parent text color — used for compact inline action buttons
  // where no color accent is desired (e.g. field adder buttons +X +Y +B +F)
  "ghost-neutral": [
    "bg-transparent text-inherit border-0",
    "enabled:hover:bg-button-ghost-hover-bg",
    "group-hover/row:enabled:hover:not-active:bg-table-row-action-hover-bg",
    "enabled:active:bg-button-ghost-active-bg",
    "focus-visible:ring-3 focus-visible:ring-button-ghost-focus-ring",
    "disabled:opacity-50",
  ].join(" "),
  // Outline destructive: transparent bg + red border + red text — use for destructive actions
  // that need visible affordance without the full filled destructive background
  "outline-destructive": [
    "bg-transparent text-button-ghost-destructive-text border border-button-ghost-destructive-text",
    "enabled:hover:bg-button-ghost-destructive-hover-bg",
    "enabled:active:bg-button-ghost-destructive-active-bg",
    "focus-visible:ring-3 focus-visible:ring-button-ghost-destructive-focus-ring",
    "disabled:opacity-50",
  ].join(" "),
  // Stop a running operation (query/task in flight) — distinct from
  // destructive (delete/danger). No dedicated hover/active token yet, so
  // states are opacity-derived from the one cancel-query-bg color.
  "cancel-query": [
    "bg-cancel-query-bg text-button-primary-foreground",
    "enabled:hover:opacity-90",
    "enabled:active:opacity-80",
    "focus-visible:ring-3 focus-visible:ring-cancel-query-bg",
    "disabled:opacity-60",
  ].join(" "),
  // Panel collapse: ghost muted — for sidebar panel header collapse/expand.
  // Transparent bg, muted icon color, subtle hover. Blends into header without visual weight.
  "panel-collapse": [
    "bg-transparent text-button-ghost-muted-text border-0",
    "enabled:hover:text-button-ghost-muted-hover-text enabled:hover:bg-button-ghost-muted-hover-bg",
    "group-hover/row:enabled:hover:not-active:bg-table-row-action-hover-bg",
    "enabled:active:bg-button-ghost-muted-active-bg",
    "focus-visible:ring-3 focus-visible:ring-button-ghost-muted-focus-ring",
    "disabled:opacity-50",
  ].join(" "),
  // Primary-colored tall-narrow vertical rectangle — for splitter collapse/expand buttons
  "sidebar-button": [
    "bg-button-primary text-button-primary-foreground",
    "enabled:hover:bg-button-primary-hover",
    "enabled:active:bg-button-primary-active",
    "focus-visible:ring-3 focus-visible:ring-button-primary-hover",
    "disabled:bg-button-primary-disabled disabled:text-button-primary-foreground",
  ].join(" "),
  // Sidebar toggle: bg-surface border shadow — for persistent panel collapse/expand buttons
  "sidebar-toggle": [
    "bg-surface-panel text-button-ghost-text border border-border-default",
    "enabled:hover:bg-button-ghost-hover-bg enabled:hover:border-button-border-hover",
    "group-hover/row:enabled:hover:not-active:bg-table-row-action-hover-bg",
    "enabled:active:bg-button-ghost-active-bg",
    "focus-visible:ring-3 focus-visible:ring-button-ghost-focus-ring",
    "disabled:opacity-50",
  ].join(" "),
  // AI-themed gradient — purple→pink gradient background, white text
  "ai-gradient": [
    "bg-gradient-ai text-white border-0",
    "enabled:hover:shadow-md enabled:hover:shadow-ai-accent/40",
    "enabled:active:opacity-90",
    "focus-visible:ring-3 focus-visible:ring-ai-accent",
    "disabled:opacity-40",
  ].join(" "),
  // The v1.2 AI icon button: a soft AI tint at rest, the full AI gradient with a white spark on hover.
  "ai-subtle": [
    "group bg-gradient-ai-subtle text-ai-accent border-0",
    "transition-[background,box-shadow,color] duration-300 ease-in-out",
    "enabled:hover:bg-gradient-ai enabled:hover:text-white enabled:hover:shadow-md enabled:hover:shadow-ai-accent/35",
    "dark:text-white dark:shadow-md dark:shadow-ai-accent/20 dark:enabled:hover:shadow-ai-accent/35",
    "focus-visible:ring-3 focus-visible:ring-ai-accent",
    "[&_[data-test=assistant-spark]]:transition-[filter] enabled:hover:[&_[data-test=assistant-spark]]:brightness-0 enabled:hover:[&_[data-test=assistant-spark]]:invert",
    "disabled:opacity-50",
  ].join(" "),
  // On-dark primary — white background with primary color text, for use on dark gradient panels
  "on-dark-primary": [
    "bg-white text-button-on-dark-primary-text font-bold border-0 shadow-md",
    "enabled:hover:shadow-lg",
    "enabled:active:opacity-90",
    "focus-visible:ring-3 focus-visible:ring-white/50",
    "disabled:opacity-50",
  ].join(" "),
  // On-dark ghost — transparent with white border/text, for use on dark gradient panels
  "on-dark-ghost": [
    "bg-transparent text-white border-2 border-white/30",
    "enabled:hover:bg-white/10 enabled:hover:border-white/50",
    "enabled:active:opacity-90",
    "focus-visible:ring-3 focus-visible:ring-white/50",
    "disabled:opacity-50",
  ].join(" "),
  // Destination preview buttons — brand-colored CTAs inside alert destination preview cards.
  // The cards are fixed-light brand replicas, so each label uses its fixed
  // `text-brand-*-foreground` token, never the theme-following text-text-inverse.
  // preview-slack: Slack green (#007a5a)
  "preview-slack": [
    "bg-brand-slack text-brand-slack-foreground border-0 !rounded !text-sm !h-auto !py-2 !px-3",
    "enabled:hover:bg-brand-slack-hover",
    "disabled:opacity-60",
  ].join(" "),
  // preview-teams: Microsoft Teams purple (#6264a7)
  "preview-teams": [
    "bg-brand-teams text-brand-teams-foreground border-0 !rounded !h-auto !py-2 !px-4",
    "enabled:hover:bg-brand-teams-hover",
    "disabled:opacity-60",
  ].join(" "),
  // preview-email: Email blue (#0069d9)
  "preview-email": [
    "bg-brand-email text-brand-email-foreground border-0 !rounded !h-auto !py-3 !px-6",
    "enabled:hover:bg-brand-email-hover",
    "disabled:opacity-60",
  ].join(" "),
  // preview-opsgenie: Opsgenie ink (dark neutral CTA). Was a scoped
  // `.opsgenie-actions button` override in DestinationPreview.vue that beat this
  // variant map from unlayered CSS; it belongs with its sibling brand variants.
  "preview-opsgenie": [
    "bg-brand-email-ink text-brand-email-ink-foreground border-0 !rounded !text-sm !h-auto !py-2 !px-3",
    "enabled:hover:bg-brand-email-ink-deep",
    "disabled:opacity-60",
  ].join(" "),
  // preview-action: Generic action button for destination previews with no brand color
  "preview-action": [
    "bg-transparent text-button-outline-text border border-button-outline-border !rounded !h-auto !py-2 !px-3 !text-sm",
    "enabled:hover:bg-button-outline-hover-bg",
    "disabled:opacity-60",
  ].join(" "),
  // webinar-dismiss: Inline text-link style for the webinar top bar banner dismiss button
  "webinar-dismiss": [
    "bg-transparent border-0 text-promo-webinar-link underline font-bold text-compact whitespace-nowrap",
    "h-auto! p-0!",
    "enabled:hover:text-promo-webinar-link-hover",
    "disabled:opacity-60",
  ].join(" "),
  // banner-dismiss: Inline text-link style for the actions inside an OBanner bar.
  // Inherits the banner's own text color so it reads correctly on every variant.
  "banner-dismiss": [
    "bg-transparent border-0 text-inherit underline font-bold text-compact whitespace-nowrap",
    "h-auto! p-0!",
    "enabled:hover:opacity-80",
    "disabled:opacity-60",
  ].join(" "),
  // link: an action that reads as a link inside running copy, at the copy's own size.
  link: [
    "bg-transparent border-0 text-text-link underline underline-offset-2",
    "h-auto! p-0! align-baseline",
    "enabled:hover:opacity-80",
    "focus-visible:ring-3 focus-visible:ring-button-outline-hover-border",
  ].join(" "),
  // phrase: words in a sentence that open what they describe; the hover fill is the only affordance.
  phrase: [
    "bg-transparent border-0 text-inherit font-normal text-start rounded-default",
    "inline! h-auto! px-0.5! py-0! -mx-0.5! align-baseline whitespace-normal!",
    "enabled:hover:bg-button-ghost-hover-bg",
    "focus-visible:ring-3 focus-visible:ring-button-ghost-focus-ring",
  ].join(" "),
  // outline-primary: Subtle primary bg + primary text + primary border — always visually highlighted.
  // Use for edition/tier badges that must stand out without being a heavy CTA.
  "outline-primary": [
    "bg-button-ghost-primary-active-bg text-button-ghost-primary-hover-text border border-button-outline-hover-border",
    "enabled:hover:bg-button-ghost-primary-active-bg enabled:hover:border-button-outline-hover-border",
    "enabled:active:bg-button-ghost-primary-active-bg",
    "focus-visible:ring-3 focus-visible:ring-button-ghost-primary-focus-ring",
    "disabled:opacity-50",
  ].join(" "),
  // field: a button that opens a search or picker.
  field: [
    "bg-input-bg text-text-secondary border border-border-default",
    "enabled:hover:border-input-border",
    "focus-visible:border-input-border-focus focus-visible:ring-[0.0625rem] focus-visible:ring-focus-ring-accent",
    "disabled:opacity-50",
  ].join(" "),
  // dashed: "add tile" — transparent bg, dashed muted border + muted icon/text.
  // For the small "+" add-affordance buttons in the query builder (add join / filter / condition).
  dashed: [
    "bg-transparent text-button-ghost-muted-text border border-dashed border-button-outline-border",
    "enabled:hover:bg-button-ghost-hover-bg enabled:hover:border-button-border-hover enabled:hover:text-button-ghost-text",
    "group-hover/row:enabled:hover:not-active:bg-table-row-action-hover-bg",
    "enabled:active:bg-button-ghost-active-bg",
    "focus-visible:ring-3 focus-visible:ring-button-ghost-focus-ring",
    "disabled:opacity-50",
  ].join(" "),
  // cell: table-cell content that is itself the action; overrides the size box so the lines stack.
  cell: [
    "bg-transparent border-0 text-inherit text-left font-normal rounded-default",
    "h-auto! w-full p-0! flex-col! items-stretch! justify-center! gap-1! whitespace-normal!",
    "enabled:hover:opacity-80",
    "focus-visible:ring-3 focus-visible:ring-button-ghost-focus-ring",
    "disabled:opacity-60",
  ].join(" "),
  // row: list row whose content is itself the action.
  row: [
    "bg-transparent text-button-ghost-text border-0 text-start rounded-default",
    "h-auto! justify-between! gap-3! px-0! py-1.5!",
    "enabled:hover:bg-button-ghost-hover-bg",
    "group-hover/row:enabled:hover:not-active:bg-table-row-action-hover-bg",
    "enabled:active:bg-button-ghost-active-bg",
    "focus-visible:ring-3 focus-visible:ring-button-ghost-focus-ring",
    "disabled:text-text-disabled",
  ].join(" "),
  // locked-body: outlined prompt whose message is the action.
  "locked-body": [
    "bg-transparent text-button-outline-text border border-button-outline-border text-start",
    "h-auto! justify-start! px-3! py-3! whitespace-normal!",
    "enabled:hover:bg-button-outline-hover-bg enabled:hover:border-button-outline-hover-border",
    "enabled:active:bg-button-outline-active-bg",
    "focus-visible:ring-3 focus-visible:ring-button-outline-hover-border",
    "disabled:opacity-50",
  ].join(" "),
  // pricing-chip: Pill-shaped toggle chip for model pricing quick-setup template selection
  "pricing-chip": [
    "bg-transparent text-inherit border border-border-default",
    "!rounded-full !text-xs !font-medium !h-auto !py-1.25 !px-3.5 !gap-1.5",
    "transition-colors duration-(--duration-control) ease-(--ease-control)",
    "enabled:hover:border-accent enabled:hover:text-accent-on-tint enabled:hover:bg-button-ghost-hover-bg",
    "group-hover/row:enabled:hover:not-active:bg-table-row-action-hover-bg",
    "disabled:opacity-60",
  ].join(" "),
  "section-chip": [
    "bg-transparent text-text-body border border-border-default whitespace-nowrap",
    "!rounded-full !h-auto !py-1 !px-3 !text-sm",
    "enabled:hover:bg-button-ghost-hover-bg",
    "aria-[current=location]:bg-surface-accent-active aria-[current=location]:border-button-outline-hover-border",
    "aria-[current=location]:text-text-heading aria-[current=location]:font-semibold",
    "focus-visible:ring-3 focus-visible:ring-button-ghost-focus-ring",
    "disabled:opacity-60",
  ].join(" "),
  // tint-*: soft categorical badge fill for tiles that identify an entity by colour, e.g. a cluster code.
  "tint-teal": [
    "bg-badge-teal-soft-bg text-badge-teal-soft-text border-0",
    "enabled:hover:brightness-95",
    "focus-visible:ring-3 focus-visible:ring-button-ghost-primary-focus-ring",
    "disabled:opacity-60",
  ].join(" "),
  "tint-purple": [
    "bg-badge-purple-soft-bg text-badge-purple-soft-text border-0",
    "enabled:hover:brightness-95",
    "focus-visible:ring-3 focus-visible:ring-button-ghost-primary-focus-ring",
    "disabled:opacity-60",
  ].join(" "),
  "tint-blue": [
    "bg-badge-blue-soft-bg text-badge-blue-soft-text border-0",
    "enabled:hover:brightness-95",
    "focus-visible:ring-3 focus-visible:ring-button-ghost-primary-focus-ring",
    "disabled:opacity-60",
  ].join(" "),
  "tint-orange": [
    "bg-badge-orange-soft-bg text-badge-orange-soft-text border-0",
    "enabled:hover:brightness-95",
    "focus-visible:ring-3 focus-visible:ring-button-ghost-primary-focus-ring",
    "disabled:opacity-60",
  ].join(" "),
};

const disabledVariantClasses: Record<NonNullable<ButtonProps["variant"]>, string> = {
  "section-chip": "opacity-60",
  primary: "bg-button-primary-disabled text-button-primary-foreground",
  secondary: "bg-button-secondary-disabled text-text-disabled",
  outline: "opacity-50",
  ghost: "text-text-disabled",
  "ghost-primary": "text-text-disabled",
  "ghost-muted": "text-text-disabled",
  "ghost-subtle": "text-text-disabled opacity-30",
  "ghost-destructive": "opacity-60",
  "ghost-success": "opacity-60",
  destructive: "opacity-60",
  "filter-exclude": "opacity-60",
  "ghost-warning": "opacity-60",
  warning: "opacity-60",
  pending: "opacity-60",
  "ghost-neutral": "opacity-50",
  "outline-destructive": "opacity-50",
  "cancel-query": "opacity-60",
  "panel-collapse": "opacity-50",
  "sidebar-button": "bg-button-primary-disabled text-button-primary-foreground",
  "sidebar-toggle": "opacity-50",
  "ai-gradient": "opacity-40",
  "ai-subtle": "opacity-50",
  "on-dark-primary": "opacity-50",
  "on-dark-ghost": "opacity-50",
  "preview-slack": "opacity-60",
  "preview-teams": "opacity-60",
  "preview-email": "opacity-60",
  "preview-opsgenie": "opacity-60",
  "preview-action": "opacity-60",
  "webinar-dismiss": "opacity-60",
  "banner-dismiss": "opacity-60",
  link: "opacity-60",
  phrase: "opacity-60",
  "outline-primary": "opacity-50",
  field: "opacity-50",
  dashed: "opacity-50",
  "pricing-chip": "opacity-60",
  "tint-teal": "opacity-60",
  "tint-purple": "opacity-60",
  "tint-blue": "opacity-60",
  "tint-orange": "opacity-60",
  cell: "opacity-60",
  row: "text-text-disabled",
  "locked-body": "opacity-50",
};

const unavailableClasses = computed(() => {
  const disabledClasses = disabledVariantClasses[props.variant].split(" ");
  const overriddenGroups = disabledClasses.map((value) => value.split("-")[0]);
  return [
    ...variantClasses[props.variant]
      .split(" ")
      .filter(
        (value) =>
          value === "text-start" ||
          (!value.startsWith("enabled:") &&
            !value.startsWith("disabled:") &&
            !overriddenGroups.includes(value.split("-")[0])),
      ),
    ...disabledClasses,
    "cursor-not-allowed!",
  ].join(" ");
});

const sizeClasses: Record<NonNullable<ButtonProps["size"]>, string> = {
  xs: "h-7 ps-3 pe-3 max-[85.5rem]:ps-2.5 max-[85.5rem]:pe-2.5 text-xs gap-1.5 rounded-default",
  // 34px control height — the workhorse compact button that pairs with 34px
  // inputs in toolbars/headers. (radius 8 = rounded-default.)
  sm: "h-[2.125rem] ps-3.5 pe-3.5 max-[85.5rem]:ps-3 max-[85.5rem]:pe-3 text-sm gap-2 rounded-default",
  // Every toolbar control shares this box so a bar never mixes heights or padding.
  "sm-toolbar":
    "h-8.5 ps-3 pe-3 max-[85.5rem]:ps-2.5 max-[85.5rem]:pe-2.5 text-xs gap-1.5 rounded-default",
  "xs-grouped":
    "h-6.5 ps-2.5 pe-2.5 max-[85.5rem]:ps-2 max-[85.5rem]:pe-2 text-xs gap-1.5 rounded-default",
  // Compact labeled size for inline field chips (axis items) — ~28px, matches the dense button size
  // Extra-compact chip size — 24px height for axis field chips in query builder
  chip: "h-6 ps-2 pe-1.5 text-xs gap-1 rounded-default leading-none",
  // Same as chip but with fixed 12px font — for dashboard query builder axis field chips
  // (needed because the html font-size is 14px, making text-xs = 10.5px instead of 12px)
  "chip-12": "h-6 ps-2 pe-1.5 !text-xs gap-1 rounded-default leading-none",
  "sm-action":
    "h-[2.125rem] ps-3.5 pe-3.5 max-[85.5rem]:ps-3 max-[85.5rem]:pe-3 min-w-20 text-sm gap-2 rounded-default",
  // h-8.5 sorts before h-9 and up, so a caller's own plain height class still overrides md.
  md: "h-8.5 ps-4 pe-4 text-sm gap-2 rounded-default",
  cta: "h-10 ps-4 pe-4 text-sm gap-2 rounded-default",
  lg: "h-12 ps-6 pe-6 text-base gap-3 rounded-default",
  // shrink-0: without it min-width:auto lets a tight flex row squash these fixed squares to icon width.
  icon: "size-6 shrink-0 p-0 rounded-default gap-x-0",
  "icon-xs": "h-7.5 shrink-0 px-2 text-lg rounded-default gap-x-0",
  // 24px round circle — for small inline add/action icon buttons (e.g. + Joins, + Filters)
  "icon-xs-circle": "size-6 shrink-0 p-0 rounded-full gap-x-0",
  // 28px square — matches xs chip height for paired close/remove buttons
  "icon-xs-sq": "h-7 w-7 shrink-0 p-0 rounded-default gap-x-0",
  // 24px square — matches chip size for paired close/remove buttons
  "icon-chip": "h-6 w-6 shrink-0 p-0 rounded-default gap-x-0",
  "icon-sm": "h-8 w-8 shrink-0 p-0 rounded-default gap-x-0",
  "icon-md": "h-8.5 w-8.5 shrink-0 p-0 rounded-default gap-x-0",
  "icon-lg": "h-12 w-12 shrink-0 p-0 rounded-default gap-x-0",
  "icon-circle": "size-8 shrink-0 p-0 rounded-full gap-x-0",
  "icon-circle-sm": "size-7 shrink-0 p-0 rounded-full gap-x-0",
  // Square twin of sm-toolbar for icon-only toolbar controls.
  "icon-toolbar": "size-8.5 shrink-0 p-0 rounded-default gap-x-0",
  // 26px rounded-default — compact modern icon button for panel header collapse/expand
  "icon-panel": "size-6.5 shrink-0 p-0 rounded-default gap-x-0",
  // Tall narrow vertical rectangle — 32px × 20px for splitter collapse/expand buttons
  "sidebar-button": "h-8 w-3 shrink-0 p-0 rounded-default overflow-hidden gap-x-0",
};

const activeClasses = [
  "bg-button-primary text-button-primary-foreground",
  "enabled:hover:bg-button-primary-hover",
  "enabled:active:bg-button-primary-active",
].join(" ");

const classes = computed<string[]>(() => [
  // Base - layout, typography, interaction
  props.block
    ? "flex w-full items-center justify-center"
    : "inline-flex items-center justify-center",
  // box-border so a variant's 1px border is drawn INSIDE the fixed size box
  // (outline/secondary/etc.) — otherwise a bordered icon button renders 2px
  // taller than a borderless ghost one of the same size.
  "relative box-border",
  "whitespace-nowrap",
  // `as="a"` renders a real anchor, which base-elements.css underlines on hover.
  "no-underline hover:no-underline",
  // Medium (500) keeps button labels calm/simple — heavier weights read as shouty.
  "font-medium transition-[color,background-color,border-color,text-decoration-color,fill,stroke,box-shadow] duration-(--duration-control) ease-(--ease-control)",
  "outline-none",
  // A hugging ring vanishes on accent fills, so the outline sits off a gap; ring-0! mutes the per-variant rings.
  "focus-visible:outline-2! focus-visible:outline-solid! focus-visible:outline-offset-2! focus-visible:outline-focus-ring-accent! focus-visible:ring-0!",
  inactive.value || lockedLink.value
    ? "cursor-not-allowed!"
    : "disabled:cursor-not-allowed enabled:cursor-pointer",
  // Variant + size (active overrides variant to primary appearance)
  inactive.value || lockedLink.value
    ? unavailableClasses.value
    : props.active
      ? activeClasses
      : variantClasses[props.variant],
  sizeClasses[props.size],
]);

function handleKeydown(event: KeyboardEvent): void {
  if (inactive.value && activates(event)) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}

const instance = getCurrentInstance();
const ACTION_LISTENERS = ["onClick", "onPointerdown", "onMousedown", "onPointerup"];

// A plain button with no listener does nothing on click, so a child tooltip may claim the click to open.
function isInert(): boolean {
  if (props.as !== "button" || props.asChild || props.type !== "button") return false;
  if (attrs["aria-haspopup"] !== undefined || attrs["aria-expanded"] !== undefined) return false;
  const vnodeProps = instance?.vnode.props ?? {};
  return !ACTION_LISTENERS.some((name) => vnodeProps[name]);
}

function handleClick(event: MouseEvent): void {
  if (isDisabled.value || props.loading) {
    if (inactive.value || lockedLink.value) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    return;
  }
  emit("click", event);
}
</script>

<template>
  <Primitive
    ref="rootRef"
    :as="as"
    :as-child="asChild"
    :class="classes"
    :type="as === 'button' ? type : undefined"
    :disabled="as === 'button' ? isDisabled && !focusableUnavailable : undefined"
    :aria-disabled="isDisabled || loading || undefined"
    :aria-busy="loading || undefined"
    data-o2-btn
    :data-o2-variant="variant"
    :data-o2-inert="isInert() || undefined"
    v-bind="$attrs"
    :aria-describedby="unavailable ? reasonId : (attrs['aria-describedby'] as string | undefined)"
    @keydown.capture="handleKeydown"
    @click="handleClick"
  >
    <!-- Loading spinner overlay — centered, absolute, shown only when loading -->
    <span
      v-if="loading && showSpinner"
      class="pointer-events-none absolute inset-0 flex items-center justify-center"
      aria-hidden="true"
    >
      <OIcon name="progress-activity" size="sm" class="o2-motion-keep animate-spin" />
    </span>

    <!-- Keep display:contents while loading: a wrapper that later loses its box strands a child-mode OTooltip anchored to it at (0,0) -->
    <span
      :class="loading && showSpinner ? 'contents text-transparent [&>*]:opacity-0' : 'contents'"
    >
      <slot name="icon-left">
        <OIcon
          v-if="iconLeft"
          :name="iconLeft"
          size="sm"
          :class="iconLeft === 'lock' ? 'lock-chip' : undefined"
        />
      </slot>
      <slot />
      <span v-if="unavailable && !descriptionId" :id="reasonId" class="sr-only" aria-hidden="true"
        ><slot name="unavailable-reason"
      /></span>
      <slot name="icon-right">
        <OIcon
          v-if="iconRight"
          :name="iconRight"
          size="sm"
          :class="iconRight === 'lock' ? 'lock-chip' : undefined"
        />
      </slot>
    </span>
  </Primitive>
</template>

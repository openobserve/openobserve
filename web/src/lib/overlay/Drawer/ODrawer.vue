<script setup lang="ts">
import type { DrawerProps, DrawerEmits, DrawerSlots } from "./ODrawer.types";
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
  DialogTrigger,
} from "reka-ui";
import {
  ref,
  watch,
  watchEffect,
  useSlots,
  computed,
  provide,
  nextTick,
  useAttrs,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
} from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { useScrollShadow } from "@/lib/overlay/useScrollShadow";
import { overlayLayerZIndex, useOverlayLayer } from "@/lib/overlay/Dialog/dialogStacking";
import { FORM_SUBMIT_STATE_KEY } from "@/lib/forms/Form/OForm.types";
import { useI18nTyped } from "@/types/i18n";
import useBreakpoint from "@/composables/useBreakpoint";
import {
  DRAWER_INSET_ATTR,
  LAYER_ROOT_ATTR,
  drawerInsetColumn,
  drawerInsetEnd,
  hideAllBut,
} from "./drawerInset";

const { t } = useI18nTyped();

defineOptions({ inheritAttrs: false });
const $attrs = useAttrs();
// Forward the consumer's `data-test` from <ODrawer data-test="…"> onto the
// rendered panel so e2e selectors can scope to the specific drawer instance via
// [data-test="<parent>"] [data-test="o-drawer-*-btn"].
// (DialogRoot is renderless, so default attribute inheritance would lose it.)
const parentDataTest = computed(() => $attrs["data-test"] as string | undefined);

const props = withDefaults(defineProps<DrawerProps>(), {
  persistent: false,
  side: "right",
  size: "md",
  bleed: false,
  showClose: true,
  width: undefined,
  seamless: false,
  primaryButtonDataTest: "o-drawer-primary-btn",
  neutralButtonDataTest: "o-drawer-neutral-btn",
  primaryButtonVariant: "primary",
  secondaryButtonVariant: "outline",
  neutralButtonVariant: "ghost",
  primaryButtonDisabled: false,
  secondaryButtonDisabled: false,
  neutralButtonDisabled: false,
  primaryButtonLoading: false,
  secondaryButtonLoading: false,
  neutralButtonLoading: false,
  lazy: true,
  portalTarget: undefined,
  anchor: undefined,
  anchorEdge: "top",
  modal: true,
});

const emit = defineEmits<DrawerEmits>();

defineSlots<DrawerSlots>();

const slots = useSlots();

const ESCAPE_KEEPS_OPEN =
  "input, textarea, select, [contenteditable], [data-reka-popper-content-wrapper]";

// Mirrors the same controlled/uncontrolled pattern as ODialog — Vue
// boolean-casts an absent `open` prop to `false`, locking reka-ui into
// controlled-closed mode, so we manage state internally.
const internalOpen = ref(props.open ?? false);

watch(
  () => props.open,
  (v) => {
    if (v !== undefined) internalOpen.value = v;
  },
);

// A kept-alive view's portal stays in <body> when the view is away, so it hides then and returns open.
const hostAway = ref(false);
// An inline drawer's DOM moves with its host, so only a portaled one needs hiding.
const shown = computed(() => internalOpen.value && (props.inline || !hostAway.value));

// Remounting on return re-records focus from wherever navigation left it, so keep the opener.
let openedFrom: HTMLElement | null = null;
let awaySinceOpen = false;
watch(
  internalOpen,
  (open) => {
    if (!open) return;
    openedFrom = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    awaySinceOpen = false;
  },
  { immediate: true },
);
onDeactivated(() => {
  hostAway.value = true;
  if (internalOpen.value && !shown.value) awaySinceOpen = true;
});
onActivated(() => (hostAway.value = false));

function focusMovedOutside(): boolean {
  const active = document.activeElement;
  const content = bodyRef.value?.closest("[data-o2-drawer]");
  return active instanceof HTMLElement && active !== document.body && !content?.contains(active);
}

function handleCloseAutoFocus(event: Event) {
  // A non-modal drawer leaves the page live while it animates out, so focus placed there since wins over the return target.
  if (!hostAway.value && !awaySinceOpen && focusMovedOutside()) {
    event.preventDefault();
    emit("after-close");
    return;
  }
  if (hostAway.value || awaySinceOpen) event.preventDefault();
  const target = hostAway.value ? null : props.returnFocusTo?.();
  if (target?.isConnected) {
    event.preventDefault();
    awaySinceOpen = false;
    target.scrollIntoView({ block: "nearest" });
    target.focus({ preventScroll: true });
  } else if (!hostAway.value && awaySinceOpen) {
    awaySinceOpen = false;
    if (openedFrom?.isConnected) openedFrom.focus();
  }
  emit("after-close");
}

function handleOpenChange(v: boolean) {
  if (!v && props.closeGuard?.() === false) return;
  setOpen(v);
}

function setOpen(v: boolean) {
  internalOpen.value = v;
  emit("update:open", v);
}

function handleEscapeKeyDown(e: KeyboardEvent) {
  const target = e.target instanceof Element ? e.target : null;
  // Escape inside the pinned column belongs to the column, never to the drawer beside it.
  if (insetHost.value && target?.closest(`[${DRAWER_INSET_ATTR}]`)) {
    e.preventDefault();
    return;
  }
  // A non-modal drawer sits beside live controls, so Escape there belongs to the field or open listbox.
  const keepsOpen = !props.modal && target?.closest(ESCAPE_KEEPS_OPEN);
  // A vetoed Escape must also cancel the library's own dismiss, or it closes on a second guard call.
  if (props.persistent || keepsOpen || props.closeGuard?.() === false) {
    e.preventDefault();
    return;
  }
  setOpen(false);
}

function handleInteractOutside(e: Event) {
  const outside = (e as CustomEvent & { detail?: { originalEvent?: Event } }).detail?.originalEvent
    ?.target as Element | null;
  // Working in the pinned column beside the drawer never closes it.
  if (insetHost.value && outside?.closest?.(`[${DRAWER_INSET_ATTR}]`)) {
    e.preventDefault();
    return;
  }
  // Focus leaving for the page (a closing panel hands it back there) stays with the open drawer, as a modal one would keep it.
  const originalType = (e as CustomEvent & { detail?: { originalEvent?: Event } }).detail
    ?.originalEvent?.type;
  if (insetModal.value && originalType === "focusin") {
    e.preventDefault();
    const content = bodyRef.value?.closest<HTMLElement>("[data-o2-drawer]");
    if (content && outside?.closest?.('[inert], [aria-hidden="true"]')) content.focus();
    return;
  }
  if (props.persistent || !props.modal) {
    e.preventDefault();
    return;
  }

  // Prevent the drawer from closing when a pointer-down lands inside a portaled
  // floating element (e.g. a dropdown, select, combobox) that was opened from
  // within the drawer. Those elements are teleported to document.body and
  // therefore sit outside the DrawerContent DOM subtree, so reka-ui's
  // DismissableLayer fires interactOutside for them — which would wrongly dismiss
  // the drawer before the click on the item can register.
  const originalEvent = (e as CustomEvent & { detail?: { originalEvent?: PointerEvent } }).detail
    ?.originalEvent;
  const target = originalEvent?.target as Element | null;
  if (
    target?.closest("[data-reka-popper-content-wrapper]") // reka-ui portals (ODropdown, OSelect, …)
  ) {
    e.preventDefault();
    return;
  }
}

const { overlayZIndex: drawerScrimZ, contentZIndex: drawerContentZ } =
  overlayLayerZIndex(useOverlayLayer());

// Auto loading: an OForm nested in the body (linked via `form-id`) mirrors its
// `isSubmitting` into this ref, so the footer Save button shows its spinner
// during an awaited @submit handler — no `:primary-button-loading` needed.
const formSubmitting = ref(false);
provide(FORM_SUBMIT_STATE_KEY, formSubmitting);

const overlayZIndex = computed(() => drawerScrimZ);
const contentZIndex = computed(() => drawerContentZ);

// Header renders when there is a header slot, a title, any sub-slot, OR a visible close button.
const subtitleInHeader = computed(() => hasHeader.value && !slots.header);
const hasHeader = computed(
  () =>
    !!slots.header ||
    !!slots["header-left"] ||
    !!slots["header-right"] ||
    !!props.title ||
    props.showClose,
);
const hasFooter = computed(
  () =>
    !!slots.footer ||
    !!props.primaryButtonLabel ||
    !!props.secondaryButtonLabel ||
    !!props.neutralButtonLabel,
);
const hasTrigger = computed(() => !!slots.trigger);
const isRight = computed(() => props.side !== "left");
// Only an opted-in drawer stops at a pinned column at the viewport end; every other drawer covers it as before.
const insetHost = computed(
  () => !!props.insetBeside && isRight.value && !props.portalTarget && !props.inline,
);
const insetEnd = computed(() => (insetHost.value ? drawerInsetEnd.value : 0));
// Fixed for the drawer's life: reka swaps its content component when modality flips, which would remount the body.
const effectiveModal = computed(() => props.modal && !insetHost.value);
// Reka drops the scrim, the focus trap and aria-hidden for a non-modal dialog, so an opted-in modal drawer brings its own.
const insetModal = computed(() => props.modal && insetHost.value);
const TABBABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function trapInsetTab(e: KeyboardEvent) {
  if (!insetModal.value || e.key !== "Tab") return;
  const root = e.currentTarget as HTMLElement;
  const items = Array.from(root.querySelectorAll<HTMLElement>(TABBABLE)).filter(
    (el) => el.getClientRects().length > 0,
  );
  if (items.length === 0) return;
  const active = document.activeElement;
  const edge = e.shiftKey ? items[0] : items[items.length - 1];
  if (active !== edge && !(e.shiftKey && active === root)) return;
  e.preventDefault();
  (e.shiftKey ? items[items.length - 1] : items[0]).focus();
}

// Fixed body inset (same token as ODialog's body) unless `bleed` is set. One
// value app-wide → every drawer's content aligns identically. See the `bleed` prop.
const bodyPaddingClass = computed(() =>
  props.bleed ? "" : "px-dialog-content-px py-dialog-content-py",
);

// The primary button is loading when the consumer says so OR a nested OForm is
// mid-submit (auto). Kept as a computed so the disabled logic below picks it up.
const primaryLoading = computed(() => props.primaryButtonLoading || formSubmitting.value);

// Auto-disable all buttons when any one of them is loading
const anyButtonLoading = computed(
  () => primaryLoading.value || props.secondaryButtonLoading || props.neutralButtonLoading,
);

const primaryEffectivelyDisabled = computed(
  () => props.primaryButtonDisabled || anyButtonLoading.value,
);
const secondaryEffectivelyDisabled = computed(
  () => props.secondaryButtonDisabled || anyButtonLoading.value,
);
const neutralEffectivelyDisabled = computed(
  () => props.neutralButtonDisabled || anyButtonLoading.value,
);

// Width preset → CSS class
const sizeClasses = computed(() => {
  if (props.width) {
    // A share of a tablet is too narrow to hold the drawer's own footer; phones widen it in contentStyle.
    if (isContained.value) return "max-w-none";
    return props.width < 50
      ? "max-w-none md:max-lg:min-w-104"
      : "max-w-none md:max-lg:min-w-[min(40rem,calc(100vw-2rem))]";
  }
  switch (props.size) {
    case "sm":
      return "w-[min(22.5rem,100vw)]";
    case "md":
      return "w-[min(30rem,100vw)]";
    case "lg":
      return "w-[min(40rem,100vw)]";
    case "xl":
      return "w-[min(50rem,100vw)]";
    case "xxl":
      return "w-[min(62.5rem,100vw)]";
    case "full":
      return "w-screen";
    default:
      return "w-[min(30rem,100vw)]";
  }
});

// When portaled into a specific container, use absolute positioning scoped to that element.
const isContained = computed(() => !!props.portalTarget);

// Explicit width override — vw when full-viewport, % when container-scoped
const { isMobile } = useBreakpoint();

// Measured, not CSS: the drawer is portaled to <body>, away from its anchor row.
const anchorTop = ref(0);
function measureAnchor() {
  const a = props.anchor;
  const el = typeof a === "string" ? document.querySelector<HTMLElement>(a) : a;
  const rect = el?.getBoundingClientRect();
  anchorTop.value = rect
    ? Math.max(0, Math.round(props.anchorEdge === "bottom" ? rect.bottom : rect.top))
    : 0;
}
watchEffect(
  (cleanup) => {
    if (!shown.value || !props.anchor) {
      anchorTop.value = 0;
      return;
    }
    measureAnchor();
    window.addEventListener("resize", measureAnchor);
    cleanup(() => window.removeEventListener("resize", measureAnchor));
  },
  // The anchor can be swapped in the same tick, so measure only once it is in the DOM.
  { flush: "post" },
);
const anchorStyle = computed(() => {
  const style: Record<string, string> = {};
  if (anchorTop.value > 0) {
    style.top = `${anchorTop.value}px`;
    style.height = `calc(100% - ${anchorTop.value}px)`;
  }
  return style;
});
const overlayStyle = computed(() => ({
  zIndex: overlayZIndex.value,
  ...anchorStyle.value,
  ...(insetEnd.value > 0 && { right: `${insetEnd.value}px` }),
}));

const contentStyle = computed(() => {
  const style: Record<string, string | number> = {
    zIndex: contentZIndex.value,
    ...anchorStyle.value,
  };
  if (props.width != null) {
    const w = isMobile.value ? Math.min(100, Math.max(88, props.width)) : props.width;
    style.width = isContained.value ? `${w}%` : `${w}vw`;
  }
  if (insetEnd.value > 0) {
    style.right = `${insetEnd.value}px`;
    style.maxWidth = `calc(100vw - ${insetEnd.value}px)`;
  }
  return style;
});

// ── Auto-focus logic ─────────────────────────────────────────────────────────
const bodyRef = ref<HTMLElement | null>(null);

let undoHide: (() => void) | null = null;
watch(
  [shown, insetModal, bodyRef, drawerInsetColumn],
  ([open, inset, , column]) => {
    undoHide?.();
    undoHide = null;
    const content = bodyRef.value?.closest("[data-o2-drawer]");
    if (open && inset && content) undoHide = hideAllBut(column ? [content, column] : [content]);
  },
  { immediate: true, flush: "post" },
);
onBeforeUnmount(() => undoHide?.());
// A panel that closes beside the drawer drops the focus it held, so the open drawer takes it, as a modal one keeps it.
watch(drawerInsetColumn, (column, previous) => {
  if (!insetModal.value || !shown.value || column || !previous) return;
  void nextTick(() => {
    const content = bodyRef.value?.closest<HTMLElement>("[data-o2-drawer]");
    if (content && !content.contains(document.activeElement)) content.focus();
  });
});
const primaryBtnRef = ref<InstanceType<typeof OButton> | null>(null);
const AUTOFOCUS_TEXT_FIELDS = [
  'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="range"]):not([type="color"]):not([disabled])',
  "textarea:not([disabled])",
].join(", ");
const AUTOFOCUS_COMBOBOX = '[role="combobox"]:not([disabled]):not([aria-disabled="true"])';

function findAutoFocusTarget(root: Element): HTMLElement | null {
  const scan = (selector: string): HTMLElement[] => {
    const nested = Array.from(root.querySelectorAll<HTMLElement>(selector));
    return root.matches(selector) ? [root as HTMLElement, ...nested] : nested;
  };
  const textField = scan(AUTOFOCUS_TEXT_FIELDS).find(
    (el) => !el.closest('.o-select, [role="combobox"], [role="listbox"], [data-no-autofocus]'),
  );
  if (textField) return textField;
  return scan(AUTOFOCUS_COMBOBOX).find((el) => !el.closest("[data-no-autofocus]")) ?? null;
}

function handleOpenAutoFocus(event: Event) {
  event.preventDefault();
  // The panel is still translated off-screen by the slide-in, so a scrolling focus would drag a contained portal target sideways.
  nextTick(() => {
    const body = bodyRef.value;
    const field = body ? findAutoFocusTarget(body) : null;
    if (field) {
      field.focus({ preventScroll: true });
      return;
    }
    const autofocus = body?.querySelector<HTMLElement>("[autofocus]");
    if (autofocus) {
      autofocus.focus({ preventScroll: true });
      return;
    }
    const btnEl = (primaryBtnRef.value as any)?.$el as HTMLElement | undefined;
    if (btnEl) {
      btnEl.focus({ preventScroll: true });
      return;
    }
    body?.closest<HTMLElement>("[data-o2-drawer]")?.focus({ preventScroll: true });
  });
}

// ── Focus-trap workaround for portaled elements ─────────────────────────────
// reka-ui's modal DialogContent wraps content in a FocusScope that listens for
// both `focusin` AND `focusout` on `document` (bubble phase) and pulls focus
// back whenever it moves outside the DrawerContent DOM. reka-ui portals
// (ODropdown, OSelect listbox, …) are teleported to <body> and therefore sit
// outside the FocusScope container.
//
// The `focusout` handler fires FIRST (when focus leaves the dialog) and checks
// `relatedTarget` — if it's outside the container it immediately steals focus
// back, so the `focusin` on the portal element never even gets a chance.
//
// Fix: while the drawer is open, intercept both events on `document.body` and
// call `stopPropagation()` for events involving a known portal wrapper.  Since
// body is below document in the DOM, this prevents the events from reaching
// FocusScope's document-level handlers.
watchEffect((cleanup) => {
  if (!shown.value) return;

  function isPortalElement(el: Element | null): boolean {
    return !!el?.closest("[data-reka-popper-content-wrapper]");
  }

  const handleFocusIn = (e: FocusEvent) => {
    if (isPortalElement(e.target as Element | null)) {
      e.stopPropagation();
    }
  };

  // focusout fires when focus LEAVES an element; relatedTarget is where
  // focus is moving TO.  If it's heading to a portal, stop propagation so
  // FocusScope's handleFocusOut doesn't steal it back.
  const handleFocusOut = (e: FocusEvent) => {
    if (isPortalElement(e.relatedTarget as Element | null)) {
      e.stopPropagation();
    }
  };

  document.body.addEventListener("focusin", handleFocusIn);
  document.body.addEventListener("focusout", handleFocusOut);
  cleanup(() => {
    document.body.removeEventListener("focusin", handleFocusIn);
    document.body.removeEventListener("focusout", handleFocusOut);
  });
});

// ── Scroll shadow ────────────────────────────────────────────────────────────
const {
  canScrollUp,
  canScrollDown,
  update: updateShadow,
  attach: attachShadow,
  detach: detachShadow,
} = useScrollShadow(bodyRef);

// The body unmounts while a kept-alive host is away, so its listeners follow what is shown.
watch(shown, (open) => {
  if (open) {
    nextTick(() => {
      attachShadow();
      updateShadow();
    });
  } else {
    detachShadow();
  }
});
</script>

<template>
  <DialogRoot :open="shown" :modal="effectiveModal" @update:open="handleOpenChange">
    <!-- Trigger slot — omit when controlling via v-model:open -->
    <DialogTrigger v-if="hasTrigger" as-child>
      <slot name="trigger" />
    </DialogTrigger>

    <DialogPortal
      v-if="!inline || internalOpen"
      :to="props.portalTarget ?? 'body'"
      :disabled="inline"
      :force-mount="inline ? true : undefined"
    >
      <!-- Overlay / scrim — same z-index as ODialog -->
      <DialogOverlay
        data-test="o-drawer-overlay"
        :class="[
          isContained ? 'absolute inset-0' : 'fixed inset-0',
          seamless ? 'pointer-events-none bg-transparent' : 'bg-dialog-overlay',
          'data-[state=open]:animate-in data-[state=open]:fade-in-0',
          'data-[state=closed]:animate-out data-[state=closed]:fade-out-0',
          'data-[state=closed]:duration-(--duration-dialog-out) data-[state=open]:duration-(--duration-dialog-in)',
          // duration-* also sets transition-duration, so without this every inline style change would animate.
          'transition-none',
        ]"
        :style="overlayStyle"
      />

      <div
        v-if="insetModal && shown"
        data-test="o-drawer-overlay"
        :[LAYER_ROOT_ATTR]="''"
        aria-hidden="true"
        :class="[
          'fixed inset-0',
          seamless ? 'pointer-events-none bg-transparent' : 'bg-dialog-overlay',
          'animate-in fade-in-0 duration-120',
        ]"
        :style="overlayStyle"
      />

      <!-- Drawer panel -->
      <DialogContent
        :force-mount="inline ? true : undefined"
        v-bind="subTitle && subtitleInHeader ? {} : { 'aria-describedby': undefined }"
        data-o2-drawer
        :data-test="parentDataTest || 'o-drawer-panel'"
        :style="contentStyle"
        :class="[
          // Full-height, anchored to chosen edge
          isContained ? 'absolute inset-y-0' : 'fixed inset-y-0',
          isRight ? 'right-0' : 'left-0',
          // Flex column so header/footer are shrink-0 and body scrolls
          isContained
            ? 'flex h-full flex-col overflow-hidden'
            : 'flex max-h-screen flex-col overflow-hidden',
          sizeClasses,
          // Surface — reuse dialog tokens (same visual language)
          'bg-dialog-bg text-dialog-content-text',
          isRight
            ? 'border-dialog-border border-s border-t'
            : 'border-dialog-border border-e border-t',
          'shadow-dialog',
          // Focus ring
          'focus-visible:ring-dialog-focus-ring outline-none focus-visible:ring-2',
          isRight
            ? [
                'data-[state=open]:animate-in data-[state=open]:slide-in-from-right',
                'data-[state=closed]:animate-out data-[state=closed]:slide-out-to-right',
              ]
            : [
                'data-[state=open]:animate-in data-[state=open]:slide-in-from-left',
                'data-[state=closed]:animate-out data-[state=closed]:slide-out-to-left',
              ],
          'data-[state=open]:duration-(--duration-dialog-in) data-[state=open]:ease-(--ease-out-expo)',
          'data-[state=closed]:duration-(--duration-dialog-out) data-[state=closed]:ease-(--ease-overlay-out)',
          'transition-none',
        ]"
        @keydown="trapInsetTab"
        @escape-key-down="handleEscapeKeyDown"
        @interact-outside="handleInteractOutside"
        @open-auto-focus="handleOpenAutoFocus"
        @close-auto-focus="handleCloseAutoFocus"
      >
        <!-- Accessibility: hidden title required by Reka UI -->
        <DialogTitle class="sr-only absolute">
          {{ ariaLabel ?? title ?? t("common.drawer") }}
        </DialogTitle>

        <!-- ── Header ───────────────────────────────────────── -->
        <div
          v-if="hasHeader"
          :class="[
            'flex shrink-0 items-center gap-2',
            'px-dialog-header-px py-dialog-header-py',
            'bg-dialog-header-bg text-dialog-header-text',
            'border-dialog-header-border border-b',
          ]"
        >
          <!-- CASE 1: Full override — backward compat, sub-slots are ignored -->
          <div v-if="slots.header" class="min-w-0 flex-1">
            <slot name="header" />
          </div>

          <!-- CASE 2: Default / structured layout -->
          <template v-else>
            <!-- Below lg a subtitle longer than the panel must truncate, or it pushes the close button off screen. -->
            <div
              v-if="title || subTitle"
              class="min-w-0"
              :class="isContained ? 'shrink' : 'shrink-0 max-lg:shrink'"
            >
              <OTruncatedText
                v-if="title"
                :lines="isMobile ? 2 : 1"
                class="text-dialog-header-text text-base font-semibold wrap-anywhere"
                :class="{ block: !isMobile }"
                :data-test="titleDataTest"
              >
                {{ title }}
              </OTruncatedText>
              <!-- The visible subtitle is the description, so screen readers and text queries meet it once. -->
              <DialogDescription v-if="subTitle" as-child>
                <OTruncatedText
                  class="text-dialog-content-text mt-0.5 block text-xs opacity-70"
                  :data-test="subTitleDataTest"
                >
                  {{ subTitle }}
                </OTruncatedText>
              </DialogDescription>
            </div>

            <!-- #header-left sub-slot — grows to fill space if present -->
            <div
              v-if="slots['header-left']"
              class="flex min-w-0 flex-1 items-center justify-start gap-2"
            >
              <slot name="header-left" />
            </div>

            <!-- Spacer — fills gap when #header-left is absent; pushes header-right toward the close button -->
            <div v-if="!slots['header-left']" class="flex-1" />

            <!-- #header-right sub-slot — shrinks to content width, anchored just before the close button -->
            <div v-if="slots['header-right']" class="flex shrink-0 items-center gap-2">
              <slot name="header-right" />
            </div>
          </template>

          <!-- Close button — always shrink-0 at the far right -->
          <DialogClose v-if="showClose" as-child>
            <button
              type="button"
              :aria-label="t('components.drawer.closeDrawer')"
              data-test="o-drawer-close-btn"
              @mousedown.prevent
              :class="[
                'flex shrink-0 items-center justify-center',
                'rounded-default h-7 w-7',
                'text-dialog-close-text',
                'hover:bg-dialog-close-hover-bg',
                'active:bg-dialog-close-active-bg',
                'transition-colors duration-150',
                'focus-visible:ring-dialog-focus-ring focus-visible:ring-2 focus-visible:outline-none',
                'cursor-pointer',
              ]"
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </DialogClose>
        </div>

        <!-- ── Content (scrollable body) ───────────────────── -->
        <!-- flex-1 + min-h-0: body fills remaining height so the footer always sticks to the bottom -->
        <div
          ref="bodyRef"
          :class="[
            'min-h-0 flex-1 overflow-x-hidden overflow-y-auto',
            'text-dialog-content-text',
            bodyPaddingClass,
            canScrollUp && 'shadow-scroll-top',
            canScrollDown && 'shadow-scroll-bottom',
            canScrollUp && canScrollDown && 'shadow-scroll-both',
          ]"
        >
          <template v-if="!props.lazy || internalOpen">
            <slot />
          </template>
        </div>

        <!-- ── Footer ───────────────────────────────────────── -->
        <div
          v-if="hasFooter"
          :class="[
            'shrink-0',
            'px-dialog-footer-px py-dialog-footer-py',
            'bg-dialog-footer-bg',
            'border-dialog-footer-border border-t',
            'border-dialog-footer-border border-b',
          ]"
        >
          <!-- ── Built-in footer buttons ──────────────────────────────────────── -->
          <div v-if="!slots.footer" class="flex items-center justify-between gap-2">
            <!-- Left: neutral button -->
            <div>
              <OButton
                v-if="neutralButtonLabel"
                :data-test="neutralButtonDataTest"
                :variant="neutralButtonVariant"
                size="sm-action"
                :disabled="neutralEffectivelyDisabled"
                :loading="neutralButtonLoading"
                @click="emit('click:neutral')"
              >
                {{ neutralButtonLabel }}
              </OButton>
            </div>

            <!-- Right: secondary + primary -->
            <div class="flex items-center gap-2">
              <OButton
                v-if="secondaryButtonLabel"
                data-test="o-drawer-secondary-btn"
                :variant="secondaryButtonVariant"
                size="sm-action"
                :disabled="secondaryEffectivelyDisabled"
                :loading="secondaryButtonLoading"
                @mousedown.prevent
                @click="emit('click:secondary')"
              >
                {{ secondaryButtonLabel }}
              </OButton>
              <OButton
                v-if="primaryButtonLabel"
                ref="primaryBtnRef"
                :data-test="primaryButtonDataTest"
                :variant="primaryButtonVariant"
                size="sm-action"
                :type="formId ? 'submit' : 'button'"
                :form="formId || undefined"
                :disabled="primaryEffectivelyDisabled"
                :loading="primaryLoading"
                @click="!formId && emit('click:primary')"
              >
                {{ primaryButtonLabel }}
              </OButton>
            </div>
          </div>

          <!-- Custom footer slot (takes over entirely when provided) -->
          <slot v-else name="footer" />
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>

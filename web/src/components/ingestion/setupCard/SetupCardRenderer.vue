<!-- Copyright 2026 OpenObserve Inc.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
-->

<!--
  SetupCardRenderer — generic, content-driven rich setup card shared by AI
  integrations and in-repo data sources.

  Purely presentational: everything (hero, ordered steps, context chips, code
  chrome, supplementary accordions, footer) is rendered from a RichCardContent
  object (see ./types.ts). Detection ("has my data arrived?") is the shared
  FirstEventStatus bar, which polls the card's own detect stream and filter;
  useStreamDetect keeps the step and confetti state it reports into.

  Drive it by building a RichCardContent (AI: markdown frontmatter; data sources:
  setupCard/content/*) — no edits here.
-->
<script setup lang="ts">
import { computed, h, inject, ref, watch, nextTick, type FunctionalComponent } from "vue";
import { useStore } from "vuex";
import { useTheme } from "@/composables/useTheme";
import { useRoute, useRouter } from "vue-router";
import analytics from "@/services/product_analytics";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OCollapsible from "@/lib/core/Collapsible/OCollapsible.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OStepper from "@/lib/navigation/Stepper/OStepper.vue";
import OStep from "@/lib/navigation/Stepper/OStep.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import type { CodeBlockCopyPayload } from "@/lib/core/Code/OCodeBlock.types";
import { OPEN_TOKEN_PICKER } from "@/composables/useCredentialSnippet";
import { PAGE_HEADING_OWNED_KEY } from "@/lib/core/PageHeader/pageHeading";
import type {
  FirstEventResult,
  FirstEventState,
  StreamSignal,
} from "@/composables/firstEvent/useFirstEventWatch";
import FirstEventStatus from "../FirstEventStatus.vue";
import SetupCardCoverage from "./SetupCardCoverage.vue";
import { cliFlagArg, safeHttpUrl, sanitizeInput, shellQuote } from "./subs";
import { downloadEnvFile } from "./envFile";
import {
  SETUP_CARD_ONBOARDING,
  type CardSubstitutions,
  type IngestTokenState,
  type RichCardCode,
  type RichCardContent,
  type RichCardHosting,
  type RichCardHostingCoverage,
  type RichCardInput,
  type RichCardMachine,
  type RichCardSetupMode,
  type RichCardStep,
  type RichCardStepLink,
  type RichCardStepVariant,
  type RichCardStepVariantGroup,
  type RichCardStreamInput,
  type SetupMode,
  type StepChipKind,
} from "./types";
import { SETUP_STEPS_HOST } from "./stepsHost";
import { watchPaletteOption } from "@/utils/paletteIntent";
import { useStreamDetect, prefersReducedMotion } from "./useStreamDetect";
import { raw, useI18nTyped, type I18nKey, type I18nText } from "@/types/i18n";

/** The data-test prefix of a step's code block when the content names none. */
const SETUP_CODE_BLOCK = "ingestion-setup-code-block";

const props = withDefaults(
  defineProps<{
    /** The integration's rich content (already token-substituted). */
    content: RichCardContent;
    /** Per-org url/org/token — used for the .env download + detection org. */
    subs: CardSubstitutions;
    /** Optional logo URL (e.g. from the manifest) — overrides the content logo. */
    logoUrl?: string;
    /** Optional dark-mode logo URL (manifest) — overrides the content dark logo. */
    logoUrlDark?: string;
    /** Drop the hero — for a host page whose own header already names the card. */
    hideHero?: boolean;
    /** Blocks that carry the ingest token (those with a masked twin) wait for "ready". */
    tokenState?: IngestTokenState;
  }>(),
  { tokenState: "ready" },
);

// The provider name is the page title in the onboarding guide, but a section title inside a page that has one.
const pageHeadingOwned = inject(PAGE_HEADING_OWNED_KEY, null);
const headingTag = computed(() => (pageHeadingOwned?.value ? "h2" : "h1"));

const emit = defineEmits<{
  /** A step's action button was clicked; carries RichCardStepAction.id. */
  (e: "step-action", actionId: string): void;
  /** Detection transitioned to connected; carries the detected stream count. */
  (e: "detected", count: number): void;
  /** The first-event bar's state changed, so a host page can mirror it. */
  (e: "state", state: FirstEventState): void;
  /** The bar found the first record; carries its stream, count and time range. */
  (e: "received", result: FirstEventResult): void;
  /** The user picked another hosting tab; carries RichCardHosting.id so the page can own `?hosting=`. */
  (e: "hosting-change", hostingId: string): void;
}>();

const route = useRoute();
const router = useRouter();
const store = useStore();
const { t } = useI18nTyped();
const { isDark } = useTheme();
const openTokenPicker = inject(OPEN_TOKEN_PICKER, null);

const streamKind = computed(() => props.content.detect?.streamType);

// Inside onboarding, the verify step reads "Check Your Data".
const inOnboarding = !!inject(SETUP_CARD_ONBOARDING, null);
const isVerifyStep = (s: RichCardStep) => !!s.detectionAnchor && s.completeOn === "detect";

// Logo precedence per theme: manifest override → content (frontmatter) → none.
// In dark mode the dark variant is preferred, falling back to the light logo.
// `logoFailed` falls back to the monogram if the image can't load.
const logoFailed = ref(false);
const logoLight = computed(() => props.logoUrl || props.content.provider.logo || "");
const logoDark = computed(() => props.logoUrlDark || props.content.provider.logoDark || "");
const logoSrc = computed(() => {
  if (logoFailed.value) return "";
  return (isDark.value && logoDark.value) || logoLight.value;
});

const confettiCanvas = ref<HTMLCanvasElement | null>(null);

// ── stream-name input (optional) ─────────────────────────────────────────────
// Rendered only when the content declares `streamInput`. Its value flows
// reactively into the install command (the `{stream}` placeholder) AND the live
// detection below, so the stream the installer writes to and the stream the card
// listens on always match.
const streamName = ref(props.content.streamInput?.default ?? "");
// Stream names accept letters, digits and underscore only — a '-' or other
// punctuation produces an invalid stream the installer can't write to. Warn the
// user inline (matches the platform's AddStream rule, minus the colon).
const STREAM_NAME_RE = /^[a-zA-Z0-9_]+$/;
const streamNameError = computed(() =>
  streamName.value.trim() && !STREAM_NAME_RE.test(streamName.value.trim())
    ? t("ingestion.setupCard.streamNameError")
    : raw(""),
);
const watchedStream = computed(() =>
  props.content.streamInput
    ? streamName.value.trim() || props.content.streamInput.default || "default"
    : props.content.detect?.streamName || "default",
);
// ── hosting tabs (optional) ──────────────────────────────────────────────────
// A `?hosting=<id>` link opens its tab, so a doc or a DBM page can land the user on the right path.
const hostings = computed(() => props.content.hostings ?? []);
const queryHosting = String(route?.query?.hosting ?? "");
const hosting = ref<string | undefined>(
  hostings.value.find((hs) => hs.id === queryHosting)?.id ?? hostings.value[0]?.id,
);
const selectedHosting = computed(() => hostings.value.find((hs) => hs.id === hosting.value));
// Variant selections are left alone on purpose: the OS picked for one hosting is the OS for all.
const selectHosting = (id: unknown) => {
  if (String(id) === hosting.value) return;
  hosting.value = String(id);
  applyDefaultMachine();
  emit("hosting-change", hosting.value);
};
// A pick made while the card is open follows the URL; the page already holds it, so nothing is emitted back.
watchPaletteOption(
  router,
  () => route?.query ?? {},
  "hosting",
  (id) => {
    const next = hostings.value.find((hs) => hs.id === id)?.id;
    if (!next || next === hosting.value) return;
    hosting.value = next;
    applyDefaultMachine();
  },
  { immediate: true, routeName: () => route?.name },
);
const inHosting = (section: { hostings?: string[] }) =>
  !hostings.value.length || !section.hostings || section.hostings.includes(hosting.value ?? "");
const hostingLabel = (hs: RichCardHosting): I18nText =>
  hs.labelKey ? t(hs.labelKey) : (hs.label ?? raw(""));
const hostingDescription = (hs?: RichCardHosting): I18nText =>
  hs?.descriptionKey ? t(hs.descriptionKey) : (hs?.description ?? raw(""));
const placementHint = (hs?: RichCardHosting): I18nText =>
  hs?.placementHintKey ? t(hs.placementHintKey) : (hs?.placementHint ?? raw(""));
const coverageOf = (hs?: RichCardHosting): RichCardHostingCoverage[] => hs?.coverage ?? [];
// A card with hosting tabs shows its tab's row only; the card-level row is for cards without tabs.
const cardCoverage = computed(() => (hostings.value.length ? [] : (props.content.coverage ?? [])));

// ── machine picker (optional) ────────────────────────────────────────────────
// The picker IS the shared variant selection of `machineGroup`, so grouped steps follow it without their own toggle.
const machines = computed(() => props.content.machines ?? []);
const machineGroup = computed(() => props.content.machineGroup ?? "os");
// A tab lists the machines that make sense for it; a tab without a list offers every card machine.
const tabMachines = computed(() => {
  const ids = selectedHosting.value?.machines;
  return ids ? ids.flatMap((id) => machines.value.filter((m) => m.id === id)) : machines.value;
});
const machine = computed<string | undefined>(() =>
  machines.value.length
    ? (variantSel.value[machineGroup.value] ?? tabMachines.value[0]?.id)
    : undefined,
);
const selectedMachine = computed(() => machines.value.find((m) => m.id === machine.value));
const selectMachine = (id: unknown) => selectVariant(machineGroup.value, id);
// A tab's default wins on entry; otherwise the current machine stays unless the tab does not offer it.
function applyDefaultMachine() {
  if (!machines.value.length) return;
  const offered = tabMachines.value.map((m) => m.id);
  const current = variantSel.value[machineGroup.value];
  const wanted = selectedHosting.value?.defaultMachine;
  const next =
    wanted && offered.includes(wanted)
      ? wanted
      : current && offered.includes(current)
        ? current
        : offered[0];
  if (next && next !== current) selectVariant(machineGroup.value, next);
}
const machineLabel = (m: RichCardMachine): I18nText =>
  m.labelKey ? t(m.labelKey) : (m.label ?? raw(""));
const hidesOwnToggle = (step: RichCardStep) =>
  !!machines.value.length && step.variantGroup === machineGroup.value;

// ── setup mode (optional) ────────────────────────────────────────────────────
// Completion and the active step read visibleSteps, so a hidden mode's or hosting's steps never block progress.
const setupMode = ref<SetupMode | undefined>(props.content.setupModes?.[0]?.id);
// A tab with no automatic step (a managed cloud the installer cannot run on) has only the manual path.
const hasAutoPath = computed(() =>
  props.content.steps.some((s) => s.mode === "auto" && inHosting(s)),
);
const showModeToggle = computed(() => !!props.content.setupModes?.length && hasAutoPath.value);
const modeAllowed = (id: SetupMode) =>
  !selectedMachine.value?.modes || selectedMachine.value.modes.includes(id);
const machineBlocksMode = computed(() =>
  (props.content.setupModes ?? []).some((m) => !modeAllowed(m.id)),
);
const effectiveMode = computed<SetupMode | undefined>(() => {
  const modes = props.content.setupModes ?? [];
  if (!hasAutoPath.value && modes.some((m) => m.id === "manual")) return "manual";
  if (setupMode.value && !modeAllowed(setupMode.value)) {
    return modes.find((m) => modeAllowed(m.id))?.id ?? setupMode.value;
  }
  return setupMode.value;
});
const inMode = (step: RichCardStep) =>
  !props.content.setupModes?.length || !step.mode || step.mode === effectiveMode.value;
const visibleSteps = computed(() => props.content.steps.filter((s) => inMode(s) && inHosting(s)));
const selectSetupMode = (id: unknown) => {
  setupMode.value = String(id) as SetupMode;
};
const setupModeTabs = ref<HTMLElement | null>(null);
const showManualMode = () => {
  if (!props.content.setupModes?.some((m) => m.id === "manual")) return;
  selectSetupMode("manual");
  nextTick(() =>
    setupModeTabs.value?.scrollIntoView({
      behavior: prefersReducedMotion() ? "auto" : "smooth",
      block: "start",
    }),
  );
};
const setupModeLabel = (mode: RichCardSetupMode): I18nText =>
  mode.labelKey ? t(mode.labelKey) : (mode.label ?? raw(""));

// ── free-form inputs (optional) ──────────────────────────────────────────────
// Steps can declare `inputs` (e.g. SQL Server host/port on the configure step).
// Each field's value substitutes its `{id}` placeholder in any code block
// reactively, like `{stream}` above. We aggregate every step's inputs so a value
// can fill code anywhere, and seed from defaults so all keys exist (keeps
// mutations reactive) and code shows sensible values before the user edits.
// Variant inputs are included whether selected or not, so ids must be unique card-wide.
const allInputs = computed(() =>
  props.content.steps.flatMap((s) => [
    ...(s.inputs ?? []),
    ...(s.variants ?? [])
      .flatMap((v) => ("variants" in v ? v.variants : [v]))
      .flatMap((v) => v.inputs ?? []),
  ]),
);
const inputValues = ref<Record<string, string>>(
  Object.fromEntries(allInputs.value.map((i) => [i.id, i.default])),
);

// Substitute live values (stream + free-form inputs) into authored code at
// display/copy time (kept out of build-time subs because they change as the user
// types). Build-time {url}/{org}/{token} are already resolved.
const subStream = (text?: string, variant?: RichCardStepVariant): string | undefined => {
  if (text == null) return text;
  const flags = variantFlags(variant);
  let out = text.replaceAll("{stream}", watchedStream.value).replaceAll("{flags}", () => flags);
  for (const inp of allInputs.value) {
    if (inp.flag || inp.helmSet) continue;
    if (inp.cliFlag)
      out = out.replaceAll(`{flag:${inp.id}}`, () =>
        cliFlagArg(inp, inputValue(inp.id), inputValue),
      );
    const value = sanitizeInput(inp, inputValues.value[inp.id] ?? inp.default);
    // A function replacement keeps typed `$&`, `$$` etc. literal.
    out = out.replaceAll(`{${inp.id}}`, () => value);
  }
  return out;
};

const inputValue = (id: string) => inputValues.value[id]?.trim() ?? "";
const blank = (id: string) => !inputValue(id).replace(/[\s,]/g, "");
const unmetRequirement = (variant?: RichCardStepVariant) => {
  if (variant?.requireOneOf?.ids.every(blank)) return variant.requireOneOf;
  if (variant?.requireAll?.ids.some(blank)) return variant.requireAll;
  return undefined;
};
const missingRequired = (variant?: RichCardStepVariant) => !!unmetRequirement(variant);
// Helm list items end at an unescaped `,` or `}`; escaping stops a value from closing the list.
const helmList = (v: string) =>
  v
    .split(",")
    .map((item) => item.trim().replace(/[\\{}]/g, "\\$&"))
    .filter(Boolean)
    .join(",");
const variantFlags = (variant?: RichCardStepVariant): string =>
  (variant?.inputs ?? [])
    .map((inp) => {
      // A blank list is set to null, not omitted: --reset-then-reuse-values would keep the old one.
      if (inp.helmSet) {
        const list = helmList(inputValue(inp.id));
        return list
          ? ` \\\n  --set-string ${shellQuote(`${inp.helmSet}={${list}}`)}`
          : ` \\\n  --set ${inp.helmSet}=null`;
      }
      return inp.flag && inputValue(inp.id) ? ` ${inp.flag} ${shellQuote(inputValue(inp.id))}` : "";
    })
    .join("");

const detect = useStreamDetect({
  config: () => ({
    orgId: props.subs.org,
    streamType: props.content.detect?.streamType ?? "logs",
    streamName: watchedStream.value,
    // Forward the match mode — without it, keyword detection (metrics, which fan
    // out into sqlserver_* streams) falls back to exact match and never connects.
    match: props.content.detect?.match,
    filter: props.content.detect?.filter ?? "",
  }),
  onConnect: () => fireConfetti(),
});
const detected = computed(() => detect.connected.value);

// A keyword card's streams share a name fragment (system_ for host metrics), so the bar watches the fragment.
const barTargetStream = computed(() => (props.content.detect ? watchedStream.value : undefined));
const barMatch = computed(() => props.content.detect?.match);
const barSignal = computed<StreamSignal | undefined>(() => props.content.detect?.streamType);
const barFilter = computed(() => props.content.detect?.filter || undefined);
// The cluster or host the user typed names the source on the bar; an untouched default names nothing the user chose.
const barSourceLabel = computed(() => {
  for (const id of ["cluster", "host"]) {
    const value = inputValues.value[id]?.trim();
    const fallback = allInputs.value.find((inp) => inp.id === id)?.default.trim();
    if (value && value !== fallback) return value;
  }
  return undefined;
});
// Only a typed name: the input's default is a placeholder, not a cluster that exists.
const barClusterName = computed(() => {
  const value = inputValues.value.cluster?.trim();
  const fallback = allInputs.value.find((inp) => inp.id === "cluster")?.default.trim();
  return value && value !== fallback ? value : undefined;
});
const barState = ref<FirstEventState>("waiting");
watch(barState, (next) => emit("state", next));
const statusBar = ref<InstanceType<typeof FirstEventStatus> | null>(null);
// A function ref: inside the steps' v-for a string ref would collect an array.
const setStatusBar = (el: unknown) => {
  statusBar.value = (el as InstanceType<typeof FirstEventStatus> | null) ?? null;
};
const cardRoot = ref<HTMLElement | null>(null);

const onBarDetected = (result: FirstEventResult) => {
  detect.markConnected(result.count);
  emit("received", result);
};

// Re-copies through the first step's own block, so the clipboard and the toast match a click on it.
// A folded step's block is not rendered, and the main path never runs through it.
const copyFirstSnippet = () => {
  const index = visibleSteps.value.findIndex((st) => !st.collapsed && displayCode(st));
  const step = visibleSteps.value[index];
  if (!step) return;
  // A hidden command can't be copied; show the step and its warning instead.
  if (missingRequired(activeVariant(step)) || tokenWithheld(displayCode(step))) {
    return scrollToStep(index);
  }
  const prefix = displayCode(step)?.dataTest ?? SETUP_CODE_BLOCK;
  cardRoot.value?.querySelector<HTMLElement>(`[data-test="${prefix}-copy-btn"]`)?.click();
};

const tokenName = computed<string | undefined>(() => {
  const passcode = store.state.organizationData?.organizationPasscode;
  const tokens: Array<{ name: string; token: string }> =
    store.state.organizationData?.orgTokens ?? [];
  return passcode ? tokens.find((tk) => tk.token === passcode)?.name : undefined;
});

// Fires once per false→true transition — a remount starts idle and stays silent.
watch(detected, (connected, was) => {
  if (connected && !was) {
    analytics.track("data_source_connected", {
      provider: props.content.provider.id,
      stream_type: streamKind.value ?? "logs",
    });
    emit("detected", detect.count.value);
  }
});

// The fix box joins the bar's diagnosis, so it shows only once the bar has named a cause or found no requests.
const showFixHint = computed(
  () =>
    (barState.value === "rejected" || barState.value === "no-requests") &&
    !!extras.value.fixSnippet,
);

// ── per-step variant selection (e.g. OS/arch for an install command) ─────────
// Each step with `variants` renders a small toggle; the chosen variant's code is
// shown/copied. Defaults to the first variant until the user picks another.
const variantSel = ref<Record<string, string>>({});
// Selection is keyed by `variantGroup` when set, so grouped steps (e.g. install +
// configure sharing "os") move together; otherwise by the step's own id.
const variantKey = (step: RichCardStep): string => step.variantGroup ?? step.id;
const currentVariantId = (step: RichCardStep): string | undefined =>
  step.variants?.length ? (variantSel.value[variantKey(step)] ?? step.variants[0].id) : undefined;
const topVariant = (step: RichCardStep) =>
  step.variants?.find((v) => v.id === currentVariantId(step));
// A nested selection is keyed under its parent, so each top-level choice remembers its own.
const subVariantKey = (step: RichCardStep) => `${variantKey(step)}/${topVariant(step)?.id}`;
const subVariants = (step: RichCardStep) => {
  const top = topVariant(step);
  return top && "variants" in top ? top.variants : undefined;
};
const currentSubVariantId = (step: RichCardStep): string | undefined =>
  variantSel.value[subVariantKey(step)] ?? subVariants(step)?.[0]?.id;
const activeVariant = (step: RichCardStep): RichCardStepVariant | undefined => {
  const top = topVariant(step);
  return top && "variants" in top
    ? top.variants.find((v) => v.id === currentSubVariantId(step))
    : top;
};
const selectVariant = (key: string, variantId: unknown) => {
  variantSel.value = { ...variantSel.value, [key]: String(variantId) };
};
applyDefaultMachine();
const displayCode = (step: RichCardStep) =>
  step.variants?.length ? activeVariant(step)?.code : step.code;
// copy writes `raw`, so a token block shown before the token is known hands out a 401 credential
const tokenWithheld = (code?: RichCardCode) => !!code?.masked && props.tokenState !== "ready";
const tokenLoading = (code?: RichCardCode) => !!code?.masked && props.tokenState === "loading";
const currentVariantNote = (step: RichCardStep) =>
  step.variants?.length ? activeVariant(step)?.note : undefined;

// Content modules are plain data with no i18n context, so their `*Key` fields
// are translated here, on render, and win over the resolved-text counterpart.
const stepTitle = (step: RichCardStep): I18nText => {
  if (inOnboarding && isVerifyStep(step)) return t("ingestion.setupCard.checkYourDataTitle");
  return step.titleKey ? t(step.titleKey) : (step.title ?? raw(""));
};
const stepDescription = (step: RichCardStep): I18nText =>
  step.descriptionKey ? t(step.descriptionKey) : (step.description ?? raw(""));
const stepSection = (step: RichCardStep): I18nText | undefined =>
  step.sectionKey ? t(step.sectionKey) : step.section;
// Compared among VISIBLE steps, so a tab or mode that hides a whole group never leaves an empty divider.
const startsSection = (i: number): boolean => {
  const own = stepSection(visibleSteps.value[i]);
  if (!own) return false;
  return i === 0 || stepSection(visibleSteps.value[i - 1]) !== own;
};
const variantLabel = (variant: RichCardStepVariant | RichCardStepVariantGroup): I18nText =>
  variant.labelKey ? t(variant.labelKey) : (variant.label ?? raw(""));
const streamInputHelp = (input: RichCardStreamInput): I18nText | undefined =>
  input.helpKey ? t(input.helpKey) : input.help;
const inputLabel = (input: RichCardInput | RichCardStreamInput): I18nText =>
  input.labelKey ? t(input.labelKey) : (input.label ?? raw(""));
const chipLabel = (chip: { label?: I18nText; labelKey?: I18nKey }): I18nText =>
  chip.labelKey ? t(chip.labelKey) : (chip.label ?? raw(""));
const sectionLabel = (section: { label?: I18nText; labelKey?: I18nKey }): I18nText =>
  section.labelKey ? t(section.labelKey) : (section.label ?? raw(""));
// Empty string (not undefined) when a section has no paragraph, so the same
// call can drive the `v-if` and the `v-html` without a second narrowing.
const sectionDescription = (section: {
  description?: I18nText;
  descriptionKey?: I18nKey;
}): I18nText =>
  section.descriptionKey ? t(section.descriptionKey) : (section.description ?? raw(""));

// ── step completion / active-step model ─────────────────────────────────────
const copied = ref<Record<string, boolean>>({});
// Steps whose action button has been triggered (completeOn: "action") — the
// cloud-console flows have nothing to copy and nothing to detect, so the click
// itself is the completion signal.
const actioned = ref<Record<string, boolean>>({});
const isStepDone = (step: RichCardStep) => {
  if (step.done !== undefined) return step.done;
  if (step.completeOn === "copy") return !!copied.value[step.id];
  if (step.completeOn === "action") return !!actioned.value[step.id];
  return detected.value;
};

const onStepAction = (step: RichCardStep, index: number) => {
  if (step.completeOn === "action") actioned.value = { ...actioned.value, [step.id]: true };
  emit("step-action", step.action!.id);
  scrollToStep(nextStepIndex(index));
};

const linkLabel = (link: RichCardStepLink): I18nText =>
  link.labelKey ? t(link.labelKey) : (link.label ?? raw(""));
// Only the org travels from this page: a `?hosting=` or step input means nothing on the destination page.
const onStepLink = (link: RichCardStepLink) => {
  if (!link.to) return;
  router.push({
    path: link.to,
    query: { ...link.query, org_identifier: route.query.org_identifier },
  });
};

// First not-done step is "active"; -1 once everything is done. OStepper's
// model is 1-based step numbers (0 = none active, i.e. all done). A folded
// (`collapsed`) step is optional, so it never holds the active marker.
const activeIndex = computed(() =>
  visibleSteps.value.findIndex((s) => !s.collapsed && !isStepDone(s)),
);
const activeStepNumber = computed(() => (activeIndex.value >= 0 ? activeIndex.value + 1 : 0));

// A page can mirror the steps (the onboarding step nav); each step's root is `setup-step-<id>`.
const stepsHost = inject(SETUP_STEPS_HOST, null);
if (stepsHost) {
  watch(
    () =>
      visibleSteps.value.map((s, i) => ({
        id: s.id,
        title: stepTitle(s),
        done: isStepDone(s),
        active: i === activeIndex.value,
        notProvenByDetect: s.notProvenByDetect,
        detectionAnchor: s.detectionAnchor,
      })),
    (steps) => stepsHost.setSteps(steps),
    { immediate: true },
  );
  watch(
    () => (props.content.streamInput ? watchedStream.value : undefined),
    (stream) => stepsHost.setStream(stream),
    { immediate: true },
  );
}

// ── next-step auto-advance scroll ────────────────────────────────────────────
// Refs are OStep component instances; we scroll to their root element ($el).
// Keyed by step id: a mode switch reorders the visible steps, so a position can name two steps.
const stepEls = ref<Record<string, any>>({});
const setStepRef = (el: unknown, id: string) => {
  stepEls.value[id] = el ?? null;
};
const scrollToStep = (i: number) => {
  const id = visibleSteps.value[i]?.id;
  const node = id ? (stepEls.value[id]?.$el ?? stepEls.value[id]) : undefined;
  if (node?.scrollIntoView)
    node.scrollIntoView({
      behavior: prefersReducedMotion() ? "auto" : "smooth",
      block: "center",
    });
};
// The next step the user should do: folded optional steps are passed over (-1 = none).
const nextStepIndex = (index: number) =>
  visibleSteps.value.findIndex((s, j) => j > index && !s.collapsed);

// A folded step's body sits in a closed OCollapsible under its heading; every
// other step renders its body unwrapped, as before.
const StepFold: FunctionalComponent<{ step: RichCardStep }> = ({ step }, { slots }) =>
  step.collapsed
    ? h(
        OCollapsible,
        {
          label: t("ingestion.setupCard.showStepInstructions"),
          class: "step-fold",
          "data-test": `ai-step-fold-${step.id}`,
        },
        () => h("div", { class: "step-fold-body" }, slots.default?.()),
      )
    : slots.default?.();

const onStepCopy = (step: RichCardStep, index: number, payload?: CodeBlockCopyPayload) => {
  analytics.track("snippet_copied", {
    route: route?.name,
    partial: payload?.partial ?? false,
  });
  statusBar.value?.start("copy");
  if (step.completeOn === "copy") copied.value = { ...copied.value, [step.id]: true };
  scrollToStep(nextStepIndex(index));
};

// ── .env download (from the per-org subs) ────────────────────────────────────
const downloadEnv = () => downloadEnvFile(props.subs);

// ── presentation helpers ─────────────────────────────────────────────────────
const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// Inline markdown: **bold** + `code` only (escaped first → safe for v-html).
const inlineMd = (s: string) =>
  escapeHtml(s)
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");

// Step notes additionally support in-card jump links: `[label](#advanced)` and
// `[label](#troubleshooting)` render as anchors that OPEN the target accordion
// and scroll to it — the sections sit below the detection status bar, so a
// plain "see X below" leaves the user hunting. The href is a literal "#" and
// the target comes from a fixed alternation, so authored content can't inject a
// URL here (inlineMd has already escaped everything else).
// `[label](#manual)` instead switches a card with setup modes to its manual path.
const JUMP_LINK_RE = /\[([^\]]+)\]\(#(advanced|troubleshooting|manual)\)/g;
const noteMd = (s: string) =>
  inlineMd(s).replace(
    JUMP_LINK_RE,
    (_m, label, target) => `<a href="#" class="note-jump" data-jump="${target}">${label}</a>`,
  );

// Delegated so the anchors rendered by v-html above stay clickable.
const onNoteClick = (e: MouseEvent) => {
  const el = (e.target as HTMLElement)?.closest?.("[data-jump]") as HTMLElement | null;
  if (!el) return;
  e.preventDefault();
  if (el.dataset.jump === "advanced") openAdvanced();
  else if (el.dataset.jump === "troubleshooting") openTroubleshooting();
  else if (el.dataset.jump === "manual") showManualMode();
};

const chipIcon = (kind: StepChipKind) =>
  ({ terminal: "", editor: "code", run: "play-arrow", traces: "timeline" })[kind];
// A code block with a filename is a file, not a shell command — render it with
// editor chrome even under a terminal-chip step. Needed when one step mixes
// command and file variants (e.g. RUM's npm install vs CDN HTML snippet).
const codeChrome = (step: RichCardStep): "terminal" | "editor" =>
  !displayCode(step)?.filename && step.chip?.kind === "terminal" ? "terminal" : "editor";

const extras = computed(() => props.content.extras ?? {});
const uninstallSection = computed(() => {
  const section = extras.value.uninstall;
  if (!section || !inHosting(section)) return undefined;
  if (!section.mode || !props.content.setupModes?.length) return section;
  return section.mode === effectiveMode.value ? section : undefined;
});
const advancedSection = computed(() => {
  const section = extras.value.advanced;
  return section && inHosting(section) ? section : undefined;
});
const hasInstallerAccordion = computed(
  () => !!(extras.value.installs?.length || extras.value.envVars?.length),
);

// Open a bottom accordion (controlled via v-model) and scroll it into view —
// used by the fix box's "See All Troubleshooting" and by step-note jump links.
const scrollIntoViewSoon = (target: { $el?: HTMLElement } | null) =>
  nextTick(() =>
    target?.$el?.scrollIntoView({
      behavior: prefersReducedMotion() ? "auto" : "smooth",
      block: "start",
    }),
  );

const troubleshootingOpen = ref(false);
const troubleshootingRef = ref<any>(null);
const openTroubleshooting = () => {
  troubleshootingOpen.value = true;
  scrollIntoViewSoon(troubleshootingRef.value);
};

const advancedOpen = ref(false);
const advancedRef = ref<any>(null);
const openAdvanced = () => {
  advancedOpen.value = true;
  scrollIntoViewSoon(advancedRef.value);
};

// ── confetti (canvas burst on connect) ───────────────────────────────────────
const CONFETTI_COLORS = ["#d97757", "#16a34a", "#2b7de9", "#f5b53d", "#7c3aed"];
// Track the active animation frame so rapid re-triggers can't stack overlapping
// rAF loops (which would drop frames and leak canvas work).
let confettiRaf = 0;
function fireConfetti() {
  const cv = confettiCanvas.value;
  if (!cv || prefersReducedMotion()) return;
  cancelAnimationFrame(confettiRaf); // cancel any in-flight burst
  const ctx = cv.getContext("2d");
  if (!ctx) return;
  const dpr = window.devicePixelRatio || 1;
  cv.width = window.innerWidth * dpr;
  cv.height = window.innerHeight * dpr;
  ctx.scale(dpr, dpr);
  const cx = window.innerWidth * 0.62;
  const cy = window.innerHeight * 0.42;
  const parts = Array.from({ length: 130 }, () => {
    const ang = Math.random() * Math.PI * 2;
    const sp = 4 + Math.random() * 9;
    return {
      x: cx,
      y: cy,
      vx: Math.cos(ang) * sp,
      vy: Math.sin(ang) * sp - 4,
      r: 3 + Math.random() * 5,
      c: CONFETTI_COLORS[(Math.random() * CONFETTI_COLORS.length) | 0],
      rot: Math.random() * 6,
      vr: (Math.random() - 0.5) * 0.4,
      life: 1,
    };
  });
  let t = 0;
  const frame = () => {
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    t++;
    let alive = false;
    parts.forEach((p) => {
      p.vy += 0.22;
      p.x += p.vx;
      p.y += p.vy;
      p.vx *= 0.99;
      p.rot += p.vr;
      p.life -= 0.011;
      if (p.life > 0 && p.y < window.innerHeight + 40) {
        alive = true;
        ctx.save();
        ctx.globalAlpha = Math.max(0, p.life);
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.fillStyle = p.c;
        ctx.fillRect(-p.r / 2, -p.r / 2, p.r, p.r * 1.6);
        ctx.restore();
      }
    });
    if (alive && t < 260) confettiRaf = requestAnimationFrame(frame);
    else ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
  };
  confettiRaf = requestAnimationFrame(frame);
}
</script>

<template>
  <div ref="cardRoot" class="dirC-demo" :class="{ dark: isDark }" data-test="ai-rich-setup-card">
    <div class="dirC">
      <!-- Hero -->
      <div v-if="!hideHero" class="c-hero">
        <div class="c-hero-head">
          <span class="ds-mono xl text-white" :class="{ logo: logoSrc }">
            <img
              v-if="logoSrc"
              :src="logoSrc"
              :alt="t('common.providerLogo', { name: content.provider.name })"
              loading="lazy"
              referrerpolicy="no-referrer"
              @error="logoFailed = true"
            />
            <template v-else>{{ content.provider.name.charAt(0) }}</template>
          </span>
          <component :is="headingTag" class="c-h1">{{ content.provider.name }}</component>
        </div>
        <!-- Optional control on its own row directly under the title, ahead of the
             tagline and meta chips (e.g. RUM's Browser / React Native / Android /
             iOS platform switch — it selects which guide the rest of the hero and
             the steps below describe). Renders only when a host page fills it, so
             other cards are untouched. -->
        <div v-if="$slots['hero-under-title']" class="mt-3" data-test="ai-hero-under-title">
          <slot name="hero-under-title" />
        </div>
        <p class="c-sub">{{ content.provider.tagline }}</p>
        <div class="pv-meta">
          <OTag v-if="content.provider.runtime" type="setupCardMeta" value="runtime">{{
            content.provider.runtime
          }}</OTag>
          <OTag v-if="content.provider.setupTime" type="setupCardMeta" value="setuptime"
            >{{ content.provider.setupTime }} {{ t("ingestion.setupCard.setup") }}</OTag
          >
          <template v-if="content.provider.metaBadges">
            <OTag
              v-for="b in content.provider.metaBadges"
              :key="b"
              type="setupCardMeta"
              value="meta"
              >{{ b }}</OTag
            >
          </template>
          <OTag v-else type="setupCardMeta" value="cost" />
        </div>
      </div>

      <!-- Optional stream-name input — flows into the install command + detection -->
      <div v-if="content.streamInput" class="c-config" data-test="ai-stream-config">
        <OInput
          v-model="streamName"
          :label="inputLabel(content.streamInput)"
          :placeholder="raw(content.streamInput.placeholder || content.streamInput.default)"
          :help-text="!streamNameError ? streamInputHelp(content.streamInput) : undefined"
          :error="!!streamNameError"
          :error-message="streamNameError"
          size="sm"
          width="md"
          data-test="ai-stream-name-input"
        />
      </div>

      <!-- Hosting tabs — the step list differs per hosting, so this comes before every other choice -->
      <div v-if="hostings.length" class="mb-5" data-test="setup-card-hosting-tabs">
        <p class="text-text-secondary mb-2 text-xs">
          {{ t("ingestion.setupCard.hostingTabsLabel") }}
        </p>
        <OTabs :model-value="hosting ?? ''" dense bordered @update:model-value="selectHosting">
          <OTab
            v-for="hs in hostings"
            :key="hs.id"
            :name="hs.id"
            :label="hostingLabel(hs)"
            :icon="hs.icon ? `img:${hs.icon}` : undefined"
            :data-test="`setup-card-hosting-${hs.id}`"
          >
            <template v-if="hs.icon" #icon>
              <img
                :src="hs.icon"
                alt=""
                aria-hidden="true"
                class="variant-icon"
                :class="{ 'variant-icon-invert': hs.iconInvertDark }"
              />
            </template>
          </OTab>
        </OTabs>
        <p
          v-if="hostingDescription(selectedHosting)"
          class="text-text-secondary mt-2 text-sm"
          data-test="setup-card-hosting-desc"
        >
          {{ hostingDescription(selectedHosting) }}
        </p>
        <SetupCardCoverage
          v-if="coverageOf(selectedHosting).length"
          class="mt-2"
          :items="coverageOf(selectedHosting)"
        />
      </div>
      <SetupCardCoverage v-else-if="cardCoverage.length" class="mb-5" :items="cardCoverage" />

      <!-- Machine picker — one answer drives every grouped step and gates the installer path -->
      <div v-if="machines.length" class="mb-5" data-test="setup-card-machines">
        <p class="text-text-secondary mb-2 text-xs">
          {{ t("ingestion.setupCard.machinePickerLabel") }}
        </p>
        <div class="variant-tabs mb-0">
          <OToggleGroup
            :model-value="machine"
            class="max-w-full flex-wrap"
            @update:model-value="selectMachine"
          >
            <OToggleGroupItem
              v-for="m in tabMachines"
              :key="m.id"
              :value="m.id"
              size="sm"
              :data-test="`setup-card-machine-${m.id}`"
            >
              <template v-if="m.icon" #icon-left>
                <img
                  :src="m.icon"
                  alt=""
                  aria-hidden="true"
                  class="variant-icon"
                  :class="{ 'variant-icon-invert': m.iconInvertDark }"
                />
              </template>
              {{ machineLabel(m) }}
            </OToggleGroupItem>
          </OToggleGroup>
        </div>
        <p
          v-if="placementHint(selectedHosting)"
          class="text-text-secondary mt-2 text-sm"
          data-test="setup-card-placement-hint"
        >
          {{ placementHint(selectedHosting) }}
        </p>
      </div>

      <div
        v-if="showModeToggle"
        ref="setupModeTabs"
        class="variant-tabs setup-modes"
        data-test="ai-setup-mode-tabs"
      >
        <OToggleGroup :model-value="effectiveMode" @update:model-value="selectSetupMode">
          <OToggleGroupItem
            v-for="m in content.setupModes"
            :key="m.id"
            :value="m.id"
            size="sm"
            :disabled="!modeAllowed(m.id)"
            focusable-unavailable
            :tooltip="
              modeAllowed(m.id) ? undefined : t('ingestion.setupCard.modeNeedsOtherMachine')
            "
            :data-test="`ai-setup-mode-${m.id}`"
          >
            {{ setupModeLabel(m) }}
          </OToggleGroupItem>
        </OToggleGroup>
        <p
          v-if="machineBlocksMode"
          class="text-text-secondary mt-2 text-xs"
          data-test="ai-setup-mode-reason"
        >
          {{ t("ingestion.setupCard.modeNeedsOtherMachine") }}
        </p>
      </div>

      <!-- Steps — lib OStepper in expanded (checklist) mode: all panels visible,
           each step independently `done`, the first not-done step highlighted. -->
      <OStepper
        :model-value="activeStepNumber"
        orientation="vertical"
        expanded
        :animated="false"
        class="steps"
      >
        <template v-for="(step, i) in visibleSteps" :key="step.id">
          <!-- A section label is a divider between step groups, so it sits beside OStep, not inside it -->
          <div
            v-if="startsSection(i)"
            class="text-text-secondary flex items-center gap-3 pt-4 pb-2 text-xs font-semibold"
            :data-test="`ai-step-section-${step.id}`"
          >
            <span>{{ stepSection(step) }}</span>
            <span class="bg-border-default h-px flex-1" aria-hidden="true"></span>
          </div>
          <OStep
            :name="i + 1"
            :title="stepTitle(step)"
            :id="`setup-step-${step.id}`"
            :done="isStepDone(step)"
            :data-test="`ai-step-${step.id}`"
          >
            <template v-if="step.chip" #title-suffix>
              <OTag
                type="stepChip"
                :value="step.required ? 'required' : 'optional'"
                :icon="step.chip.kind === 'terminal' ? undefined : chipIcon(step.chip.kind)"
              >
                <template v-if="step.chip.kind === 'terminal'" #icon>
                  <span class="step-tag-glyph">$_</span>
                </template>
                {{ chipLabel(step.chip) }}
              </OTag>
            </template>

            <div class="step-content-pad" :ref="(el) => setStepRef(el, step.id)">
              <p class="step-desc" v-html="inlineMd(stepDescription(step))"></p>

              <!-- A `collapsed` step folds everything below its description; the
                 status bar further down always stays outside the fold. -->
              <StepFold :step="step">
                <!-- Links come first: a console/page shortcut must not hide under a long command and note -->
                <div v-if="step.links?.length" class="mb-2 flex flex-wrap gap-2">
                  <OButton
                    v-for="link in step.links"
                    :key="link.id"
                    :as="link.href ? 'a' : 'button'"
                    :href="link.href"
                    :target="link.href ? '_blank' : undefined"
                    :rel="link.href ? 'noopener' : undefined"
                    variant="outline"
                    size="xs"
                    icon-right="arrow-right-alt"
                    :title="linkLabel(link)"
                    :data-test="`ai-step-link-${link.id}`"
                    @click="onStepLink(link)"
                  >
                    {{ linkLabel(link) }}
                  </OButton>
                </div>
                <!-- Per-step inputs (e.g. host/port) — fill {id} in this step's code -->
                <div
                  v-if="step.inputs?.length"
                  class="step-inputs"
                  :data-test="`ai-step-inputs-${step.id}`"
                >
                  <OInput
                    v-for="inp in step.inputs"
                    :key="inp.id"
                    v-model="inputValues[inp.id]"
                    :label="inputLabel(inp)"
                    :placeholder="raw(inp.placeholder || inp.default)"
                    :help-text="inp.helpKey ? t(inp.helpKey) : undefined"
                    size="sm"
                    :width="inp.width || 'md'"
                    :data-test="`ai-input-${inp.id}`"
                  />
                </div>

                <!-- Variant selector (e.g. OS/arch) — shared OToggleGroup; swaps the
                 code block below. Hidden on follower steps (variantToggle:false),
                 which instead follow their group's selection. -->
                <div
                  v-if="
                    step.variants?.length && step.variantToggle !== false && !hidesOwnToggle(step)
                  "
                  class="variant-tabs"
                  data-test="ai-variant-tabs"
                >
                  <OToggleGroup
                    :model-value="currentVariantId(step)"
                    @update:model-value="(v) => selectVariant(variantKey(step), v)"
                  >
                    <OToggleGroupItem
                      v-for="v in step.variants"
                      :key="v.id"
                      :value="v.id"
                      size="sm"
                      :data-test="`ai-variant-${v.id}`"
                    >
                      <template v-if="v.icon" #icon-left>
                        <img
                          :src="v.icon"
                          alt=""
                          aria-hidden="true"
                          class="variant-icon"
                          :class="{ 'variant-icon-invert': v.iconInvertDark }"
                        />
                      </template>
                      {{ variantLabel(v) }}
                    </OToggleGroupItem>
                  </OToggleGroup>
                </div>

                <div
                  v-if="subVariants(step)?.length && step.variantToggle !== false"
                  class="variant-tabs"
                  :data-test="`ai-subvariant-tabs-${step.id}`"
                >
                  <OToggleGroup
                    :model-value="currentSubVariantId(step)"
                    @update:model-value="(v) => selectVariant(subVariantKey(step), v)"
                  >
                    <OToggleGroupItem
                      v-for="v in subVariants(step)"
                      :key="v.id"
                      :value="v.id"
                      size="sm"
                      :data-test="`ai-variant-${v.id}`"
                    >
                      <template v-if="v.icon" #icon-left>
                        <img
                          :src="v.icon"
                          alt=""
                          aria-hidden="true"
                          class="variant-icon"
                          :class="{ 'variant-icon-invert': v.iconInvertDark }"
                        />
                      </template>
                      {{ variantLabel(v) }}
                    </OToggleGroupItem>
                  </OToggleGroup>
                </div>

                <div
                  v-if="activeVariant(step)?.inputs?.length"
                  class="step-inputs"
                  :data-test="`ai-variant-inputs-${step.id}`"
                >
                  <OInput
                    v-for="inp in activeVariant(step)?.inputs"
                    :key="inp.id"
                    v-model="inputValues[inp.id]"
                    :label="inputLabel(inp)"
                    :placeholder="raw(inp.placeholder || inp.default)"
                    :help-text="inp.helpKey ? t(inp.helpKey) : undefined"
                    size="sm"
                    :width="inp.width || 'md'"
                    :data-test="`ai-input-${inp.id}`"
                  />
                </div>
                <p
                  v-if="missingRequired(activeVariant(step))"
                  class="step-note"
                  :data-test="`ai-variant-require-${step.id}`"
                >
                  <OIcon name="warning-amber" size="sm" />
                  <span>{{ t(unmetRequirement(activeVariant(step))!.messageKey) }}</span>
                </p>

                <!-- Page-supplied controls that CHOOSE this step's code (a client
                 picker, an install shortcut) — above the block they drive. -->
                <div
                  v-if="$slots[`step-${step.id}-controls`]"
                  class="step-slot"
                  :data-test="`ai-step-controls-${step.id}`"
                >
                  <slot :name="`step-${step.id}-controls`" :step="step" />
                </div>

                <OSkeleton
                  v-if="tokenLoading(displayCode(step)) && !missingRequired(activeVariant(step))"
                  type="rect"
                  class="my-3 h-20"
                  :data-test="`${displayCode(step)?.dataTest ?? SETUP_CODE_BLOCK}-loading`"
                />
                <OCodeBlock
                  v-else-if="
                    displayCode(step) &&
                    !missingRequired(activeVariant(step)) &&
                    !tokenWithheld(displayCode(step))
                  "
                  :lang="displayCode(step)?.lang"
                  :chrome="codeChrome(step)"
                  :filename="displayCode(step)?.filename"
                  :code="subStream(displayCode(step)?.raw, activeVariant(step)) || ''"
                  :code-masked="subStream(displayCode(step)?.masked, activeVariant(step))"
                  inset
                  :data-test="displayCode(step)?.dataTest ?? SETUP_CODE_BLOCK"
                  :reveal-tooltip="t('ingestion.setupCard.revealToken')"
                  :hide-tooltip="t('ingestion.setupCard.hideToken')"
                  :token-name="displayCode(step)?.masked ? tokenName : undefined"
                  @copy="(payload: CodeBlockCopyPayload) => onStepCopy(step, i, payload)"
                  @token-click="openTokenPicker?.()"
                >
                  <template
                    v-if="displayCode(step)?.downloadEnv && tokenState === 'ready'"
                    #actions
                  >
                    <OButton
                      data-test="ai-code-env-btn"
                      variant="ghost"
                      size="icon-xs-sq"
                      @click="downloadEnv"
                    >
                      <OIcon name="download" size="sm" />
                      <OTooltip :content="t('ingestion.setupCard.downloadEnvTooltip')" side="top" />
                    </OButton>
                  </template>
                </OCodeBlock>

                <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events, vuejs-accessibility/no-static-element-interactions -- delegated clicks from the links inside, which Enter activates natively -->
                <p v-if="currentVariantNote(step)" class="step-note" @click="onNoteClick">
                  <OIcon name="info-outline" size="sm" />
                  <span v-html="noteMd(currentVariantNote(step) || '')"></span>
                </p>
                <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events, vuejs-accessibility/no-static-element-interactions -- delegated clicks from the links inside, which Enter activates natively -->
                <p v-if="step.note" class="step-note" @click="onNoteClick">
                  <OIcon name="info-outline" size="sm" />
                  <span v-html="noteMd(step.note)"></span>
                </p>

                <!-- Page-supplied controls for this step (region pickers, service
                 checkboxes …). Lets a page own the interaction while inheriting
                 the card's hero, stepper and chrome instead of rebuilding them. -->
                <div
                  v-if="$slots[`step-${step.id}`]"
                  class="step-slot"
                  :data-test="`ai-step-slot-${step.id}`"
                >
                  <slot :name="`step-${step.id}`" :step="step" />
                </div>

                <!-- Action button — for steps performed in a cloud console rather
                 than by copying a command. -->
                <div
                  v-if="step.action && (!step.action.showOnDetect || detected)"
                  class="step-action"
                >
                  <OTooltip v-if="step.action.disabledReason" :content="step.action.disabledReason">
                    <span class="inline-flex">
                      <OButton
                        :variant="step.action.variant || 'primary'"
                        size="sm-action"
                        :icon-left="step.action.icon"
                        disabled
                        :data-test="`ai-step-action-${step.action.id}`"
                      >
                        {{ step.action.label }}
                      </OButton>
                    </span>
                  </OTooltip>
                  <OButton
                    v-else
                    :variant="step.action.variant || 'primary'"
                    size="sm-action"
                    :icon-left="step.action.icon"
                    :disabled="step.action.disabled"
                    :data-test="`ai-step-action-${step.action.id}`"
                    @click="onStepAction(step, i)"
                  >
                    {{ step.action.label }}
                  </OButton>
                </div>

                <div v-if="step.pills?.length" class="pill-list mt-2">
                  <OTag v-for="p in step.pills" :key="p" type="fieldTag" value="softsm">{{
                    p
                  }}</OTag>
                </div>
              </StepFold>

              <!-- Live status bar + fix box on the detection-anchor step -->
              <template v-if="step.detectionAnchor">
                <FirstEventStatus
                  :ref="setStatusBar"
                  class="mt-3"
                  :org="subs.org"
                  :signal="barSignal"
                  :target-stream="barTargetStream"
                  :match="barMatch"
                  :filter="barFilter"
                  :guide-name="content.provider.name"
                  :doc-url="content.docUrl ? safeHttpUrl(content.docUrl) : undefined"
                  :source-label="barSourceLabel"
                  :cluster-name="barClusterName"
                  :offers-pack="content.offersStarterPack"
                  @detected="onBarDetected"
                  @copy-command="copyFirstSnippet"
                  @state="(s) => (barState = s)"
                />

                <div v-if="showFixHint" class="fixbox mt-3">
                  <div class="fixbox-h">
                    <OIcon name="warning" size="sm" /> {{ t("ingestion.setupCard.mostLikelyFix") }}
                    {{ extras.fixTitle || t("ingestion.instrumentBeforeImportTitle") }}
                  </div>
                  <p class="fixbox-p">
                    {{ extras.fixBody || t("ingestion.instrumentBeforeImportBody") }}
                  </p>
                  <OCodeBlock
                    :lang="extras.fixLang || 'python'"
                    :code="extras.fixSnippet || ''"
                    inset
                    data-test="ai-fix-code"
                  />
                  <div class="fixbox-actions">
                    <OButton
                      variant="primary"
                      size="sm"
                      icon-left="refresh"
                      data-test="ai-c-fix-recheck"
                      @click="statusBar?.probeNow()"
                    >
                      {{ t("ingestion.setupCard.iFixedItTestAgain") }}
                    </OButton>
                    <OButton
                      v-if="extras.troubleshooting?.length"
                      variant="ghost-primary"
                      size="sm"
                      data-test="ai-c-see-troubleshooting"
                      @click="openTroubleshooting()"
                    >
                      {{ t("ingestion.setupCard.seeAllTroubleshooting") }}
                    </OButton>
                  </div>
                </div>
              </template>
            </div>
          </OStep>
        </template>
      </OStepper>

      <!-- Supplementary accordions (shared OCollapsible) -->
      <div
        v-if="
          hasInstallerAccordion ||
          advancedSection ||
          extras.troubleshooting?.length ||
          uninstallSection
        "
        class="c-more"
      >
        <!-- Alternative manual path (e.g. the raw Helm sequence) — collapsed, so
             the stepped primary path above stays the obvious default. -->
        <OCollapsible
          v-if="advancedSection"
          ref="advancedRef"
          v-model="advancedOpen"
          :label="sectionLabel(advancedSection)"
          icon="settings"
          class="acc-item"
          data-test="ai-advanced-accordion"
        >
          <div class="acc-body">
            <p
              v-if="sectionDescription(advancedSection)"
              class="step-desc"
              v-html="inlineMd(sectionDescription(advancedSection))"
            ></p>
            <OSkeleton
              v-if="tokenLoading(advancedSection.code)"
              type="rect"
              class="my-3 h-20"
              data-test="ai-advanced-code-loading"
            />
            <OCodeBlock
              v-else-if="!tokenWithheld(advancedSection.code)"
              :lang="advancedSection.code.lang"
              :chrome="advancedSection.code.filename ? 'editor' : 'terminal'"
              :filename="advancedSection.code.filename"
              :code="subStream(advancedSection.code.raw) || ''"
              :code-masked="subStream(advancedSection.code.masked)"
              inset
              data-test="ai-advanced-code"
              :reveal-tooltip="t('ingestion.setupCard.revealToken')"
              :hide-tooltip="t('ingestion.setupCard.hideToken')"
              :token-name="advancedSection.code.masked ? tokenName : undefined"
              @token-click="openTokenPicker?.()"
            />
          </div>
        </OCollapsible>

        <OCollapsible
          v-if="hasInstallerAccordion"
          :label="t('ingestion.setupCard.whatTheInstallerDoes')"
          icon="layers"
          class="acc-item"
        >
          <div class="acc-body">
            <template v-if="extras.installs?.length">
              {{ t("ingestion.setupCard.installsViaPip") }}
              <div class="pill-list mt-2">
                <OTag v-for="p in extras.installs" :key="p" type="fieldTag" value="softsm">{{
                  p
                }}</OTag>
              </div>
            </template>
            <template v-if="extras.envVars?.length">
              <div class="mt-3">
                {{ t("ingestion.setupCard.writesTheseKeysTo") }} <code>./.env</code>
                {{ t("ingestion.setupCard.idempotentSuffix") }}
              </div>
              <div class="pill-list mt-2">
                <OTag v-for="p in extras.envVars" :key="p" type="fieldTag" value="softsm">{{
                  p
                }}</OTag>
              </div>
            </template>
          </div>
        </OCollapsible>

        <OCollapsible
          v-if="extras.troubleshooting?.length"
          ref="troubleshootingRef"
          v-model="troubleshootingOpen"
          :label="t('ingestion.setupCard.troubleshooting')"
          icon="help-outline"
          class="acc-item"
        >
          <div class="acc-body">
            <div v-for="(r, i) in extras.troubleshooting" :key="i" class="ts-row">
              <div class="ts-q"><OIcon name="help-outline" size="sm" /> {{ r.q }}</div>
              <div class="ts-a" v-html="inlineMd(r.a)"></div>
            </div>
          </div>
        </OCollapsible>

        <!-- Removal path — last, and collapsed, since it undoes the flow above. -->
        <OCollapsible
          v-if="uninstallSection"
          :label="sectionLabel(uninstallSection)"
          icon="delete-outline"
          class="acc-item"
          data-test="ai-uninstall-accordion"
        >
          <div class="acc-body">
            <p
              v-if="sectionDescription(uninstallSection)"
              class="step-desc"
              v-html="inlineMd(sectionDescription(uninstallSection))"
            ></p>
            <OCodeBlock
              :lang="uninstallSection.code.lang"
              :code="subStream(uninstallSection.code.raw) || ''"
              inset
              data-test="ai-uninstall-code"
            />
          </div>
        </OCollapsible>
      </div>

      <!-- Footer -->
      <div class="pv-foot">
        <OIcon name="open-in-new" size="sm" />
        {{ t("ingestion.setupCard.fullIntegrationDocs") }}&nbsp;
        <a :href="safeHttpUrl(content.docUrl)" target="_blank" rel="noopener noreferrer"
          >{{ content.provider.name }} {{ t("ingestion.setupCard.arrow") }}</a
        >
        <!-- Secondary guides (e.g. GCP's Google Workspace page) — real anchors,
             beside the primary doc link rather than buried in an accordion. -->
        <template v-for="l in content.docLinks" :key="l.url">
          <span class="pv-foot-sep" aria-hidden="true">·</span>
          <a
            :href="safeHttpUrl(l.url)"
            target="_blank"
            rel="noopener noreferrer"
            :data-test="`ai-doc-link-${l.label.toLowerCase().replace(/\s+/g, '-')}`"
            >{{ l.label }} {{ t("ingestion.setupCard.arrow") }}</a
          >
        </template>
        <span v-if="content.slackUrl" class="ms-auto"
          >{{ t("ingestion.setupCard.stuck") }}
          <a :href="safeHttpUrl(content.slackUrl)" target="_blank" rel="noopener noreferrer">{{
            t("ingestion.setupCard.askOnSlack")
          }}</a></span
        >
      </div>
    </div>

    <canvas ref="confettiCanvas" class="dirC-confetti" />
  </div>
</template>

<style scoped>
/* keep(complex-state): the fix box and its rise keyframes plus OStepper/OCollapsible
   :deep() content styling — not expressible as template utilities. */
/* The card's local aliases are thin names over the GLOBAL semantic tokens, so a
   change to a semantic value propagates here too. They resolve per-theme on their
   own — no local .dark overrides. (.dark stays on the root only for the
   monochrome-glyph invert rule below.) */
/* Accent follows the app theme color (--color-theme-accent), not a fixed brand hue. */
.dirC-demo {
  --clay-bright: var(--color-theme-accent);
  --ok: var(--color-status-positive);
  /* --color-warning is amber in both themes; --color-warning-surface is an
  alpha tint, so it reads over the light panel and the dark one alike. */
  --warn: var(--color-warning);
  --warn-soft: var(--color-warning-surface);
  --warn-ink: var(--color-warning);
  --panel: var(--color-surface-base);
  --border: var(--color-border-default);
  --text-1: var(--color-text-heading);
  --text-2: var(--color-text-secondary);
  --text-3: var(--color-text-label);
  --primary-ink: var(--color-text-link);
  --track: var(--color-surface-subtle);
  color: var(--text-1);
  font-size: var(--text-sm);
}

/* ---- layout ---- */
.dirC {
  max-width: 61.25rem;
  /* Left-align the reading column (not centered) so it sits against the panel's
  left edge, consistent across AI integrations and data-source cards. */
  margin: 0;
  padding: 0.25rem 0.25rem 0;
}

/* ---- logo tile ---- */
.ds-mono {
  width: 1.625rem;
  height: 1.625rem;
  flex: none;
  border-radius: var(--radius-default);
  display: grid;
  place-items: center;
  font-weight: 800;
  font-size: var(--text-xs);
  letter-spacing: -0.02em;
  background: var(--clay-bright);
}

.ds-mono.xl {
  width: 2.875rem;
  height: 2.875rem;
  border-radius: var(--radius-surface);
  font-size: var(--text-xl);
}

.ds-mono.logo {
  background: var(--panel);
  /* eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel border must not scale with text or it smears at fractional zoom */
  border: 1px solid var(--border);
  padding: 0.5rem;
}

.ds-mono.logo img {
  width: 100%;
  height: 100%;
  display: block;
  object-fit: contain;
}

/* ---- hero — its own header band: [logo + name] row, then tagline + chips ---- */
.c-hero {
  padding: 0.375rem 0 1.125rem;
  /* eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel border must not scale with text or it smears at fractional zoom */
  border-bottom: 1px solid var(--border);
  margin-bottom: 1.375rem;
}

.c-hero-head {
  display: flex;
  align-items: center;
  gap: 0.875rem;
}

.c-h1 {
  font-weight: 800;
  font-size: var(--text-2xl);
  letter-spacing: -0.02em;
  margin: 0;
  line-height: 1.1;
}

.c-sub {
  color: var(--text-2);
  font-size: var(--text-sm);
  margin: 0.625rem 0 0;
}

/* Hero meta chips are now <OTag> (lib) — just lay them out. */
.pv-meta {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
  margin-top: 0.6875rem;
}

/* ---- stream-name config input ----
   Left-aligned field with breathing room before the steps (no divider). */
.c-config {
  margin-bottom: 1.75rem;
  container-type: inline-size;
}

.c-config :deep(label) {
  margin-bottom: 0.125rem;
}

/* The hint runs past the md-wide field into the space to its right, and wraps
   only at the card's edge. */
.c-config :deep(.text-input-hint) {
  flex-shrink: 0;
  width: max-content;
  max-width: 100cqw;
}

/* ---- per-step free-form inputs (host/port …) — wrapping row above the code ---- */
.step-inputs {
  display: flex;
  flex-wrap: wrap;
  gap: 1rem;
  align-items: flex-start;
  margin: 0.25rem 0 0.875rem;
}

.step-inputs :deep(label) {
  margin-bottom: 0.125rem;
}
@media (max-width: 47.9375rem) {
  .step-inputs > *,
  .step-inputs :deep(.w-field-width-md) {
    max-width: 100%;
  }
  .variant-tabs {
    max-width: 100%;
    overflow-x: auto;
  }
}

/* ---- steps (lib OStepper in expanded mode) — only the per-step body content
   is styled here; the rail (indicator/connector/title) comes from OStepper. ---- */
.steps {
  margin-top: 0;
}

/* Step context chip is now <OTag> (lib). Only the terminal "$_" glyph (used
   in the badge's #icon slot) keeps a monospace style. */
.step-tag-glyph {
  font-weight: 800;
  font-size: var(--text-2xs);
}

.step-desc {
  color: var(--text-2);
  font-size: var(--text-compact);
  margin: 0 0 0.625rem;
  line-height: 1.45;
}

.step-note {
  display: flex;
  align-items: flex-start;
  gap: 0.4375rem;
  color: var(--text-3);
  font-size: var(--text-xs);
  line-height: 1.5;
  margin: 0.625rem 0 0;
  overflow-wrap: anywhere;
}

/* ---- page-supplied step content + action button ---- */
.step-slot {
  margin: 0.25rem 0 0.875rem;
}

.step-action {
  margin-top: 0.875rem;
}

/* ---- variant toggle (shared OToggleGroup) — only spacing + icon sizing here;
   the toggle's own visuals come from the design system. ---- */
.variant-tabs {
  margin: 0 0 0.875rem;
}

.setup-modes {
  margin-bottom: 1.25rem;
}

.variant-icon {
  width: 0.875rem;
  height: 0.875rem;
  object-fit: contain;
  flex: none;
}

/* Monochrome black glyphs (e.g. the Apple logo) would vanish on the dark panel —
   invert them to white in dark mode. */
.dirC-demo.dark .variant-icon-invert {
  filter: invert(1);
}

.step-note :deep(svg) {
  flex: none;
  /* eslint-disable-next-line local/no-hardcoded-px -- 1px optical nudge, not layout — a single device pixel of alignment that must not scale with text */
  margin-top: 1px;
}

/* In-card jump link (see noteMd) — same treatment as the footer's doc link. */
.step-note :deep(a.note-jump) {
  color: var(--primary-ink);
  font-weight: 700;
  text-decoration: none;
  cursor: pointer;
}

.step-note :deep(a.note-jump:hover) {
  text-decoration: underline;
}

/* ---- folded optional step (step.collapsed) — the bottom accordions' bordered
   panel, so the fold reads as a section rather than stray text. Rendered by
   StepFold (a render function), hence :deep(). `> button` keeps the roomier
   padding on the trigger only, not on the toggles and copy buttons inside. ---- */
.step-content-pad :deep(.step-fold) {
  /* eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel border must not scale with text or it smears at fractional zoom */
  border: 1px solid var(--border);
  border-radius: var(--radius-surface);
  background: var(--panel);
  overflow: hidden;
}

.step-content-pad :deep(.step-fold > button) {
  padding: 0.8125rem 1rem;
  border-radius: 0;
}

.step-content-pad :deep(.step-fold-body) {
  padding: 0.25rem 1rem 1rem;
}

.step-content-pad :deep(:not(pre) > code),
.step-desc :deep(:not(pre) > code) {
  font-size: var(--text-xs);
  background: var(--track);
  color: var(--text-1);
  padding: 0.0625rem 0.375rem;
  border-radius: var(--radius-default);
}

/* ---- fix box ---- */
.fixbox {
  /* eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel border must not scale with text or it smears at fractional zoom */
  border: 1px solid color-mix(in srgb, var(--warn) 38%, var(--border));
  border-radius: var(--radius-surface);
  background: var(--warn-soft);
  padding: 0.9375rem 1rem;
  animation: dirc-rise 0.35s ease;
}

.fixbox-h {
  display: flex;
  align-items: center;
  gap: 0.5625rem;
  font-weight: 800;
  font-size: var(--text-sm);
  color: var(--warn-ink);
}

.fixbox-h :deep(svg) {
  color: var(--warn);
  flex: none;
}

.fixbox-p {
  color: var(--text-2);
  font-size: var(--text-compact);
  line-height: 1.55;
  margin: 0.5625rem 0 0.75rem;
}

.fixbox-actions {
  display: flex;
  align-items: center;
  gap: 0.875rem;
  margin-top: 0.8125rem;
}

/* ---- accordions (OCollapsible) ---- */
/* These sit at the very bottom of a long card, after the detection status bar.
   OCollapsible's default trigger is borderless and background-less, which reads
   as stray body text down there — give each one the same bordered panel as
   .fixbox so it registers as a real, clickable section. */
.c-more {
  margin-top: 0.875rem;
}

.acc-item {
  /* eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel border must not scale with text or it smears at fractional zoom */
  border: 1px solid var(--border);
  border-radius: 0.75rem;
  background: var(--panel);
  overflow: hidden;
}

.acc-item + .acc-item {
  margin-top: 0.5rem;
}

/* Roomier hit area than the component's default px-2 py-2 inside a panel. */
.acc-item :deep(button) {
  padding: 0.8125rem 1rem;
  border-radius: 0;
}

.acc-body {
  color: var(--text-2);
  font-size: var(--text-compact);
  line-height: 1.6;
  padding: 0 1rem 1rem;
}

.acc-body :deep(:not(pre) > code) {
  font-size: var(--text-2xs);
  background: var(--track);
  color: var(--text-1);
  padding: 0.0625rem 0.3125rem;
  border-radius: var(--radius-default);
}

/* ---- pills (now <OTag>) — just lay them out ---- */
.pill-list {
  display: flex;
  flex-wrap: wrap;
  gap: 0.375rem;
}

/* ---- troubleshooting ---- */
.ts-row {
  padding: 0.6875rem 0;
  /* eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel border must not scale with text or it smears at fractional zoom */
  border-bottom: 1px dashed var(--border);
}

.ts-row:last-child {
  border-bottom: none;
}

.ts-q {
  display: flex;
  align-items: flex-start;
  gap: 0.5625rem;
  font-weight: 700;
  font-size: var(--text-compact);
  color: var(--text-1);
}

.ts-q :deep(svg) {
  color: var(--text-3);
  flex: none;
  /* eslint-disable-next-line local/no-hardcoded-px -- 1px optical nudge, not layout — a single device pixel of alignment that must not scale with text */
  margin-top: 1px;
}

.ts-a {
  color: var(--text-2);
  font-size: var(--text-compact);
  line-height: 1.55;
  margin: 0.375rem 0 0 1.4375rem;
}

/* ---- footer ---- */
.pv-foot {
  margin-top: 1rem;
  padding-top: 0.875rem;
  /* eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel border must not scale with text or it smears at fractional zoom */
  border-top: 1px solid var(--border);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  font-size: var(--text-compact);
  color: var(--text-2);
}

.pv-foot a {
  color: var(--primary-ink);
  font-weight: 700;
  text-decoration: none;
}

.pv-foot a:hover {
  text-decoration: underline;
}

.pv-foot-sep {
  color: var(--text-3);
  margin: 0 0.125rem;
}

/* ---- confetti overlay ---- */
.dirC-confetti {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 60;
}

@keyframes dirc-rise {
  from {
    opacity: 0;
    transform: translateY(0.5rem);
  }
}

@media (prefers-reduced-motion: reduce) {
  .fixbox {
    animation: none !important;
  }
}
</style>

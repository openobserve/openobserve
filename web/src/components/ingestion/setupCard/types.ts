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

// Generic content schema for the rich, stepped setup card (SetupCardRenderer.vue).
// One typed object describes everything the card renders — hero, ordered steps,
// the live-detection config, and the supplementary accordions — so the component
// stays presentational. Both worlds produce a RichCardContent: AI integrations
// via markdown frontmatter (ai/content/richCard/buildFromMarkdown), and in-repo
// data sources via typed builders (setupCard/content/*, setupCard/registry).

import type { InjectionKey, Ref } from "vue";

import type { I18nKey, I18nText } from "@/types/i18n";

import type { FieldWidth } from "@/lib/forms/Input/OInput.types";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";

/** Onboarding's tracing answer, kept in the page URL as `traces` and `langs`. */
export interface SetupCardPresets {
  /** Skipped, eBPF, or a library per language; undefined when the URL has no answer. */
  traces?: "off" | "ebpf" | "library";
  /** The card's library language ids, e.g. `["java", "nodejs"]`. Empty unless `traces` is "library". */
  languages: string[];
}

/**
 * Provided by onboarding around its guides, with the tracing answer from the page URL. Its
 * presence also puts a card in onboarding mode, where its verify step reads "Check Your Data".
 */
export const SETUP_CARD_ONBOARDING: InjectionKey<Readonly<Ref<SetupCardPresets>>> =
  Symbol("SetupCardOnboarding");

// Card copy comes in pairs: `title` (resolved I18nText, for raw() tokens and
// markdown-authored content) and `titleKey` (an I18nKey the renderer translates).
// Set one; `*Key` wins if both. The builders in content/* are plain modules, so
// calling t() there would freeze the copy at the boot locale.

/**
 * Per-org values substituted into a card's code blocks. `token` is the
 * OpenObserve ingestion token: base64 of `email:<org ingestion passcode>`,
 * WITHOUT the leading "Basic " (snippets add it) — the same Basic-auth token
 * shown on every Data Sources card, not the user's login password.
 */
export interface CardSubstitutions {
  url: string;
  org: string;
  token: string;
  /**
   * True only on OpenObserve Cloud's primary (US) region — the one region whose
   * public gRPC gateway (grpc.openobserve.ai) is live. Lets a builder offer a
   * cloud-hosted gRPC variant instead of (or in addition to) the self-hosted one.
   */
  isPrimaryCloud?: boolean;
}

/** Whether the ingest token behind `{token}` is known yet; a block carrying it renders only when "ready". */
export type IngestTokenState = "ready" | "loading" | "unavailable";

/** Context of a step → drives both the title chip and the code-block chrome. */
export type StepChipKind = "terminal" | "editor" | "run" | "traces";

/**
 * How a step is marked complete: the user copies its code, a span lands, or the
 * user triggers the step's action button (see RichCardStepAction — used by the
 * cloud-provider cards, whose steps launch a console wizard rather than
 * producing a command to copy).
 */
export type StepCompleteOn = "copy" | "detect" | "action";

/** A card-level setup path: the one-command installer, or the step-by-step manual sequence. */
export type SetupMode = "auto" | "manual";

/**
 * One entry of the card's setup-mode toggle (see RichCardContent.setupModes).
 * Steps tagged with this `id` render only while it is selected.
 */
export interface RichCardSetupMode {
  id: SetupMode;
  /** Toggle label. Omit when `labelKey` is set. */
  label?: I18nText;
  /** i18n key for the toggle label, translated by the renderer. */
  labelKey?: I18nKey;
}

/**
 * One tab of the card's hosting selector (see RichCardContent.hostings): where
 * the monitored system runs (self-hosted, RDS, Cloud SQL…), which decides the
 * step list. Steps carry `hostings` to belong to a subset of tabs.
 */
/** One signal a hosting can or cannot deliver; shown as a chip row so the user sees the coverage before choosing. */
export interface RichCardHostingCoverage {
  /** Stable id (also the chip's data-test suffix). */
  id: string;
  /** Chip label. Omit when `labelKey` is set. */
  label?: I18nText;
  /** i18n key for the chip label, translated by the renderer. */
  labelKey?: I18nKey;
  /** `optional` = available through an extra, opt-in step on this hosting. */
  state: "yes" | "no" | "optional";
  /** One short clause shown as the chip's title, e.g. "needs the server log file". Omit when `whyKey` is set. */
  why?: I18nText;
  /** i18n key for that clause, translated by the renderer. */
  whyKey?: I18nKey;
}

export interface RichCardHosting {
  /** Stable id (also the tab's data-test suffix and the `hosting` deep-link value). */
  id: string;
  /** Tab label. Omit when `labelKey` is set. */
  label?: I18nText;
  /** i18n key for the tab label, translated by the renderer. */
  labelKey?: I18nKey;
  /** Optional resolved icon URL shown before the label (e.g. a cloud logo). */
  icon?: string;
  /** Invert the icon in dark mode — for monochrome black glyphs. */
  iconInvertDark?: boolean;
  /** One line under the tab bar explaining what this hosting changes. Omit when `descriptionKey` is set. */
  description?: I18nText;
  /** i18n key for that line, translated by the renderer. */
  descriptionKey?: I18nKey;
  /** One line beside the machine picker: which machine should host the collector for this hosting. */
  placementHint?: I18nText;
  /** i18n key for the placement hint, translated by the renderer. */
  placementHintKey?: I18nKey;
  /** What this hosting collects and what it cannot, in display order; omitted = no chip row. */
  coverage?: RichCardHostingCoverage[];
  /** Machine ids this tab offers, in display order; omitted = every card machine, card order. */
  machines?: string[];
  /** Machine selected whenever this tab opens; the user can re-pick afterwards. */
  defaultMachine?: string;
}

/**
 * One entry of the card's machine picker (see RichCardContent.machines): where
 * the collector runs. Its `id` is the variant id the grouped steps carry, so
 * picking a machine is the same as picking that variant on every grouped step.
 */
export interface RichCardMachine {
  id: string;
  /** Picker label. Omit when `labelKey` is set. */
  label?: I18nText;
  /** i18n key for the picker label, translated by the renderer. */
  labelKey?: I18nKey;
  /** Optional resolved icon URL shown before the label (e.g. an OS logo). */
  icon?: string;
  /** Invert the icon in dark mode — for monochrome black glyphs. */
  iconInvertDark?: boolean;
  /** Setup modes this machine supports; omitted = every mode. */
  modes?: SetupMode[];
}

export interface RichCardChip {
  kind: StepChipKind;
  /** Already-resolved chip text. Omit when `labelKey` is set. */
  label?: I18nText;
  /** i18n KEY for the chip text, translated by the renderer. */
  labelKey?: I18nKey;
}

export interface RichCardCode {
  /** Fence language for highlighting, e.g. "bash" / "python". */
  lang: string;
  /** Raw code (already token-substituted) — displayed when revealed, and copied. */
  raw: string;
  /** Optional masked variant (token hidden) shown by default; copy uses `raw`. */
  masked?: string;
  /** Filename shown in the "editor" chrome tab. */
  filename?: string;
  /** Show a ".env" download button in the block toolbar. */
  downloadEnv?: boolean;
  /** data-test for this block, when a card renders more than one. */
  dataTest?: string;
}

/** A destination a step points at: the DBM page its data lands on, or a cloud console deploy page. */
export interface RichCardStepLink {
  /** Stable id (also the link's data-test suffix). */
  id: string;
  /** Link text. Omit when `labelKey` is set. */
  label?: I18nText;
  /** i18n key for the link text, translated by the renderer. */
  labelKey?: I18nKey;
  /** In-app route path, e.g. "/infra/databases/blocking"; the renderer keeps the current org query. Exactly one of `to` / `href`. */
  to?: string;
  /** Extra query for an in-app `to` link; the current `org_identifier` always overrides a same-named key. */
  query?: Record<string, string>;
  /** External URL, opened in a new tab. Exactly one of `to` / `href`. */
  href?: string;
}

/**
 * One selectable alternative for a step's code — e.g. the install command for a
 * given OS/arch. When a step has `variants`, the card renders a small toggle and
 * shows the chosen variant's `code` instead of the step's own `code`.
 */
export interface RichCardStepVariant {
  /** Stable id (also the toggle's data-test suffix). */
  id: string;
  /** Toggle label, e.g. "Linux (x86_64)". Omit when `labelKey` is set. */
  label?: I18nText;
  /** i18n key for the toggle label, translated by the renderer. */
  labelKey?: I18nKey;
  /** Optional resolved icon URL shown before the label (e.g. an OS logo). */
  icon?: string;
  /**
   * Invert the icon in dark mode — for monochrome black glyphs (e.g. the Apple
   * logo) that would otherwise disappear on a dark background.
   */
  iconInvertDark?: boolean;
  code: RichCardCode;
  /** Inputs shown only while this variant is selected; ids must be unique card-wide. */
  inputs?: RichCardInput[];
  /** While none of these inputs has a value, show the message instead of the code. */
  requireOneOf?: { ids: string[]; messageKey: I18nKey };
  /** While any of these inputs is blank, show the message instead of the code. */
  requireAll?: { ids: string[]; messageKey: I18nKey };
  /** Optional note rendered under the code for this variant only. */
  note?: I18nText;
}

/** A toggle entry with its own nested toggle (one level only); the chosen sub-variant supplies code, note and inputs. */
export interface RichCardStepVariantGroup extends Pick<
  RichCardStepVariant,
  "id" | "label" | "labelKey" | "icon" | "iconInvertDark"
> {
  variants: RichCardStepVariant[];
  // Declared so `step.variants[i].code` still type-checks across the union.
  code?: never;
}

/**
 * A button that performs the step instead of handing over a command — e.g.
 * "Launch CloudFormation Stack", which opens the AWS console. The renderer is
 * presentational, so it only emits `step-action` with this id; the hosting page
 * owns the behaviour.
 */
export interface RichCardStepAction {
  /** Emitted with the `step-action` event so the page can dispatch. */
  id: string;
  label: I18nText;
  /** OIcon registry name rendered before the label. */
  icon?: IconName;
  /** Renders as a secondary button (default is primary). */
  variant?: "primary" | "secondary";
  /** Greys the button out — e.g. nothing selected yet. */
  disabled?: boolean;
  /** Also disables the button: the renderer wraps it so the reason still shows on hover. */
  disabledReason?: I18nText;
  /** Render the button only once detection connects (default: always visible). */
  showOnDetect?: boolean;
}

export interface RichCardStep {
  /** Stable id (also used as the scroll target for the next-step auto-advance). */
  id: string;
  /** Step heading. Omit when `titleKey` is set. */
  title?: I18nText;
  /** i18n key for the step heading, translated by the renderer. */
  titleKey?: I18nKey;
  /** Inline markdown: supports **bold** and `code` only (rendered safely). */
  description?: I18nText;
  /** i18n key for the description, translated by the renderer. */
  descriptionKey?: I18nKey;
  chip?: RichCardChip;
  code?: RichCardCode;
  /**
   * Selectable code alternatives (e.g. per OS/arch). When present, the card
   * renders a toggle and shows the chosen variant's code; `code` is ignored.
   */
  variants?: (RichCardStepVariant | RichCardStepVariantGroup)[];
  /**
   * Shares the variant selection across steps: steps with the same `variantGroup`
   * read/write one selected id (e.g. "os" so the install OS choice drives the
   * configure command). Variant ids must match across the grouped steps.
   */
  variantGroup?: string;
  /**
   * Whether this step renders its own variant toggle. Default true. Set false on
   * a follower step that should use a shared group's selection without showing a
   * duplicate toggle (its code still follows the group).
   */
  variantToggle?: boolean;
  /**
   * Free-form inputs rendered inside this step (above its code), whose values
   * substitute `{id}` in code blocks reactively (see RichCardInput). Place them
   * on the step they belong to — e.g. host/port on the "configure" step.
   */
  inputs?: RichCardInput[];
  /** Small muted note rendered under the code (e.g. the load_dotenv caveat). */
  note?: I18nText;
  /** Monospace pills rendered after the description (e.g. captured attributes). */
  pills?: I18nText[];
  /** In-app links rendered after the pills — where to look once this step's data arrives. */
  links?: RichCardStepLink[];
  /**
   * Button that performs this step (cloud-console flows). Rendered after the
   * step's own content and any `#step-<id>` slot.
   */
  action?: RichCardStepAction;
  completeOn: StepCompleteOn;
  /** Host-owned completion — wins over `completeOn` when set. */
  done?: boolean;
  /** Marks the step as required (renders a "Required" emphasis on its chip). */
  required?: boolean;
  /** The step that hosts the live status bar + "most likely fix" box. */
  detectionAnchor?: boolean;
  /**
   * Render this step only while the card's setup-mode toggle is on this mode.
   * Untagged steps render in every mode; ignored when the card has no `setupModes`.
   */
  mode?: SetupMode;
  /**
   * Render this step only while one of these hosting tabs is selected. Untagged
   * steps render in every tab; ignored when the card has no `hostings`.
   */
  hostings?: string[];
  /** Optional step whose body starts folded; the user opens it from its heading. */
  collapsed?: boolean;
  /** The card's data check does not prove this step: tracing, on a card that checks for logs. */
  notProvenByDetect?: boolean;
  /**
   * Labelled divider rendered above this step when its section differs from the
   * previous visible step's. Purely visual: numbering runs through sections.
   * Omit when `sectionKey` is set.
   */
  section?: I18nText;
  /** i18n key for the section label, translated by the renderer. */
  sectionKey?: I18nKey;
}

export interface RichCardDetect {
  streamType: "traces" | "logs" | "metrics";
  /**
   * How `streamName` matches existing streams. "keyword" (used for metrics,
   * which fan out into one stream per metric) treats `streamName` as a substring
   * and counts ANY matching stream's existence as connected; "exact" (default)
   * requires the exact stream and confirms it carries matching rows. See
   * useStreamDetect's StreamDetectConfig.match.
   */
  match?: "exact" | "keyword";
  /**
   * Stream to count over — MUST be the same stream the install command writes
   * to. Authored alongside the command in the md frontmatter (`detect.stream`),
   * so the two stay in lockstep. Omitted → falls back to "default".
   */
  streamName?: string;
  /** SQL WHERE fragment identifying the provider's spans, e.g.
   *  "gen_ai_system = 'Anthropic'". TODO: confirm exact attribute on ingest. */
  filter: string;
  /** Shown in the connected status line (e.g. the model name). */
  modelLabel?: string;
}

export interface RichCardExtras {
  /** Packages the installer adds (pills). */
  installs?: string[];
  /** Env vars the installer writes (pills). */
  envVars?: string[];
  /** Code/command shown in the "most likely fix" box when detection stalls. */
  fixSnippet?: string;
  /** Heading of the fix box (after "Most Likely Fix —"). Defaults to the
   *  instrument-ordering wording. */
  fixTitle?: I18nText;
  /** Explanatory paragraph above the fix snippet. Has a sensible default. */
  fixBody?: I18nText;
  /** Highlight language for the fix snippet (e.g. "bash"). Default "python". */
  fixLang?: string;
  /**
   * An alternative, manual path to the same result — e.g. the raw Helm sequence
   * behind Kubernetes' one-line installer. Rendered as a collapsed section below
   * the steps, so the primary path stays the obvious default. Its code goes
   * through the same live substitution as the steps ({stream} and step inputs).
   */
  advanced?: {
    /** Accordion label, e.g. "Advanced installation (manual steps)".
     *  Omit when `labelKey` is set. */
    label?: I18nText;
    /** i18n KEY for the accordion label, translated by the renderer. */
    labelKey?: I18nKey;
    /** Optional paragraph above the code (inline markdown: **bold**, `code`). */
    description?: I18nText;
    /** i18n KEY for that paragraph, translated by the renderer. */
    descriptionKey?: I18nKey;
    code: RichCardCode;
    /** Show the section only while one of these hosting tabs is selected (cards with `hostings`). */
    hostings?: string[];
  };
  /**
   * How to remove what the install step added. Rendered as the last collapsed
   * section, below troubleshooting — it is a rare, destructive action, so it stays
   * out of the way of the setup flow while remaining discoverable on the page that
   * installed the thing.
   */
  uninstall?: {
    /** Accordion label, e.g. "Uninstall the Agent". Omit when `labelKey` is set. */
    label?: I18nText;
    /** i18n KEY for the accordion label, translated by the renderer. */
    labelKey?: I18nKey;
    /** Optional paragraph above the code (inline markdown: **bold**, `code`). */
    description?: I18nText;
    /** i18n KEY for that paragraph, translated by the renderer. */
    descriptionKey?: I18nKey;
    code: RichCardCode;
    /** Show the section only in this setup mode (cards with `setupModes`). */
    mode?: SetupMode;
    /** Show the section only while one of these hosting tabs is selected (cards with `hostings`). */
    hostings?: string[];
  };
  troubleshooting?: { q: I18nText; a: I18nText }[];
}

export interface RichCardProvider {
  /** Stable, non-localized key (the card's slug), safe to send to analytics. */
  id: string;
  name: string;
  tagline: I18nText;
  /** Resolved logo asset URL for light mode (rendered on a neutral tile). */
  logo: string;
  /** Optional resolved logo URL used only in dark mode; falls back to `logo`. */
  logoDark?: string;
  /** Brand accent (clay etc.) — reserved for future per-provider theming. */
  tone: string;
  runtime?: I18nText;
  setupTime?: I18nText;
  /**
   * Hero capability chips shown after runtime/setupTime. When undefined the card
   * keeps the legacy AI "Cost & Tokens Captured" badge; pass an explicit list
   * (possibly empty) to override it — e.g. non-AI data sources pass `[]` for none
   * or `["Metrics", "Logs"]` for what they capture.
   */
  metaBadges?: I18nText[];
}

/**
 * Optional user-set stream name. When present, the card renders a text field;
 * its value flows reactively into the install command (the `{stream}`
 * placeholder) AND the live detection, keeping the stream the installer writes
 * to and the stream the card listens on in lockstep.
 */
export interface RichCardStreamInput {
  /** Field label, e.g. "Traces Stream Name". Omit when `labelKey` is set. */
  label?: I18nText;
  /** i18n key for the field label, translated by the renderer. */
  labelKey?: I18nKey;
  /** Stream used when the field is left blank (e.g. "default"). */
  default: string;
  /** Placeholder (falls back to `default`). */
  placeholder?: I18nText;
  /**
   * Literal helper text. Only for AI-authored markdown cards, whose prose is
   * written in the source file and has no locale key — hand-written content
   * uses `helpKey`.
   */
  help?: I18nText;
  /** i18n key for the helper text under the field, translated by the renderer. */
  helpKey?: I18nKey;
}

/**
 * A free-form text input rendered on the card (e.g. SQL Server host/port). Its
 * value replaces `{id}` in the code blocks reactively as the user types — the
 * generic counterpart to RichCardStreamInput (which is also wired into detection).
 */
export interface RichCardInput {
  /** Placeholder key — `{id}` in any code block is replaced with this value. */
  id: string;
  /** Field label, e.g. "SQL Server Host". Omit when `labelKey` is set. */
  label?: I18nText;
  /** i18n key for the field label, translated by the renderer. */
  labelKey?: I18nKey;
  /** Value used (and shown in code) before the user edits the field. */
  default: string;
  /** Placeholder text (falls back to `default`). */
  placeholder?: I18nText;
  /** i18n key for the helper text under the field, translated by the renderer. */
  helpKey?: I18nKey;
  /** Width hint passed to OInput (e.g. "sm" | "md"). Defaults to "md". */
  width?: FieldWidth;
  /** CLI flag: the value goes into the variant's `{flags}` as `<flag> '<value>'`, omitted when blank. */
  flag?: string;
  /** Helm list value: goes into `{flags}` as `--set-string '<key>={a,b}'`, or `--set <key>=null` when blank. */
  helmSet?: string;
  /** CLI flag for `{flag:<id>}`: a continued `<cliFlag>='<value>'` line, omitted when the field is blank. */
  cliFlag?: string;
  /** "slug" lowercases the value and turns anything outside [a-z0-9-] into "-", as the install scripts do. */
  sanitize?: "slug";
  /** Value `{flag:<id>}` uses while the field is blank, computed from the other inputs' trimmed values. */
  fallback?: (get: (id: string) => string) => string;
}

export interface RichCardContent {
  provider: RichCardProvider;
  /** The status bar offers this source's starter pack once data arrives. */
  offersStarterPack?: boolean;
  steps: RichCardStep[];
  /**
   * Setup paths the user chooses between with a toggle above the steps (the
   * first is selected initially). Steps carry `mode` to belong to one path;
   * completion and the active step only consider the visible steps.
   */
  setupModes?: RichCardSetupMode[];
  /**
   * Hosting tabs rendered above the setup-mode toggle (the first is selected
   * initially, or the one a `hosting` route query names). Steps carry
   * `hostings` to belong to a subset; visibility, completion and the active
   * step consider only the steps of the selected tab.
   */
  hostings?: RichCardHosting[];
  /** The coverage chip row for a card without hosting tabs; a hosting's own row wins when both exist. */
  coverage?: RichCardHostingCoverage[];
  /**
   * Card-level "where will the collector run?" picker. Its value IS the shared
   * variant selection of `machineGroup`, so grouped steps follow it and render
   * no toggle of their own; a machine's `modes` gates the setup-mode toggle.
   */
  machines?: RichCardMachine[];
  /** The variant group the machine picker drives (default "os"). */
  machineGroup?: string;
  /** Omitted by cards with nothing to ingest (e.g. MCP) — no `detectionAnchor` then. */
  detect?: RichCardDetect;
  /** When set, the card shows a stream-name input (see RichCardStreamInput). */
  streamInput?: RichCardStreamInput;
  extras?: RichCardExtras;
  /** Primary "Full integration docs" link in the footer. */
  docUrl?: string;
  /**
   * Additional reference links rendered as real anchors beside `docUrl` — for
   * sources that legitimately have more than one guide (e.g. GCP's Pub/Sub and
   * Google Workspace pages). Without this they end up as unclickable text
   * inside a collapsed accordion, which is how they get lost.
   */
  docLinks?: { label: I18nText; url: string }[];
  slackUrl?: string;
}

/** Provider builder: given per-org substitutions, returns substituted content. */
export type RichCardBuilder = (subs: CardSubstitutions) => RichCardContent;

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

import type { I18nText } from "@/types/i18n";

// ── Replay state machine ──────────────────────────────────────────────────────
// `stopping` is the interval between the user pressing Stop and the extension
// confirming it: the run is no longer advancing but is not yet torn down, so the
// UI must neither offer Re-run nor claim the journey has stopped.
/**
 * `restoring` is a replay the author did not ask to watch: the journey is being
 * re-run only to put the browser where recording should begin. It is a distinct
 * phase from `running` because the copy and the affordances differ — "Restoring
 * state" invites waiting, "Replaying" invites reading results — and because a
 * restore that passes is not a result worth reporting.
 */
export type ReplayPhase =
  "idle" | "running" | "restoring" | "stopping" | "passed" | "failed" | "stopped";

/**
 * Why a restore-then-record session stopped short of the point it was aiming for.
 *
 * Only `step-failed` is a fault in the journey. The other two are the author
 * ending a restore they no longer wanted — by closing the recorder window, which
 * is the exit that window offers, or by pressing Cancel — and reporting either of
 * those as a failing step blames the journey for a deliberate act.
 */
export type RestoreFailureReason = "window-closed" | "cancelled" | "step-failed";

/** Machine-readable error from the extension's replay pipeline. */
export interface StructuredError {
  message: I18nText;
  name?: string; // "TimeoutError" | "TargetClosedError" | "Error"
  stack?: string;
  actionName?: string;
  selector?: string;
}

/** Per-step outcome pushed by the extension via stepReplayResult. */
/**
 * What the player reported about one replayed step.
 *
 * `fidelity` carries the X-8.2 divergence notes: the preview cannot reproduce every
 * probe behaviour (ordered candidate fallback, navigation and response settle, some
 * assertion kinds, an author-set timeout below 60 s, uploads, retired actions), and
 * the requirement is that it SAYS so per step rather than diverging in silence. The
 * extension emits these; the web layer used to drop them here, so every one of those
 * divergences was invisible and a skipped step could read as a pass.
 */
export interface StepReplayResult {
  stepId: string;
  stepName: string;
  passed: boolean;
  durationMs: number;
  error?: string;
  structuredError?: StructuredError;
  fidelity?: { level: string; notes: string[] };
}

export type StepAction =
  | "navigate"
  | "click"
  | "type"
  | "select"
  | "press"
  // `check` / `uncheck` / `upload` are version-2 additions. The recorder used to
  // collapse a checkbox interaction to a plain click, which made the replayed
  // journey depend on the box's starting state — a page that renders it
  // pre-ticked silently inverted the journey (spec X-9.3).
  | "check"
  | "uncheck"
  | "upload"
  | "hover"
  | "scroll"
  | "wait"
  | "assert"
  | "screenshot"
  // Composition: expanded into the referenced check's steps before any browser sees it.
  | "subtest";

// ── Locator bundle ──────────────────────────────────────────────────────────
// A step carries every way to find its element, tried in order, so a cosmetic
// markup change no longer breaks a monitor that is otherwise healthy.
//
// The ORDER IS THE AUTHOR'S. It arrives as Playwright's, and from there they
// drag rows, add locators of their own, delete ones they do not want and
// combine recorded ones into something stricter. That replaced pinning, which
// was exclusive: the only way to say "prefer this one" was to turn fallback off
// entirely.
//
// Ordering is not cosmetic. Candidates only agree while the markup is
// unchanged; once it changes — the case fallback exists for — a later candidate
// may match a *different* element.

/** How the element is found. Says nothing about how long it will keep working. */
export type LocatorKind = "test_attribute" | "role" | "text" | "css" | "xpath";

/**
 * Where a candidate came from.
 *
 * The heal-suppression signal (H1-H6): healing may replace the value of a
 * `recorded` entry in place, and must not touch anything else.
 */
export type LocatorOrigin = "recorded" | "authored" | "composite";

/** How one part of a combined locator attaches to the part before it. */
export type CompositeRelation = "and" | "has" | "has_not" | "descendant";

export interface CompositePart {
  value: string;
  /** Absent on the first (base) part. */
  relation?: CompositeRelation;
}

export interface LocatorCandidate {
  kind: LocatorKind;
  value: string;
  /** Absent means `recorded` — the shape every pre-Phase-2b bundle has. */
  origin?: LocatorOrigin;
  /**
   * What a combined locator was built from, and how. Present only on a
   * `composite`. Structured rather than `string[]` because the relation cannot
   * be recomputed: it depends on DOM structure the editor never sees.
   */
  from?: CompositePart[];
}

export interface StepLocator {
  /** Tried in order, top first. The first one that matches is used. */
  candidates: LocatorCandidate[];
  /**
   * A human has reordered, added, deleted or combined. Healing must never
   * reorder such a list.
   */
  author_ordered?: boolean;
}

// ── Version-2 settle block ──────────────────────────────────────────────────
// What the page demonstrably did after a step, observed while recording and
// waited for again at run time. This is what replaces hard sleeps: a sleep is
// simultaneously too short when the application is slow and pure waste when it
// is fast, whereas a settle signal is neither.
//
// Every signal is advisory unless an author marks it required. A recorded signal
// is evidence from one session, not a contract — an endpoint that gets renamed
// must annotate the step, not turn a healthy journey red.

export interface SettleNavigation {
  /** Glob over the URL with the query string stripped, e.g. `**\/web/**`. */
  url_pattern: string;
}

export interface SettleResponse {
  url_pattern: string;
  method?: string;
  /**
   * Author-set only. The recorder always emits `false`: deciding that a run is
   * meaningless without a given call is a judgement about the application, not
   * something a recording can observe.
   */
  required?: boolean;
}

export interface StepSettle {
  navigation?: SettleNavigation;
  responses?: SettleResponse[];
  /** How long settling took while recording. Reporting only — never a timeout. */
  observed_duration_ms?: number;
  /** How long this step may spend settling. Absent means the runner's 30s. */
  budget_ms?: number;
}

// ── Version-2 assertions ────────────────────────────────────────────────────
// A journey that only clicks can click its way through a broken application and
// still pass. An assertion is what turns a sequence of interactions into a
// statement about an outcome.

export type AssertionKind =
  | "element_visible"
  | "element_not_visible"
  | "element_text"
  | "url_matches"
  | "page_title"
  | "element_attribute";

export interface StepAssertion {
  kind: AssertionKind;
  /** Required for every kind except the two visibility ones. */
  expected?: string;
  /** Required for `element_attribute`. */
  attribute?: string;
}

/** A resolved subtest reference: the child check's id and its display name. */
export interface SubtestRef {
  id: string;
  name: string;
}

export interface BrowserStep {
  id: string;
  action: StepAction;
  name?: string;
  selector?: string;
  /** Version-2 locator bundle. Absent on v1 steps, which use `selector`. */
  locator?: StepLocator;
  /** Version-2 settle block: what to wait for after this step's action. */
  settle?: StepSettle;
  /** Version-2 typed assertion. Required on `assert`, forbidden elsewhere. */
  assertion?: StepAssertion;
  /** Failure skips the step and the run continues (cookie banners, popups). */
  optional?: boolean;
  /** Runs even after an earlier step failed (logout, cleanup). */
  alwaysRun?: boolean;
  /** Present only on a `subtest` step. `name` is a display cache and never leaves the editor. */
  subtest?: { id: string; name?: string };
  value?: string;
  /** Who set the server-held value of this step; the value itself never reaches the editor. */
  valueSet?: WriteOnlyMeta;
  /** The author chose to replace the server-held value, so `value` is sent as typed. */
  valueReplaced?: boolean;
  /**
   * Mouse button and click count for a `click` step, promoted from the wire.
   *
   * These lived only on `step.wire` while the v2 schema had nowhere to put them.
   * It does now, so they travel the normal route like every other stored field:
   * wire → mapWireStep → here → buildV2Step → storage. Absent means a single
   * left click, which is what every journey stored before 1.56 meant.
   */
  button?: "left" | "middle" | "right";
  clickCount?: number;
  timeout?: number; // ms; undefined = runner's per-category default
  // Original, untouched extension step (see WireStep). Preserved for replay,
  // which sends the rich step back to the extension verbatim. Absent on
  // manually-added steps.
  wire?: WireStep;
}

// ── OpenObserve Extension (playwright-crx) recorder protocol ────────────────
// Wire contract shared with the extension. Keep in sync with
// ../playwright-crx/.docs/synthetics-recorder.md → "Web-side integration".

export type RecorderMode = "recording" | "inspecting" | "asserting" | "playing";

/**
 * Step shape as emitted by the extension (Playwright-flavoured). Mapped to the
 * UI-facing {@link BrowserStep} via `@/utils/synthetics/mapRecordedStep`.
 */
export interface WireStep {
  id: string;
  action: string; // navigate | click | type | press | select | check | uncheck | setInputFiles | waitFor | assert | screenshot
  selector?: string;
  /**
   * Version-2 evidence captured by the extension. Present on recorded steps
   * only; a hand-added step has none until it is re-recorded.
   */
  locator?: StepLocator;
  settle?: StepSettle;
  assertion?: StepAssertion;
  optional?: boolean;
  always_run?: boolean;
  name?: string;
  timeout_ms?: number;
  url?: string;
  value?: string;
  key?: string;
  options?: string[];
  text?: string;
  checked?: boolean;
  snapshot?: string;
  files?: string[];
  modifiers?: number;
  button?: "left" | "middle" | "right";
  /** camelCase here, `click_count` in storage. buildV2Step crosses that boundary. */
  clickCount?: number;
  /**
   * The storage spelling, present only when this "wire" is a stored step being
   * loaded back (`buildPayload` maps `config.steps` through `mapWireStep`).
   *
   * `button` needs no counterpart — it is spelled the same on both sides. This
   * one is the read side of the boundary `buildV2Step` writes: without it a
   * saved double click came back as a plain click, because the loader looked for
   * a camelCase field that only the extension ever sends.
   */
  click_count?: number;
  position?: { x: number; y: number };
  code?: string;
  startTime?: number;
  endTime?: number;
  pageAlias?: string;
  framePath?: string[];
  description?: I18nText;
  /** Present only on a `subtest` step (§5.1's composition vocabulary). */
  subtest?: { id: string };
}

/** Commands the web app sends to the extension via `chrome.runtime.sendMessage`. */
export type RecorderCommand =
  | { action: "getStatus" }
  | { action: "startRecording"; mode?: RecorderMode; testIdAttr?: string; targetUrl: string }
  | { action: "stopRecording" }
  | { action: "setMode"; mode: RecorderMode }
  | {
      action: "replay";
      steps: WireStep[];
      targetUrl?: string;
      auth?: { type: "basic"; username: string; password: string };
      headers?: { key: string; value: string }[];
      cookies?: { name: string; value: string; domain: string }[];
    }
  | {
      /**
       * Replay `prefixSteps`, then record in the SAME session (P2). The extension
       * keeps the browser context open across the mode flip, which is what makes the
       * recorded steps start from the state the prefix produced.
       */
      action: "startRecordingFrom";
      prefixSteps: WireStep[];
      targetUrl?: string;
      testIdAttr?: string;
      auth?: { type: "basic"; username: string; password: string };
      headers?: { key: string; value: string }[];
      cookies?: { name: string; value: string; domain: string }[];
    }
  | {
      /**
       * Start capturing on the session a failed prefix left open, from wherever the
       * failing step stopped. A mode flip on a live context, so it carries nothing —
       * the state it records against is already in the browser.
       */
      action: "recordFromHere";
    }
  | { action: "stopReplay" };

export interface RecorderCommandEnvelope {
  type: "synthetics-command";
  command: RecorderCommand;
}

// Real `getStatus` payload from the extension (see
// ../playwright-crx/examples/synthetics-recorder/src/background.ts). There is no
// `installed` field — reachability is inferred from getting any reply back.
export interface RecorderStatus {
  isRecording: boolean;
  mode: string;
  tabId: number | null;
  stepCount: number;
  /**
   * The installed extension build. For the "update the extension" message and for
   * support — never for inferring what the extension can do, which is what
   * `capabilities` is for.
   */
  extVersion?: string;
  /**
   * What the installed extension supports. Optional because an extension older than
   * the handshake reports nothing; see `hasCapability` in useSyntheticsRecorder for
   * the absent-behaviour, which is defined once and relied on everywhere.
   */
  capabilities?: string[];
}

export interface RecorderStartResponse {
  success: boolean;
  tabId?: number;
  error?: string;
}

export interface RecorderStopResponse {
  success: boolean;
  error?: string;
}

// Single overall result of a `replay` command (no per-step data). `passed` is
// false when a step fails (`error` carries that step's message) or when the run
// was cancelled via `stopReplay` (`stopped: true`).
export interface ReplayResponse {
  success: boolean;
  passed: boolean;
  stopped?: boolean;
  error?: string;
}

/**
 * Why a replay never got as far as running a step.
 *
 * `incognito` — the extension has no incognito access; the one case with a
 *   known, user-actionable fix, so it gets the chrome://extensions walkthrough.
 * `in-progress` — a previous replay is still running in the extension.
 * `preflight` — anything else. The extension's own message is shown verbatim
 *   rather than guessed at; this exists so an unrecognised failure reports
 *   itself honestly instead of being labelled as one of the two above.
 */
export type BlockedReason = "incognito" | "in-progress" | "preflight";

// ── Live data pushed over the port ──────────────────────────────────────────
// Mirrors the extension's `ExtensionToO2Message` / `ExtensionToO2Payload`
// (examples/synthetics-recorder/src/messaging.ts). The discriminant for data
// pushes is `payload.method`, NOT the top-level `type`. We model only the fields
// the web app consumes; `sources`/`elementInfo` are opaque here.
export type RecorderPushPayload =
  | { method: "setMode"; mode: RecorderMode }
  // Generated code arrives WITH the actions, not on a push of its own.
  // playwright-core removed `setSources` entirely — the recorder now hands
  // sources to the app alongside the action list — so a `setSources` branch
  // could never fire. Its `generatedCode` field is exactly what an
  // "eject to Playwright code" feature would reach for, which is why the dead
  // variant was worth deleting rather than leaving as a trap.
  | {
      method: "setActions";
      browserSteps: WireStep[];
      sources?: { file: string; text: string; language: string }[];
    }
  | {
      method: "elementPicked";
      elementInfo: { selector: string; ariaSnapshot: string };
      userGesture?: boolean;
    }
  | {
      method: "recordingStarted";
      tabId: number;
      url: string;
      /** Present only for a restore-then-record session. */
      mode?: "insert";
      /**
       * How many steps the recorder had already logged when recording was enabled —
       * the openPage/closePage entries the collection accumulates while disabled.
       * Everything from this index on is what the author actually recorded.
       */
      baselineStepCount?: number;
    }
  | {
      /** The restore could not reach the requested point; `stepId` is where it stopped. */
      method: "prefixFailed";
      stepId: string;
      error?: string;
      structuredError?: StructuredError;
      /**
       * Why the restore ended, when the extension is new enough to know.
       *
       * Absent from extensions that predate it, which is why O2 still classifies
       * from the error itself — see `classifyRestoreFailure`.
       */
      reason?: RestoreFailureReason;
    }
  | { method: "recordingStopped"; totalSteps: number }
  | {
      method: "stepReplayResult";
      stepId: string;
      stepName?: string;
      passed: boolean;
      duration_ms: number;
      error?: string;
      structuredError?: StructuredError;
      /**
       * What the preview could not evaluate for this step (X-8.2).
       *
       * Declared because the extension really sends it — `background.ts` sets it
       * from `replayFidelity`, and `useSyntheticsRecorder` reads it straight
       * into {@link StepReplayResult}. Omitting it here made that read a type
       * error while the value flowed anyway: a green result WITH notes is a
       * weaker claim than one without, and this is the field carrying the
       * difference.
       */
      fidelity?: { level: string; notes: string[] };
    }
  | { method: "stepReplayStarted"; stepId: string; stepName?: string };

/** Live data push: `{ type:'synthetics-recorder', recordingId, payload }`. */
export interface RecorderPortMessage {
  type: "synthetics-recorder";
  recordingId: string;
  payload: RecorderPushPayload;
}

/** Anything the extension can post over the port (data push + command acks). */
export type RecorderPortInbound =
  RecorderPortMessage | { type: "synthetics-response"; response: unknown };

// ---- Bridge transport types (content-script relay, replaces chrome.runtime.*) ----

export type BridgeStatusMessage = { type: "bridge-disconnected" };

/**
 * Check types creatable from the UI. Only types both the control plane and the
 * probes run end-to-end today — dns/ping/api exist server-side but have no
 * probe support yet, so they are deliberately absent.
 */
export type SyntheticCheckType = "browser" | "http" | "tcp" | "tls" | "ssh";

export const SYNTHETIC_CHECK_TYPES: SyntheticCheckType[] = ["browser", "http", "tcp", "tls", "ssh"];

/** Non-browser check types — configured on the shared configure page, no journey step. */
export type ProtocolCheckType = Exclude<SyntheticCheckType, "browser">;

// ── Per-type protocol configs (UI models; wire shapes live in buildPayload) ──

export interface HttpAssertion {
  field: string;
  operator: string;
  value: string;
}

/** A write-only value the server kept: who set it and when, never the value. */
export interface WriteOnlyMeta {
  /** Null when the server holds the value but has no record of who set it. */
  updated_at: number | null;
  updated_by: string | null;
}

export interface HttpCheckConfig {
  method: string;
  /** `secure` absent means the name rule decides (credential-like names are secure). */
  headers: { name: string; value: string; secure?: boolean }[];
  body: string;
  follow_redirects: boolean;
  timeout_ms: number;
  assertions: HttpAssertion[];
}

export interface TcpCheckConfig {
  port: number | null;
  timeout_ms: number;
  response_contains: string;
}

export interface TlsCheckConfig {
  port: number;
  timeout_ms: number;
  min_days_until_expiry: number;
  verify_chain: boolean;
  verify_hostname: boolean;
}

export interface SshCheckConfig {
  port: number;
  username: string;
  authType: "password" | "private_key";
  secret: string;
  timeout_ms: number;
}

/**
 * Protocol check model — the shared BrowserCheck fields (details, schedule,
 * alerts, locations…) plus exactly one per-type config, discriminated by
 * `checkType`. `journey`/`rum`/`capture` stay empty/unused for these types.
 */
export interface ProtocolCheck extends BrowserCheck {
  checkType: ProtocolCheckType;
  http?: HttpCheckConfig;
  tcp?: TcpCheckConfig;
  tls?: TlsCheckConfig;
  ssh?: SshCheckConfig;
}

export interface BrowserCheckFrequency {
  type: "minutes" | "hours" | "seconds" | "days" | "weeks" | "months" | "cron";
  interval?: number; // value in the unit specified by type
  cron?: string; // always present; empty string for interval types
  timezone?: string;
  start_time?: number; // unix epoch ms; only when scheduled later
}

export interface BrowserCheckSchedule {
  type: "interval" | "cron";
  intervalValue?: number;
  intervalUnit?: "minutes" | "hours" | "days" | "weeks" | "months";
  cron?: string;
  timezone?: string;
  startType?: "now" | "later";
  startDate?: string;
  startTime?: string;
  isCustomFrequency?: boolean; // true when user explicitly chose "Custom" frequency
}

// Synthetics folder (from GET /api/v2/{org}/folders/synthetics)
export interface SyntheticsFolder {
  folderId: string;
  name: string;
  description?: I18nText;
}

// Available probe location returned by GET /api/{org}/synthetics/locations
export interface SyntheticsLocation {
  id: string;
  /** Display label — user/agent-chosen (private) or o2's friendly name (public). */
  label: I18nText;
  region: string;
  provider: string;
  /** "public" (o2-operated) | "private" (customer agent) — absent in old payloads. */
  kind?: "public" | "private";
  enabled?: boolean;
  /** Check types runnable at this location (live agents' capabilities). */
  types?: string[];
  status?: "online" | "offline" | "pending";
  /** Set only when this region cannot observe the location's agents, which
   *  makes `status` a guess — see `utils/synthetics/locationLiveStatus`. */
  live_status_unknown?: boolean;
  /** Live agents' names, most recently seen first (private rows). */
  agent_names?: string[];
  live_agents?: number;
  /** Most recent agent last_seen_at (epoch µs). */
  last_seen_at?: number;
  /** Live agents that advertise `browser-script`, are approved and hold their own token. */
  script_agents?: number;
  /** Live agents that advertise `browser-script` but wait for admin approval. */
  script_agents_waiting?: number;
  /** True when a live agent registered with a signing key. */
  requires_signature?: boolean;
  playwright_versions?: { version: string; agents: number }[];
}

/** Server-side script mode facts, top level of GET /api/{org}/synthetics/locations. */
export interface SyntheticsScriptsInfo {
  enabled: boolean;
  /** The permission to manage synthetics agents (design Q1). */
  can_author: boolean;
  /** Playwright version of the current probe release. */
  runner_version: string;
  /** The server's lease ceiling for one job; absent on an older server. */
  job_lease_max_secs?: number;
}

/** `config.script` of a Playwright script check. */
export interface BrowserScript {
  filename: string;
  source: string;
  grep: string | null;
  env: string[];
  signature: string | null;
  signed_revision: number | null;
}

/** Server-set record of the last script edit; a request body never sets it. */
export interface ScriptRevision {
  updated_by: string;
  updated_at: number;
  sha256: string;
}

/** Shape returned by GET /api/{org}/synthetics/agent-setup — ingredients the
 *  setup drawer composes per-platform install commands from. */
export interface AgentSetup {
  token?: string;
  org: string;
  o2_url: string;
  script_url: string;
  /** Legacy docker one-liner (drawer fallback when composing is impossible). */
  install: string;
  /** Oldest runner that holds leases (`runner_contract=1`); named in the old-runner notice. */
  min_runner_version?: string;
  lease_deadline_us?: number;
  public_locations_leased?: boolean;
}

// Full location record for admin/settings panel (GET /api/{org}/synthetics/locations)
export interface SyntheticsLocationRecord {
  id: string;
  label: I18nText;
  region: string;
  provider: string;
  enabled: boolean;
  kind: string;
  pool: string;
}

export interface SyntheticsDevice {
  id: string;
  label: I18nText;
  width: number;
  height: number;
}

// Shape returned by GET /api/{org}/synthetics/locations (repurposed as capabilities)
export interface SyntheticsCapabilities {
  locations: SyntheticsLocation[];
  browsers: string[];
  devices: SyntheticsDevice[];
}

export interface BrowserCheck {
  /** Write-only slots the server holds, by slot key; each saves as `{keep: true}` until replaced. */
  writeOnly?: Record<string, WriteOnlyMeta>;
  /** Slot keys the user chose to replace; these save what was typed. */
  replacedSlots?: string[];
  id?: string;
  name: string;
  url: string;
  description?: I18nText;
  enabled: boolean;
  folder?: string;
  tags: string[];
  journey: BrowserStep[];
  schedule: BrowserCheckSchedule;
  locations: string[];
  tz_offset?: number;
  start?: number; // microseconds, top-level — matches reports pattern
  browserDevices?: { browser: string; device: string }[];
  /**
   * Supported browser config fields the form has no control for. Loaded from the
   * stored config and written back on edit so an unrelated edit cannot reset
   * them to defaults. Explicit allowlist, never a spread of the stored config
   * (which may hold secrets/headers). Absent on create: defaults apply there.
   */
  browserConfigExtras?: {
    journey_budget_ms?: number;
    test_id_attr?: string;
    runtime?: string;
    timeout_ms?: number;
    video?: string;
  };
  /** Present only on a Playwright script check (`runtime = "playwright-test"`). */
  script?: BrowserScript;
  /** Read-only, from the server. */
  scriptRevision?: ScriptRevision;
  // Alert / retry settings (top-level in API payload)
  retries?: number;
  waitBeforeRetrySecs?: number;
  alertIfFails?: number;
  cooldownMins?: number;
  notifications: {
    destinations: string[];
  };
  // Template override for this check's messages; null uses each destination's template.
  template?: string | null;
  rum: { collect: boolean; sessionReplay: boolean };
  capture: {
    screenshot: "always" | "on-fail" | "off";
    trace: "always" | "on-fail" | "off";
  };
  auth?: {
    type: "basic";
    username: string;
    password: string;
  };
  variables?: { id?: string; name: string; value: string; secure?: boolean; example?: string }[];
  environments?: string[];
  secrets?: { id?: string; name: string; value: string }[];
  headers?: { id?: string; key: string; value: string }[];
  /** `path` and `secure` round-trip so a kept cookie keeps its stored identity. */
  cookies?: {
    id?: string;
    name: string;
    value: string;
    domain: string;
    path?: string;
    secure?: boolean;
  }[];
}

// ── Private locations (GET /{org}/synthetics/locations + /{id}) ──────────────

/** One row of the locations API — registry fields + computed live stats. */
export interface SyntheticLocation {
  id: string;
  /** Display label — user/agent-chosen (private) or o2's friendly name (public). */
  label: I18nText;
  region: string;
  provider: string;
  kind: "public" | "private";
  pool: string;
  enabled: boolean;
  types: string[];
  live_agents: number;
  /** Live agents' names, most recently seen first. */
  agent_names: string[];
  agents_total: number;
  status: "online" | "offline" | "pending";
  /** Set only when this region cannot observe the location's agents, which
   *  makes `status`, `live_agents` and `agents_total` a guess rather than an
   *  observation — see `utils/synthetics/locationLiveStatus`. */
  live_status_unknown?: boolean;
  version?: string;
  /** Name of the most recently seen agent, live or stale. */
  last_agent_name?: string;
  last_seen_at?: number;
  /** Renamed from `monitors_count`; the optional alias keeps a UI bundle
   *  working against a server on either side of that rename. */
  checks_count: number;
  monitors_count?: number;
  checks_per_min: number;
  in_use?: boolean;
}

/** A self-registered agent shown on the location detail page (read-only). */
export interface SyntheticLocationAgent {
  id: string;
  name: string;
  version?: string;
  capabilities?: {
    types?: string[];
    icmp?: boolean;
    max_concurrency?: number;
    requires_signature?: boolean;
    playwright_version?: string;
  };
  scripts_approved?: boolean;
  scripts_approved_by?: string;
  scripts_approved_at?: number;
  /** Another registered agent uses the same token, so no agent of the pair leases scripts. */
  shared_token?: boolean;
  token_kind?: "probe" | "script_agent";
  last_seen_at: number;
  created_at: number;
  live: boolean;
  /** 0 after a tokenless credential resolve in the last 7 days; absent means unknown. */
  runner_contract?: number;
  /** Agent token the agent registered with, and whether it predates admin-only tokens. */
  token_name?: string;
  token_pre_cutover?: boolean;
}

/** One synthetic assigned to a location, in the detail page's checks table. */
export interface SyntheticLocationCheck {
  id: string;
  name: string;
  type: string;
  interval_secs: number;
  enabled: boolean;
  last_check_status: string;
}

/** GET /{org}/synthetics/locations/{id} — flattened location + agents/checks. */
export interface SyntheticLocationDetail extends SyntheticLocation {
  agents: SyntheticLocationAgent[];
  /** Org admin: may approve agents for scripts. */
  can_approve_scripts?: boolean;
  checks: SyntheticLocationCheck[];
  install?: string;
}

// ── Shared variables and environments ────────────────────────────────────────

export interface SyntheticsVariable {
  id: string;
  name: string;
  kind: "plain" | "secret";
  description: string;
  example: string;
  tags: string[];
  value?: string;
  /** Whether a value is stored, sent for both kinds. */
  has_value?: boolean;
  /** Checks whose definition references `{{NAME}}`. Drives the deletion guard. */
  used_by_checks: number;
  used_by?: string[];
  owner?: string;
  created_at: number;
  updated_at: number;
}

/** One environment, with its variables inline - the list renders the whole tab. */
export interface SyntheticsEnvironment {
  id: string;
  name: string;
  description: string;
  owner?: string;
  /** The org's reserved `global` environment, whose variables apply everywhere. */
  is_global: boolean;
  created_at: number;
  updated_at: number;
  /** Checks pinned to this environment. Not derivable from this response. */
  checks_count: number;
  variables: SyntheticsVariable[];
}

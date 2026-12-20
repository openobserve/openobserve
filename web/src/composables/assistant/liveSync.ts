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

import { computed, effectScope, shallowRef, watch, type ComputedRef } from "vue";

import type { AssistantHint, LiveFallbackReason } from "./assistantStore.types";
import { toHint, type AssistantHintChannel } from "./hints";
import { parseStream } from "./sseParser";

export const LIVE_LOCK_PREFIX = "o2-assistant-live:";

export const HELLO_TIMEOUT_MS = 10_000;

// The server's keepalive is 15 s; a quieter stream is a dead socket nobody reported.
export const SILENCE_MS = 20_000;

export const COALESCE_MS = 300;

export const STATE_EVERY_MS = 15_000;

export const STATE_STALE_MS = 45_000;

export const HIDDEN_RELEASE_MS = 60_000;

export const SLOW_RETRY_MS = 300_000;

export const MAX_FAILURES = 5;

// A stream that dies sooner was cut by something in the path, so its `hello` does not clear the failures.
export const HEALTHY_AFTER_MS = 150_000;

const ORG_SET_SETTLE_MS = 2_000;

const MAX_ORGS = 8;

const MAX_REREADS = 2;

const LIST_CHANGED_REASONS: ReadonlySet<string> = new Set([
  "seen",
  "answered",
  "agent",
  "confirmation",
]);

export type LiveMode = "live" | "fallback" | "off";

interface OrgState {
  mode: "live" | "fallback";
  reason: LiveFallbackReason | null;
  version: number;
  at: number;
}

/** One `/ai/events` response; replaced on every reconnect. */
interface Connection {
  ctrl: AbortController;
  openedAt: number;
  hello: boolean;
  bye: boolean;
  timers: ReturnType<typeof setTimeout>[];
  watchdog?: ReturnType<typeof setTimeout>;
}

type Scope = Extract<AssistantHint, { type: "live" }>["scope"];

export interface LiveSyncDeps {
  /** The `live_sync` capability with persistence on; false keeps today's poll and opens nothing. */
  enabled(): boolean;
  org(): string | null;
  email(): string | null;
  hints: AssistantHintChannel;
  userOrgKey(email: string, org: string): Promise<string>;
  locks: Pick<LockManager, "request"> | null;
  fetch(url: string, init: RequestInit): Promise<Response>;
  baseUrl(): string;
  /** `nextHopProtocol` of the API origin; anything but h2/h3 keeps the poll (D4). */
  protocol(): string;
  visible(): boolean;
  onLifecycle(handlers: LifecycleHandlers): () => void;
  /** Refetches the org's active list; resolves when it is read. */
  read(org: string): Promise<unknown>;
  readHistory(org: string): void;
  /** Runs the follow ladder's next tick now, when this tab follows the chat. */
  poke(sid: string): void;
  versions: {
    noteListTarget(org: string, version: number, history?: boolean): boolean;
    appliedListVersion(org: string): number;
    noteLiveFallback(org: string, reason: string | null): void;
  };
  now(): number;
  random(): number;
}

export interface LifecycleHandlers {
  visibility(visible: boolean): void;
  pagehide(): void;
  pageshow(): void;
  online(): void;
}

export interface LiveSync {
  mode: ComputedRef<LiveMode>;
  reason: ComputedRef<LiveFallbackReason | null>;
  applied(org: string): number | null;
  /** Reactive: whether the org's active list keeps its 15 s poll. */
  polls(org: string): boolean;
  stop(): void;
}

/** One `/ai/events` stream per browser, held by the visible tab that wins the per-user lock. */
export function createLiveSync(deps: LiveSyncDeps): LiveSync {
  const scope = effectScope(true);
  const live = scope.run(() => buildLiveSync(deps, scope.stop.bind(scope)))!;
  return live;
}

/** `h2`/`h3` of the API origin; empty when the browser does not say, which reads as h1. */
export function apiProtocol(base: string): string {
  if (typeof performance === "undefined" || typeof location === "undefined") return "";
  try {
    if (!base || new URL(base, location.href).origin === location.origin) {
      const nav = performance.getEntriesByType("navigation")[0] as
        PerformanceNavigationTiming | undefined;
      return nav?.nextHopProtocol ?? "";
    }
    const caps = performance
      .getEntriesByType("resource")
      .filter((entry) => entry.name.includes("/ai/capabilities"));
    return (caps.at(-1) as PerformanceResourceTiming | undefined)?.nextHopProtocol ?? "";
  } catch {
    return "";
  }
}

/** The DOM side of `onLifecycle`, kept apart so specs drive the handlers directly. */
export function domLifecycle(handlers: LifecycleHandlers): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") return () => undefined;
  const visibility = () => handlers.visibility(document.visibilityState !== "hidden");
  const pagehide = () => handlers.pagehide();
  const pageshow = () => handlers.pageshow();
  const online = () => handlers.online();
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("pagehide", pagehide);
  window.addEventListener("pageshow", pageshow);
  window.addEventListener("online", online);
  return () => {
    document.removeEventListener("visibilitychange", visibility);
    window.removeEventListener("pagehide", pagehide);
    window.removeEventListener("pageshow", pageshow);
    window.removeEventListener("online", online);
  };
}

function buildLiveSync(deps: LiveSyncDeps, dispose: () => void): LiveSync {
  const enabled = computed(() => deps.enabled());
  const visible = shallowRef(deps.visible());
  const clock = shallowRef(deps.now());
  const leading = shallowRef(false);
  const states = shallowRef<Record<string, OrgState>>({});
  const reader = createReader(deps, visible);
  const orgSeen = new Map<string, number>();
  const orgKeys = new Map<string, Promise<string>>();
  let stopped = false;
  // A `signed_out` bye holds the stream off until the signed-in user changes.
  let signedOut = false;

  const blocked = (): LiveFallbackReason | null => {
    if (!deps.locks) return "no_locks";
    const protocol = deps.protocol().toLowerCase();
    return protocol === "h2" || protocol === "h3" ? null : "h1";
  };

  const stateOf = (org: string): { mode: LiveMode; reason: LiveFallbackReason | null } => {
    if (!enabled.value) return { mode: "off", reason: null };
    const why = blocked();
    if (why) return { mode: "fallback", reason: why };
    const state = states.value[org];
    const fresh = state && (leading.value || clock.value - state.at < STATE_STALE_MS);
    if (!state || !fresh) return { mode: "fallback", reason: "no_hello" };
    return { mode: state.mode, reason: state.mode === "live" ? null : state.reason };
  };

  const current = computed(() => {
    const org = deps.org();
    return org ? stateOf(org) : { mode: "off" as const, reason: null };
  });

  const setStates = (orgs: string[], mode: OrgState["mode"], reason: LiveFallbackReason | null) => {
    const next = { ...states.value };
    for (const org of orgs) {
      const prev = next[org];
      next[org] = { mode, reason, version: prev?.version ?? 0, at: deps.now() };
      if (!prev || prev.mode !== mode || prev.reason !== reason) announce(org, next[org]);
    }
    states.value = next;
  };

  const announce = (org: string, state: OrgState) => {
    if (!leading.value) return;
    deps.hints.post({
      v: 1,
      type: "live_state",
      org,
      mode: state.mode,
      reason: state.reason,
      version: state.version,
      at: deps.now(),
    });
  };

  const relay = (org: string, version: number, sid: string | undefined, scope: Scope) => {
    const email = deps.email();
    if (!email) return;
    if (!orgKeys.has(org)) orgKeys.set(org, deps.userOrgKey(email, org));
    void orgKeys.get(org)!.then((key) =>
      deps.hints.postFor(key, {
        v: 1,
        type: "live",
        org,
        version,
        ...(sid && { sid }),
        scope,
        at: deps.now(),
      }),
    );
  };

  // The leader's own events; a tab never hears its own channel posts, so it applies them here too.
  const onServerVersion = (org: string, version: number, sid?: string, scope: Scope = "list") => {
    const prev = states.value[org];
    if (prev && version > prev.version)
      states.value = { ...states.value, [org]: { ...prev, version } };
    relay(org, version, sid, scope);
    if (org === deps.org()) reader.event(org, version, sid, scope);
  };

  const wantedOrgs = (): string[] => {
    const own = deps.org();
    const cutoff = deps.now() - STATE_STALE_MS;
    const others = [...orgSeen.entries()]
      .filter(([org, at]) => org !== own && at >= cutoff)
      .sort((a, b) => b[1] - a[1])
      .map(([org]) => org);
    return (own ? [own, ...others] : others).slice(0, MAX_ORGS);
  };

  const stream = createStream(deps, {
    wantedOrgs,
    setStates,
    onServerVersion,
    onSignedOut: () => {
      signedOut = true;
      release();
    },
  });

  let lockCtrl: AbortController | null = null;
  let holdRelease: (() => void) | null = null;
  let hiddenTimer: ReturnType<typeof setTimeout> | undefined;

  const lockName = () => {
    const hash = deps.hints.userHash();
    return hash ? `${LIVE_LOCK_PREFIX}${hash}` : null;
  };

  const requestLock = () => {
    const name = lockName();
    if (stopped || signedOut || !deps.locks || !name || lockCtrl || leading.value) return;
    if (!enabled.value || blocked() || !visible.value) return;
    const ctrl = new AbortController();
    lockCtrl = ctrl;
    void deps.locks
      .request(name, { signal: ctrl.signal }, () => lead())
      .catch(() => undefined)
      .finally(() => {
        if (lockCtrl === ctrl) lockCtrl = null;
      });
    deps.hints.post({ v: 1, type: "live_want", at: deps.now() });
  };

  const lead = () =>
    new Promise<void>((resolve) => {
      holdRelease = resolve;
      leading.value = true;
      states.value = {};
      setStates(wantedOrgs(), "fallback", "no_hello");
      stream.start();
    });

  const release = () => {
    clearTimeout(hiddenTimer);
    lockCtrl?.abort();
    lockCtrl = null;
    if (!leading.value) return;
    const streamed = Object.keys(states.value);
    setStates(streamed, "fallback", "no_hello");
    stream.stop();
    leading.value = false;
    states.value = {};
    holdRelease?.();
    holdRelease = null;
  };

  const postOrg = () => {
    const org = deps.org();
    if (!org || !enabled.value || blocked()) return;
    orgSeen.set(org, deps.now());
    deps.hints.post({
      v: 1,
      type: "live_org",
      org,
      visible: visible.value,
      at: deps.now(),
    });
  };

  const onHint = (hint: AssistantHint) => {
    if (stopped || !enabled.value) return;
    if (hint.type === "live") {
      if (!leading.value && hint.org === deps.org())
        reader.event(hint.org, hint.version, hint.sid, hint.scope);
    } else if (hint.type === "live_state") {
      if (leading.value) return;
      states.value = {
        ...states.value,
        [hint.org]: { mode: hint.mode, reason: hint.reason, version: hint.version, at: deps.now() },
      };
      if (hint.org === deps.org()) reader.event(hint.org, hint.version, undefined, "list");
    } else if (hint.type === "live_org") {
      orgSeen.set(hint.org, deps.now());
      if (leading.value) stream.orgsChanged();
      if (leading.value && hint.visible && !visible.value) release();
    } else if (hint.type === "live_want" && leading.value && !visible.value) release();
  };

  const offs = (["live", "live_org", "live_state", "live_want"] as const).map((type) =>
    deps.hints.on(type, onHint),
  );

  const onVisibility = (now: boolean) => {
    visible.value = now;
    if (now) {
      clearTimeout(hiddenTimer);
      postOrg();
      reader.returned(deps.org(), states.value[deps.org() ?? ""]?.version);
      if (leading.value) stream.revive();
      else requestLock();
      return;
    }
    postOrg();
    if (!leading.value) {
      lockCtrl?.abort();
      lockCtrl = null;
      return;
    }
    clearTimeout(hiddenTimer);
    hiddenTimer = setTimeout(release, HIDDEN_RELEASE_MS);
  };

  const offLifecycle = deps.onLifecycle({
    visibility: onVisibility,
    pagehide: release,
    pageshow: () => requestLock(),
    online: () => (leading.value ? stream.revive() : requestLock()),
  });

  // The user hash binds asynchronously and is not reactive, so the tick also retries the lock.
  const tick = setInterval(() => {
    clock.value = deps.now();
    for (const [org, at] of orgSeen) if (clock.value - at >= STATE_STALE_MS) orgSeen.delete(org);
    if (leading.value) stream.orgsChanged();
    postOrg();
    requestLock();
    if (leading.value)
      for (const org of Object.keys(states.value)) announce(org, states.value[org]);
  }, STATE_EVERY_MS);

  watch(
    () => [enabled.value, deps.org(), deps.email()] as const,
    ([on, org, email], prev) => {
      if (email !== prev?.[2]) {
        signedOut = false;
        orgKeys.clear();
      }
      if (!on) release();
      if (leading.value && org !== prev?.[1]) stream.orgsChanged();
      postOrg();
      requestLock();
    },
    { immediate: true },
  );

  watch(
    () => [deps.org(), current.value.mode, current.value.reason] as const,
    ([org, mode, reason], prev) => {
      if (prev?.[0] && prev[0] !== org) deps.versions.noteLiveFallback(prev[0], null);
      if (org) deps.versions.noteLiveFallback(org, mode === "fallback" ? reason : null);
    },
    { immediate: true },
  );

  return {
    mode: computed(() => current.value.mode),
    reason: computed(() => current.value.reason),
    applied: (org) => (enabled.value ? deps.versions.appliedListVersion(org) : null),
    polls: (org) => stateOf(org).mode !== "live",
    stop() {
      stopped = true;
      release();
      clearInterval(tick);
      reader.stop();
      offLifecycle();
      for (const off of offs) off();
      dispose();
    },
  };
}

/** Each tab's side: events are invalidations, compared with this tab's own reads (D17). */
function createReader(deps: LiveSyncDeps, visible: { value: boolean }) {
  const targets = new Map<string, number>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const reading = new Set<string>();
  const dirty = new Set<string>();
  const historyDirty = new Set<string>();

  const read = async (org: string): Promise<void> => {
    timers.delete(org);
    dirty.delete(org);
    reading.add(org);
    try {
      for (let attempt = 0; attempt <= MAX_REREADS; attempt++) {
        await deps.read(org).catch(() => undefined);
        const target = targets.get(org);
        if (target === undefined) return;
        if (
          deps.versions.appliedListVersion(org) >= target ||
          !deps.versions.noteListTarget(org, target)
        ) {
          targets.delete(org);
          return;
        }
        if (!visible.value) break;
      }
    } finally {
      reading.delete(org);
    }
    // A healthy stream stops the poll, so nothing else would read the announced version.
    if (visible.value)
      timers.set(
        org,
        setTimeout(() => void read(org), STATE_EVERY_MS),
      );
    else dirty.add(org);
  };

  const schedule = (org: string) => {
    if (reading.has(org)) return;
    clearTimeout(timers.get(org));
    timers.set(
      org,
      setTimeout(() => void read(org), COALESCE_MS),
    );
  };

  return {
    event(org: string, version: number, sid: string | undefined, scope: Scope) {
      if (scope === "history") {
        deps.versions.noteListTarget(org, version, true);
        if (visible.value) deps.readHistory(org);
        else historyDirty.add(org);
      }
      if (sid && visible.value) deps.poke(sid);
      if (!deps.versions.noteListTarget(org, version)) return;
      targets.set(org, Math.max(targets.get(org) ?? 0, version));
      if (visible.value) schedule(org);
      else dirty.add(org);
    },
    returned(org: string | null, leaderVersion: number | undefined) {
      if (!org) return;
      const behind =
        leaderVersion !== undefined && deps.versions.noteListTarget(org, leaderVersion);
      if (behind) targets.set(org, Math.max(targets.get(org) ?? 0, leaderVersion));
      if (historyDirty.delete(org)) deps.readHistory(org);
      if (dirty.has(org) || behind) schedule(org);
    },
    stop() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      targets.clear();
    },
  };
}

interface StreamHooks {
  wantedOrgs(): string[];
  setStates(orgs: string[], mode: OrgState["mode"], reason: LiveFallbackReason | null): void;
  onServerVersion(org: string, version: number, sid?: string, scope?: Scope): void;
  onSignedOut(): void;
}

/** The leader's connection loop: connect, read, and the D5 reconnect rules. */
function createStream(deps: LiveSyncDeps, hooks: StreamHooks) {
  let conn: Connection | null = null;
  let orgs: string[] = [];
  // The orgs the last `hello` accepted; a refused org stays on the poll whatever `ctl` says.
  let served: string[] = [];
  let failures = 0;
  let running = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;

  const teardown = (c: Connection) => {
    for (const timer of c.timers) clearTimeout(timer);
    clearTimeout(c.watchdog);
    c.ctrl.abort();
    if (conn === c) conn = null;
  };

  const retryIn = (ms: number) => {
    clearTimeout(retryTimer);
    if (running) retryTimer = setTimeout(connect, Math.max(0, ms));
  };

  const backoff = () => {
    if (failures >= MAX_FAILURES) return SLOW_RETRY_MS;
    if (failures <= 1) return deps.random() * 3_000;
    return deps.random() * Math.min(30_000, 1_000 * 2 ** failures);
  };

  const fail = (c: Connection, reason: LiveFallbackReason, slow = false) => {
    if (conn !== c) return;
    teardown(c);
    failures += 1;
    hooks.setStates(orgs, "fallback", reason);
    retryIn(slow ? SLOW_RETRY_MS : backoff());
  };

  const arm = (c: Connection) => {
    clearTimeout(c.watchdog);
    c.watchdog = setTimeout(() => fail(c, "errors"), SILENCE_MS);
  };

  const onHello = (c: Connection, msg: Record<string, unknown>) => {
    const versions = msg.versions;
    if (!versions || typeof versions !== "object") return;
    c.hello = true;
    c.timers.push(
      setTimeout(() => {
        if (conn === c) failures = 0;
      }, HEALTHY_AFTER_MS),
    );
    const refused = new Set(Array.isArray(msg.refused) ? msg.refused.map(String) : []);
    served = orgs.filter((org) => !refused.has(org));
    hooks.setStates(
      [...refused].filter((org) => orgs.includes(org)),
      "fallback",
      "org_refused",
    );
    if (msg.degraded === true) hooks.setStates(served, "fallback", "degraded");
    else hooks.setStates(served, "live", null);
    for (const [org, version] of Object.entries(versions as Record<string, unknown>))
      if (served.includes(org) && isVersion(version)) hooks.onServerVersion(org, version);
  };

  const onBye = (c: Connection, msg: Record<string, unknown>) => {
    c.bye = true;
    teardown(c);
    failures = 0;
    if (msg.reason === "signed_out") return hooks.onSignedOut();
    const retry = typeof msg.retry_ms === "number" ? Math.min(msg.retry_ms, 60_000) : 0;
    retryIn(retry);
  };

  const onMessage = (c: Connection, payload: string) => {
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(payload);
      if (!parsed || typeof parsed !== "object") return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.v !== 1) return;
    if (msg.k === "hello") return onHello(c, msg);
    if (msg.k === "bye") return onBye(c, msg);
    // Changes before `hello` are covered by its versions; an unknown `k` is ignored.
    if (!c.hello) return;
    if (msg.k === "chat" || msg.k === "version") onChange(msg);
    else if (msg.k === "ctl" && msg.state === "healthy") hooks.setStates(served, "live", null);
    else if (msg.k === "ctl" && msg.state === "degraded")
      hooks.setStates(served, "fallback", "degraded");
  };

  const onChange = (msg: Record<string, unknown>) => {
    const org = typeof msg.org === "string" ? msg.org : null;
    if (!org || !served.includes(org) || !isVersion(msg.version)) return;
    const hinted = msg.k === "chat" ? serverHint(msg.hint) : null;
    hooks.onServerVersion(org, msg.version, hinted?.sid, hinted?.scope ?? "list");
  };

  const refused = async (c: Connection, res: Response) => {
    const body = await res.json().catch(() => null);
    const info = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const after = Number(res.headers.get("Retry-After"));
    const afterMs = Number.isFinite(after) && after > 0 ? after * 1_000 : 1_000;
    if (conn !== c) return;
    if (res.status === 429 && info.scope === "cap") return fail(c, "cap", true);
    // Signed out in another tab: retry slowly, or each tab queued on the lock asks again at once.
    if (res.status === 401) return fail(c, "errors", true);
    if (res.status === 429) {
      teardown(c);
      hooks.setStates(orgs, "fallback", "errors");
      return retryIn(Math.min(Math.max(afterMs, 1_000), 5_000));
    }
    // The design's wire code sits in the envelope's legacy `error_code` key.
    if (res.status === 503 && (info.error_code ?? info.code) === "draining") {
      teardown(c);
      failures = 0;
      hooks.setStates(orgs, "fallback", "draining");
      return retryIn(afterMs);
    }
    if (res.status === 503 || res.status === 404)
      return fail(c, info.reason === "old_cluster" ? "old_cluster" : "disabled", true);
    fail(c, "errors");
  };

  const open = async (c: Connection, url: string) => {
    let res: Response;
    try {
      res = await deps.fetch(url, {
        method: "GET",
        credentials: "include",
        headers: { Accept: "text/event-stream" },
        signal: c.ctrl.signal,
      });
    } catch {
      return fail(c, "errors");
    }
    if (conn !== c) return void res.body?.cancel().catch(() => undefined);
    if (!res.ok) return refused(c, res);
    if (!res.body) return fail(c, "errors");
    await parseStream(
      res.body,
      {
        frame: () => undefined,
        keepalive: () => undefined,
        unknown: () => undefined,
        data: (payload) => conn === c && onMessage(c, payload),
        line: () => conn === c && arm(c),
      },
      c.ctrl.signal,
    );
    if (conn !== c || c.bye) return;
    const early = deps.now() - c.openedAt < HEALTHY_AFTER_MS;
    fail(c, early ? "early_close" : "errors");
  };

  function connect() {
    clearTimeout(retryTimer);
    if (!running) return;
    if (conn) teardown(conn);
    const before = orgs;
    orgs = hooks.wantedOrgs();
    served = [];
    // An org left out of the new set has no stream, so its tabs must poll again.
    const dropped = before.filter((org) => !orgs.includes(org));
    if (dropped.length) hooks.setStates(dropped, "fallback", "no_hello");
    if (!orgs.length) return;
    const c: Connection = {
      ctrl: new AbortController(),
      openedAt: deps.now(),
      hello: false,
      bye: false,
      timers: [],
    };
    conn = c;
    c.timers.push(setTimeout(() => !c.hello && fail(c, "no_hello"), HELLO_TIMEOUT_MS));
    arm(c);
    const [path, ...extra] = orgs;
    const query = extra.length ? `?orgs=${extra.map(encodeURIComponent).join(",")}` : "";
    void open(c, `${deps.baseUrl()}/api/${encodeURIComponent(path)}/ai/events${query}`);
  }

  return {
    start() {
      running = true;
      failures = 0;
      connect();
    },
    stop() {
      running = false;
      clearTimeout(retryTimer);
      clearTimeout(settleTimer);
      if (conn) teardown(conn);
    },
    /** `online`, `pageshow` or visible again: a waiting leader retries now with a clean count. */
    revive() {
      if (!running || conn) return;
      failures = 0;
      connect();
    },
    orgsChanged() {
      if (!running) return;
      const next = hooks.wantedOrgs();
      if (next.length === orgs.length && next.every((org) => orgs.includes(org))) return;
      clearTimeout(settleTimer);
      settleTimer = setTimeout(connect, ORG_SET_SETTLE_MS);
    },
  };
}

// Server hints are invalidations: only the chat id and whether the history list moved are kept.
function serverHint(value: unknown): { sid?: string; scope: Scope } | null {
  const hint = toHint(value);
  if (hint) {
    const sid = "sid" in hint ? hint.sid : undefined;
    return { sid, scope: hint.type === "history_changed" ? "history" : "list" };
  }
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  if (raw.type !== "list_changed" || !LIST_CHANGED_REASONS.has(String(raw.reason))) return null;
  const sid = typeof raw.sid === "string" && raw.sid.length <= 200 ? raw.sid : undefined;
  return sid ? { sid, scope: "list" } : null;
}

function isVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

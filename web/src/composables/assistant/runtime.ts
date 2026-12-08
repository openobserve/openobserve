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

import {
  computed,
  effectScope,
  markRaw,
  ref,
  shallowReactive,
  shallowRef,
  watch,
  type Ref,
  type ShallowRef,
} from "vue";
import {
  QueryObserver,
  type QueryKey,
  type QueryObserverOptions,
  type QueryObserverResult,
} from "@tanstack/vue-query";
import type { Router } from "vue-router";

import config from "@/aws-exports";
import { requestAlertCreation } from "@/composables/alerts/useAlertCreation";
import { contextRegistry } from "@/composables/contextProviders/registry";
import { requestOverviewFocus } from "@/composables/goto/goToRequests";
import { queryClient } from "@/composables/query/queryClient";
import { useAiDashboardEvents } from "@/composables/useAiDashboardEvents";
import useBreakpoint from "@/composables/useBreakpoint";
import useHttpStreaming from "@/composables/useStreamingSearch";
import assistantService, {
  type AssistantCapabilitiesResponse,
  type AssistantUsage,
  type ChatSummaryWire,
  type ChatsPage,
} from "@/services/assistant";
import { toast } from "@/lib/feedback/Toast/useToast";
import vuexStore from "@/stores";
import { gt } from "@/types/i18n";
import { copyToClipboard } from "@/utils/clipboard";
import {
  assistantActiveChatsQuery,
  assistantUsageQuery,
  capabilitiesQuery,
} from "@/services/assistant.queries";
import { assistantKeys } from "@/services/assistant.querykeys";
import { aiChatShareKeys } from "@/services/ai_chat_share.querykeys";
import type { TelemetryContextGetters, TelemetryRole } from "@/services/assistantAnalytics";
import { orgTimeZone } from "@/utils/formatters";
import { generateTraceContext } from "@/utils/zincutils";
import { computeUserOrgKey } from "@/utils/userOrgKey";

import { requestDashboardDraft } from "./actions/appliers/drafts";
import { pruneQueryRuns } from "./actions/appliers/query";
import { registerBuiltInAppliers } from "./actions/appliers";
import { createActionDispatcher, type ActionEnv } from "./actions/registry";
import { streamSearch } from "./actions/streamSearch";
import { createApprovalKeepAlive, type ApprovalKeepAlive } from "./approvalKeepAlive";
import {
  containerOf,
  createAssistantStore,
  firstRemoteLight,
  inertAssistantDeps,
  type AssistantStoreInternal,
} from "./assistantStore";
import type {
  AssistantHostAdapter,
  AssistantStoreDeps,
  DockHostId,
  HostRegistry,
  OpenAssistantResult,
} from "./assistantStore.types";
import { createTurnConsent } from "./consent";
import { chipsLeftBehind } from "./context/legacyPayloadToChips";
import { serialize } from "./context/serialize";
import { createHintChannel, type AssistantHintChannel } from "./hints";
import { isFullThreadRoute, isHomeAskShown, navigationCount, threadParam } from "./fullThreadRoute";
import { createIndexedDbHistory } from "./historyDb";
import { assistantClientId } from "./historyElsewhere";
import { serverCardOf, type CardHold, type CardRef } from "./historyRecords";
import { createLifecycle, type AssistantLifecycleRuntime } from "./lifecycle";
import { apiProtocol, createLiveSync, domLifecycle, type LiveSync } from "./liveSync";
import { forgetHistoryKeys, historyKeysOf, markKeptOnSignOut, readClearOnSignOut } from "./prefs";
import { createOpenAssistant, type OpenAssistantCall } from "./openAssistant";
import { openTabWithoutOpener, viewedChatSids } from "./uiHelpers";
import type { ApprovalBlockData } from "./reducer";
import { createRuns, shownSids, type AssistantRuns, type RunsDeps } from "./runs";
import { setRuntimeHandle } from "./runtimeHandle";
import { assistantFocusCard } from "./shortcuts";
import { createTurnEngine, type TurnEngineDeps } from "./turnEngine";
import {
  createAssistantCapability,
  type AssistantCapabilityHandle,
  type AssistantServerConfig,
  type CapabilityDeps,
} from "./useAssistantCapability";
import { createApprovalsRuntime, type ApprovalsRuntime } from "./useAssistantApprovals";
import { createAssistantHistory, type AssistantHistory } from "./useAssistantHistory";
import { useAssistantClient } from "./useAssistantClient";
import { assistantKeydownAt } from "./useAssistantIdleFocus";

const TELEMETRY_ROLES: Record<string, TelemetryRole> = {
  admin: "admin",
  root: "admin",
  editor: "editor",
  viewer: "viewer",
};

const MAX_ENDED_TURNS = 64;

// Built on first property access, so importing the barrel constructs nothing and the chunk can be dropped.
export const assistantStore: AssistantRuntimeStore = /* @__PURE__ */ lazyAssistantStore();

let runtime: AssistantRuntime | null = null;

/** What `main.ts` wires once `/config` resolves; every getter reads Vuex lazily so the runtime stays reactive. */
export interface AssistantRuntimeContext {
  getOrg(): { identifier: string; name: string } | null;
  getUser(): { email: string; role: string } | null;
  /** `null` until the authenticated config has resolved (the gate stays `loading`). */
  getConfig(): AssistantServerConfig | null;
  isOrgAdmin(): boolean | undefined;
  /** Identifiers of every org of the user, so sign-out drops each org's recall. */
  getOrganizations?(): string[];
  router?: Pick<Router, "currentRoute" | "push" | "resolve">;
}

export interface AssistantRuntime {
  store: AssistantStoreInternal;
  capability: AssistantCapabilityHandle;
  hosts: HostRegistry;
  hints: AssistantHintChannel;
  lifecycle: AssistantLifecycleRuntime;
  approvals: ApprovalsRuntime;
  history: AssistantHistory;
  runs: AssistantRuns;
  keepAlive: ApprovalKeepAlive;
  liveSync: LiveSync;
  context: ShallowRef<AssistantRuntimeContext | null>;
  /** Set by `telemetryContext`; the `context.client.ui_version` of every turn (B-13). */
  uiVersion: ShallowRef<string>;
  openAssistant(args: OpenAssistantCall): Promise<OpenAssistantResult>;
}

export type AssistantRuntimeStore = AssistantStoreInternal & {
  /** Wires the getters; safe to call before or after the first access. */
  init(context: AssistantRuntimeContext): void;
  /** The envelope getters for `setAssistantTelemetryContext`. */
  telemetryContext(uiVersion: string): TelemetryContextGetters;
};

export function getAssistantRuntime(): AssistantRuntime {
  if (!runtime) {
    runtime = buildRuntime();
    setRuntimeHandle(runtime);
  }
  return runtime;
}

/** Drops the singleton so a spec builds a fresh runtime; never called by app code. */
export function resetAssistantRuntimeForTests(): void {
  runtime?.capability.dispose();
  runtime?.history.dispose();
  runtime?.keepAlive.dispose();
  runtime?.runs.dispose();
  runtime?.liveSync.stop();
  runtime?.lifecycle.dispose();
  runtime?.hints.close();
  runtime = null;
  setRuntimeHandle(null);
}

function lazyAssistantStore(): AssistantRuntimeStore {
  return new Proxy({} as AssistantRuntimeStore, {
    get(_target, prop) {
      const rt = getAssistantRuntime();
      if (prop === "init")
        return (context: AssistantRuntimeContext) => {
          rt.context.value = context;
        };
      if (prop === "telemetryContext")
        return (uiVersion: string) => {
          rt.uiVersion.value = uiVersion;
          return telemetryGetters(rt, uiVersion);
        };
      const value = Reflect.get(rt.store, prop);
      return typeof value === "function" ? value.bind(rt.store) : value;
    },
  });
}

function buildRuntime(): AssistantRuntime {
  // Detached, so a first access from inside a component never ties the runtime to that component's life.
  return effectScope(true).run(() => {
    const context = shallowRef<AssistantRuntimeContext | null>(null);
    const uiVersion = shallowRef("");
    const { lgUp } = useBreakpoint();
    const pageVisible = usePageVisible();
    const deps: AssistantStoreDeps = inertAssistantDeps({
      getOrg: () => context.value?.getOrg() ?? null,
      getUser: () => context.value?.getUser() ?? null,
    });
    deps.engine = createTurnEngine(
      engineDeps(
        deps,
        () => store,
        () => capability,
        () => lgUp.value,
        uiVersion,
      ),
    );

    deps.engine.setRequestBuilder(serialize);
    registerBuiltInAppliers();
    const dispatcher = createActionDispatcher(
      actionEnv(
        context,
        () => store,
        () => capability,
        () => hosts,
      ),
    );
    deps.actions = dispatcher;

    const hints = createHintChannel("");
    deps.hints = hints;
    hints.on("share_changed", (hint) => invalidateShares(store, context, hint.sid));
    const approvals = createApprovalsRuntime({
      state: () => store.state,
      annotate: (sid, blockId, patch) => store.annotate(sid, blockId, patch),
      resend: (sid, snapshot, input, opts) => store.resend(sid, snapshot, input, opts),
      engine: () => deps.engine,
      dispatch: dispatcher.approvals,
      extend: (org, sid, id, by) =>
        useAssistantClient().confirm(org, sid, { id, extend: true, by }),
      extendable: () => capability.capability.value.approvalExtend === true,
      readCard,
      changed: refreshLists,
      hints,
      now: deps.now,
      lastKeydownAt: assistantKeydownAt,
      t: gt,
    });
    deps.approvals = approvals;
    deps.engine.setConsentHandler(
      createTurnConsent({
        state: () => store.state,
        // The engine resumes the waiting turn; the store would join the send still in flight instead.
        send: (sid, turnId) => deps.engine.send(sid, { turnId }),
        stop: (sid) => store.stop(sid),
      }),
    );
    const store = createAssistantStore(deps, {
      signOutKeys: () => orgKeysOf(context.value),
      remoteLight: () =>
        firstRemoteLight([
          lifecycle.remoteLight(),
          runs.light(),
          (deps.history as Partial<AssistantHistory>).listLight?.value,
        ]),
      turnLock: (sid) => lifecycle.turnLock(sid),
    });
    flushDraftsOnLeave(store);
    dropChipsOnLeave(context, store);
    // A deleted session, or one of the org the user just left, keeps no Run rows or searches.
    watch(
      () => {
        const org = context.value?.getOrg()?.identifier;
        return Object.values(store.state.sessions)
          .filter((session) => !org || session.org === org)
          .map((session) => session.sid);
      },
      (sids) => pruneQueryRuns(new Set(sids)),
    );
    const capability = createAssistantCapability(capabilityDeps(context));
    // Live sync reads the history, so the list learns of it only after both exist.
    const liveSyncRef = shallowRef<LiveSync | null>(null);
    const history = createAssistantHistory({
      ...historyDeps(
        context,
        () => store,
        () => capability,
        deps,
      ),
      approvals: () => approvals,
      polls: (org) => liveSyncRef.value?.polls(org) ?? false,
    });
    deps.history = history;
    const hosts = createHostRegistry();
    // Synchronous, so `state.ready` never lags the gate a door just read.
    watch(capability.capability, (value) => store.syncCapability(value), {
      immediate: true,
      flush: "sync",
    });
    watchIdentity(context, store, capability, hints);
    const lifecycle = createLifecycle({
      store,
      hints,
      engine: deps.engine,
      client: useAssistantClient(),
      now: deps.now,
      currentOrgName: () =>
        context.value?.getOrg()?.name ?? context.value?.getOrg()?.identifier ?? "",
      currentOrg: () => context.value?.getOrg()?.identifier ?? null,
      currentEmail: () => context.value?.getUser()?.email ?? null,
      onTurnEnded: refreshUsage,
      purge: () => purgeOnSignOut(context.value, capability, hints, history),
    });
    // The hint arrives on both the org and the user channel; one refresh per turn.
    const endedTurns = new Set<string>();
    hints.on("turn_ended", (hint) => {
      if (endedTurns.has(hint.turnId)) return;
      if (endedTurns.size >= MAX_ENDED_TURNS) endedTurns.clear();
      endedTurns.add(hint.turnId);
      refreshUsage(hint.org);
    });
    const liveSync = createLiveSync(liveSyncDeps(context, capability, hints, history));
    liveSyncRef.value = liveSync;
    const runs = createRuns(
      runsDeps(
        context,
        () => store,
        () => capability,
        () => lifecycle,
        hints,
        () => history,
        pageVisible,
        liveSync,
      ),
    );
    const keepAlive = createApprovalKeepAlive({
      state: () => store.state,
      shownHere: () => (pageVisible.value ? shownSids(store.state) : []),
      budgets: () => capability.capability.value.approvalExtendBudgets === true,
      locks: locksApi(),
      extend: (sid, id) => approvals.extendInBackground(sid, id),
      reconcile: (sid) => approvals.reconcile(sid),
      now: deps.now,
      onReturn,
    });
    const openAssistant = createOpenAssistant({
      store,
      capability: () => capability.capability.value,
      hosts,
      // The full view lives on Home under `?thread=`, so the door still reads it as the assistant view.
      routeName: () => {
        const current = context.value?.router?.currentRoute.value;
        return isFullThreadRoute(current) ? "assistant" : String(current?.name ?? "");
      },
      routeQuery: () => context.value?.router?.currentRoute.value.query ?? {},
      routePath: () => context.value?.router?.currentRoute.value.path,
      navigation: navigationCount,
      pushRoute: (to) => void context.value?.router?.push(to).catch(() => undefined),
      lgUp: () => lgUp.value,
      currentOrg: () => context.value?.getOrg()?.identifier ?? null,
      now: deps.now,
      windowRect: (sid) =>
        document
          .querySelector(`[data-assistant-window="${CSS.escape(sid)}"]`)
          ?.getBoundingClientRect() ?? null,
      historyRows: () => history.rows.value,
      homeAsk: () => isHomeAskShown(context.value?.router?.currentRoute.value),
      focusHomeAsk: () => void requestOverviewFocus(),
    });
    return {
      store,
      capability,
      hosts,
      hints,
      lifecycle,
      approvals,
      history,
      runs,
      keepAlive,
      liveSync,
      context,
      uiVersion,
      openAssistant,
    };
  })!;
}

// `document.visibilityState` is not reactive, and the shown lock must drop the moment the page hides.
function usePageVisible(): Ref<boolean> {
  const visible = ref(typeof document === "undefined" || document.visibilityState !== "hidden");
  if (typeof document !== "undefined")
    document.addEventListener("visibilitychange", () => {
      visible.value = document.visibilityState !== "hidden";
    });
  return visible;
}

function locksApi(): Pick<LockManager, "request" | "query"> | null {
  return typeof navigator !== "undefined" && navigator.locks ? navigator.locks : null;
}

function onReturn(cb: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const onVisible = () => {
    if (document.visibilityState === "visible") cb();
  };
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("pageshow", cb);
  window.addEventListener("online", cb);
  return () => {
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("pageshow", cb);
    window.removeEventListener("online", cb);
  };
}

async function readCard(
  org: string,
  sid: string,
  turnId: string,
  card: CardRef,
  kind: ApprovalBlockData["kind"],
  hold?: CardHold,
) {
  return serverCardOf(await assistantService.getChat(org, sid), turnId, card, kind, hold);
}

// The runtime outlives every container, so the list follows the active read on its own observer.
function watchActiveChats(
  org: string,
  onChats: (chats: ChatSummaryWire[]) => void,
  live: LiveSync,
): () => void {
  const options = (poll: boolean) =>
    assistantActiveChatsQuery(org, poll) as unknown as QueryObserverOptions<
      ChatsPage,
      Error,
      ChatsPage,
      ChatsPage,
      QueryKey
    >;
  const observer = new QueryObserver(queryClient, options(live.polls(org)));
  let lapse: ReturnType<typeof setTimeout> | undefined;
  // Approval expiry and the running cutoff have no writer, so no stream event announces them.
  const scheduleLapse = () => {
    clearTimeout(lapse);
    lapse = undefined;
    const ms = assistantService.activeListValidFor(org);
    if (live.polls(org) || ms === undefined) return;
    lapse = setTimeout(
      () => void observer.refetch({ cancelRefetch: false }),
      Math.min(ms, 2 ** 31 - 1),
    );
  };
  const report = (result: QueryObserverResult<ChatsPage, Error>) => {
    if ((result.isFetched || result.isError) && result.data) onChats(result.data.chats);
    if (result.isFetched) scheduleLapse();
  };
  const stop = observer.subscribe(report);
  report(observer.getCurrentResult());
  // A healthy stream stops the 15 s poll; any fallback brings it back (D5).
  const stopPoll = watch(
    () => live.polls(org),
    (poll) => {
      observer.setOptions(options(poll));
      scheduleLapse();
    },
  );
  return () => {
    clearTimeout(lapse);
    stopPoll();
    stop();
  };
}

// One stream per browser; every getter is lazy because the capability and the org resolve later.
function liveSyncDeps(
  context: ShallowRef<AssistantRuntimeContext | null>,
  capability: AssistantCapabilityHandle,
  hints: AssistantHintChannel,
  history: AssistantHistory,
): Parameters<typeof createLiveSync>[0] {
  const baseUrl = () => String(vuexStore.state.API_ENDPOINT ?? "");
  const chatsKey = (org: string) => assistantKeys.chats(org);
  return {
    enabled: () =>
      capability.capability.value.liveSync === true && capability.capability.value.persistence,
    org: () => context.value?.getOrg()?.identifier ?? null,
    email: () => context.value?.getUser()?.email ?? null,
    hints,
    userOrgKey: computeUserOrgKey,
    locks: locksApi(),
    fetch: (url, init) => fetch(url, init),
    baseUrl,
    protocol: () => apiProtocol(baseUrl()),
    visible: () => typeof document === "undefined" || document.visibilityState !== "hidden",
    onLifecycle: domLifecycle,
    read: (org) =>
      queryClient.invalidateQueries(
        { queryKey: assistantKeys.activeChats(org) },
        { cancelRefetch: false },
      ),
    // The active list has its own coalesced read; this one refreshes the history pages only.
    readHistory: (org) =>
      void queryClient.invalidateQueries({
        queryKey: chatsKey(org),
        predicate: (query) => query.queryKey[chatsKey(org).length] !== "active",
      }),
    poke: (sid) => history.refreshElsewhere(sid),
    versions: assistantService,
    now: () => Date.now(),
    random: Math.random,
  };
}

// Getters, because the list is built before anything calls it and reads the runtime lazily.
function runsDeps(
  context: ShallowRef<AssistantRuntimeContext | null>,
  store: () => AssistantStoreInternal,
  capability: () => AssistantCapabilityHandle,
  lifecycle: () => AssistantLifecycleRuntime,
  hints: AssistantHintChannel,
  history: () => AssistantHistory,
  pageVisible: Ref<boolean>,
  liveSync: LiveSync,
): RunsDeps {
  return {
    store,
    hints,
    remote: () => lifecycle().remoteTurns(),
    now: () => Date.now(),
    org: () => context.value?.getOrg()?.identifier ?? null,
    clientId: assistantClientId,
    serverMode: () => capability().capability.value.persistence,
    watchActive: (org, onChats) => watchActiveChats(org, onChats, liveSync),
    invalidateActive: (org) =>
      void queryClient.invalidateQueries(
        { queryKey: assistantKeys.activeChats(org) },
        { cancelRefetch: false },
      ),
    reveal: (invoker) =>
      getAssistantRuntime().openAssistant({
        entryKind: "header_button",
        entryVerb: "ask",
        objectKind: "none",
        intent: "open",
        thread: "current",
        invoker,
      }),
    focusCard: assistantFocusCard,
    stopElsewhere: (sid) =>
      lifecycle()
        .stopElsewhere(sid)
        .then(() => undefined),
    approvalElsewhere: (sid) => lifecycle().approvalElsewhere(sid),
    cachedLapsedAt: (sid) =>
      history()
        .localRecords()
        .find((record) => record.sessionId === sid)?.cachedLapsedAt,
    viewed: viewedChatSids,
    pageVisible: () => pageVisible.value,
    onSeen: markSeenInCache,
  };
}

// Every cached list read, the active one included, so a refetch already in flight is the only stale copy.
function markSeenInCache(org: string, sid: string): void {
  queryClient.setQueriesData<ChatsPage>({ queryKey: assistantKeys.chats(org) }, (page) =>
    page?.chats
      ? {
          ...page,
          chats: page.chats.map((chat) =>
            chat.session_id === sid ? { ...chat, seen: true } : chat,
          ),
        }
      : page,
  );
}

// History is built after the store and the capability, which take it lazily through `deps`.
function historyDeps(
  context: ShallowRef<AssistantRuntimeContext | null>,
  store: () => AssistantStoreInternal,
  capability: () => AssistantCapabilityHandle,
  deps: AssistantStoreDeps,
): Parameters<typeof createAssistantHistory>[0] {
  const locks = typeof navigator !== "undefined" && navigator.locks ? navigator.locks : null;
  return {
    store,
    capability: () => capability().capability.value,
    org: () => context.value?.getOrg()?.identifier ?? null,
    db: createIndexedDbHistory(),
    queryClient,
    engine: () => deps.engine,
    hints: deps.hints,
    now: () => Date.now(),
    t: gt,
    timezone: orgTimeZone,
    writer: deps.uuid(),
    locks,
    hidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
    onVisibility(cb) {
      if (typeof document === "undefined") return () => undefined;
      document.addEventListener("visibilitychange", cb);
      return () => document.removeEventListener("visibilitychange", cb);
    },
    onFocus(cb) {
      if (typeof window === "undefined") return () => undefined;
      window.addEventListener("focus", cb);
      return () => window.removeEventListener("focus", cb);
    },
    toast: (options) => void toast(options),
    userHash: () => (deps.hints as AssistantHintChannel).userHash(),
  };
}

// Server mode always purges the browser cache; local mode only when the user asked; every org this user wrote goes.
async function purgeOnSignOut(
  context: AssistantRuntimeContext | null,
  capability: AssistantCapabilityHandle,
  hints: AssistantHintChannel,
  history: AssistantHistory,
): Promise<void> {
  const hash = hints.userHash();
  if (!capability.capability.value.persistence && !(hash && readClearOnSignOut(hash))) {
    if (hash && history.localRecords().length > 0) markKeptOnSignOut(hash);
    return;
  }
  const keys = new Set([...(await orgKeysOf(context)), ...(hash ? historyKeysOf(hash) : [])]);
  await history.purge([...keys]);
  if (hash) forgetHistoryKeys(hash);
}

// Getters, because the engine is registered before the store and the capability it calls exist.
function engineDeps(
  deps: AssistantStoreDeps,
  store: () => AssistantStoreInternal,
  capability: () => AssistantCapabilityHandle,
  lgUp: () => boolean,
  uiVersion: ShallowRef<string>,
): TurnEngineDeps {
  return {
    client: useAssistantClient(),
    store,
    capability: () => {
      const handle = capability();
      return {
        noteForbidden: handle.noteForbidden,
        noteAgentUnavailable: handle.noteAgentUnavailable,
        noteAdmitted: handle.noteAdmitted,
        persistence: () => handle.capability.value.persistence,
        attachments: () => handle.capability.value.attachments === true,
        rcaChatMode: () => handle.capability.value.rcaChatMode === true,
        dataLevel: () => handle.capability.value.dataLevel,
        agents: () => handle.capability.value.agents,
        toolsets: () => handle.capability.value.toolsets,
      };
    },
    history: () => deps.history,
    now: () => deps.now(),
    uuid: () => deps.uuid(),
    pageContext: () => contextRegistry.getActiveContext(),
    uiVersion: () => uiVersion.value,
    container: () => containerOf(store().state.shell.placement, lgUp()) ?? "home",
    // The turn-stream route serves only a server that saves chats; it answers 404 otherwise.
    tailEnabled: () => capability().capability.value.persistence,
    approvals: () => deps.approvals,
  };
}

// Getters again: the appliers run long after the runtime is built, against the live store and router.
function actionEnv(
  context: ShallowRef<AssistantRuntimeContext | null>,
  store: () => AssistantStoreInternal,
  capability: () => AssistantCapabilityHandle,
  hosts: () => HostRegistry,
): ActionEnv {
  const client = useAssistantClient();
  const streaming = useHttpStreaming();
  return {
    store,
    router: () => context.value?.router ?? null,
    get hosts() {
      return hosts();
    },
    capability: () => capability().capability.value,
    currentOrg: () => context.value?.getOrg()?.identifier ?? null,
    currentUser: () => context.value?.getUser()?.email ?? "",
    now: () => Date.now(),
    t: gt,
    openTab: openTabWithoutOpener,
    copy: (text) => copyToClipboard(text, gt, { silent: true }),
    search: (request) => streamSearch(streaming, request, generateTraceContext().traceId),
    confirm: (org, sid, body, timeoutMs) => client.confirm(org, sid, body, timeoutMs),
    undo: (org, ledgerId) => assistantService.undo(org, ledgerId),
    requestAlert: (prefill) => requestAlertCreation(prefill),
    requestDashboard: (draft) => requestDashboardDraft(draft),
  };
}

function capabilityDeps(context: ShallowRef<AssistantRuntimeContext | null>): CapabilityDeps {
  return {
    getConfig: () => context.value?.getConfig() ?? null,
    getEdition: () => ({
      isEnterprise: config.isEnterprise === "true",
      isCloud: config.isCloud === "true",
    }),
    getRole: () => context.value?.getUser()?.role ?? null,
    isOrgAdmin: () => context.value?.isOrgAdmin(),
    probe: (org) => assistantService.probeChatAccess(org),
    watchCapabilities: (org, onResult) =>
      observe<AssistantCapabilitiesResponse | null>(capabilitiesQuery(org), (result) =>
        onResult(result.data ?? null, result.dataUpdatedAt),
      ),
    invalidateCapabilities: (org) =>
      void queryClient.invalidateQueries({
        queryKey: assistantKeys.capabilities(org),
        refetchType: "none",
      }),
    // Focus refetch stays with the meter, so a closed panel sends nothing on focus.
    watchUsage: (org, onResult) =>
      observe<AssistantUsage | null>(
        { ...assistantUsageQuery(org), refetchOnWindowFocus: false },
        (result) => onResult(result.data?.mode ?? null),
      ),
  };
}

// vue-query's options type admits refs; these are plain values, which the core observer takes as is.
function observe<T>(
  options: unknown,
  onResult: (result: QueryObserverResult<T, Error>) => void,
): () => void {
  const observer = new QueryObserver(
    queryClient,
    options as QueryObserverOptions<T, Error, T, T, QueryKey>,
  );
  const report = () => {
    const result = observer.getCurrentResult();
    if (result.isFetched || result.isError) onResult(result);
  };
  const stop = observer.subscribe(report);
  report();
  return stop;
}

// The meter moves within one turn, and a grant elsewhere changes the mode.
function refreshUsage(org: string): void {
  if (org) void queryClient.invalidateQueries({ queryKey: assistantKeys.usage(org) });
}

// A hint only names the chat; its links are re-read, never taken from the payload.
function invalidateShares(
  store: AssistantStoreInternal,
  context: ShallowRef<AssistantRuntimeContext | null>,
  sid: string,
): void {
  const org = store.state.sessions[sid]?.org ?? context.value?.getOrg()?.identifier;
  if (org) void queryClient.invalidateQueries({ queryKey: aiChatShareKeys.forChat(org, sid) });
}

// The open Alerts and Dashboards lists hear about an approved change on their own refresh bus.
function refreshLists(types: string[]): void {
  const { emit } = useAiDashboardEvents();
  if (types.includes("dashboard")) emit({ type: "dashboard_updated" });
  if (types.includes("alert")) emit({ type: "alerts_changed" });
}

async function orgKeysOf(context: AssistantRuntimeContext | null): Promise<string[]> {
  const email = context?.getUser()?.email;
  const orgs = context?.getOrganizations?.() ?? [];
  if (!email) return [];
  return Promise.all(orgs.map((org) => computeUserOrgKey(email, org)));
}

// The debounce would drop the last 250 ms of typing on a reload or tab close.
function flushDraftsOnLeave(store: AssistantStoreInternal): void {
  if (typeof window === "undefined") return;
  const flush = () => store.drafts.flush();
  window.addEventListener("pagehide", flush);
  window.addEventListener("beforeunload", flush);
}

// An Ask's chip belongs to the page it came from; one staged after the user left goes at once too.
function dropChipsOnLeave(
  context: ShallowRef<AssistantRuntimeContext | null>,
  store: AssistantStoreInternal,
): void {
  watch(
    () => {
      const route = context.value?.router?.currentRoute.value;
      if (!route) return [];
      // The full view is no page: only the chat it shows, carried there from its page, keeps its chips.
      const full = isFullThreadRoute(route);
      const shown = full ? threadParam(route.query) || store.state.shell.activeSid : null;
      return Object.values(store.state.sessions).flatMap((session) =>
        session.sid === shown
          ? []
          : chipsLeftBehind(session.composer.chips, full ? null : route.path).map(
              (id) => [session.sid, id] as const,
            ),
      );
    },
    (left) => {
      for (const [sid, id] of left) store.removeChip(sid, id);
    },
    { immediate: true },
  );
}

// The user+org key is async (SHA-256), so a slower stale computation must not win over a newer one.
function watchIdentity(
  context: ShallowRef<AssistantRuntimeContext | null>,
  store: AssistantStoreInternal,
  capability: AssistantCapabilityHandle,
  hints: AssistantHintChannel,
): void {
  let generation = 0;
  watch(
    () => {
      const email = context.value?.getUser()?.email;
      const org = context.value?.getOrg()?.identifier;
      return email && org ? [email, org] : null;
    },
    async (pair) => {
      generation += 1;
      const asked = generation;
      const identity = pair
        ? { userOrgKey: await computeUserOrgKey(pair[0], pair[1]), org: pair[1] }
        : null;
      if (asked !== generation) return;
      capability.setIdentity(identity);
      store.setIdentity(identity);
      hints.rebind(identity?.userOrgKey ?? "");
    },
    { immediate: true, deep: true },
  );
  // The user channel follows the user, never the org (`signed_out` reaches every org's tabs).
  watch(
    () => context.value?.getUser()?.email ?? null,
    (email) => void hints.bindUser(email),
    { immediate: true },
  );
}

function createHostRegistry(): HostRegistry {
  const adapters = shallowReactive(new Map<DockHostId, AssistantHostAdapter>());
  return {
    register: (adapter) => void adapters.set(adapter.id, markRaw(adapter)),
    unregister: (id) => void adapters.delete(id),
    get: (id) => adapters.get(id),
    has: (id) => adapters.has(id),
    mounted: computed(() => [...adapters.keys()]),
  };
}

function telemetryGetters(rt: AssistantRuntime, uiVersion: string): TelemetryContextGetters {
  const { lgUp, mdUp } = useBreakpoint();
  return {
    getContainer: () => containerOf(rt.store.state.shell.placement, lgUp.value) ?? "home",
    getRoute: () => String(rt.context.value?.router?.currentRoute.value.name ?? ""),
    getViewport: () => (lgUp.value ? "desktop" : mdUp.value ? "tablet" : "mobile"),
    getEdition: () => rt.capability.capability.value.edition,
    getCreditMode: () => rt.capability.capability.value.creditMode ?? "none",
    getRole: () => telemetryRole(rt.context.value?.getUser()?.role),
    getOrg: () => rt.context.value?.getOrg()?.identifier ?? "",
    getGate: () => rt.capability.gate.value,
    uiVersion,
  };
}

function telemetryRole(role: string | undefined): TelemetryRole {
  if (!role) return "unknown";
  return TELEMETRY_ROLES[role.toLowerCase()] ?? "custom";
}

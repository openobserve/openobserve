<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, watch } from "vue";
import {
  NavigationFailureType,
  RouterLink,
  isNavigationFailure,
  useRouter,
  type NavigationFailure,
  type RouteLocationRaw,
} from "vue-router";
import { useStore } from "vuex";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OShortcut from "@/lib/core/Shortcut/OShortcut.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OListboxOption from "@/lib/navigation/Listbox/OListboxOption.vue";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import type { NavItem } from "@/lib/core/Navbar/ONavbar.types";
import { useNavGateContext } from "@/lib/core/Navbar/useNavGateContext";
import { buildFeatureGateContext } from "@/utils/enterpriseFeatures";
import type { ResourceKind, ResourceSearchResponse } from "@/ts/interfaces/resources";
import { palettePages, type PalettePage } from "./palettePages";
import { ingestionSearchIndex } from "@/utils/ingestionSearchIndex";
import { extraIngestionPages } from "./ingestionPages";
import { createPaletteEnv } from "./pageTable";
import {
  MATCHED_ROW_CAP,
  foldText as fold,
  intentTerm,
  isQuestion,
  matchesTopic,
  rankMatches,
  rowLimit,
  type Rankable,
} from "./pageRanking";
import { CREATE_INTENT } from "./searchIntent";
import {
  CREATION_ACTIONS,
  NEEDS_TEMPLATE_HINT,
  fallbackFor,
  type CreationAction,
} from "./creationActions";
import { useResourceSearch, retryable } from "@/composables/useResourceSearch";
import { templatesQuery } from "@/services/alert_templates.queries";
import templateService from "@/services/alert_templates";
import { EMPTY_LIST_STALE_TIME, NORMAL_STALE_TIME } from "@/composables/query/cachePolicy";
import { optionalFoldersQuery } from "@/services/common.queries";
import { useQueries, useQuery } from "@tanstack/vue-query";
import { resourceRoute, recentVisitRoute } from "./resourceRoutes";
import { creationRoute, keepPageState } from "./creationRoute";
import { markStreamPick } from "./streamPick";
import { useRecentlyViewed } from "./useRecentlyViewed";
import { KIND_LABELS, KIND_ICONS, FOLDER_MODULES, enabledResourceKinds } from "./presentation";
import useBreakpoint from "@/composables/useBreakpoint";
import { useAutobotAvailable } from "@/composables/useAutobotAvailable";
import { useHomeAiTab } from "@/composables/useHomeAiTab";
import useStreams from "@/composables/useStreams";
import { useTrialPaywall } from "@/composables/useTrialPaywall";
import { useOnCallPermissions } from "@/composables/useOnCallPermissions";
import { fullConfigLoad } from "@/composables/useFullConfigLoad";
import { isOrgAdmin, orgAdminFlag } from "@/utils/orgAdmin";
import { switchOrganizationConfirmed, toOrganizationOption } from "@/utils/organizationSwitch";

const props = defineProps<{ open: boolean; links: NavItem[]; flat?: boolean }>();
const emit = defineEmits<{ (_e: "update:open", _open: boolean): void }>();
const { t } = useI18nTyped();
const store = useStore();
const router = useRouter();
const org = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");
const subject = computed<string>(() => store.state.userInfo?.email ?? "");
const deployment = computed<string>(() => store.state.API_ENDPOINT || window.location.origin);
const history = useRecentlyViewed({ deployment, subject, org });
const gate = useNavGateContext();
const peerKinds = computed(() =>
  enabledResourceKinds(
    (name) => router.hasRoute(name),
    gate.value,
    !!store.state.zoConfig?.synthetics_enabled,
  ),
);
// The handle is typed literally, so separators must not shorten it to a prefix of "@autobot".
const plainFold = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const query = ref("");
const picked = ref<ResourceKind[]>([]);
const autobotAvailable = useAutobotAvailable();
const homeAiTab = useHomeAiTab();
// A leading "ask ai" or "ask autobot" puts the rest to the assistant; a bare "ask" only before a question word.
function askedAfterVerb(text: string): string | null {
  const match = /^ask\s+(\S.*)$/is.exec(text);
  if (!match) return null;
  const target = /^(\S+)(?:\s+(\S.*))?$/s.exec(match[1]);
  const named = !!target && ["ai", plainFold(t("brand.autobot"))].includes(plainFold(target[1]));
  if (named) return target?.[2]?.trim() || null;
  return isQuestion(match[1]) ? match[1].trim() : null;
}
// "@" plus the assistant's name puts a question to it; a handle still being typed offers the same row.
const autobotQuestion = computed<string | null>(() => {
  if (!autobotAvailable.value) return null;
  const text = query.value.trimStart();
  const word = text.split(/\s/, 1)[0];
  const handle = `@${plainFold(t("brand.autobot"))}`;
  if (!word.startsWith("@")) return askedAfterVerb(text);
  if (!handle.startsWith(plainFold(word))) return null;
  const rest = text.slice(word.length).trim();
  return plainFold(word) === handle || !rest ? rest : null;
});
const asking = computed(() => autobotQuestion.value !== null);
const filtering = computed(() => picked.value.length > 0);
const activeKey = ref<string | null>(null);
// Set once the keyboard or pointer moves the highlight; new text or types hand it back to the first row.
const chosen = ref(false);
const offline = ref(!navigator.onLine);
const openVersion = ref(0);
const search = useResourceSearch({
  open: computed(() => props.open && !asking.value),
  org,
  subject,
  query,
  picked,
  kinds: peerKinds,
});
const { isPaywalled } = useTrialPaywall();
const { resetStreams } = useStreams(t);
const { canConfigure: canConfigureOnCall } = useOnCallPermissions();
// The store keeps the previous org's config until the selected org's load lands (or fails).
const configCurrent = computed(
  () =>
    !org.value || fullConfigLoad.loadedOrg === org.value || fullConfigLoad.failedOrg === org.value,
);
// The meta org the user may switch to, set only while another org is selected.
const metaOrg = computed<string | undefined>(() => {
  const meta: string | undefined = store.state.zoConfig?.meta_org;
  const member = (store.state.organizations ?? []).some(
    (candidate: { identifier?: string }) => candidate.identifier === meta,
  );
  return meta && member && org.value !== meta ? meta : undefined;
});
const integrations = computed(() => {
  const known = new Set(ingestionSearchIndex.map((item) => item.name));
  return [
    ...ingestionSearchIndex,
    ...extraIngestionPages(t).filter((item) => !known.has(item.name)),
  ];
});
// Closed, the palette lists nothing: each config change would otherwise resolve every route again.
const pages = computed<PalettePage[]>(() => {
  if (!props.open || !configCurrent.value) return [];
  const featureContext = buildFeatureGateContext(store.state.zoConfig);
  const meta = metaOrg.value;
  const env = createPaletteEnv(
    gate.value,
    featureContext,
    store.state.zoConfig ?? {},
    homeAiTab.value,
    {
      orgAdmin: orgAdminFlag(store.state) !== false,
      adminKnown: isOrgAdmin(store.state),
      metaOrg: meta,
      metaOrgAdmin: meta
        ? (orgAdminFlag({ ...store.state, selectedOrganization: { identifier: meta } }) ??
          isOrgAdmin(store.state))
        : undefined,
      metaAdminKnown: meta
        ? isOrgAdmin({ ...store.state, selectedOrganization: { identifier: meta } })
        : undefined,
    },
  );
  return palettePages(props.links, !!props.flat, gate.value, featureContext, router, org.value, t, {
    env,
    integrations: integrations.value,
    isPaywalled,
  });
});
// Rows can only be listed once the rail and the selected org's config are in.
const pagesLoading = computed(
  () => props.open && !asking.value && (!props.links.length || !configCurrent.value),
);
interface Entry {
  id: string;
  name: I18nText;
  route: RouteLocationRaw;
  icon: IconName;
  sub?: string;
  locked?: boolean;
  licenseLocked?: boolean;
  lockedMessage?: I18nText;
  /** Identifier of the meta org the row opens in, when the selected org cannot show the page. */
  metaOrg?: string;
}
// The header switcher shows an org's name, so the hint names it too.
const orgLabel = (identifier: string) =>
  (store.state.organizations ?? []).find(
    (candidate: { identifier?: string }) => candidate.identifier === identifier,
  )?.name || identifier;
const lockReason = (entry: Entry) =>
  entry.locked || entry.licenseLocked ? String(entry.lockedMessage ?? "") : "";
const metaText = (entry: Entry) =>
  [
    lockReason(entry),
    entry.sub,
    entry.metaOrg ? t("commandPalette.opensInMetaOrg", { org: raw(orgLabel(entry.metaOrg)) }) : "",
  ]
    .filter(Boolean)
    .join(" · ");
// The assistant is a panel with no route, so it joins the pages as a row that opens it.
type PageEntry = (Entry | (Omit<Entry, "route"> & { route: null })) & {
  leaf?: string;
  keywords?: string[];
};
type Row = Pick<Entry, "id">;
const ASK_ROW: Row = { id: "ask-autobot" };
// What people type for the assistant besides its product name; matched by word start like other keywords.
const ASK_KEYWORDS = ["ai", "ask ai", "assistant", "chat", "copilot"];
const autobotPage = computed<PageEntry[]>(() =>
  autobotAvailable.value && query.value.trim()
    ? [
        {
          id: "autobot:",
          name: t("brand.askAutobot"),
          leaf: t("brand.autobot"),
          keywords: ASK_KEYWORDS,
          icon: "assistant-spark",
          route: null,
        },
      ]
    : [],
);
// Read once per open, so the rows the Alerts list would disable are never offered.
const templatesWanted = computed(
  () =>
    props.open &&
    !!org.value &&
    (pages.value.some((page) => page.needsTemplate) ||
      CREATION_ACTIONS.some((action) => {
        const host = pages.value.find((page) => page.id === action.page);
        return !!action.needsTemplate && !!host && !host.locked && !host.licenseLocked;
      })),
);
// Same key as the list pages, but a refused read raises no access toast and an empty answer is re-read soon.
const templatesAnswer = useQuery(() => ({
  ...templatesQuery(org.value),
  queryFn: async (): Promise<unknown[]> =>
    (await templateService.list({ org_identifier: org.value, skipAccessToast: true })).data ?? [],
  staleTime: (query) =>
    (query.state.data as unknown[] | undefined)?.length === 0
      ? EMPTY_LIST_STALE_TIME
      : NORMAL_STALE_TIME,
  enabled: templatesWanted.value,
  retry: false,
}));
// An empty list is how the Alerts list disables its New alert button; a failed read offers the rows.
const alertTemplatesMissing = () => {
  const answer = templatesAnswer.data.value;
  return Array.isArray(answer) && answer.length === 0;
};
// The rows wait for the first answer, so Enter in that window cannot open a list that disables them.
const alertTemplatesPending = () => templatesAnswer.isLoading.value;
// A leading verb (connect, add, make) is dropped when the noun after it finds something.
const intent = computed(() => intentTerm(query.value, fold));
const queryFor = <T extends Rankable>(items: T[]) =>
  intent.value.verb && rankMatches(items, intent.value.term, fold).length
    ? intent.value.term
    : query.value;
const listedPages = computed<PalettePage[]>(() => {
  void openVersion.value;
  const missing = alertTemplatesMissing() || alertTemplatesPending();
  return pages.value.filter((page) => !(page.needsTemplate && missing));
});
const pageQuery = computed(() => queryFor(listedPages.value));
// Ranked with the pages, so it sits where its name matches the query and trails an equal match.
const pageMatches = computed<PageEntry[]>(() =>
  rankMatches<PageEntry>([...listedPages.value, ...autobotPage.value], pageQuery.value, fold),
);
const pageCap = computed(() => rowLimit(pageMatches.value, pageQuery.value, fold, MATCHED_ROW_CAP));
const shownPages = computed(() => pageMatches.value.slice(0, pageCap.value));
// An option that opens a create form is a create pick, so it keeps the page's own state too.
const opensCreateForm = (route: unknown): route is RouteLocationRaw =>
  !!route &&
  typeof route === "object" &&
  (route as { query?: Record<string, unknown> }).query?.action === "add";
const pageEntries = computed<PageEntry[]>(() => {
  if (filtering.value) return [];
  const current = router.currentRoute.value;
  const listed = new Map(listedPages.value.map((page) => [page.id, page]));
  return shownPages.value.map((entry) => {
    const page = listed.get(entry.id);
    const shown =
      page?.topicSub && !page.sub && matchesTopic(page, pageQuery.value, fold)
        ? { ...entry, sub: page.topicSub }
        : entry;
    return opensCreateForm(shown.route)
      ? { ...shown, route: keepPageState(shown.route, current) }
      : shown;
  });
});
const actionRows = computed<Entry[]>(() => {
  void openVersion.value;
  const hosted = new Map(pages.value.map((p) => [p.id, p]));
  const typed = !!query.value.trim();
  const missing = alertTemplatesMissing();
  const pending = alertTemplatesPending();
  const stoodIn: CreationAction[] = [];
  const rows = CREATION_ACTIONS.flatMap((action) => {
    const host = hosted.get(action.page);
    if (!host || host.locked || host.licenseLocked) return [];
    if (action.onCallWrite && !canConfigureOnCall.value) return [];
    if (action.available && !action.available(store.state.zoConfig ?? {})) return [];
    // A page only the meta org shows hosts its create flow there too.
    const where = host.metaOrg ?? org.value;
    if (!router.hasRoute(action.routeName) || !(typed || action.core)) return [];
    if (action.needsTemplate && pending) return [];
    if (action.needsTemplate && missing) {
      stoodIn.push(action);
      return [];
    }
    const route = creationRoute(action.id, where, router.currentRoute.value);
    if (!host.metaOrg && isPaywalled(route)) return [];
    return [
      {
        id: `create:${action.id}`,
        name: action.label(t),
        route,
        icon: "add" as const,
        metaOrg: host.metaOrg,
        keywords: CREATE_INTENT[action.id],
      },
    ];
  });
  return withTemplateFirst(rows, stoodIn, hosted);
});
// Rows that need a template give way to one row that opens the template form, found by their words.
function withTemplateFirst(
  rows: Entry[],
  stoodIn: CreationAction[],
  hosted: Map<string, PalettePage>,
): Entry[] {
  const fallback = stoodIn[0] && fallbackFor(stoodIn[0]);
  const host = fallback ? hosted.get(fallback.page) : undefined;
  if (!fallback || !host || host.locked || host.licenseLocked) return rows;
  const id = `create:${fallback.id}`;
  const route = creationRoute(fallback.id, host.metaOrg ?? org.value, router.currentRoute.value);
  const words = [fallback, ...stoodIn].flatMap((action) => [
    String(action.label(t)),
    ...(CREATE_INTENT[action.id] ?? []),
  ]);
  const existing = rows.find((row) => row.id === id);
  const merged = {
    id,
    name: fallback.label(t),
    route: existing?.route ?? route,
    icon: "add" as const,
    metaOrg: host.metaOrg,
    sub: String(t(NEEDS_TEMPLATE_HINT)),
    keywords: words,
  };
  if (!host.metaOrg && isPaywalled(merged.route)) return rows;
  return existing ? rows.map((row) => (row === existing ? merged : row)) : [...rows, merged];
}
const rankedActions = computed<Entry[]>(() =>
  rankMatches(actionRows.value, queryFor(actionRows.value), fold),
);
const actionsNamed = computed(
  () => intent.value.verb && rankMatches(actionRows.value, intent.value.term, fold).length > 0,
);
const actionMatches = computed<Entry[]>(() =>
  rankedActions.value.slice(0, query.value.trim() ? MATCHED_ROW_CAP : undefined),
);
const actionEntries = computed(() => (filtering.value ? [] : actionMatches.value));
const FOLDERS_PER_MODULE = 3;
const FOLDER_ROW_CAP = 8;
// A module's folders are offered only where its list page is listed, unlocked and in this org.
const folderHosts = computed(() =>
  FOLDER_MODULES.flatMap((module) => {
    const host = pages.value.find((page) => page.id === module.page);
    return host && !host.locked && !host.licenseLocked && !host.metaOrg ? [{ module, host }] : [];
  }),
);
const foldersWanted = computed(
  () => props.open && !!org.value && !!query.value.trim() && !asking.value && !filtering.value,
);
const folderAnswers = useQueries({
  queries: () =>
    folderHosts.value.map(({ module }) => ({
      ...optionalFoldersQuery(org.value, module.type),
      enabled: foldersWanted.value,
    })),
});
// A name that starts with the text leads; the rest keep the order the server lists them in.
const folderEntries = computed<Entry[]>(() => {
  if (!foldersWanted.value) return [];
  const text = fold(query.value);
  const words = text.split(" ");
  const perModule = folderHosts.value.map(({ module, host }, index) => ({
    spare: "spare" in module,
    rows: (folderAnswers.value[index]?.data?.folders ?? [])
      .map((folder) => ({ folder, name: fold(folder.name) }))
      .filter(({ name }) => words.every((word) => name.includes(word)))
      .sort((a, b) => Number(b.name.startsWith(text)) - Number(a.name.startsWith(text)))
      .slice(0, FOLDERS_PER_MODULE)
      .map(({ folder }) => ({
        id: `folder:${module.key}:${folder.folderId}`,
        name: raw(folder.name),
        route: {
          name: module.route,
          query: { org_identifier: org.value, folder: folder.folderId },
        },
        icon: "folder" as const,
        sub: String(host.name),
      })),
  }));
  const lists = (spare: boolean) =>
    perModule.filter((module) => module.spare === spare).map((module) => module.rows);
  return [...takeTurns(lists(false)), ...takeTurns(lists(true))].slice(0, FOLDER_ROW_CAP);
});
// Every module with a match shows one before any shows a second, so a large module cannot crowd out the rest.
function takeTurns<T>(lists: T[][]): T[] {
  const rounds = Math.max(0, ...lists.map((list) => list.length));
  return Array.from({ length: rounds }, (_, round) =>
    lists.flatMap((list) => list.slice(round, round + 1)),
  ).flat();
}
// A page stays in Recent only while the palette still lists it, unlocked; `users` folds into the IAM row.
const recentPage = (name: string) =>
  pages.value.find((p) => p.id === `${name}:`) ??
  (name === "users" ? pages.value.find((p) => p.id === "iam:") : undefined);
const recentEntries = computed<Entry[]>(() =>
  !query.value.trim() && !filtering.value
    ? history.items.value.flatMap((item) => {
        const page = item.kind === "page" ? recentPage(item.id) : undefined;
        if (item.kind === "page" && (!page || page.locked)) return [];
        // A page only the meta org shows opens there, as its table row does.
        const route = recentVisitRoute(item, page?.metaOrg ?? org.value);
        const icon = item.kind === "page" ? (page?.icon ?? "history") : KIND_ICONS[item.kind];
        return route
          ? [
              {
                id: `recent:${item.kind}:${item.id}`,
                name: raw(item.name),
                route,
                icon,
                metaOrg: page?.metaOrg,
              },
            ]
          : [];
      })
    : [],
);
const groups = computed(() =>
  peerKinds.value
    .filter((kind) => !asking.value && (!filtering.value || picked.value.includes(kind)))
    .map((kind) => {
      const all = results.value?.hits.filter((hit) => hit.type === kind) ?? [];
      const source = results.value?.sources.find((s) => s.type === kind);
      const entries: Entry[] = all.slice(0, filtering.value ? undefined : 3).flatMap((hit) => {
        const route = resourceRoute(hit, org.value);
        return route
          ? [
              {
                id: `${kind}:${hit.id}`,
                name: raw(hit.name),
                route,
                icon: KIND_ICONS[kind],
                sub: hit.folder_name || hit.id,
              },
            ]
          : [];
      });
      return { kind, entries, source, capped: filtering.value && !!source?.has_more };
    })
    .filter((g) => g.entries.length || (!!g.source && retryable(g.source))),
);
const localGroups = computed(() =>
  (asking.value
    ? []
    : [
        { id: "recent", label: t("commandPalette.recent"), entries: recentEntries.value },
        { id: "pages", label: t("commandPalette.pages"), entries: pageEntries.value },
        { id: "folders", label: t("commandPalette.folders"), entries: folderEntries.value },
        { id: "actions", label: t("commandPalette.actions"), entries: actionEntries.value },
      ]
  )
    .filter((g) => g.entries.length)
    // A verb of intent (make, add) asks for a create action, so those come first.
    .sort(
      (a, b) =>
        Number(actionsNamed.value && b.id === "actions") -
        Number(actionsNamed.value && a.id === "actions"),
    ),
);
const found = computed(() => [
  ...localGroups.value.map((g) => g.entries),
  ...groups.value.map((g) => g.entries),
]);
// Offline there is no remote answer to wait for, so the local sections alone decide.
const noMatches = computed(
  () =>
    !asking.value &&
    !pagesLoading.value &&
    !found.value.some((list) => list.length) &&
    (offline.value || (!search.pending.value && !search.error.value && !incomplete.value)),
);
// A question that matches nothing still has somewhere to go.
const askShown = computed(
  () =>
    asking.value ||
    (autobotAvailable.value && hasQuery.value && (noMatches.value || isQuestion(query.value))),
);
const askText = computed(() => autobotQuestion.value ?? query.value.trim());
// Display order, one list per section, for the arrow and page keys.
const sections = computed<Row[][]>(() =>
  askShown.value ? [[ASK_ROW], ...found.value] : found.value,
);
const entries = computed(() => sections.value.flat());
const optionId = (entry: Row) => `command-palette-option-${encodeURIComponent(entry.id)}`;
const activeId = computed(() => {
  const entry = entries.value.find((entry) => entry.id === activeKey.value);
  return entry ? optionId(entry) : undefined;
});
const incomplete = computed(() => search.data.value?.sources.some(retryable));
const { isMobile } = useBreakpoint();
// Phones get no key hints, so their footer appears only to offer a retry.
const showFooter = computed(() => !isMobile.value || !!search.error.value || !!incomplete.value);

// The last answer for this query keeps the counts on screen while the next keystroke is debounced.
const counted = ref<ResourceSearchResponse | null>(null);
const hasQuery = computed(() => !asking.value && !!query.value.trim());
watch(
  () => search.data.value,
  (data) => {
    if (data && hasQuery.value) counted.value = data;
  },
);
watch([hasQuery, org, subject], () => {
  if (!hasQuery.value) counted.value = null;
});
// Between keystrokes the last answer stays up, narrowed to the new text, so the list never empties and refills.
const held = ref<ResourceSearchResponse | null>(null);
watch(
  () => search.data.value,
  (data) => {
    if (data) held.value = data;
  },
);
watch([org, subject], () => {
  held.value = null;
});
const results = computed<ResourceSearchResponse | undefined>(() => {
  if (search.data.value) return search.data.value;
  if (!held.value || search.error.value || (!hasQuery.value && !filtering.value)) return undefined;
  const text = fold(query.value.trim());
  const hits =
    !text && query.value.trim()
      ? []
      : held.value.hits.filter((hit) =>
          fold(`${hit.name} ${hit.id} ${hit.folder_name ?? ""}`).includes(text),
        );
  return { ...held.value, hits };
});
// Placeholder rows keep the place of an answer when there is nothing visible to hold, even after an earlier answer.
const awaitingFirst = computed(
  () =>
    (hasQuery.value || filtering.value) &&
    search.pending.value &&
    (!results.value || !found.value.some((list) => list.length)),
);
function kindCount(kind: ResourceKind) {
  const source = counted.value?.sources.find((s) => s.type === kind);
  if (!counted.value || !source || source.status === "unavailable") return null;
  const found = counted.value.hits.filter((hit) => hit.type === kind).length;
  return { found, more: !!source.has_more };
}
const countLabel = (count: { found: number; more: boolean } | null) =>
  count ? (count.more ? raw(`${count.found}+`) : count.found) : "—";
const typeChips = computed<StatItem[]>(() => {
  const counts = peerKinds.value.map((kind) => ({ kind, count: kindCount(kind) }));
  const known = counts.flatMap(({ count }) => (count ? [count] : []));
  const local = shownPages.value.length + actionMatches.value.length + folderEntries.value.length;
  const total = known.length
    ? {
        found: known.reduce((sum, count) => sum + count.found, local),
        more:
          known.some((count) => count.more) ||
          pageMatches.value.length > pageCap.value ||
          rankedActions.value.length > actionMatches.value.length,
      }
    : null;
  return [
    {
      key: "all",
      label: t("commandPalette.allTypes"),
      value: countLabel(total),
      dataTest: "command-type-all",
    },
    ...counts.map(({ kind, count }) => ({
      key: kind,
      label: t(KIND_LABELS[kind]),
      icon: KIND_ICONS[kind],
      value: countLabel(count),
      dataTest: `command-type-${kind}`,
    })),
  ];
});

// Kept in pick order, so Backspace drops the latest pick; result groups keep their own order.
function setTypes(keys: string[]) {
  picked.value = keys.flatMap((key) => peerKinds.value.filter((kind) => kind === key));
}
const inputElement = () =>
  document.querySelector<HTMLInputElement>('input[aria-controls="command-palette-results"]');
function activate(entry: Row | undefined) {
  if (!entry) return;
  activeKey.value = entry.id;
  document.getElementById(optionId(entry))?.scrollIntoView({ block: "nearest" });
}
function step(direction: 1 | -1) {
  const rows = entries.value;
  const count = rows.length;
  if (!count) return;
  const index = rows.findIndex((entry) => entry.id === activeKey.value);
  const start = index < 0 ? (direction === 1 ? -1 : 0) : index;
  activate(rows[(start + direction + count) % count]);
  chosen.value = true;
}
function jumpSection(direction: 1 | -1) {
  const lists = sections.value.filter((list) => list.length);
  if (!lists.length) return;
  const current = lists.findIndex((list) => list.some((entry) => entry.id === activeKey.value));
  const atStart = current >= 0 && lists[current][0].id === activeKey.value;
  const target =
    direction === 1
      ? Math.min(current + 1, lists.length - 1)
      : Math.max(atStart || current < 0 ? current - 1 : current, 0);
  activate(lists[target][0]);
  chosen.value = true;
}
function openActive(newTab: boolean) {
  const option = activeId.value ? document.getElementById(activeId.value) : null;
  if (!option) return;
  const href = option.getAttribute("href");
  if (!newTab) option.click();
  else if (href) window.open(href, "_blank", "noopener");
}
const isPlain = (event: KeyboardEvent) =>
  !event.altKey && !event.shiftKey && !event.metaKey && !event.ctrlKey;
const isTyping = (event: KeyboardEvent) =>
  event.key.length === 1 && event.key !== " " && !event.altKey && !event.metaKey && !event.ctrlKey;
// The keys the search field and the focused result list share.
function onNavigationKey(event: KeyboardEvent) {
  if ((event.key === "ArrowDown" || event.key === "ArrowUp") && isPlain(event)) {
    event.preventDefault();
    step(event.key === "ArrowDown" ? 1 : -1);
  } else if ((event.key === "PageDown" || event.key === "PageUp") && isPlain(event)) {
    event.preventDefault();
    jumpSection(event.key === "PageDown" ? 1 : -1);
  } else if (event.key === "Enter" && activeId.value) {
    event.preventDefault();
    openActive(event.metaKey || event.ctrlKey);
  } else return false;
  return true;
}
function onKeydown(event: KeyboardEvent) {
  if (event.isComposing || !["INPUT", "TEXTAREA"].includes((event.target as HTMLElement)?.tagName))
    return;
  if (onNavigationKey(event)) return;
  if (event.key === "Backspace" && isPlain(event) && !query.value && filtering.value) {
    event.preventDefault();
    picked.value = picked.value.slice(0, -1);
  }
}
const resultsRef = ref<HTMLElement | null>(null);
const typesRef = ref<HTMLElement | null>(null);
const firstEntry = computed(() => entries.value[0]);
function focusResults() {
  if (!firstEntry.value || !resultsRef.value) return inputElement()?.focus();
  resultsRef.value.focus({ preventScroll: true });
  activate(entries.value.find((entry) => entry.id === activeKey.value) ?? firstEntry.value);
}
// The chips sit between the search field (↑) and the results (↓); Space and Enter toggle a chip.
function onTypesKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
  if (event.key === "ArrowDown") {
    event.preventDefault();
    focusResults();
  } else if (event.key === "ArrowUp" || isTyping(event)) {
    if (event.key === "ArrowUp") event.preventDefault();
    inputElement()?.focus();
  }
}
// From the list, ↑ on the first row climbs back to the chips and typing goes on in the search field.
function onResultsKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.target !== event.currentTarget) return;
  if (event.key === "ArrowUp" && isPlain(event) && activeKey.value === firstEntry.value?.id) {
    event.preventDefault();
    typesRef.value?.querySelector<HTMLElement>('button[tabindex="0"]')?.focus();
  } else if (!onNavigationKey(event) && (isTyping(event) || event.key === "Backspace")) {
    inputElement()?.focus();
  }
}
// Not mouseenter: it also fires when scrolling or a resize moves rows under a still pointer.
function hover(entry: Row) {
  activeKey.value = entry.id;
  chosen.value = true;
}
async function navigate(
  event: MouseEvent,
  action: (_event?: MouseEvent) => Promise<void | NavigationFailure>,
  route: RouteLocationRaw | null = null,
) {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)
    return;
  markStreamPick(route);
  const failure = await action(event);
  // The page reads the pick while the navigation settles, so it ends with this task.
  setTimeout(() => markStreamPick(null));
  if (!failure || isNavigationFailure(failure, NavigationFailureType.duplicated))
    emit("update:open", false);
}
// The palette leaves first, so the unsaved-changes and assistant prompts of the switch are not stacked on it.
async function openInMetaOrg(event: MouseEvent, entry: Entry) {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)
    return;
  event.preventDefault();
  const target = (store.state.organizations ?? []).find(
    (candidate: { identifier?: string }) => candidate.identifier === entry.metaOrg,
  );
  if (!target) return;
  emit("update:open", false);
  await switchOrganizationConfirmed(
    { store, router, resetStreams },
    toOrganizationOption(target, store.state.userInfo?.email ?? ""),
    entry.route,
    { followTarget: true },
  );
}
// The chat's composer takes focus only once no modal is up, so the ask waits for the palette to leave.
let pendingAsk: string | null = null;
function askAutobot(text = askText.value) {
  pendingAsk = text;
  emit("update:open", false);
}
watch(resultsRef, (el) => {
  if (el || pendingAsk === null) return;
  const text = pendingAsk;
  pendingAsk = null;
  const entry = { entryKind: "go_to_palette", entryVerb: "ask", objectKind: "none" } as const;
  void import("@/composables/assistant").then(({ openAssistant }) =>
    openAssistant(
      text
        ? { ...entry, intent: "stage", thread: "new", payload: { chips: [], text } }
        : { ...entry, intent: "open", thread: "current" },
    ),
  );
});
watch(
  () => props.open,
  (open) => {
    if (open) {
      pendingAsk = null;
      query.value = "";
      picked.value = [];
      activeKey.value = null;
      chosen.value = false;
      openVersion.value += 1;
      held.value = null;
    }
  },
);
// New text can leave the rows unchanged (the Ask row while a question is typed), so the entries watch may not fire.
watch([query, () => picked.value.join(","), org, subject], () => {
  chosen.value = false;
  activeKey.value = firstEntry.value?.id ?? null;
});
// The first row stays highlighted as results change, until the keyboard or pointer picks another.
watch(
  entries,
  (items) => {
    if (!chosen.value || !items.some((entry) => entry.id === activeKey.value))
      activeKey.value = items[0]?.id ?? null;
  },
  { immediate: true },
);
const updateOnline = () => {
  offline.value = !navigator.onLine;
};
onMounted(() => {
  window.addEventListener("online", updateOnline);
  window.addEventListener("offline", updateOnline);
});
onScopeDispose(() => {
  window.removeEventListener("online", updateOnline);
  window.removeEventListener("offline", updateOnline);
});
</script>

<template>
  <ODialog
    :open="open"
    :ariaTitle="t('commandPalette.title')"
    size="md"
    :show-close="false"
    data-test="command-palette"
    @update:open="emit('update:open', $event)"
  >
    <div class="flex min-w-0 flex-col gap-3">
      <OSearchInput
        v-model="query"
        size="md"
        :placeholder="t('commandPalette.placeholder')"
        role="combobox"
        autocomplete="off"
        aria-haspopup="listbox"
        aria-autocomplete="list"
        :aria-expanded="open"
        aria-controls="command-palette-results"
        :aria-activedescendant="activeId"
        data-test="command-palette-input"
        @keydown="onKeydown"
      />
      <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- only handles arrow keys from the type chips inside, which hold the focus -->
      <div
        v-if="peerKinds.length"
        ref="typesRef"
        class="flex min-w-0"
        data-test="command-palette-types"
        @keydown="onTypesKeydown"
      >
        <OStatStrip
          :items="typeChips"
          selectable
          multiple
          compact
          dense
          roving
          :row="false"
          :hide-values="!hasQuery"
          :loading="hasQuery && search.pending.value && !counted"
          :reset-key="hasQuery ? 1 : 0"
          :selected-keys="picked"
          default-key="all"
          :quiet-default="false"
          @update:selected-keys="setTypes"
        />
      </div>
      <OText v-if="offline" role="status" variant="meta">{{ t("commandPalette.offline") }}</OText>
      <OText v-if="history.storageFailed.value" role="status" variant="meta">{{
        t("commandPalette.historyStorageUnavailable")
      }}</OText>
      <!-- eslint-disable-next-line vuejs-accessibility/interactive-supports-focus -- the bound tabindex makes the list focusable once it has rows -->
      <div
        id="command-palette-results"
        ref="resultsRef"
        role="listbox"
        :tabindex="firstEntry ? 0 : -1"
        :aria-label="t('commandPalette.title')"
        :aria-activedescendant="activeId"
        class="-mx-1 flex h-[min(26rem,55vh)] min-h-0 [scrollbar-gutter:stable] flex-col gap-3 overflow-y-auto px-1 outline-none"
        data-test="command-palette-results"
        @keydown="onResultsKeydown"
      >
        <OListboxOption
          v-if="askShown"
          :id="optionId(ASK_ROW)"
          icon="assistant-spark"
          :highlighted="optionId(ASK_ROW) === activeId"
          data-test="command-entry-ask-autobot"
          @pointermove="hover(ASK_ROW)"
          @select="askAutobot()"
          >{{
            askText
              ? t("commandPalette.askAutobot", { question: raw(askText) })
              : t("brand.askAutobot")
          }}</OListboxOption
        >
        <section
          v-for="group in localGroups"
          :key="group.id"
          :aria-label="group.label"
          role="group"
          class="flex flex-col"
        >
          <div class="flex h-7 shrink-0 items-center justify-between gap-2 ps-2">
            <OText variant="meta"
              >{{ group.label
              }}<template v-if="group.id === 'recent'">
                · {{ t("commandPalette.localHistory") }}</template
              ></OText
            ><OButton
              v-if="group.id === 'recent'"
              size="xs"
              variant="ghost"
              data-test="command-clear-recent"
              @click="history.clear()"
              >{{ t("commandPalette.clearRecent") }}</OButton
            >
          </div>
          <template v-for="entry in group.entries" :key="entry.id">
            <OListboxOption
              v-if="entry.route === null"
              :id="optionId(entry)"
              :icon="entry.icon"
              :highlighted="optionId(entry) === activeId"
              :data-test="`command-entry-${entry.id}`"
              @pointermove="hover(entry)"
              @select="askAutobot('')"
              >{{ entry.name }}</OListboxOption
            >
            <RouterLink v-else :to="entry.route" custom v-slot="{ href, navigate: go }">
              <OListboxOption
                :id="optionId(entry)"
                :href="href"
                :icon="entry.icon"
                :highlighted="optionId(entry) === activeId"
                :data-test="`command-entry-${entry.id}`"
                @pointermove="hover(entry)"
                @select="
                  entry.metaOrg ? openInMetaOrg($event, entry) : navigate($event, go, entry.route)
                "
                >{{ entry.name }}
                <template v-if="metaText(entry)" #meta>{{ metaText(entry) }}</template>
                <template v-if="entry.locked || entry.licenseLocked" #trailing>
                  <OIcon name="lock" size="xs" />
                </template>
              </OListboxOption>
            </RouterLink>
          </template>
        </section>
        <section
          v-for="group in groups"
          :key="group.kind"
          :aria-label="t(KIND_LABELS[group.kind])"
          role="group"
          class="flex flex-col"
        >
          <div class="flex h-7 shrink-0 items-center ps-2">
            <OText variant="meta">{{ t(KIND_LABELS[group.kind]) }}</OText>
          </div>
          <RouterLink
            v-for="entry in group.entries"
            :key="entry.id"
            :to="entry.route"
            custom
            v-slot="{ href, navigate: go }"
          >
            <OListboxOption
              :id="optionId(entry)"
              :href="href"
              :icon="entry.icon"
              :highlighted="optionId(entry) === activeId"
              :data-test="`command-entry-${entry.id}`"
              @pointermove="hover(entry)"
              @select="navigate($event, go, entry.route)"
              >{{ entry.name }}
              <template v-if="entry.sub" #meta>{{ entry.sub }}</template>
            </OListboxOption>
          </RouterLink>
          <OText
            v-if="group.source?.status !== 'complete'"
            variant="meta"
            role="status"
            class="ps-2 pt-1"
            >{{
              group.source?.reason === "loading"
                ? t("commandPalette.loading")
                : group.source?.status === "partial"
                  ? t("commandPalette.partial")
                  : t("commandPalette.sourceUnavailable")
            }}</OText
          >
          <OText
            v-else-if="group.capped"
            variant="meta"
            class="ps-2 pt-1"
            data-test="command-palette-capped"
            >{{
              t("commandPalette.capped", { count: group.entries.length }, group.entries.length)
            }}</OText
          >
        </section>
        <OText
          v-if="pagesLoading"
          variant="meta"
          role="status"
          class="ps-2"
          data-test="command-palette-pages-loading"
          >{{ t("commandPalette.pagesLoading") }}</OText
        >
        <section
          v-if="awaitingFirst || pagesLoading"
          aria-hidden="true"
          class="flex flex-col"
          data-test="command-palette-searching"
        >
          <div class="flex h-7 shrink-0 items-center ps-2">
            <OSkeleton type="text" class="h-2.5 w-16" />
          </div>
          <div
            v-for="width in ['w-2/5', 'w-1/3', 'w-1/2', 'w-1/4']"
            :key="width"
            class="flex h-8 shrink-0 items-center gap-2 px-2"
          >
            <OSkeleton class="size-4 shrink-0" />
            <OSkeleton type="text" class="h-3" :class="width" />
          </div>
        </section>
        <OEmptyState
          v-if="noMatches"
          size="inline"
          class="my-auto"
          :title="hasQuery || filtering ? t('common.noMatches') : t('commandPalette.emptyHelp')"
        />
      </div>
    </div>
    <template v-if="showFooter" #footer>
      <!-- Fixed height: a status or Retry arriving with results must not move the dialog's edge. -->
      <div class="flex h-7 items-center gap-3" data-test="command-palette-footer">
        <div
          v-if="!search.error.value"
          class="flex min-w-0 items-center gap-x-3 max-md:hidden"
          data-test="command-palette-hints"
        >
          <span class="flex items-center gap-1.5">
            <OShortcut :keys="['up', 'down']" />
            <OText variant="meta">{{ t("commandPalette.hintNavigate") }}</OText>
          </span>
          <span class="flex items-center gap-1.5">
            <OShortcut keys="enter" />
            <OText variant="meta">{{ t("commandPalette.hintOpen") }}</OText>
          </span>
          <span class="flex items-center gap-1.5">
            <OShortcut keys="ctrl+enter" />
            <OText variant="meta">{{ t("commandPalette.hintNewTab") }}</OText>
          </span>
          <span class="flex items-center gap-1.5">
            <OShortcut keys="tab" />
            <OText variant="meta">{{ t("commandPalette.hintTypes") }}</OText>
          </span>
          <span class="flex items-center gap-1.5">
            <OShortcut keys="escape" />
            <OText variant="meta">{{ t("commandPalette.hintClose") }}</OText>
          </span>
        </div>
        <div class="ms-auto flex shrink-0 items-center gap-2" role="status">
          <OText v-if="search.pending.value" variant="meta" data-test="command-search-loading">{{
            t("commandPalette.loading")
          }}</OText>
          <template v-else-if="search.error.value">
            <OText variant="meta">{{ t("commandPalette.failed") }}</OText>
            <OButton
              variant="outline"
              size="xs"
              data-test="command-palette-retry"
              @click="incomplete ? search.retryFailed() : search.refetch()"
              >{{ t("common.retry") }}</OButton
            >
          </template>
          <!-- The failed types are named in the list, so a partial answer keeps the hints and offers only Retry. -->
          <OButton
            v-else-if="incomplete"
            variant="outline"
            size="xs"
            data-test="command-palette-retry"
            @click="search.retryFailed()"
            ><span class="sr-only">{{ t("commandPalette.partial") }}</span
            >{{ t("common.retry") }}<OTooltip :content="t('commandPalette.partial')"
          /></OButton>
        </div>
      </div>
    </template>
  </ODialog>
</template>

import type { RouteLocationRaw, Router } from "vue-router";
import type { I18nKey, I18nText, TranslateFn } from "@/types/i18n";
import { raw } from "@/types/i18n";
import type { NavGateContext, NavItem, SubnavChild } from "@/lib/core/Navbar/ONavbar.types";
import { groupNavLinks } from "@/lib/core/Navbar/navGroups";
import { visibleNavChildren } from "@/lib/core/Navbar/navVisibility";
import { isGateOpen } from "@/lib/core/Navbar/useNavGateContext";
import { iconRegistry, type IconName } from "@/lib/core/Icon/OIcon.icons";
import type { FeatureGateContext } from "@/utils/enterpriseFeatures";
import type { SectionAccess } from "@/utils/sectionAccess";
import { newPaletteIntent } from "@/utils/paletteIntent";
import { securityNavLinks } from "@/utils/security/nav";
import { solutionModeForPath } from "@/utils/security/solutionMode";
import { pinnedHomeFor, type HomeDashboard } from "@/composables/useHomeDashboard";
import { OPTION_ROWS } from "./optionRows";
import { applyIntent } from "./searchIntent";
import {
  PAGE_PARENTS,
  PAGE_TABLE,
  REDIRECTING_LANDINGS,
  homeDashboardSpec,
  type PageParent,
  type PageParentKey,
  type PageSpec,
  type PaletteEnv,
  type PaletteRoute,
} from "./pageTable";

export interface PalettePage {
  id: string;
  /** The full row label, `Parent › Child` for a page under a parent. */
  name: I18nText;
  route: RouteLocationRaw;
  icon: IconName;
  locked?: boolean;
  licenseLocked?: boolean;
  /** Why the row is locked, read out to screen readers next to the lock icon. */
  lockedMessage?: I18nText;
  /** Identifier of the meta org this row opens in, when the selected org cannot show the page. */
  metaOrg?: string;
  /** The child part of the label, which ranks ahead of the parent part. */
  leaf?: string;
  /** Titles of the sections the row belongs to; a typed section name ranks its rail row first. */
  sections?: string[];
  /** The row comes from the palette-only table, not the rail. */
  table?: boolean;
  /** Extra match text that ranks after the label. */
  keywords?: string[];
  /** The host's parent, shown beside a row that opens a choice inside a page. */
  sub?: string;
  /** A query that equals one of these lists this row with its siblings. */
  topics?: string[];
  /** Shown as the sub text while the query is one of the row's topics. */
  topicSub?: string;
  /** Hidden while the org has no alert template, as its host list's create button is disabled. */
  needsTemplate?: boolean;
}

/** An ingestion integration the palette can open, from the ingestion search index. */
export interface IntegrationPage {
  name: string;
  label: I18nText;
  keywords: string[];
}

export interface PaletteTable {
  env: PaletteEnv;
  integrations?: IntegrationPage[];
  /** True for a destination an expired cloud trial redirects to the plans page. */
  isPaywalled?: (_to: RouteLocationRaw) => boolean;
  /** The org's pinned home dashboard; read from the shared Home state when omitted. */
  homeDashboard?: HomeDashboard | null;
}

interface PageDraft {
  route: PaletteRoute;
  label: I18nText;
  leaf?: string;
  sections?: string[];
  table?: boolean;
  icon: string;
  locked?: boolean;
  licenseLocked?: boolean;
  lockedMessage?: I18nText;
  keywords?: string[];
  metaOrg?: string;
  sub?: string;
  topics?: string[];
  needsTemplate?: boolean;
  intent?: boolean;
  /** The license feature behind a lock, named in the reason shown for it. */
  feature?: string;
}

interface TableDraft extends PageDraft {
  aliasOf?: string;
}

// The Security rail's own route names, taken from the rail so the two cannot drift.
const SECURITY_NAMES = new Set(
  securityNavLinks((key) => key as unknown as I18nText).map((l) => l.name),
);
const SECURITY_PARENTS = new Set<PageParentKey>(["securityContent", "securityIntel"]);
const SEPARATOR = " › ";
const UPGRADE_ROUTE = "enterpriseFeatures";
const joinLabel = (parent: string, leaf: string) => `${parent}${SEPARATOR}${leaf}`;

function isIcon(value: string): value is IconName {
  return value in iconRegistry;
}

/** `name:` for a plain page, `name:<tab>` for a `?tab=` view, else every selector, so none collide. */
export function pageId({ name, params = {}, query = {} }: PaletteRoute): string {
  const keys = Object.keys(query).sort();
  const parts =
    keys.length === 1 && keys[0] === "tab"
      ? [query.tab]
      : [
          ...keys.map((key) => `${key}=${query[key]}`),
          ...Object.keys(params)
            .sort()
            .map((key) => `:${key}=${params[key]}`),
        ];
  return `${name}:${parts.join("&")}`;
}

function locate(route: PaletteRoute, org: string, intent = false): RouteLocationRaw {
  return {
    name: route.name,
    ...(route.params ? { params: route.params } : {}),
    query: {
      org_identifier: org,
      ...route.query,
      ...(intent ? { palette_intent: newPaletteIntent() } : {}),
    },
  };
}

/** The reason a lock gives, worded as the rail words it for the same lock. */
function lockReason(t: TranslateFn, { zoConfig, featureContext, draft }: LockSource): I18nText {
  if (!draft.feature) return t("featureLock.bannerMessageGeneric");
  const feature = raw(zoConfig?.feature_names?.[draft.feature] ?? draft.feature);
  return draft.licenseLocked && (featureContext.isEnterprise || featureContext.isCloud)
    ? t("featureLock.headerLocked", { feature })
    : t("featureLock.availableInEnterprise", { feature });
}

interface LockSource {
  zoConfig?: Record<string, any>;
  featureContext: FeatureGateContext;
  draft: PageDraft;
}

/** An access rule that allows the row still carries an empty message; it is no reason. */
const spoken = (message: I18nText | undefined) =>
  message && String(message) ? message : undefined;

function resolvable(router: Router, location: RouteLocationRaw) {
  try {
    return router.resolve(location);
  } catch {
    return null;
  }
}

export function palettePages(
  links: NavItem[],
  flat: boolean,
  context: NavGateContext,
  featureContext: FeatureGateContext,
  router: Router,
  org: string,
  t: TranslateFn,
  table?: PaletteTable,
): PalettePage[] {
  const pages = new Map<string, PalettePage>();
  const securityLinks = links.filter((item) => SECURITY_NAMES.has(item.name));
  const railLinks = links.filter((item) => !SECURITY_NAMES.has(item.name));
  // Rows of the other product, which then read as `Product › Page`.
  const otherProduct = new Map<string, "security" | "observability">();
  const add = (draft: PageDraft) => {
    const { route, label, leaf, sections, table: fromTable, icon, keywords, metaOrg } = draft;
    const { sub, topics, needsTemplate } = draft;
    if (!router.hasRoute(route.name) || context.hiddenMenus.has(route.name)) return;
    const location = locate(route, metaOrg ?? org, draft.intent);
    const resolved = resolvable(router, location);
    if (!resolved) return;
    const id = pageId(route);
    const product = productOf(route.name, resolved.path);
    if (product === "security" && !flat) otherProduct.set(id, "security");
    if (product === "observability" && flat && railLinks.length)
      otherProduct.set(id, "observability");
    const named = isIcon(icon) ? icon : "search";
    // A row the expired trial would bounce to the plans page is shown locked, as the rail mutes it.
    const paywalled = !metaOrg && !!table?.isPaywalled?.(location);
    // An edition lock opens the upgrade page, as the rail does, in any org: the lock is cluster-wide.
    const upgrade = draft.locked && !paywalled && router.hasRoute(UPGRADE_ROUTE);
    pages.set(id, {
      id,
      name: label,
      route: upgrade ? locate({ name: UPGRADE_ROUTE }, org) : location,
      icon: named,
      leaf,
      sections,
      table: fromTable,
      locked: draft.locked || paywalled || undefined,
      licenseLocked: draft.licenseLocked,
      lockedMessage: paywalled
        ? t("menu.trialPageNeedsPlan", { page: label })
        : (draft.lockedMessage ??
          (draft.locked || draft.licenseLocked
            ? lockReason(t, { zoConfig: table?.env.zoConfig, featureContext, draft })
            : undefined)),
      keywords,
      metaOrg: upgrade ? undefined : metaOrg,
      sub,
      topics,
      needsTemplate,
    });
  };
  const securityEntries = securityLinks.map((item) => ({ type: "link" as const, item }));
  const railEntries = railLinks.length
    ? groupNavLinks(railLinks, t, (gate) => isGateOpen(context, gate))
    : [];
  const entries = flat
    ? [...securityEntries, ...railEntries]
    : [...railEntries, ...securityEntries];
  for (const entry of entries) {
    if (entry.type !== "group" && !entry.item.hide && entry.item.display !== false)
      add({
        route: { name: entry.item.name },
        label: entry.item.title,
        icon: entry.item.icon,
        locked: entry.item.locked,
        licenseLocked: entry.item.licenseLocked,
        lockedMessage: entry.item.lockedMessage,
      });
    if (entry.type === "link") continue;
    const parent = entry.type === "group" ? entry.title : entry.item.title;
    for (const child of visibleNavChildren(entry.children, context, featureContext, (name) =>
      router.hasRoute(name),
    )) {
      // A child rides on its rail link, so it follows that link's own `display` rule too.
      const host = child.requires ? links.find((l) => l.name === child.requires) : undefined;
      if (host && (host.hide || host.display === false)) continue;
      const leaf = child.title ? raw(child.title) : t(child.titleKey);
      // The default tab of a page already listed is the same destination.
      const landing = pages.get(pageId({ name: child.name }));
      if (child.defaultForRoute && landing) {
        landing.keywords = [...(landing.keywords ?? []), leaf];
        continue;
      }
      add({
        route: { name: child.name, ...(child.tab ? { query: { tab: child.tab } } : {}) },
        label: raw(joinLabel(parent, leaf)),
        leaf,
        sections: [parent],
        icon: child.icon,
        locked: child.locked,
        licenseLocked: child.licenseLocked,
        lockedMessage: child.lockedMessage,
        feature: child.feature,
      });
    }
  }
  if (table && (flat || links.length)) {
    if (flat) addFlatLandings(add, context, table.env, t, railLinks);
    for (const draft of tableDrafts(table, links, flat, context, featureContext, router, org, t)) {
      const target = draft.aliasOf ? pages.get(draft.aliasOf) : undefined;
      if (target) target.keywords = [...(target.keywords ?? []), draft.leaf ?? draft.label];
      else if (!draft.aliasOf) add(draft);
    }
    markLandings(pages, t);
    foldRedirectingLandings(pages);
    for (const draft of optionDrafts(pages, table.env, t)) add(draft);
    applyIntent(pages, t);
    nameProducts(pages, otherProduct, t);
  }
  return [...pages.values()];
}

/** Whether a route belongs to the Security product, to Observability, or opens in either mode. */
function productOf(name: string, path: string): "security" | "observability" | "shared" {
  if (SECURITY_NAMES.has(name)) return "security";
  const shared =
    solutionModeForPath(path, "security") !== solutionModeForPath(path, "observability");
  return shared ? "shared" : "observability";
}

/** A rail row that only redirects to another page folds into it, keeping the words people typed for it. */
function foldRedirectingLandings(pages: Map<string, PalettePage>) {
  for (const [from, to] of Object.entries(REDIRECTING_LANDINGS)) {
    const source = pages.get(from);
    const target = pages.get(to);
    if (!source || !target) continue;
    target.keywords = [...(target.keywords ?? []), ...(source.keywords ?? [])];
    target.sections = [...new Set([...(target.sections ?? []), ...(source.sections ?? [])])];
    pages.delete(from);
  }
}

/** The other product's pages carry its name, so `Alerts` in Security mode is never read as the observability list. */
function nameProducts(
  pages: Map<string, PalettePage>,
  products: Map<string, "security" | "observability">,
  t: TranslateFn,
) {
  for (const [id, product] of products) {
    const page = pages.get(id);
    if (!page) continue;
    const title = String(t(`solutionSwitcher.${product}.label`));
    page.leaf ??= String(page.name);
    page.name = raw(joinLabel(title, String(page.name)));
    page.sections = [...(page.sections ?? []), title];
  }
}

/** The pages the Security rail shares with the observability one, which it has no link for. */
const FLAT_PARENTS: Partial<Record<PageParentKey, IconName>> = {
  home: "home",
  settings: "settings",
  iam: "manage-accounts",
};

/** Security mode lists no Home, Settings or IAM link, so each shared parent gets a row of its own. */
function addFlatLandings(
  add: (_draft: PageDraft) => void,
  context: NavGateContext,
  env: PaletteEnv,
  t: TranslateFn,
  railLinks: NavItem[],
) {
  for (const [key, icon] of Object.entries(FLAT_PARENTS) as [PageParentKey, IconName][]) {
    const parent: PageParent = PAGE_PARENTS[key];
    if (!parent.requires || context.hiddenMenus.has(parent.requires)) continue;
    // With the observability rail in the list, its own row already stands for the parent.
    if (railLinks.some((link) => link.name === parent.requires)) continue;
    if (key === "iam" && !env.adminKnown) continue;
    const title = parentTitle(parent, t);
    add({ route: { name: parent.requires }, label: title, sections: [title], icon });
  }
}

/** The rail row that opens a table parent answers to the parent's title, so `alerts` lands on the list. */
function markLandings(pages: Map<string, PalettePage>, t: TranslateFn) {
  for (const parent of Object.values<PageParent>(PAGE_PARENTS)) {
    const route = parent.landing ?? parent.requires ?? parent.hiddenBy?.[0];
    const landing = route ? pages.get(pageId({ name: route })) : undefined;
    const title = parentTitle(parent, t);
    if (landing && !landing.sections?.includes(title))
      landing.sections = [...(landing.sections ?? []), title];
  }
}

/** Each option of a listed host page, opened through the query that page reads and gated as the page is. */
function optionDrafts(
  pages: Map<string, PalettePage>,
  env: PaletteEnv,
  t: TranslateFn,
): PageDraft[] {
  return OPTION_ROWS.flatMap((option) => {
    const host = pages.get(option.host);
    if (!host) return [];
    let access = option.when?.(env, host);
    let metaOrg = host.metaOrg;
    if (option.inMeta && !metaOrg && access?.visible === false && env.meta) {
      const away = option.when?.(env.meta.env, host);
      if (away?.visible !== false) [access, metaOrg] = [away, env.meta.org];
    }
    if (access?.visible === false) return [];
    const title = String(host.name);
    const hostLeaf = host.leaf && title.endsWith(`${SEPARATOR}${host.leaf}`) ? host.leaf : title;
    const parent = title.slice(0, title.length - hostLeaf.length - SEPARATOR.length);
    const leaf = option.label(t);
    return [
      {
        route: {
          name: option.route ?? String((host.route as { name: string }).name),
          query: option.query,
        },
        label: raw(joinLabel(option.create ? String(t(option.create)) : hostLeaf, leaf)),
        leaf,
        table: true,
        icon: host.icon,
        locked: host.locked || access?.locked || undefined,
        licenseLocked: host.licenseLocked || access?.licenseLocked || undefined,
        lockedMessage: host.lockedMessage ?? access?.lockedMessage,
        feature: access?.feature,
        keywords: option.keywords,
        metaOrg,
        sub: parent && hostLeaf !== title ? parent : undefined,
        topics: option.topics,
        needsTemplate: option.needsTemplate,
        intent: option.intent,
      },
    ];
  });
}

function parentTitle(parent: PageParent, t: TranslateFn) {
  return parent.literal ? raw(parent.literal) : t(parent.titleKey as I18nKey);
}

/** The palette-only table's rows that pass the gates the destination page applies. */
function tableDrafts(
  table: PaletteTable,
  links: NavItem[],
  flat: boolean,
  context: NavGateContext,
  featureContext: FeatureGateContext,
  router: Router,
  org: string,
  t: TranslateFn,
): TableDraft[] {
  const present = new Map(links.map((link) => [link.name, link]));
  const bareSecurity = flat && !links.some((link) => !SECURITY_NAMES.has(link.name));
  const pin = table.homeDashboard === undefined ? pinnedHomeFor(org) : table.homeDashboard;
  const pinned = pin ? [homeDashboardSpec({ ...pin, label: String(pin.label) })] : [];
  const drafts: TableDraft[] = [];
  for (const spec of [...PAGE_TABLE, ...pinned, ...integrationSpecs(table.integrations ?? [])]) {
    // Security mode without the observability rail keeps only the pages it shares with it.
    if (bareSecurity && !(spec.parent in FLAT_PARENTS) && !SECURITY_PARENTS.has(spec.parent))
      continue;
    const parent: PageParent = PAGE_PARENTS[spec.parent];
    const link = parent.requires ? present.get(parent.requires) : undefined;
    // The rail link is gone when an admin hides it, and so are the pages under it.
    const sharedBare = bareSecurity && spec.parent in FLAT_PARENTS;
    if (!sharedBare && parent.requires && (!link || link.hide || link.display === false)) continue;
    if (parent.requires && context.hiddenMenus.has(parent.requires)) continue;
    if (parent.hiddenBy?.some((name) => context.hiddenMenus.has(name))) continue;
    const draft = tableDraft(spec, parent, link, {
      flat,
      table,
      context,
      featureContext,
      router,
      org,
      t,
    });
    if (draft) drafts.push(draft);
  }
  return drafts;
}

interface DraftContext {
  flat: boolean;
  table: PaletteTable;
  context: NavGateContext;
  featureContext: FeatureGateContext;
  router: Router;
  org: string;
  t: TranslateFn;
}

/** The row's access in the selected org, or in the meta org when only that org shows it. */
function rowAccess(
  spec: PageSpec,
  env: PaletteEnv,
  flat: boolean,
  org: string,
): { access?: SectionAccess; metaOrg?: string } | null {
  const visible = (target: PaletteEnv) =>
    !(spec.parent === "iam" && !(flat ? target.adminKnown : target.orgAdmin));
  const own = spec.access?.(env, org);
  if (visible(env) && own?.visible !== false) return { access: own };
  const meta = env.meta;
  if (!meta || !visible(meta.env)) return null;
  const inMeta = spec.access?.(meta.env, org);
  return inMeta && inMeta.visible !== false ? { access: inMeta, metaOrg: meta.org } : null;
}

function tableDraft(
  spec: PageSpec,
  parent: PageParent,
  link: NavItem | undefined,
  ctx: DraftContext,
): TableDraft | null {
  const { table, context, featureContext, router, org, t } = ctx;
  if (!router.hasRoute(spec.route.name)) return null;
  const resolved = resolvable(router, locate(spec.route, org));
  if (!resolved) return null;
  const licensed = spec.feature ?? resolved.meta?.licenseFeature;
  const probe: Pick<SubnavChild, "name" | "gate" | "feature"> = {
    name: spec.route.name,
    gate: spec.gate,
    feature: typeof licensed === "string" ? licensed : undefined,
  };
  const [gated] = visibleNavChildren([probe], context, featureContext, (name) =>
    router.hasRoute(name),
  );
  const shown = rowAccess(spec, table.env, ctx.flat, org);
  if (!gated || !shown) return null;
  const { access, metaOrg } = shown;
  const leaf = spec.literal ? raw(spec.literal) : t(spec.titleKey as I18nKey);
  const title = parentTitle(parent, t);
  const keywords = [...(spec.keywords ?? []), ...(spec.keywordKeys ?? []).map((k) => String(t(k)))];
  const topics = (spec.topicKeys ?? []).map((k) => String(t(k)));
  return {
    route: spec.route,
    label: spec.plain ? leaf : raw(joinLabel(title, leaf)),
    leaf,
    sections: [title],
    table: true,
    icon: spec.icon,
    locked: gated.locked || access?.locked || link?.locked || undefined,
    licenseLocked: gated.licenseLocked || access?.licenseLocked || link?.licenseLocked || undefined,
    lockedMessage: gated.lockedMessage ?? link?.lockedMessage ?? spoken(access?.lockedMessage),
    feature: probe.feature,
    keywords: keywords.length ? keywords : undefined,
    topics: topics.length ? topics : undefined,
    aliasOf: spec.aliasOf,
    intent: spec.intent,
    metaOrg,
  };
}

function integrationSpecs(integrations: IntegrationPage[]): PageSpec[] {
  return integrations.map((item) => ({
    parent: "dataSources" as const,
    literal: item.label,
    icon: "data-plus-line",
    route: { name: item.name },
    keywords: item.keywords,
  }));
}

import type { RouteLocationRaw, Router } from "vue-router";
import type { I18nKey, I18nText, TranslateFn } from "@/types/i18n";
import { raw } from "@/types/i18n";
import type { NavGateContext, NavItem, SubnavChild } from "@/lib/core/Navbar/ONavbar.types";
import { groupNavLinks } from "@/lib/core/Navbar/navGroups";
import { visibleNavChildren } from "@/lib/core/Navbar/navVisibility";
import { isGateOpen } from "@/lib/core/Navbar/useNavGateContext";
import { iconRegistry, type IconName } from "@/lib/core/Icon/OIcon.icons";
import type { FeatureGateContext } from "@/utils/enterpriseFeatures";
import {
  PAGE_PARENTS,
  PAGE_TABLE,
  type PageParent,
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
  /** The child part of the label, which ranks ahead of the parent part. */
  leaf?: string;
  /** Titles of the sections the row belongs to; a typed section name ranks its rail row first. */
  sections?: string[];
  /** The row comes from the palette-only table, not the rail. */
  table?: boolean;
  /** Extra match text that ranks after the label. */
  keywords?: string[];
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
  keywords?: string[];
}

interface TableDraft extends PageDraft {
  aliasOf?: string;
}

const SEPARATOR = " › ";
const joinLabel = (parent: string, leaf: string) => `${parent}${SEPARATOR}${leaf}`;

function isIcon(value: string): value is IconName {
  return value in iconRegistry;
}

/** `name:` for a plain page, `name:<tab>` for a `?tab=` view, else every selector spelled out so no two collide. */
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

function locate(route: PaletteRoute, org: string): RouteLocationRaw {
  return {
    name: route.name,
    ...(route.params ? { params: route.params } : {}),
    query: { org_identifier: org, ...route.query },
  };
}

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
  const add = (draft: PageDraft) => {
    const { route, label, leaf, sections, table, icon, locked, licenseLocked, keywords } = draft;
    if (!router.hasRoute(route.name) || context.hiddenMenus.has(route.name)) return;
    const location = locate(route, org);
    if (!resolvable(router, location)) return;
    const id = pageId(route);
    const named = isIcon(icon) ? icon : "search";
    pages.set(id, {
      id,
      name: label,
      route: location,
      icon: named,
      leaf,
      sections,
      table,
      locked,
      licenseLocked,
      keywords,
    });
  };
  const entries = flat
    ? links.map((item) => ({ type: "link" as const, item }))
    : groupNavLinks(links, t, (gate) => isGateOpen(context, gate));
  for (const entry of entries) {
    if (entry.type !== "group" && !entry.item.hide && entry.item.display !== false)
      add({
        route: { name: entry.item.name },
        label: entry.item.title,
        icon: entry.item.icon,
        locked: entry.item.locked,
        licenseLocked: entry.item.licenseLocked,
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
      });
    }
  }
  if (table && !flat && links.length) {
    for (const draft of tableDrafts(table, links, context, featureContext, router, org, t)) {
      const target = draft.aliasOf ? pages.get(draft.aliasOf) : undefined;
      if (target) target.keywords = [...(target.keywords ?? []), draft.leaf ?? draft.label];
      else if (!draft.aliasOf) add(draft);
    }
    markLandings(pages, t);
  }
  return [...pages.values()];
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

function parentTitle(parent: PageParent, t: TranslateFn) {
  return parent.literal ? raw(parent.literal) : t(parent.titleKey as I18nKey);
}

/** The palette-only table's rows that pass the gates the destination page applies. */
function tableDrafts(
  table: PaletteTable,
  links: NavItem[],
  context: NavGateContext,
  featureContext: FeatureGateContext,
  router: Router,
  org: string,
  t: TranslateFn,
): TableDraft[] {
  const present = new Map(links.map((link) => [link.name, link]));
  const drafts: TableDraft[] = [];
  for (const spec of [...PAGE_TABLE, ...integrationSpecs(table.integrations ?? [])]) {
    const parent: PageParent = PAGE_PARENTS[spec.parent];
    const link = parent.requires ? present.get(parent.requires) : undefined;
    // The rail link is gone when an admin hides it, and so are the pages under it.
    if (parent.requires && (!link || link.hide || link.display === false)) continue;
    if (parent.requires && context.hiddenMenus.has(parent.requires)) continue;
    if (parent.hiddenBy?.some((name) => context.hiddenMenus.has(name))) continue;
    const draft = tableDraft(spec, parent, link, {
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
  table: PaletteTable;
  context: NavGateContext;
  featureContext: FeatureGateContext;
  router: Router;
  org: string;
  t: TranslateFn;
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
  const access = spec.access?.(table.env);
  if (!gated || access?.visible === false) return null;
  const leaf = spec.literal ? raw(spec.literal) : t(spec.titleKey as I18nKey);
  const title = parentTitle(parent, t);
  return {
    route: spec.route,
    label: spec.plain ? leaf : raw(joinLabel(title, leaf)),
    leaf,
    sections: [title],
    table: true,
    icon: spec.icon,
    locked: gated.locked || access?.locked || link?.locked || undefined,
    licenseLocked: gated.licenseLocked || access?.licenseLocked || link?.licenseLocked || undefined,
    keywords: spec.keywords,
    aliasOf: spec.aliasOf,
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

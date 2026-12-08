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

import { readonly, ref, shallowRef } from "vue";

import { S3_BASE, S3_PREFIX } from "@/composables/useDashboardGallery";
import {
  findHostMetricsDashboard,
  importHostMetricsDashboard,
} from "@/composables/useHostMetricsDashboard";
import i18n from "@/locales";
import starterPacksService from "@/services/starter_packs";
import { gt, raw as asText, type I18nKey, type I18nText } from "@/types/i18n";

import bundledKubernetesAlerts from "./bundledKubernetesAlerts.json";
import type {
  PackBundledAlert,
  PackDashboard,
  PackDetectStream,
  PackFlavourAlert,
  PackIdentityRule,
  PackSavedView,
  PackSharedDashboard,
  StarterPack,
} from "./types";

interface RawDashboard {
  id: string;
  title: string;
  summary?: string;
  gallery_path?: string;
  bundled?: string;
  importer?: string;
}

interface RawPack {
  id: string;
  version: string;
  title: string;
  folder: { name: string; description: string };
  logo?: string;
  collector_route?: string;
  native_view?: { feature: string; route: string };
  cluster_scoped?: boolean;
  detect?: { metric_names?: string[][]; streams?: PackDetectStream[]; detector?: string };
  dashboards: RawDashboard[];
  alerts: { core: string[]; more: string[] };
  bundled_alerts?: string;
  aliases?: string[][];
  alias_titles?: Record<string, string>;
  roles?: Array<{ id: string; stream: string; fields: string[]; identity: PackIdentityRule[] }>;
  flavours?: Array<{ id: string; detect: string[]; alerts: Record<string, PackFlavourAlert> }>;
  saved_views?: PackSavedView[];
  paused_impact?: string;
  alert_summaries?: Record<string, string>;
  tile_summaries?: { dashboards?: string; alerts?: string; saved_views?: string };
}

interface RawCatalog {
  catalog_version: string;
  packs: RawPack[];
}

interface LoadedCatalog {
  version: string;
  packs: StarterPack[];
}

type PackCatalogState = "idle" | "loading" | "ready" | "error";

const GALLERY_TIMEOUT_MS = 10_000;

const BUNDLED_DASHBOARDS: Record<string, () => Promise<Record<string, any>>> = {
  kubernetes_overview: async () =>
    (await import("@/assets/dashboards/kubernetes_overview.dashboard.json")).default,
  host_metrics: async () =>
    (await import("@/assets/dashboards/host_metrics.dashboard.json")).default,
};

const failure = (result: { status: string; message?: string }) =>
  new Error(result.message ?? "host metrics dashboard import failed");

// The setup card imports the same dashboard, so both go through its one importer (R22).
const HOST_METRICS_IMPORT: PackSharedDashboard = {
  folderId: "default",
  find: async (org) => {
    const result = await findHostMetricsDashboard(org);
    if (result.status === "error") throw failure(result);
    return result.status === "exists"
      ? { id: result.dashboardId, folderId: result.folderId }
      : null;
  },
  create: async (org) => {
    const result = await importHostMetricsDashboard(org);
    if (result.status === "error") throw failure(result);
    return result.status === "created"
      ? { id: result.dashboardId, folderId: result.folderId }
      : null;
  },
};

const IMPORTERS: Record<string, PackSharedDashboard> = { host_metrics: HOST_METRICS_IMPORT };

const BUNDLED_ALERTS: Record<string, PackBundledAlert[]> = {
  kubernetes: bundledKubernetesAlerts as PackBundledAlert[],
};

const DETECTORS: Record<string, NonNullable<StarterPack["detector"]>> = {
  kubernetes: "kubernetes",
};

const loaded = shallowRef<LoadedCatalog | null>(null);
const state = ref<PackCatalogState>("idle");
// The endpoint answers per org, so a loaded catalog serves only its org; one set directly
// (a test fixture) has no org and serves any.
let loadedFor: string | null = null;
let pending: { org: string; done: Promise<boolean> } | null = null;
const askedFor = ref<string | null>(null);

const sessionKey = (org: string) => `o2.starterPacks.catalog.${org}`;

const keepForSession = (org: string, raw: RawCatalog) => {
  try {
    window.sessionStorage.setItem(sessionKey(org), JSON.stringify(raw));
  } catch {
    // Storage can be missing or full; the next page load then asks the server again.
  }
};

/** Drops the session's copy, so the next page load reads the catalog from the server. */
export const forgetPackCatalog = (org: string) => {
  try {
    window.sessionStorage.removeItem(sessionKey(org));
  } catch {
    // Storage that cannot be reached holds no copy either.
  }
};

const known = <T>(map: Record<string, T>, key: string, what: string): T => {
  if (!Object.prototype.hasOwnProperty.call(map, key)) {
    throw new Error(`unknown starter pack ${what} "${key}"`);
  }
  return map[key];
};

const readGallery = async (path: string): Promise<Record<string, any>> => {
  const response = await fetch(`${S3_BASE}/${S3_PREFIX}${path}`, {
    signal: AbortSignal.timeout(GALLERY_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`gallery answered ${response.status}`);
  const doc = await response.json();
  if (!Array.isArray(doc?.tabs)) throw new Error("gallery dashboard has no tabs");
  return doc;
};

// The gallery holds the full dashboard; a bundled copy keeps the pack working offline.
const dashboardLoader = (
  galleryPath: string | undefined,
  bundled: (() => Promise<Record<string, any>>) | undefined,
) => {
  if (!galleryPath && !bundled) throw new Error("starter pack dashboard has nothing to load");
  // Each Home surface asks for the same file: one download, a copy each. A bundled fallback is not kept.
  let gallery: Promise<Record<string, any>> | null = null;
  const read = async (path: string) => {
    gallery ??= readGallery(path).catch((error) => {
      gallery = null;
      throw error;
    });
    return structuredClone(await gallery);
  };
  return async () => {
    if (!galleryPath) return bundled!();
    try {
      return await read(galleryPath);
    } catch (error) {
      if (!bundled) throw error;
      return bundled();
    }
  };
};

const toDashboard = (raw: RawDashboard): PackDashboard => {
  const bundled = raw.bundled
    ? known(BUNDLED_DASHBOARDS, raw.bundled, "bundled dashboard")
    : undefined;
  return {
    id: raw.id,
    title: raw.title,
    ...(raw.summary ? { summary: raw.summary } : {}),
    load: dashboardLoader(raw.gallery_path, bundled),
    ...(raw.importer ? { shared: known(IMPORTERS, raw.importer, "dashboard importer") } : {}),
  };
};

const textKey = (id: string, path: string) => `starterPacks.packs.${id}.${path}` as I18nKey;

// A pack published after this build may name code maps this build lacks; missing text falls back to the catalog's.
const buildPack = (raw: RawPack): StarterPack | null => {
  try {
    return toStarterPack(raw);
  } catch (error) {
    console.warn(`starter pack "${raw?.id}" left out of the catalog`, error);
    return null;
  }
};

/** Maps one catalog entry onto the pack shape; an unknown code-map key throws. */
export const toStarterPack = (raw: RawPack): StarterPack => {
  const detector = raw.detect?.detector
    ? known(DETECTORS, raw.detect.detector, "detector")
    : undefined;
  const optional = {
    bundledAlerts: raw.bundled_alerts
      ? known(BUNDLED_ALERTS, raw.bundled_alerts, "bundled alert set")
      : undefined,
    aliases: raw.aliases,
    aliasTitles: raw.alias_titles
      ? Object.fromEntries(
          Object.keys(raw.alias_titles).map((field) => [field, textKey(raw.id, `fields.${field}`)]),
        )
      : undefined,
    roles: raw.roles?.map(({ id, stream, fields, identity }) => ({
      id,
      titleKey: textKey(raw.id, `roles.${id}`),
      stream,
      fields,
      identity,
    })),
    flavours: raw.flavours?.map(({ id, detect, alerts }) => ({
      id,
      titleKey: textKey(raw.id, `flavours.${id}`),
      detect,
      alerts,
    })),
    nativeView: raw.native_view,
    clusterScoped: raw.cluster_scoped,
    collectorRoute: raw.collector_route,
    signals: raw.detect?.metric_names,
    detectStreams: raw.detect?.streams,
    detector,
    logo: raw.logo,
    alertSummaries: raw.alert_summaries,
    tileSummaries: raw.tile_summaries
      ? {
          dashboards: raw.tile_summaries.dashboards,
          alerts: raw.tile_summaries.alerts,
          savedViews: raw.tile_summaries.saved_views,
        }
      : undefined,
  };
  return {
    id: raw.id,
    version: raw.version,
    title: raw.title,
    titleKey: textKey(raw.id, "title"),
    folder: raw.folder,
    dashboards: raw.dashboards.map(toDashboard),
    alerts: [...raw.alerts.core, ...raw.alerts.more],
    savedViews: raw.saved_views ?? [],
    ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)),
  };
};

/** The org a surface last asked the catalog for. */
export const packCatalogOrg = readonly(askedFor);

/** Where the one catalog load stands; readers return nothing until it is `ready`. */
export const packCatalogState = readonly(state);

/** Builds the packs this web build understands; one it cannot build is left out, not the whole catalog. */
export const setPackCatalog = (raw: RawCatalog) => {
  if (!Array.isArray(raw?.packs)) throw new Error("starter packs catalog has no pack list");
  const built = raw.packs.map(buildPack).filter((pack): pack is StarterPack => pack !== null);
  if (raw.packs.length > 0 && built.length === 0) throw new Error("no starter pack could be built");
  loaded.value = { version: raw.catalog_version, packs: built };
  state.value = "ready";
};

const restoreFromSession = (org: string): boolean => {
  try {
    setPackCatalog(JSON.parse(window.sessionStorage.getItem(sessionKey(org)) ?? "null"));
    return true;
  } catch {
    return false;
  }
};

/** Loads the catalog once per org and session; concurrent callers share one request and a failure can be retried. */
export const loadPackCatalog = (org: string): Promise<boolean> => {
  askedFor.value = org;
  if (loaded.value && (loadedFor === null || loadedFor === org)) return Promise.resolve(true);
  if (pending?.org === org) return pending.done;
  if (restoreFromSession(org)) {
    pending = null;
    loadedFor = org;
    return Promise.resolve(true);
  }
  loaded.value = null;
  loadedFor = null;
  state.value = "loading";
  const run: { org: string; done: Promise<boolean> } = {
    org,
    done: starterPacksService
      .catalog(org)
      .then((response) => {
        if (pending !== run) return false;
        setPackCatalog(response.data);
        loadedFor = org;
        keepForSession(org, response.data);
        return true;
      })
      .catch(() => {
        if (pending === run) state.value = "error";
        return false;
      })
      .finally(() => {
        if (pending === run) pending = null;
      }),
  };
  pending = run;
  return run.done;
};

/** For background checks: an unloaded catalog would make every pack read as absent. */
export const ensurePackCatalog = async (org: string): Promise<void> => {
  if (!(await loadPackCatalog(org))) throw new Error("starter packs catalog unavailable");
};

/** Every starter pack, in catalog order; synchronous because setup code builds per-pack state from it. */
export const packs = (): StarterPack[] => loaded.value?.packs ?? [];

export const packById = (id: string): StarterPack | undefined =>
  packs().find((pack) => pack.id === id);

/** The pack's title in the app's language, or the catalog's English title when the app has none. */
export const packTitle = (pack: StarterPack): I18nText =>
  i18n.global.te(pack.titleKey, "en-us") ? gt(pack.titleKey) : asText(pack.title);

/** Saved on an install record so a later catalog can tell what the install came from. */
export const catalogVersion = (): string => loaded.value?.version ?? "";

import { afterEach, describe, expect, it } from "vitest";
import { createMemoryHistory, createRouter, type Router } from "vue-router";
import config from "@/aws-exports";
import useSharedRoutes from "@/composables/shared/router";
import useOSRoutes from "@/composables/router";
import useEnvRoutes from "@/enterprise/composables/router";
import { ingestionSearchIndex } from "@/utils/ingestionSearchIndex";
import i18n from "@/locales";
import type { TranslateFn } from "@/types/i18n";
import { CREATION_ACTIONS } from "./creationActions";
import {
  EXTRA_INGESTION_NAMES,
  UNLINKED_INGESTION_ROUTES,
  extraIngestionPages,
} from "./ingestionPages";
import { PAGE_TABLE, type PaletteRoute } from "./pageTable";
import { OPTION_ROWS } from "./optionRows";

const original = { cloud: config.isCloud, enterprise: config.isEnterprise };
const view = { render: () => null };

// Every edition registers a different route set, so each one gets its own router.
function routersByEdition(): Router[] {
  return [
    ["false", "false"],
    ["false", "true"],
    ["true", "false"],
  ].map(([cloud, enterprise]) => {
    config.isCloud = cloud;
    config.isEnterprise = enterprise;
    const shared = useSharedRoutes();
    const env = cloud === "true" || enterprise === "true" ? useEnvRoutes() : useOSRoutes();
    return createRouter({
      history: createMemoryHistory(),
      routes: [
        ...shared.parentRoutes,
        ...env.parentRoutes,
        {
          path: "/",
          component: view,
          children: [...shared.homeChildRoutes, ...env.homeChildRoutes],
        },
      ],
    });
  });
}

afterEach(() => {
  config.isCloud = original.cloud;
  config.isEnterprise = original.enterprise;
});

const resolvesIn = (routers: Router[], route: PaletteRoute) =>
  routers.some((router) => {
    if (!router.hasRoute(route.name)) return false;
    try {
      return (
        router.resolve({ ...route, query: { org_identifier: "acme", ...route.query } }).name ===
        route.name
      );
    } catch {
      return false;
    }
  });

describe("palette destinations against the real route table", () => {
  it("resolves every table row to the route it names, so a renamed route fails here", () => {
    const routers = routersByEdition();
    const missing = PAGE_TABLE.map((spec) => spec.route).filter(
      (route) => !resolvesIn(routers, route),
    );
    expect(missing).toEqual([]);
  });

  // The search index lists some integrations that have no route yet; the palette skips them
  // through hasRoute, and this list shrinks as their pages land.
  it("resolves every ingestion integration except the ones with no page yet", () => {
    const routers = routersByEdition();
    const missing = ingestionSearchIndex.filter(
      (item) => !resolvesIn(routers, { name: item.name }),
    );
    expect(missing.map((item) => item.name)).toEqual([
      "auth0",
      "cloudflare",
      "paloalto",
      "cisco",
      "fortinet",
      "dotnet",
      "ruby",
      "php",
    ]);
  });

  it("resolves every option row's route and its host's route, so a renamed route fails here", () => {
    const routers = routersByEdition();
    const routes = OPTION_ROWS.flatMap((option) => {
      const host = { name: option.host.split(":")[0] };
      return [host, { name: option.route ?? host.name, query: option.query }];
    });
    expect(routes.filter((route) => !resolvesIn(routers, route))).toEqual([]);
  });

  it("resolves every creation route, with the org and a fresh intent", () => {
    const routers = routersByEdition();
    const missing = CREATION_ACTIONS.filter(
      (action) => !resolvesIn(routers, action.route("acme", "n1") as PaletteRoute),
    );
    expect(missing.map((action) => action.id)).toEqual([]);
  });

  it("lists every page under /ingestion, so a new route fails here until it gets a row", () => {
    const listed = new Set([
      ...ingestionSearchIndex.map((item) => item.name),
      ...EXTRA_INGESTION_NAMES,
      ...UNLINKED_INGESTION_ROUTES,
      ...PAGE_TABLE.map((spec) => spec.route.name),
      "ingestion",
    ]);
    const names = routersByEdition().flatMap((router) =>
      router
        .getRoutes()
        .filter((record) => record.path.startsWith("/ingestion/") && !record.redirect)
        .map((record) => String(record.name)),
    );
    expect([...new Set(names)].filter((name) => !listed.has(name))).toEqual([]);
  });

  it("registers every extra ingestion page, once, and never repeats a search index row", () => {
    const routers = routersByEdition();
    const extra = extraIngestionPages(i18n.global.t as unknown as TranslateFn);
    expect(extra.filter((item) => !resolvesIn(routers, { name: item.name }))).toEqual([]);
    const names = extra.map((item) => item.name);
    expect(new Set(names).size).toBe(names.length);
    const indexed = new Set(ingestionSearchIndex.map((item) => item.name));
    expect(names.filter((name) => indexed.has(name))).toEqual([]);
    const labels = extra.map((item) => item.label);
    expect(new Set(labels).size).toBe(labels.length);
    expect(labels.filter((label) => /^[a-z]+(\.[A-Za-z]+)+$/.test(label))).toEqual([]);
  });
});

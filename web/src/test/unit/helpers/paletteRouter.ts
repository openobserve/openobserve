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

import { createMemoryHistory, createRouter, type Router } from "vue-router";

/** A router with one host route and one other page, for specs of a host page's Command K reader. */
export const makePaletteRouter = (host: string, extra: string[] = []): Router => {
  const blank = { template: "<div />" };
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", name: "home", component: blank },
      { path: `/${host}`, name: host, component: blank },
      { path: "/elsewhere", name: "elsewhere", component: blank },
      ...extra.map((name) => ({ path: `/${name}`, name, component: blank })),
    ],
  });
};

/** What a Command K create pick puts on the URL. */
export const addPick = (host: string, intent: string, org = "test-org") => ({
  name: host,
  query: { org_identifier: org, action: "add", palette_intent: intent },
});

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

import type { LocationQueryRaw, Router } from "vue-router";

const DEPTH_KEY = "toolsetFormDepth";

/** History entries the toolset form pushed above the page it opened from; 0 for a form opened by URL. */
export const toolsetFormDepth = (router: Router): number => {
  const depth = Number(router.options.history.state?.[DEPTH_KEY]);
  return Number.isInteger(depth) && depth > 0 ? depth : 0;
};

/** Opens the form, or one of its steps, as a new history entry that closing will pop. */
export const pushToolsetForm = (router: Router, query: LocationQueryRaw) =>
  router.push({ query, state: { [DEPTH_KEY]: toolsetFormDepth(router) + 1 } });

/** Memory history drops state on replace, so the depth is passed again. */
export const replaceToolsetForm = (router: Router, query: LocationQueryRaw) =>
  router.replace({ query, state: { [DEPTH_KEY]: toolsetFormDepth(router) } });

/** Goes back over every entry the form pushed; resolves once the router lands. */
export const popToolsetForm = (router: Router): Promise<void> => {
  const depth = toolsetFormDepth(router);
  if (!depth) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = router.afterEach(() => {
      stop();
      resolve();
    });
    router.go(-depth);
  });
};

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
import config from "@/aws-exports";
import useSharedRoutes from "@/composables/shared/router";
import useOSRoutes from "@/composables/router";
import useEnvRoutes from "@/enterprise/composables/router";

const view = { render: () => null };

/** One router per edition (OSS, enterprise, cloud); each registers a different route set. */
export function realRoutersByEdition(): Router[] {
  const saved = { cloud: config.isCloud, enterprise: config.isEnterprise };
  try {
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
  } finally {
    config.isCloud = saved.cloud;
    config.isEnterprise = saved.enterprise;
  }
}

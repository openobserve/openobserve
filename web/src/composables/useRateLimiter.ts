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

import { useStore } from "vuex";
import { getCurrentScope, ref } from "vue";
import rateLimiterService from "@/services/rate_limit";
import { forbiddenState, type ForbiddenState } from "@/utils/featureGate";
const useRateLimiter = () => {
  const store = useStore();
  // The shared Vuex cache outlives this route and may already contain a newer view's limits.
  const scope = getCurrentScope();
  let isApiLimitsLoading = ref<boolean>(false);
  let isRoleLimitsLoading = ref<boolean>(false);
  const apiLimitsForbidden = ref<ForbiddenState>(false);
  const roleLimitsForbidden = ref<ForbiddenState>(false);

  let apiRequest = 0;
  let roleRequest = 0;

  const getApiLimitsByOrganization = async (orgId: string, interval: string = "second") => {
    const request = ++apiRequest;
    try {
      isApiLimitsLoading.value = true;
      apiLimitsForbidden.value = false;
      const response = await rateLimiterService.getApiLimits(orgId, interval);
      if (scope?.active === false || request !== apiRequest) return;
      let transformedData: any = [];

      //predefined operation that we get from the api
      const operations = ["list", "get", "create", "update", "delete"];
      // Iterate over each module in api_group_info
      Object.keys(response.data).forEach((moduleName) => {
        const module = response.data[moduleName];

        // Create an object to store the threshold values for each operation
        let moduleThresholds: any = {
          module_name: moduleName,
        };

        operations.forEach((operation) => {
          // Check if the operation exists for the current module
          if (module[operation.toLowerCase()] !== undefined) {
            // If the operation exists, get the threshold value
            moduleThresholds[operation.toLowerCase()] = module[operation.toLowerCase()];
          } else {
            // If the operation doesn't exist, set it as '--'
            moduleThresholds[operation.toLowerCase()] = "-";
          }
        });
        // Add the transformed data to the array
        transformedData.push(moduleThresholds);
      });
      transformedData.sort((a: any, b: any) => a.module_name.localeCompare(b.module_name));
      // Store with interval-specific key
      store.dispatch("setApiLimitsByOrgId", {
        ...store.state.allApiLimitsByOrgId,
        [`${orgId}_${interval}`]: transformedData,
      });
      //this is done because once we update the api limits , we need to reset the role limits so that when we can fetch the latest roles limits from the api (updated one)
      store.dispatch("setRoleLimitsByOrgIdByRole", {
        ...store.state.allRoleLimitsByOrgIdByRole,
        [orgId]: [],
      });
      return transformedData;
    } catch (error: unknown) {
      console.log(error);
      if (request === apiRequest) apiLimitsForbidden.value = forbiddenState(error);
    } finally {
      if (request === apiRequest) isApiLimitsLoading.value = false;
    }
  };
  const getRoleLimitsByOrganization = async (
    orgId: string,
    rolename: string,
    interval: string = "second",
  ) => {
    const request = ++roleRequest;
    try {
      isRoleLimitsLoading.value = true;
      roleLimitsForbidden.value = false;
      const response = await rateLimiterService.getRoleLimits(orgId, rolename, interval);
      if (scope?.active === false || request !== roleRequest) return;
      let transformedData: any = [];

      //predefined operation that we get from the api
      const operations = ["list", "get", "create", "update", "delete"];
      // Iterate over each module in api_group_info
      Object.keys(response.data).forEach((moduleName) => {
        const module = response.data[moduleName];

        // Create an object to store the threshold values for each operation
        let moduleThresholds: any = {
          module_name: moduleName,
        };

        operations.forEach((operation) => {
          // Check if the operation exists for the current module
          if (module[operation.toLowerCase()] !== undefined) {
            // If the operation exists, get the threshold value
            moduleThresholds[operation.toLowerCase()] = module[operation.toLowerCase()];
          } else {
            // If the operation doesn't exist, set it as '--'
            moduleThresholds[operation.toLowerCase()] = "-";
          }
        });
        // Add the transformed data to the array
        transformedData.push(moduleThresholds);
      });
      transformedData.sort((a: any, b: any) => a.module_name.localeCompare(b.module_name));
      // Store with interval-specific key
      const existingOrgRoles = Object.hasOwn(store.state.allRoleLimitsByOrgIdByRole, orgId)
        ? store.state.allRoleLimitsByOrgIdByRole[orgId]
        : undefined;
      store.dispatch("setRoleLimitsByOrgIdByRole", {
        ...store.state.allRoleLimitsByOrgIdByRole,
        [orgId]: {
          ...existingOrgRoles,
          [`${rolename}_${interval}`]: transformedData,
        },
      });
      return transformedData;
    } catch (error: unknown) {
      console.log(error);
      if (request === roleRequest) roleLimitsForbidden.value = forbiddenState(error);
    } finally {
      if (request === roleRequest) isRoleLimitsLoading.value = false;
    }
  };

  const getModulesToDisplay = async (orgId: string) => {
    try {
      const response = await rateLimiterService.getModules(orgId);
      if (scope?.active === false) return;
      const modulesToDisplay = response.data
        .map((role: any) => ({
          label: role,
          value: role,
        }))
        .sort((a: any, b: any) => a.label.localeCompare(b.label));
      //this is done to store the modules to display for the organization
      store.dispatch("setModulesToDisplay", {
        ...store.state.modulesToDisplay,
        [orgId]: modulesToDisplay,
      });
      return modulesToDisplay;
    } catch (error) {
      /* ignore: best-effort module list */
    }
  };

  return {
    getApiLimitsByOrganization,
    getRoleLimitsByOrganization,
    getModulesToDisplay,
    isRoleLimitsLoading,
    isApiLimitsLoading,
    apiLimitsForbidden,
    roleLimitsForbidden,
  };
};
export default useRateLimiter;

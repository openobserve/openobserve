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

import http from "./http";

export interface OverviewParams {
  top?: number;
  refresh?: boolean;
}

const overview = {
  getOrgOverview: (org: string, { top, refresh }: OverviewParams = {}) =>
    http().get(`/api/${org}/overview`, {
      params: { ...(top ? { top } : {}), ...(refresh ? { refresh: true } : {}) },
      silentForbidden: true,
      rememberForbidden: `${org}/overview`,
    }),
};

export default overview;

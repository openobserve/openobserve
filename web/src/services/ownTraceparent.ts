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

import type { AxiosRequestConfig } from "axios";

/** Request config for a caller that cancels its request on the server by its own traceparent's trace id. */
export const ownTraceparentConfig = (traceparent: string | undefined): AxiosRequestConfig =>
  // Same-origin RUM keeps a fetch's traceparent, not an XHR's; the fetch adapter's User-Agent is off the server's CORS list.
  traceparent ? { adapter: "fetch", headers: { "User-Agent": false } } : {};

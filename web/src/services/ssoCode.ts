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

/** `restart`: no sign-in is left behind the page, so the user signs in again. */
export type CodeStatus = "ok" | "wrong" | "too_many_tries" | "expired" | "restart";

export interface CodeAnswer {
  status: CodeStatus;
  /** Where an accepted invite continues. */
  location?: string;
}

export interface ResendAnswer {
  status: "sent" | "limited" | "restart";
  /** Seconds until Resend may be used again. */
  retry_in?: number;
}

// The browser's code cookie names the attempt, so neither call carries an email.
const ssoCode = {
  verify: (code: string) => http().post<CodeAnswer>("/config/sso_code/verify", { code }),
  resend: () => http().post<ResendAnswer>("/config/sso_code/resend", {}),
};

export default ssoCode;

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

const UNREDACT_REQUIRED_CODE = "logs_unredacted_required";

interface RejectedResponse {
  response?: { status?: number; data?: { error_code?: unknown } };
}

/** Whether a rejected write would weaken redaction the caller may not read past; its message says what is missing. */
export const isUnredactRequiredError = (error: unknown): boolean => {
  const response = (error as RejectedResponse | undefined)?.response;
  return response?.status === 403 && response.data?.error_code === UNREDACT_REQUIRED_CODE;
};

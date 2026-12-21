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

/** How long a refused read is answered locally; short, so a role granted since is asked again soon. */
export const FORBIDDEN_READ_TTL_MS = 5 * 60 * 1000;

// Memory only: a reload or sign-in always asks the server afresh.
const refusedUntil = new Map<string, number>();

export const isForbiddenRead = (key: string): boolean => {
  const until = refusedUntil.get(key);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  refusedUntil.delete(key);
  return false;
};

export const rememberForbiddenRead = (key: string): void => {
  refusedUntil.set(key, Date.now() + FORBIDDEN_READ_TTL_MS);
};

/** With an org, drops only that org's refusals; keys start `<org>/`. */
export const clearForbiddenReads = (org?: string): void => {
  if (org === undefined) return refusedUntil.clear();
  for (const key of refusedUntil.keys()) if (key.startsWith(`${org}/`)) refusedUntil.delete(key);
};

const inFlight = new Map<string, Promise<unknown>>();

/** Concurrent callers of one read share a request, so a page asking twice at once is refused once. */
export const shareInFlight = <T>(key: string, start: () => Promise<T>): Promise<T> => {
  const running = inFlight.get(key) as Promise<T> | undefined;
  if (running) return running;
  const request = Promise.resolve(start()).finally(() => inFlight.delete(key));
  inFlight.set(key, request);
  return request;
};

/** A 403 shaped like the server's, so every caller that reads `response.status` treats it as the real one. */
export const rememberedForbiddenError = (config: unknown): Error =>
  Object.assign(new Error("Forbidden"), {
    config,
    isAxiosError: true,
    remembered: true,
    status: 403,
    response: { status: 403, statusText: "Forbidden", data: { message: "Forbidden" }, config },
  });

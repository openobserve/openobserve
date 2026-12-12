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

export type RumSdk = typeof import("@openobserve/browser-rum").openobserveRum;
export type LogsSdk = typeof import("@openobserve/browser-logs").openobserveLogs;

// Like the SDK's own buffer for calls made before init, the queue keeps the latest 500.
const MAX_QUEUED_CALLS = 500;

const queue: Array<(rum: RumSdk) => void> = [];
let loadedRum: RumSdk | undefined;

/** Runs `call` on the RUM SDK once it has loaded, in call order; never loads the SDK itself. */
export const callRum = (call: (rum: RumSdk) => void): void => {
  if (loadedRum) {
    call(loadedRum);
    return;
  }
  if (queue.length === MAX_QUEUED_CALLS) queue.shift();
  queue.push(call);
};

/** Loads the SDKs, lets `start` init them, then replays the calls queued so far. Rejects if a chunk fails to load. */
export const loadRumSdks = async (
  start: (sdks: { rum: RumSdk; logs: LogsSdk }) => void,
): Promise<void> => {
  const [{ openobserveRum }, { openobserveLogs }] = await Promise.all([
    import("@openobserve/browser-rum"),
    import("@openobserve/browser-logs"),
  ]);
  start({ rum: openobserveRum, logs: openobserveLogs });
  loadedRum = openobserveRum;
  for (const call of queue.splice(0)) {
    try {
      call(openobserveRum);
    } catch (error) {
      console.error("A queued RUM call failed:", error);
    }
  }
};

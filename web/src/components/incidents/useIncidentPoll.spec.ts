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

import { mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INCIDENT_EVENTS_POLL_MS } from "@/services/incidents.queries";
import { gt } from "@/types/i18n";
import {
  BRIEF_POLL_MS,
  formatIncidentStaleness,
  RECOVERY_CHECKS_POLL_MS,
  useIncidentPoll,
} from "./useIncidentPoll";

const resources = [
  { name: "events", interval: INCIDENT_EVENTS_POLL_MS, age: "1m" },
  { name: "brief", interval: BRIEF_POLL_MS, age: "2m" },
  { name: "recovery checks", interval: RECOVERY_CHECKS_POLL_MS, age: "1m" },
];

function mountPoll(
  interval: number,
  read: () => Promise<unknown>,
  options?: Parameters<typeof useIncidentPoll>[2],
) {
  let poll: ReturnType<typeof useIncidentPoll> | undefined;
  const wrapper = mount({
    setup() {
      poll = useIncidentPoll(interval, read, options);
      return () => null;
    },
  });
  if (!poll) throw new Error("Poll was not mounted");
  return { poll, unmount: () => wrapper.unmount() };
}

describe("incident polling", () => {
  const opened = new Date("2026-11-30T12:00:00Z").getTime();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(opened);
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(resources)("shows the measured age after two $name misses", async ({ interval, age }) => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(undefined);
    const { poll, unmount } = mountPoll(interval, read);
    try {
      await vi.advanceTimersByTimeAsync(interval);
      expect(poll.staleSince.value).toBeUndefined();

      await vi.advanceTimersByTimeAsync(interval);
      expect(poll.staleSince.value).toBe(opened);
      expect(formatIncidentStaleness(Date.now() - opened, gt)).toBe(age);

      await poll.refresh();
      expect(poll.staleSince.value).toBeUndefined();
      expect(poll.updatedAt.value).toBe(Date.now());
      expect(read).toHaveBeenCalledTimes(4);
    } finally {
      unmount();
    }
  });

  it("pauses while hidden and shows the missed age immediately on resume", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const read = vi.fn().mockResolvedValue(undefined);
    const { poll, unmount } = mountPoll(INCIDENT_EVENTS_POLL_MS, read);
    try {
      await vi.advanceTimersByTimeAsync(0);
      hidden.mockReturnValue(true);
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(95_000);
      expect(read).toHaveBeenCalledOnce();

      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event("visibilitychange"));
      expect(poll.staleSince.value).toBe(opened);
      expect(formatIncidentStaleness(Date.now() - opened, gt)).toBe("1m");
      await vi.advanceTimersByTimeAsync(0);
      expect(poll.staleSince.value).toBeUndefined();
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      unmount();
    }
  });

  it("replaces a hung read on Retry and ignores its late completion", async () => {
    let finishHungRead = () => {};
    const hung = new Promise<void>((resolve) => {
      finishHungRead = resolve;
    });
    const read = vi.fn().mockReturnValueOnce(hung).mockResolvedValue(undefined);
    const cancel = vi.fn().mockResolvedValue(undefined);
    const { poll, unmount } = mountPoll(INCIDENT_EVENTS_POLL_MS, read, { cancel });
    try {
      await vi.advanceTimersByTimeAsync(2 * INCIDENT_EVENTS_POLL_MS);
      expect(poll.staleSince.value).toBe(opened);

      await poll.refresh();
      expect(cancel).toHaveBeenCalledOnce();
      expect(read).toHaveBeenLastCalledWith("retry");
      expect(read).toHaveBeenCalledTimes(2);
      expect(poll.staleSince.value).toBeUndefined();
      const updatedAt = poll.updatedAt.value;
      expect(updatedAt).toBe(Date.now());

      await vi.advanceTimersByTimeAsync(1_000);
      finishHungRead();
      await Promise.resolve();
      expect(poll.updatedAt.value).toBe(updatedAt);
    } finally {
      unmount();
    }
  });

  it("floors stale age to whole minutes with a one-minute minimum", () => {
    expect(formatIncidentStaleness(59_999, gt)).toBe("1m");
    expect(formatIncidentStaleness(134_000, gt)).toBe("2m");
  });

  it("keeps the recovery query idle until its slice enables it", async () => {
    const read = vi.fn().mockResolvedValue(undefined);
    const { poll, unmount } = mountPoll(RECOVERY_CHECKS_POLL_MS, read, { enabled: false });
    try {
      await vi.advanceTimersByTimeAsync(120_000);
      await poll.refresh();
      expect(read).not.toHaveBeenCalled();
      expect(poll.staleSince.value).toBeUndefined();
    } finally {
      unmount();
    }
  });
});

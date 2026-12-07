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

import { flushPromises } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";

import { fakeAssistant } from "@/components/ai-assistant/__tests__/fakeAssistant";
import assistant from "@/services/assistant";
import { raw } from "@/types/i18n";

import { sidTime } from "./historyContext";
import { LIST_REREAD_MS, lastTurnEndOf } from "./historyList";

describe("lastTurnEndOf", () => {
  it("names how the server says the last turn ended", () => {
    expect(lastTurnEndOf("completed")).toBe("done");
    expect(lastTurnEndOf("cancelled")).toBe("stopped");
    expect(lastTurnEndOf("failed")).toBe("failed");
    expect(lastTurnEndOf("interrupted")).toBe("failed");
  });

  it("gives a running, missing or unknown status no end", () => {
    expect(lastTurnEndOf("running")).toBeNull();
    expect(lastTurnEndOf(null)).toBeNull();
    expect(lastTurnEndOf(undefined)).toBeNull();
    expect(lastTurnEndOf("constructor")).toBeNull();
  });
});

describe("a live row's time (B-conversation-18)", () => {
  const SID = "0190f3a0-0000-7000-8000-000000000001";

  function branchWith(messages: object[]) {
    const fake = fakeAssistant("available", { persistence: false }, { uuid: () => SID }, 80, true);
    fake.history.ensureLoaded();
    const sid = fake.store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
      title: "Branch of Checkout",
    });
    fake.store.state.sessions[sid].messages.push(...(messages as never[]));
    return { fake, row: () => fake.history.rows.value.find((r) => r.sid === sid)! };
  }

  it("dates a branch holding only its source's carried turns by its own creation, not the source's", () => {
    const { row } = branchWith([
      { role: "user", content: raw("why 5xx?"), turnId: "t1", sentAt: 1_000, carried: true },
      { role: "assistant", content: raw("The gateway timed out."), turnId: "t1" },
    ]);
    expect(row().updatedAt).toBe(sidTime(SID));
    expect(row().createdAt).toBe(sidTime(SID));
  });

  it("dates a branch by its own newest prompt once it has one", () => {
    const own = sidTime(SID)! + 60_000;
    const { row } = branchWith([
      { role: "user", content: raw("why 5xx?"), turnId: "t1", sentAt: 1_000, carried: true },
      { role: "user", content: raw("and now?"), turnId: "t2", sentAt: own },
    ]);
    expect(row().updatedAt).toBe(own);
  });
});

describe("rereading the Chats list while live sync is off", () => {
  const listed = (sid: string) => ({ session_id: sid, title: sid, created_at: 1, updated_at: 1 });
  const A = "0190ffff-0000-7000-8000-00000000000a";
  const B = "0190ffff-0000-7000-8000-00000000000b";

  function serverList(polls: { value: boolean }) {
    const focus = new Set<() => void>();
    const list = vi.spyOn(assistant, "listChats").mockResolvedValue({ chats: [listed(A)] });
    const fake = fakeAssistant("available", { persistence: true }, {}, 80, true, {
      polls: () => polls.value,
      onFocus: (cb) => {
        focus.add(cb);
        return () => focus.delete(cb);
      },
    });
    fake.history.ensureLoaded();
    const sids = () => fake.history.rows.value.map((row) => row.sid);
    return { fake, list, sids, focus: () => focus.forEach((cb) => cb()) };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("rereads page 1 every 15 s, so a chat finished in another session appears", async () => {
    const { list, sids } = serverList(ref(true));
    await flushPromises();
    expect(sids()).toEqual([A]);
    list.mockResolvedValue({ chats: [listed(B), listed(A)] });
    vi.advanceTimersByTime(LIST_REREAD_MS);
    await flushPromises();
    expect(list).toHaveBeenCalledTimes(2);
    expect(sids()).toEqual(expect.arrayContaining([A, B]));
  });

  it("rereads page 1 when the window regains focus", async () => {
    const { list, sids, focus } = serverList(ref(true));
    await flushPromises();
    list.mockResolvedValue({ chats: [listed(B), listed(A)] });
    vi.setSystemTime(Date.now() + LIST_REREAD_MS);
    focus();
    await flushPromises();
    expect(sids()).toContain(B);
  });

  it("adds no polling while live sync is on", async () => {
    const { list, focus } = serverList(ref(false));
    await flushPromises();
    vi.advanceTimersByTime(LIST_REREAD_MS * 3);
    focus();
    await flushPromises();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("starts polling when live sync falls back and stops when it recovers", async () => {
    const polls = ref(false);
    const { list } = serverList(polls);
    await flushPromises();
    polls.value = true;
    await flushPromises();
    vi.advanceTimersByTime(LIST_REREAD_MS);
    await flushPromises();
    expect(list).toHaveBeenCalledTimes(2);
    polls.value = false;
    await flushPromises();
    vi.advanceTimersByTime(LIST_REREAD_MS * 3);
    await flushPromises();
    expect(list).toHaveBeenCalledTimes(2);
  });
});

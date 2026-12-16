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

import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineComponent, nextTick, reactive, ref } from "vue";

import type {
  ComposerSnapshot,
  ComposerState,
  ContextChip,
  ImageAttachment,
  TurnState,
  TurnTerminal,
} from "@/composables/assistant";
import { QUEUE_LIMIT, queuedDraftSid } from "@/composables/assistant";
import { raw } from "@/types/i18n";

import { fakeAssistant } from "../__tests__/fakeAssistant";

import {
  queueFirst,
  queuedOf,
  resetComposerQueueForTests,
  postSteer,
  takeQueued,
  useComposerQueue,
  type ComposerQueue,
} from "./useComposerQueue";

type FakeComposer = Pick<
  ComposerState,
  | "text"
  | "chips"
  | "images"
  | "timeOverride"
  | "removedPageKeys"
  | "homeStarter"
  | "recallIndex"
  | "recallDraft"
>;

const ROW: ContextChip = {
  id: "row-1",
  kind: "log_row",
  label: raw("Log row · cart · 13:57"),
  data: { level: "error" },
  sizeBytes: 17,
  provenance: "door",
  sent: "serialized",
};
const PAGE: ContextChip = { ...ROW, id: "page-1", provenance: "page" };
const IMAGE: ImageAttachment = {
  data: "AAAA",
  mimeType: "image/png",
  filename: "a.png",
  size: 1024,
};
const WINDOW = { from: 1_700_000_000_000_000, to: 1_700_000_900_000_000, period: "15m" };
const DONE = { state: "done", saved: "server" } as TurnState;
const STOPPED = { state: "stopped", steps: 1, partial: true } as TurnState;
const REFUSED = { state: "refused", error: { code: "turn_locked" } } as unknown as TurnTerminal;

const SNAPSHOT: ComposerSnapshot = {
  text: "",
  chips: [],
  images: [],
  mentions: [],
  timeOverride: null,
  removedPageKeys: [],
};

const composerOf = (text = ""): FakeComposer => ({
  text,
  chips: [],
  images: [],
  timeOverride: null,
  removedPageKeys: [],
  recallIndex: -1,
  recallDraft: null,
});

type Stored = Pick<ComposerState, "text" | "chips" | "timeOverride" | "removedPageKeys">;

// The draft store's contract: one payload per user+org and chat key, surviving a reload of the tab.
function fakeDrafts(saved = new Map<string, Stored>()) {
  return {
    saved,
    schedule: (key: string, sid: string, draft: Stored) =>
      saved.set(`${key}|${sid}`, JSON.parse(JSON.stringify(draft))),
    read: (key: string, sid: string) => saved.get(`${key}|${sid}`) ?? null,
    remove: (key: string, sid: string) => void saved.delete(`${key}|${sid}`),
  };
}

// The store's own shape for two chats: the turn, the composer and the key drafts are stored under.
function fakeStore(drafts = fakeDrafts()) {
  const store = reactive({
    drafts,
    state: {
      sessions: {
        s1: {
          turn: { state: "responding.writing" } as TurnState,
          composer: composerOf(),
          userOrgKey: "u1:default",
        },
        s2: {
          turn: { state: "idle" } as TurnState,
          composer: composerOf(),
          userOrgKey: "u1:default",
        },
      } as Record<string, { turn: TurnState; composer: FakeComposer; userOrgKey: string }>,
    },
    setDraft: vi.fn((sid: string, patch: Partial<ComposerState>) => {
      Object.assign(store.state.sessions[sid]!.composer, patch);
    }),
    sentComposer: [] as FakeComposer[],
    // Like the engine's `queueTurn`: the composer's content is what goes, and the field clears.
    send: vi.fn(async (sid: string): Promise<TurnTerminal | undefined> => {
      const composer = store.state.sessions[sid]!.composer;
      store.sentComposer.push(JSON.parse(JSON.stringify(composer)));
      Object.assign(composer, { text: "", chips: [], images: [] });
      return DONE as TurnTerminal;
    }),
    resend: vi.fn(
      async (_sid: string, _snapshot: ComposerSnapshot): Promise<TurnTerminal | undefined> =>
        DONE as TurnTerminal,
    ),
  });
  return store;
}

type Store = ReturnType<typeof fakeStore>;

function harness(sid = "s1", store: Store = fakeStore(), blocked?: () => boolean) {
  let queue!: ComposerQueue;
  const shown = ref(sid);
  const focus = vi.fn();
  const wrapper = mount(
    defineComponent({
      setup() {
        queue = useComposerQueue({ sid: () => shown.value, blocked, focus, store });
        return () => null;
      },
    }),
  );
  return { store, shown, focus, wrapper, queue: () => queue };
}

const composer = (store: Store, sid = "s1") => store.state.sessions[sid]!.composer;
const type = (store: Store, text: string, sid = "s1") => (composer(store, sid).text = text);
const sentText = (store: Store) => [
  ...store.sentComposer.map((c) => c.text),
  ...store.resend.mock.calls.map((call) => call[1].text),
];

afterEach(() => resetComposerQueueForTests());

const texts = (sid = "s1") => queuedOf(sid).map((item) => item.text);

describe("useComposerQueue: Enter while answering queues messages", () => {
  it("D11: holds five messages in order, refuses a sixth and a text over 2,000 characters", () => {
    const { queue, store } = harness();
    for (const text of ["one", "two", "three", "four", "five"]) {
      type(store, text);
      expect(queue().enqueue()).toBe("queued");
    }
    type(store, "six");
    expect(queue().enqueue()).toBe("full");
    expect(composer(store).text).toBe("six");
    expect(texts()).toEqual(["one", "two", "three", "four", "five"]);
    queue().remove(0);
    type(store, "x".repeat(2_001));
    expect(queue().enqueue()).toBe("too_long");
    type(store, "   ");
    expect(queue().enqueue()).toBe("empty");
  });

  it("D1: sends every queued message as one turn, joined by a blank line, with the first one's chips and window", async () => {
    const { queue, store } = harness();
    Object.assign(composer(store), { text: "draft an alert", chips: [ROW], timeOverride: WINDOW });
    queue().enqueue();
    type(store, "keep it to 6 h");
    queue().enqueue();
    store.state.sessions.s1!.turn = DONE;
    await flushPromises();
    expect(store.send).toHaveBeenCalledTimes(1);
    expect(store.sentComposer[0]).toMatchObject({
      text: "draft an alert\n\nkeep it to 6 h",
      chips: [ROW],
      timeOverride: WINDOW,
    });
    expect(queuedOf("s1")).toEqual([]);
  });

  it("moves each queued message's tokens to where they stand in the joined text", async () => {
    const { queue, store } = harness();
    const token = (label: string, tokenAt: number): ContextChip => ({
      ...ROW,
      id: `mention-${label}`,
      label: raw(label),
      provenance: "mention",
      tokenAt,
    });
    Object.assign(composer(store), { text: "  why @checkout", chips: [token("checkout", 6)] });
    queue().enqueue();
    Object.assign(composer(store), { text: "and @payments now", chips: [token("payments", 4)] });
    queue().enqueue();
    store.state.sessions.s1!.turn = DONE;
    await flushPromises();
    const sent = store.sentComposer[0]!;
    expect(sent.text).toBe("why @checkout\n\nand @payments now");
    expect(sent.chips.map((chip) => [chip.label, chip.tokenAt])).toEqual([
      ["checkout", 4],
      ["payments", 19],
    ]);
  });

  it("Remove deletes only that message", () => {
    const { queue, store } = harness();
    for (const text of ["one", "two", "three"]) {
      type(store, text);
      queue().enqueue();
    }
    queue().remove(1);
    expect(texts()).toEqual(["one", "three"]);
  });

  it("E1: a stopped answer holds the queue until Send, which sends it as one turn", async () => {
    const { queue, store } = harness();
    for (const text of ["one", "two"]) {
      type(store, text);
      queue().enqueue();
    }
    store.state.sessions.s1!.turn = STOPPED;
    await flushPromises();
    expect(store.send).not.toHaveBeenCalled();
    expect(queue().held.value).toBe(true);
    expect(queue().sendHeld()).toBe(true);
    await flushPromises();
    expect(store.sentComposer.map((c) => c.text)).toEqual(["one\n\ntwo"]);
  });

  it("Send waits while an answer runs", () => {
    const { queue, store } = harness();
    type(store, "one");
    queue().enqueue();
    expect(queue().sendHeld()).toBe(false);
    expect(texts()).toEqual(["one"]);
  });

  it("AC 6: a message the answer did not take goes first; held only once the answer ended", async () => {
    const { queue, store } = harness();
    type(store, "queued");
    queue().enqueue();
    queueFirst("s1", { ...SNAPSHOT, text: "injected" }, false);
    expect(texts()).toEqual(["injected", "queued"]);
    store.state.sessions.s1!.turn = DONE;
    await flushPromises();
    expect(store.sentComposer.map((c) => c.text)).toEqual(["injected\n\nqueued"]);
    queueFirst("s1", { ...SNAPSHOT, text: "late" }, true);
    expect(queue().queued.value).toMatchObject([{ text: "late", held: true }]);
  });

  it("Q1: queues the staged chip, image and time window with the text and clears them from the field", () => {
    const { queue, store } = harness();
    Object.assign(composer(store), {
      text: "why these errors?",
      chips: [ROW],
      images: [IMAGE],
      timeOverride: WINDOW,
    });
    expect(queue().enqueue()).toBe("queued");
    expect(queuedOf("s1")[0]?.snapshot).toMatchObject({
      text: "why these errors?",
      chips: [ROW],
      images: [IMAGE],
      timeOverride: WINDOW,
    });
    expect(composer(store)).toMatchObject({ text: "", chips: [], images: [] });
  });

  it("Q1: sends the queued message through the composer, chips and window included, when the answer ends well", async () => {
    const { queue, store } = harness();
    Object.assign(composer(store), { text: "and the p95?", chips: [ROW], timeOverride: WINDOW });
    queue().enqueue();
    store.state.sessions.s1!.turn = DONE;
    await flushPromises();
    expect(store.send).toHaveBeenCalledWith("s1");
    expect(store.resend).not.toHaveBeenCalled();
    expect(store.sentComposer[0]).toMatchObject({
      text: "and the p95?",
      chips: [ROW],
      timeOverride: WINDOW,
    });
    expect(queuedOf("s1")).toEqual([]);
  });

  it("a page chip alone is not a draft, so the queued message still goes through the composer", async () => {
    const { queue, store } = harness();
    type(store, "next");
    queue().enqueue();
    composer(store).chips = [PAGE];
    store.state.sessions.s1!.turn = DONE;
    await flushPromises();
    expect(sentText(store)).toEqual(["next"]);
    expect(store.send).toHaveBeenCalledTimes(1);
  });

  it("B-composer-12: sends the queued message alone and leaves the draft typed since in the field", async () => {
    const { queue, store } = harness();
    Object.assign(composer(store), { text: "AAA first queued", chips: [ROW] });
    queue().enqueue();
    type(store, "BBB second");
    store.state.sessions.s1!.turn = DONE;
    await flushPromises();
    expect(sentText(store)).toEqual(["AAA first queued"]);
    expect(store.resend.mock.calls[0]![1].chips).toEqual([ROW]);
    expect(composer(store).text).toBe("BBB second");
  });

  it("Q3: a refused send hands the message back into the empty field", async () => {
    const { queue, store } = harness();
    type(store, "and the p95?");
    queue().enqueue();
    store.send.mockImplementationOnce(async () => REFUSED);
    store.state.sessions.s1!.turn = DONE;
    await flushPromises();
    expect(composer(store).text).toBe("and the p95?");
    expect(queuedOf("s1")).toEqual([]);
  });

  it("Q3: a send that throws hands the message back instead of losing it", async () => {
    const { queue, store } = harness();
    type(store, "and the p95?");
    queue().enqueue();
    store.send.mockImplementationOnce(async (sid: string) => {
      store.state.sessions[sid]!.composer.text = "";
      throw new Error("network");
    });
    store.state.sessions.s1!.turn = DONE;
    await flushPromises();
    expect(queuedOf("s1")).toMatchObject([{ text: "and the p95?", held: true }]);
  });

  it("Q3: a refused send with a draft typed since keeps the message queued for Edit, and never retries it alone", async () => {
    const { queue, store } = harness();
    type(store, "queued");
    queue().enqueue();
    type(store, "typed later");
    store.resend.mockImplementation(async () => REFUSED);
    store.state.sessions.s1!.turn = DONE;
    await flushPromises();
    await flushPromises();
    expect(store.resend).toHaveBeenCalledTimes(1);
    expect(queuedOf("s1")).toMatchObject([{ text: "queued", held: true, heldBy: "refused" }]);
    expect(composer(store).text).toBe("typed later");
  });

  it("Q3: an answer the server refused holds the queue as refused, a stopped one as stopped", async () => {
    const refused = harness();
    type(refused.store, "next");
    refused.queue().enqueue();
    refused.store.state.sessions.s1!.turn = REFUSED as TurnState;
    await flushPromises();
    expect(queuedOf("s1")).toMatchObject([{ text: "next", held: true, heldBy: "refused" }]);
    resetComposerQueueForTests();
    const stopped = harness();
    type(stopped.store, "next");
    stopped.queue().enqueue();
    stopped.store.state.sessions.s1!.turn = STOPPED;
    await flushPromises();
    expect(queuedOf("s1")[0]?.heldBy).toBeUndefined();
  });

  it("Q3: a composer that would refuse Send holds the queued message instead of sending it", async () => {
    const lost = ref(true);
    const { queue, store } = harness("s1", fakeStore(), () => lost.value);
    type(store, "next");
    queue().enqueue();
    store.state.sessions.s1!.turn = DONE;
    await flushPromises();
    expect(store.send).not.toHaveBeenCalled();
    expect(queuedOf("s1")).toMatchObject([{ text: "next", held: true }]);
  });

  it("Q3: a held message with a draft typed since stays queued, unsent", async () => {
    const { queue, store } = harness("s1", fakeStore(), () => true);
    type(store, "next");
    queue().enqueue();
    type(store, "typed later");
    store.state.sessions.s1!.turn = DONE;
    await flushPromises();
    expect(store.resend).not.toHaveBeenCalled();
    expect(queuedOf("s1")).toMatchObject([{ text: "next", held: true }]);
  });

  it("E1: holds the queue, never sending it, after an answer that did not finish", async () => {
    const { queue, store } = harness();
    Object.assign(composer(store), { text: "and the p95?", chips: [ROW] });
    queue().enqueue();
    store.state.sessions.s1!.turn = STOPPED;
    await flushPromises();
    expect(store.send).not.toHaveBeenCalled();
    expect(composer(store).text).toBe("");
    expect(queuedOf("s1")).toMatchObject([{ text: "and the p95?", held: true }]);
  });

  it("B-composer-12: keeps the message queued, never joined, when the field holds a draft after a stop", async () => {
    const { queue, store } = harness();
    type(store, "first");
    queue().enqueue();
    type(store, "second");
    store.state.sessions.s1!.turn = STOPPED;
    await flushPromises();
    expect(store.resend).not.toHaveBeenCalled();
    expect(composer(store).text).toBe("second");
    expect(texts()).toEqual(["first"]);
  });

  it("Edit swaps the queued message and the draft, chips included, never joining them", () => {
    const { queue, store, focus } = harness();
    Object.assign(composer(store), { text: "first", chips: [ROW] });
    queue().enqueue();
    type(store, "more");
    queue().edit(0);
    expect(composer(store)).toMatchObject({ text: "first", chips: [ROW] });
    expect(texts()).toEqual(["more"]);
    expect(focus).toHaveBeenCalled();
  });

  it("Edit after the answer ended never sends the draft it swaps into the queue", async () => {
    const { queue, store } = harness("s1", fakeStore(), () => true);
    type(store, "first");
    queue().enqueue();
    type(store, "typed later");
    store.state.sessions.s1!.turn = DONE;
    await flushPromises();
    queue().edit(0);
    await flushPromises();
    expect(store.send).not.toHaveBeenCalled();
    expect(store.resend).not.toHaveBeenCalled();
    expect(composer(store).text).toBe("first");
    expect(queuedOf("s1")).toMatchObject([{ text: "typed later", held: true }]);
  });

  it("Edit with an empty field takes the message out of the queue", () => {
    const { queue, store } = harness();
    type(store, "first");
    queue().enqueue();
    queue().edit(0);
    expect(composer(store).text).toBe("first");
    expect(queue().queued.value).toEqual([]);
  });

  it("shares one queue per chat, so a second composer on it never sends twice", async () => {
    const store = fakeStore();
    const one = harness("s1", store);
    const two = harness("s1", store);
    type(store, "only once");
    one.queue().enqueue();
    expect(two.queue().queued.value[0]?.text).toBe("only once");
    store.state.sessions.s1!.turn = DONE;
    await flushPromises();
    expect(store.send).toHaveBeenCalledTimes(1);
  });

  it("B-composer-8: sends a chat's queued message when its turn ends while another chat is shown", async () => {
    const { queue, store, shown } = harness();
    type(store, "Now say only: QUEUED-SWITCH");
    queue().enqueue();
    shown.value = "s2";
    await nextTick();
    store.state.sessions.s1!.turn = DONE;
    await flushPromises();
    expect(sentText(store)).toEqual(["Now say only: QUEUED-SWITCH"]);
    expect(queuedOf("s1")).toEqual([]);
  });

  it("B-composer-8: off screen, a stopped turn holds the queue", async () => {
    const { queue, store, shown } = harness();
    type(store, "follow-up");
    queue().enqueue();
    shown.value = "s2";
    store.state.sessions.s1!.turn = STOPPED;
    await flushPromises();
    expect(store.send).not.toHaveBeenCalled();
    expect(queuedOf("s1")).toMatchObject([{ text: "follow-up", held: true }]);
  });

  it("B-composer-8: off screen, a draft typed since stays and the queued text still goes", async () => {
    const { queue, store, shown } = harness();
    type(store, "queued");
    queue().enqueue();
    type(store, "typed later");
    shown.value = "s2";
    store.state.sessions.s1!.turn = DONE;
    await flushPromises();
    expect(sentText(store)).toEqual(["queued"]);
    expect(composer(store).text).toBe("typed later");
  });
});

describe("useComposerQueue: a queued message leaves with its chat (S2-5)", () => {
  it.each(["dropSession", "reset"] as const)(
    "drops the queued message, in memory and in storage, on %s",
    async (how) => {
      const { store } = fakeAssistant();
      const sid = store.createSession({
        origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
      });
      const session = store.state.sessions[sid];
      session.turn = { state: "responding.writing" };
      let queue!: ComposerQueue;
      mount(
        defineComponent({
          setup() {
            queue = useComposerQueue({ sid: () => sid, store });
            return () => null;
          },
        }),
      );
      session.composer.text = "and the one before?";
      expect(queue.enqueue()).toBe("queued");
      store.drafts.flush();
      expect(store.drafts.read(session.userOrgKey, queuedDraftSid(sid))).toMatchObject({
        text: "and the one before?",
      });
      const key = session.userOrgKey;
      if (how === "dropSession") store.dropSession(sid);
      else store.reset();
      await flushPromises();
      expect(queuedOf(sid)).toEqual([]);
      if (how === "dropSession") expect(store.drafts.read(key, queuedDraftSid(sid))).toBeNull();
    },
  );
});

describe("useComposerQueue: a queued message survives a reload (Q2)", () => {
  const KEY = "u1:default|s1:queued";

  it("stores the queued message beside the chat's draft, without its images, and keeps it once taken", () => {
    const { queue, store } = harness();
    Object.assign(composer(store), { text: "next", chips: [ROW], images: [IMAGE] });
    queue().enqueue();
    expect(store.drafts.saved.get(KEY)).toEqual({
      text: "next",
      chips: [ROW],
      timeOverride: null,
      removedPageKeys: [],
    });
    // Its turn is not admitted yet, so a reload must still find it.
    takeQueued("s1");
    expect(store.drafts.saved.has(KEY)).toBe(true);
  });

  it("E5: after a reload, every queued message comes back held, in order, and is never sent on its own", async () => {
    const before = harness();
    Object.assign(composer(before.store), { text: "next", chips: [ROW], timeOverride: WINDOW });
    before.queue().enqueue();
    type(before.store, "and then");
    before.queue().enqueue();
    expect(before.store.drafts.saved.get("u1:default|s1:queued:1")).toMatchObject({
      text: "and then",
    });
    before.wrapper.unmount();
    resetComposerQueueForTests();
    const store = fakeStore(fakeDrafts(before.store.drafts.saved));
    store.state.sessions.s1!.turn = DONE;
    harness("s1", store);
    await flushPromises();
    expect(store.send).not.toHaveBeenCalled();
    expect(queuedOf("s1")).toMatchObject([
      { text: "next", held: true, snapshot: { chips: [ROW], timeOverride: WINDOW } },
      { text: "and then", held: true },
    ]);
  });

  it("restores a single message stored before the queue held several", async () => {
    const drafts = fakeDrafts();
    drafts.saved.set(KEY, { text: "old", chips: [], timeOverride: null, removedPageKeys: [] });
    const store = fakeStore(drafts);
    store.state.sessions.s1!.turn = DONE;
    harness("s1", store);
    await flushPromises();
    expect(queuedOf("s1")).toMatchObject([{ text: "old", held: true }]);
  });

  it("after a reload with a draft in the field, keeps the message queued for Edit", async () => {
    const before = harness();
    type(before.store, "next");
    before.queue().enqueue();
    resetComposerQueueForTests();
    const store = fakeStore(fakeDrafts(before.store.drafts.saved));
    store.state.sessions.s1!.turn = DONE;
    type(store, "typed after reload");
    harness("s1", store);
    await flushPromises();
    expect(store.send).not.toHaveBeenCalled();
    expect(store.resend).not.toHaveBeenCalled();
    expect(queuedOf("s1")).toMatchObject([{ text: "next", held: true }]);
  });
});

describe("useComposerQueue: a message posted into the answer that no step read (F1)", () => {
  const steerBlock = (id: string, text: string, state: string) => ({
    type: "steer",
    steer: { id, text, state },
  });
  const answer = (store: Store, ...blocks: ReturnType<typeof steerBlock>[]) => {
    (store.state.sessions.s1 as Record<string, unknown>).messages = [
      { role: "assistant", contentBlocks: blocks },
    ];
  };

  it("a full queue takes a refused message into its first one, so the cap and the stored keys agree", async () => {
    const { queue, store } = harness();
    for (const text of ["one", "two", "three", "four", "five"]) {
      type(store, text);
      queue().enqueue();
    }
    queueFirst("s1", { ...SNAPSHOT, text: "injected", chips: [ROW] }, false);
    expect(queuedOf("s1")).toHaveLength(QUEUE_LIMIT);
    expect(queuedOf("s1")[0]).toMatchObject({
      text: "injected\n\none",
      snapshot: { chips: [ROW] },
    });
    await flushPromises();
    const keys = [...store.drafts.saved.keys()].filter((key) => key.includes(":queued"));
    expect(keys).toHaveLength(QUEUE_LIMIT);
    expect(keys).not.toContain(`u1:default|${queuedDraftSid("s1", QUEUE_LIMIT)}`);
  });

  it("D1: the joined message keeps every item's chips and only the first item's time window", async () => {
    const { queue, store } = harness();
    type(store, "first");
    queue().enqueue();
    Object.assign(composer(store), { text: "second", chips: [ROW], timeOverride: WINDOW });
    queue().enqueue();
    store.state.sessions.s1!.turn = DONE;
    await flushPromises();
    expect(store.sentComposer[0]).toMatchObject({
      text: "first\n\nsecond",
      chips: [ROW],
      timeOverride: null,
    });
  });

  it("a steer whose answer ends before its 200 is queued at once with its chips, once", async () => {
    const { store } = harness();
    let answered!: (body: unknown) => void;
    const posted = postSteer(
      "s1",
      "stg_a",
      { ...SNAPSHOT, text: "check the deploy", chips: [PAGE] },
      () => new Promise((resolve) => (answered = resolve)),
    );
    answer(store, steerBlock("stg_a", "check the deploy", "unread"));
    store.state.sessions.s1!.turn = STOPPED;
    await flushPromises();
    const queued = [
      { text: "check the deploy", held: true, steerIds: ["stg_a"], snapshot: { chips: [PAGE] } },
    ];
    expect(queuedOf("s1")).toMatchObject(queued);
    answered({ steer_id: "stg_a" });
    await posted;
    await flushPromises();
    expect(queuedOf("s1")).toMatchObject(queued);
  });

  it("keeps watching a posted message after its composer is gone", async () => {
    const { store, wrapper } = harness();
    await postSteer("s1", "stg_a", { ...SNAPSHOT, text: "check the deploy" }, async () => ({
      steer_id: "stg_a",
    }));
    wrapper.unmount();
    answer(store, steerBlock("stg_a", "check the deploy", "unread"));
    store.state.sessions.s1!.turn = STOPPED;
    await flushPromises();
    expect(texts()).toEqual(["check the deploy"]);
  });

  it("a steer read or held by the session is let go; one the answer never settled is queued", async () => {
    const { store } = harness();
    for (const id of ["stg_a", "stg_b", "stg_c"])
      await postSteer("s1", id, { ...SNAPSHOT, text: id }, async () => ({ steer_id: id }));
    answer(store, steerBlock("stg_a", "a", "read"), steerBlock("stg_b", "b", "pending"));
    store.state.sessions.s1!.turn = STOPPED;
    await flushPromises();
    // An ephemeral stop or an ignored interrupt leaves no fate; the server drops a delivered copy.
    expect(queuedOf("s1")).toMatchObject([{ text: "stg_c", held: true, steerIds: ["stg_c"] }]);
  });

  it("a steer posted before a reload comes back held, and a removed one never comes back", async () => {
    const { store } = harness();
    void postSteer(
      "s1",
      "stg_a",
      { ...SNAPSHOT, text: "check the deploy" },
      () => new Promise(() => {}),
    );
    await flushPromises();
    expect(texts()).toEqual([]);
    const reload = (saved: Map<string, Stored>) => {
      resetComposerQueueForTests();
      const reloaded = fakeStore(fakeDrafts(saved));
      (reloaded.state.sessions.s1 as Record<string, unknown>).messages = [
        { role: "assistant", contentBlocks: [steerBlock("stg_b", "keep it to 6 h", "unread")] },
      ];
      reloaded.state.sessions.s1!.turn = STOPPED;
      return harness("s1", reloaded);
    };
    const first = reload(store.drafts.saved);
    await flushPromises();
    expect(queuedOf("s1")).toMatchObject([
      { text: "keep it to 6 h", held: true, steerIds: ["stg_b"] },
      { text: "check the deploy", held: true, steerIds: ["stg_a"] },
    ]);
    first.queue().remove(1);
    first.queue().remove(0);
    await flushPromises();
    reload(first.store.drafts.saved);
    await flushPromises();
    expect(texts()).toEqual([]);
  });

  it("a queued copy leaves the queue once a later snapshot shows the agent read it", async () => {
    const { store } = harness();
    queueFirst("s1", { ...SNAPSHOT, text: "check the deploy" }, false, "stg_a");
    expect(texts()).toEqual(["check the deploy"]);
    answer(store, steerBlock("stg_a", "check the deploy", "read"));
    await flushPromises();
    expect(texts()).toEqual([]);
  });

  it("a drained queue names each part's steer, so the server can drop a delivered copy", async () => {
    const { queue, store } = harness();
    queueFirst("s1", { ...SNAPSHOT, text: "check the deploy" }, false, "stg_a");
    type(store, "and the error rate?");
    queue().enqueue();
    store.state.sessions.s1!.turn = DONE;
    await flushPromises();
    expect(store.sentComposer[0]).toMatchObject({
      text: "check the deploy\n\nand the error rate?",
      queuedParts: [
        { text: "check the deploy", steerId: "stg_a" },
        { text: "and the error rate?" },
      ],
    });
  });

  it("a late refusal of a steer the stopped answer already queued does not queue it twice", async () => {
    const { store } = harness();
    let refuse!: (error: unknown) => void;
    const posted = postSteer(
      "s1",
      "stg_a",
      { ...SNAPSHOT, text: "check the deploy" },
      () => new Promise((_, reject) => (refuse = reject)),
    );
    answer(store, steerBlock("stg_a", "check the deploy", "unread"));
    store.state.sessions.s1!.turn = STOPPED;
    await flushPromises();
    refuse({ response: { status: 409 } });
    await posted.catch(() =>
      queueFirst("s1", { ...SNAPSHOT, text: "check the deploy" }, true, "stg_a"),
    );
    await flushPromises();
    expect(queuedOf("s1")).toMatchObject([{ text: "check the deploy", steerIds: ["stg_a"] }]);
  });

  it("a late refusal of a steer the user removed after Stop does not queue it again", async () => {
    const { queue, store } = harness();
    let refuse!: (error: unknown) => void;
    const posted = postSteer(
      "s1",
      "stg_a",
      { ...SNAPSHOT, text: "check the deploy" },
      () => new Promise((_, reject) => (refuse = reject)),
    );
    answer(store, steerBlock("stg_a", "check the deploy", "unread"));
    store.state.sessions.s1!.turn = STOPPED;
    await flushPromises();
    queue().remove(0);
    refuse({ response: { status: 503 } });
    await posted.catch(() =>
      queueFirst("s1", { ...SNAPSHOT, text: "check the deploy" }, true, "stg_a"),
    );
    await flushPromises();
    expect(texts()).toEqual([]);
  });

  it("a steer merged into a full queue keeps its own part across a reload and leaves alone once read", async () => {
    const { queue, store } = harness();
    for (const text of ["one", "two", "three", "four", "five"]) {
      type(store, text);
      queue().enqueue();
    }
    queueFirst("s1", { ...SNAPSHOT, text: "check the deploy" }, false, "stg_a");
    await flushPromises();
    resetComposerQueueForTests();
    const reloaded = fakeStore(fakeDrafts(store.drafts.saved));
    reloaded.state.sessions.s1!.turn = STOPPED;
    harness("s1", reloaded);
    await flushPromises();
    expect(queuedOf("s1")[0]!.snapshot.queuedParts).toEqual([
      { text: "check the deploy", steerId: "stg_a" },
      { text: "one" },
    ]);
    answer(reloaded, steerBlock("stg_a", "check the deploy", "read"));
    await flushPromises();
    expect(texts()).toEqual(["one", "two", "three", "four", "five"]);
    expect(queuedOf("s1")[0]).not.toHaveProperty("steerIds");
  });

  it("a held queue sent with a draft in the field stays stored until the turn is admitted", async () => {
    const { queue, store } = harness();
    store.state.sessions.s1!.turn = STOPPED;
    queueFirst("s1", { ...SNAPSHOT, text: "check the deploy" }, true, "stg_a");
    type(store, "a separate draft");
    // Like the engine, the turn is queued before the page context is read and the request posted.
    store.resend.mockImplementation(() => {
      store.state.sessions.s1!.turn = { state: "queued" } as TurnState;
      return new Promise(() => {});
    });
    expect(queue().sendHeld()).toBe(true);
    await flushPromises();
    const key = `u1:default|${queuedDraftSid("s1", 0)}`;
    expect(store.drafts.saved.get(key)).toMatchObject({ text: "check the deploy" });
    store.state.sessions.s1!.turn = { state: "responding.writing" } as TurnState;
    await flushPromises();
    expect(store.drafts.saved.has(key)).toBe(false);
  });

  it("E5: after a reload, the last answer's unread steer is queued once, not again on the next reload", async () => {
    const { store } = harness();
    answer(store, steerBlock("stg_a", "check the deploy", "unread"));
    store.state.sessions.s1!.turn = STOPPED;
    await flushPromises();
    expect(queuedOf("s1")).toMatchObject([{ text: "check the deploy", held: true }]);
    resetComposerQueueForTests();
    const reloaded = fakeStore(fakeDrafts(store.drafts.saved));
    (reloaded.state.sessions.s1 as Record<string, unknown>).messages = (
      store.state.sessions.s1 as Record<string, unknown>
    ).messages;
    reloaded.state.sessions.s1!.turn = STOPPED;
    harness("s1", reloaded);
    await flushPromises();
    expect(texts()).toEqual(["check the deploy"]);
  });
});

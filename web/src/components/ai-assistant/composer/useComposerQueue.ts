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

import {
  computed,
  effectScope,
  onScopeDispose,
  reactive,
  toRaw,
  watch,
  type ComputedRef,
  type EffectScope,
} from "vue";

import {
  QUEUE_LIMIT,
  isRunning,
  queuedDraftSid,
  useAssistantStore,
  type ComposerSnapshot,
  type ComposerState,
  type Sid,
  type TurnTerminal,
} from "@/composables/assistant";

/** The longest message the queue takes, the same cap as a message sent into a running answer (D11). */
export const QUEUED_MAX_CHARS = 2_000;

// Keyed by chat, so a container move or a second composer on the same chat sees one queue.
const queues = reactive(new Map<string, QueuedMessage[]>());

// The composer showing a chat says whether a send there is held (no access, cooldown, credits).
const guards = new Map<string, () => boolean>();

// One drain for the app's store, outside any component, so a chat's queue goes when its turn ends wherever the user is.
let drain: { store: QueueStore; scope: EffectScope } | null = null;

export interface QueuedMessage {
  text: string;
  at: number;
  /** Everything staged with the text, so it goes out as it was when Enter was pressed. */
  snapshot: ComposerSnapshot;
  /** Never sent on its own: the answer stopped, a send was refused, or it came back from a reload. */
  held?: true;
}

export type EnqueueResult = "queued" | "empty" | "full" | "too_long";

export interface ComposerQueueOptions {
  sid(): Sid | null;
  /** True while this composer would refuse Send for the chat it shows. */
  blocked?(): boolean;
  /** Called after Edit puts the queued message in the field. */
  focus?(): void;
  /** The store whose turn ends drain the queue of a chat no composer shows; the app's own by default. */
  store?: QueueStore;
}

type QueueComposer = Pick<
  ComposerState,
  "text" | "chips" | "images" | "timeOverride" | "removedPageKeys" | "homeStarter"
>;

type StoredQueue = Pick<
  ComposerState,
  "text" | "chips" | "timeOverride" | "removedPageKeys" | "homeStarter"
>;

/** The slice of the assistant store the background drain reads and drives. */
export interface QueueStore {
  state: {
    sessions: Record<
      string,
      | {
          turn: Parameters<typeof isRunning>[0];
          composer: QueueComposer;
          userOrgKey: string;
          record?: { ephemeral?: boolean };
        }
      | undefined
    >;
  };
  /** The store's tab-scoped draft storage, keyed by user+org and chat. */
  drafts: {
    schedule(userOrgKey: string, sid: Sid, draft: StoredQueue): void;
    read(userOrgKey: string, sid: Sid): StoredQueue | null;
    remove(userOrgKey: string, sid: Sid): void;
  };
  setDraft(sid: Sid, patch: Partial<ComposerState>): void;
  send(sid: Sid): Promise<TurnTerminal | undefined>;
  resend(sid: Sid, snapshot: ComposerSnapshot, input: "typed"): Promise<TurnTerminal | undefined>;
}

export interface ComposerQueue {
  queued: ComputedRef<QueuedMessage[]>;
  /** True when the queue waits for the user: it never sends on its own. */
  held: ComputedRef<boolean>;
  /** Moves the whole draft to the end of the queue until the answer ends. */
  enqueue(): EnqueueResult;
  /** Puts one queued message in the field; a draft there takes its place in the queue. */
  edit(index: number): void;
  remove(index: number): void;
  /** Sends a held queue as one message; false while an answer runs. */
  sendHeld(): boolean;
}

/** The messages waiting in a chat, oldest first. */
export function queuedOf(sid: Sid | null): QueuedMessage[] {
  return sid ? (queues.get(sid) ?? []) : [];
}

/** Removes and returns a chat's queued messages; only one caller ever gets them. */
export function takeQueued(sid: Sid): QueuedMessage[] {
  const items = queues.get(sid) ?? [];
  queues.delete(sid);
  if (items.length) writeStored(sid, []);
  return items;
}

/** A message the running answer did not take goes first; held when no answer runs to end. */
export function queueFirst(sid: Sid, snapshot: ComposerSnapshot, held: boolean): void {
  const item: QueuedMessage = { text: snapshot.text, at: Date.now(), snapshot };
  putQueued(sid, [held ? { ...item, held: true } : item, ...queuedOf(sid)]);
}

/** Messages queued while an answer runs; together they send as one message when it ends (D1). */
export function useComposerQueue(options: ComposerQueueOptions): ComposerQueue {
  const store = options.store ?? useAssistantStore();
  const queued = computed(() => queuedOf(options.sid()));
  const held = computed(() => queued.value.some((item) => item.held));
  const blocked = options.blocked;

  if (blocked) {
    let owned: Sid | null = null;
    const release = () => {
      if (owned && guards.get(owned) === blocked) guards.delete(owned);
    };
    watch(
      options.sid,
      (sid) => {
        release();
        owned = sid;
        if (sid) guards.set(sid, blocked);
      },
      { immediate: true },
    );
    onScopeDispose(release);
  }
  watch(options.sid, (sid) => sid && restoreStored(store, sid), { immediate: true });

  function enqueue(): EnqueueResult {
    const sid = options.sid();
    const composer = sid ? store.state.sessions[sid]?.composer : undefined;
    if (!sid || !composer || !holdsDraft(composer)) return "empty";
    const items = queuedOf(sid);
    if (items.length >= QUEUE_LIMIT) return "full";
    if (composer.text.trim().length > QUEUED_MAX_CHARS) return "too_long";
    const item: QueuedMessage = {
      text: composer.text,
      at: Date.now(),
      snapshot: snapshotOf(composer),
    };
    putQueued(sid, [
      ...items,
      items.some((queued) => queued.held) ? { ...item, held: true } : item,
    ]);
    store.setDraft(sid, clearedDraft());
    return "queued";
  }

  // Never joins the two: with a draft in the field the queued message and the draft swap places.
  function edit(index: number): void {
    const sid = options.sid();
    const session = sid ? store.state.sessions[sid] : undefined;
    const items = [...queuedOf(sid)];
    const item = items[index];
    if (!sid || !session || !item) return;
    const { composer } = session;
    // With no answer running, nothing would end to send it, so the swapped draft waits for the user.
    const swapHeld = !isRunning(session.turn) || item.held ? { held: true as const } : {};
    if (holdsDraft(composer))
      items[index] = {
        text: composer.text,
        at: Date.now(),
        snapshot: snapshotOf(composer),
        ...swapHeld,
      };
    else items.splice(index, 1);
    putQueued(sid, items);
    store.setDraft(sid, draftOf(item.snapshot));
    options.focus?.();
  }

  function remove(index: number): void {
    const sid = options.sid();
    if (!sid || !queuedOf(sid)[index]) return;
    putQueued(
      sid,
      queuedOf(sid).filter((_, at) => at !== index),
    );
  }

  function sendHeld(): boolean {
    const sid = options.sid();
    const session = sid ? store.state.sessions[sid] : undefined;
    if (!sid || !session || isRunning(session.turn) || !queuedOf(sid).length) return false;
    sendQueued(store, sid, takeQueued(sid));
    return true;
  }

  installQueueDrain(store);
  return { queued, held, enqueue, edit, remove, sendHeld };
}

/** Sends or holds each chat's queue once its turn ended, whichever chat is on screen. */
export function installQueueDrain(store: QueueStore): void {
  if (drain?.store === store) return;
  drain?.scope.stop();
  const scope = effectScope(true);
  drain = { store, scope };
  scope.run(() => {
    watch(
      () => [...queues.keys()].filter((sid) => endedTurn(store, sid)),
      (ended) => ended.forEach((sid) => drainOne(store, sid)),
      { flush: "post", immediate: true },
    );
    // A deleted chat or a sign-out's reset takes the session away, so its queued messages go with it.
    watch(
      () => [...queues.keys()].filter((sid) => !store.state.sessions[sid]),
      (gone) => gone.forEach((sid) => queues.delete(sid)),
      { flush: "post", immediate: true },
    );
  });
}

/** Lets a spec start with no queued messages; never called by app code. */
export function resetComposerQueueForTests(): void {
  queues.clear();
  guards.clear();
  drain?.scope.stop();
  drain = null;
}

function endedTurn(store: QueueStore, sid: string): boolean {
  const session = store.state.sessions[sid];
  return !!session && !isRunning(session.turn) && !!queues.get(sid)?.some((item) => !item.held);
}

// Only an answer that ended well sends the queue; any other end holds it for Send, Edit or Remove (E1).
function drainOne(store: QueueStore, sid: Sid): void {
  const session = store.state.sessions[sid];
  const items = queuedOf(sid);
  if (!session || !items.length || isRunning(session.turn)) return;
  const sendable =
    session.turn.state === "done" && !items.some((item) => item.held) && !guards.get(sid)?.();
  if (sendable) return sendQueued(store, sid, takeQueued(sid));
  putQueued(
    sid,
    items.map((item) => ({ ...item, held: true as const })),
  );
}

// One message: the texts joined by a blank line, with the first one's chips and time window (D1).
function joined(items: QueuedMessage[]): ComposerSnapshot {
  const [first] = items;
  return {
    ...first!.snapshot,
    text: items.map((item) => item.snapshot.text.trim()).join("\n\n"),
    images: items.flatMap((item) => item.snapshot.images),
  };
}

// An empty field sends through the composer, as Enter would; a draft typed since stays and the queue goes on its own.
function sendQueued(store: QueueStore, sid: Sid, items: QueuedMessage[]): void {
  if (!items.length) return;
  const snapshot = joined(items);
  const composer = store.state.sessions[sid]!.composer;
  const viaComposer = !holdsDraft(composer);
  if (viaComposer) store.setDraft(sid, draftOf(snapshot));
  let sent: Promise<TurnTerminal | undefined>;
  try {
    sent = viaComposer ? store.send(sid) : store.resend(sid, snapshot, "typed");
  } catch (error) {
    sent = Promise.reject(error);
  }
  void sent.then(
    (result) => result?.state === "refused" && handBack(store, sid, items, snapshot),
    () => handBack(store, sid, items, snapshot),
  );
}

// A refused send must not lose a message: the composer still showing it keeps it, else the queue holds them again.
function handBack(
  store: QueueStore,
  sid: Sid,
  items: QueuedMessage[],
  snapshot: ComposerSnapshot,
): void {
  const composer = store.state.sessions[sid]?.composer;
  if (composer && composer.text === snapshot.text && holdsDraft(composer)) return;
  putQueued(sid, [...items.map((item) => ({ ...item, held: true as const })), ...queuedOf(sid)]);
}

function putQueued(sid: Sid, items: QueuedMessage[]): void {
  if (items.length) queues.set(sid, items);
  else queues.delete(sid);
  writeStored(sid, items);
}

// Kept in the store's own draft storage under sibling keys, so sign-out's sweep of the user's drafts removes them too; images stay in memory.
function writeStored(sid: Sid, items: QueuedMessage[]): void {
  const store = drain?.store;
  const session = store?.state.sessions[sid];
  if (!store || !session?.userOrgKey || session.record?.ephemeral) return;
  for (let index = 0; index <= QUEUE_LIMIT; index++) {
    const item = items[index];
    const key = queuedDraftSid(sid, index);
    if (!item) {
      store.drafts.remove(session.userOrgKey, key);
      continue;
    }
    const { text, chips, timeOverride, removedPageKeys, homeStarter } = item.snapshot;
    store.drafts.schedule(session.userOrgKey, key, {
      text,
      chips,
      timeOverride,
      removedPageKeys: removedPageKeys ?? [],
      ...(homeStarter && { homeStarter }),
    });
  }
}

// Messages queued before a reload are held: their answer is gone, so they wait for the user to send them.
function restoreStored(store: QueueStore, sid: Sid): void {
  const session = store.state.sessions[sid];
  if (queues.has(sid) || !session?.userOrgKey || session.record?.ephemeral) return;
  const items: QueuedMessage[] = [];
  for (let index = 0; index <= QUEUE_LIMIT; index++) {
    const stored = store.drafts.read(session.userOrgKey, queuedDraftSid(sid, index));
    if (!stored || !holdsDraft({ ...stored, images: [] })) continue;
    const snapshot: ComposerSnapshot = {
      text: stored.text,
      chips: stored.chips,
      images: [],
      mentions: [],
      timeOverride: stored.timeOverride,
      removedPageKeys: stored.removedPageKeys,
      ...(stored.homeStarter && { homeStarter: true }),
    };
    items.push({ text: stored.text, at: Date.now(), snapshot, held: true });
  }
  if (items.length) queues.set(sid, items);
}

// Page chips come with the page, so they alone are not a draft.
function holdsDraft(composer: QueueComposer): boolean {
  return (
    /[^@\s]/.test(composer.text) ||
    composer.images.length > 0 ||
    composer.chips.some((chip) => chip.provenance !== "page")
  );
}

function snapshotOf(composer: QueueComposer): ComposerSnapshot {
  const raw = toRaw(composer);
  return {
    text: raw.text,
    chips: raw.chips.map((chip) => ({ ...toRaw(chip) })),
    images: [...raw.images],
    mentions: [],
    timeOverride: raw.timeOverride ? { ...raw.timeOverride } : null,
    removedPageKeys: [...raw.removedPageKeys],
    ...(raw.homeStarter && { homeStarter: true }),
  };
}

function draftOf(snapshot: ComposerSnapshot): Partial<ComposerState> {
  return {
    text: snapshot.text,
    chips: snapshot.chips.map((chip) => ({ ...chip })),
    images: [...snapshot.images],
    timeOverride: snapshot.timeOverride ? { ...snapshot.timeOverride } : null,
    removedPageKeys: [...(snapshot.removedPageKeys ?? [])],
    homeStarter: snapshot.homeStarter,
    recallIndex: -1,
    recallDraft: null,
  };
}

function clearedDraft(): Partial<ComposerState> {
  return {
    text: "",
    chips: [],
    images: [],
    recallIndex: -1,
    recallDraft: null,
    homeStarter: undefined,
  };
}

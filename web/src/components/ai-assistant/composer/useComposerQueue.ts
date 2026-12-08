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
  queuedDraftSids,
  steerLedgerSid,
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

// Messages this tab posted into a running answer, by steer id, until the answer settles them.
const steersInFlight = new Map<string, { sid: Sid; snapshot: ComposerSnapshot }>();

// Per chat, the steer ids this tab already queued, removed or let go, so a replayed `unread` queues each once.
const settledSteers = new Map<Sid, Set<string>>();

// The ledger keeps this many settled ids per chat; older ones belong to answers long gone.
const SETTLED_KEPT = 50;

// Posts still waiting for their steer id, per chat; until they answer, an unread steer may be theirs.
const steersPosting = reactive(new Map<Sid, number>());

// Messages taken from a chat's queue whose turn is not admitted yet; stored until it is, so a reload keeps them.
const sending = new Map<Sid, QueuedMessage[]>();

export interface QueuedMessage {
  text: string;
  at: number;
  /** Everything staged with the text, so it goes out as it was when Enter was pressed. */
  snapshot: ComposerSnapshot;
  /** Never sent on its own: the answer stopped, a send was refused, or it came back from a reload. */
  held?: true;
  /** Why it is held when the user did not stop it: the server refused the send, or the answer failed. */
  heldBy?: QueueHoldReason;
  /** The steers it carries that a running answer did not read. */
  steerIds?: string[];
}

export type QueueHoldReason = "refused" | "failed";

export type EnqueueResult = "queued" | "empty" | "full" | "too_long";

const STEER_ID_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** A steer id (`stg_` + 27 alphanumerics), made when the user sends, so every copy of the message shares it. */
export function newSteerId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(27));
  return `stg_${Array.from(bytes, (byte) => STEER_ID_ALPHABET[byte % STEER_ID_ALPHABET.length]).join("")}`;
}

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
  "text" | "chips" | "timeOverride" | "removedPageKeys" | "homeStarter" | "queuedParts"
> & { steerIds?: string[]; steering?: { id: string; text: string }[] };

type SteerState = "sent" | "read" | "unread" | "pending";

interface QueueMessage {
  contentBlocks?: { type: string; steer?: { id: string; text: string; state: SteerState } }[];
}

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
          messages?: QueueMessage[];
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
  if (items.length) sending.set(sid, [...(sending.get(sid) ?? []), ...items]);
  return items;
}

/** A message the running answer did not take goes first; held when no answer runs to end. */
export function queueFirst(
  sid: Sid,
  snapshot: ComposerSnapshot,
  held: boolean | QueueHoldReason,
  steerId?: string,
): void {
  // Stop and a late refusal of the same post can both hand it back; it waits once, and not after Remove.
  if (steerId && settled(sid, steerId)) return;
  if (steerId) settle(sid, steerId);
  const item: QueuedMessage = {
    text: snapshot.text,
    at: Date.now(),
    snapshot,
    ...(held && { held: true as const }),
    ...(typeof held === "string" && { heldBy: held }),
    ...(steerId && { steerIds: [steerId] }),
  };
  const items = queuedOf(sid);
  if (items.length < QUEUE_LIMIT) return putQueued(sid, [item, ...items]);
  // A full queue takes it into its first message: the queue is sent joined anyway, so nothing is lost.
  const [first, ...rest] = items;
  const merged = joined([item, first!]);
  const steerIds = [...(item.steerIds ?? []), ...(first!.steerIds ?? [])];
  putQueued(sid, [
    {
      text: merged.text,
      at: first!.at,
      snapshot: merged,
      ...((held || first!.held) && { held: true as const }),
      ...((item.heldBy ?? first!.heldBy) && { heldBy: item.heldBy ?? first!.heldBy }),
      ...(steerIds.length && { steerIds }),
    },
    ...rest,
  ]);
}

/** Posts a message into a running answer, then watches it until a step reads it or the answer ends.
 * Kept in the ledger from before the post, so a reload or a lost reply never loses the text. */
export async function postSteer(
  sid: Sid,
  steerId: string,
  snapshot: ComposerSnapshot,
  post: () => Promise<unknown>,
): Promise<void> {
  // A re-posted queued steer reuses its settled id; it must be able to come back once more.
  settledSteers.get(sid)?.delete(steerId);
  steersPosting.set(sid, (steersPosting.get(sid) ?? 0) + 1);
  steersInFlight.set(steerId, { sid, snapshot });
  writeLedger(sid);
  try {
    await post();
  } catch (error) {
    steersInFlight.delete(steerId);
    writeLedger(sid);
    throw error;
  } finally {
    const left = (steersPosting.get(sid) ?? 1) - 1;
    if (left > 0) steersPosting.set(sid, left);
    else steersPosting.delete(sid);
    // The answer may have settled it before this tab heard back.
    if (drain) settleSteers(drain.store);
  }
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
    const item = sid ? queuedOf(sid)[index] : undefined;
    if (!sid || !item) return;
    item.steerIds?.forEach((steerId) => settle(sid, steerId));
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
    watch(
      () => steerWatchKey(store),
      () => settleSteers(store),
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
  steersInFlight.clear();
  settledSteers.clear();
  steersPosting.clear();
  sending.clear();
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
  const reason = holdReasonOf(session.turn.state, !!guards.get(sid)?.());
  putQueued(
    sid,
    items.map((item) => (item.held ? item : held(item, reason))),
  );
}

function held(item: QueuedMessage, reason: QueueHoldReason | null): QueuedMessage {
  return { ...item, held: true, ...(reason && { heldBy: reason }) };
}

// A stop is the user's own; any other end that holds the queue says so instead of blaming them.
function holdReasonOf(turn: string, blocked: boolean): QueueHoldReason | null {
  if (turn === "refused" || (turn === "done" && blocked)) return "refused";
  return turn === "failed" ? "failed" : null;
}

// One message: the texts joined by a blank line, every item's chips and the first item's time window (D1).
function joined(items: QueuedMessage[]): ComposerSnapshot {
  const [first] = items;
  const chips = new Map<string, ComposerSnapshot["chips"][number]>();
  // Each text loses its leading blanks and follows the ones before it, so its tokens move by as much.
  let at = 0;
  for (const item of items) {
    const { text } = item.snapshot;
    const shift = at - (text.length - text.trimStart().length);
    for (const chip of item.snapshot.chips)
      chips.set(
        chip.id,
        typeof chip.tokenAt === "number" ? { ...chip, tokenAt: chip.tokenAt + shift } : chip,
      );
    at += text.trim().length + 2;
  }
  const removed = new Set(items.flatMap((item) => item.snapshot.removedPageKeys ?? []));
  // Each part names its steer, so the server drops a copy of one that already reached the agent.
  const queuedParts = items.flatMap(
    (item) =>
      item.snapshot.queuedParts ?? [
        {
          text: item.snapshot.text.trim(),
          ...(item.steerIds?.length === 1 && { steerId: item.steerIds[0] }),
        },
      ],
  );
  return {
    ...first!.snapshot,
    text: items.map((item) => item.snapshot.text.trim()).join("\n\n"),
    chips: [...chips.values()],
    images: items.flatMap((item) => item.snapshot.images),
    timeOverride: first!.snapshot.timeOverride,
    removedPageKeys: [...removed],
    ...(queuedParts.some((part) => part.steerId) && { queuedParts }),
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
  forgetOnceAdmitted(store, sid, items);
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
  letGo(sid, items);
  const composer = store.state.sessions[sid]?.composer;
  if (composer && composer.text === snapshot.text && holdsDraft(composer)) return;
  putQueued(sid, [...items.map((item) => held(item, "refused")), ...queuedOf(sid)]);
}

// Past `queued` and `connecting` the server holds the turn, so its taken messages leave storage.
function forgetOnceAdmitted(store: QueueStore, sid: Sid, items: QueuedMessage[]): void {
  const waiting = ["idle", "queued", "connecting", "awaiting_consent"];
  const admitted = () => !waiting.includes(store.state.sessions[sid]?.turn.state ?? "done");
  if (admitted()) return letGo(sid, items);
  const stop = watch(admitted, (yes) => {
    if (!yes) return;
    stop();
    letGo(sid, items);
  });
}

function letGo(sid: Sid, items: QueuedMessage[]): void {
  const left = (sending.get(sid) ?? []).filter((item) => !items.includes(item));
  if (left.length) sending.set(sid, left);
  else sending.delete(sid);
  writeStored(sid, queuedOf(sid));
}

function putQueued(sid: Sid, items: QueuedMessage[]): void {
  if (items.length) queues.set(sid, items);
  else queues.delete(sid);
  writeStored(sid, items);
}

// Kept in the store's own draft storage under sibling keys, so sign-out's sweep of the user's drafts removes them too; images stay in memory.
function writeStored(sid: Sid, queued: QueuedMessage[]): void {
  const store = drain?.store;
  const session = store?.state.sessions[sid];
  if (!store || !session?.userOrgKey || session.record?.ephemeral) return;
  const items = [...(sending.get(sid) ?? []), ...queued];
  queuedDraftSids(sid).forEach((key, index) => {
    const item = items[index];
    if (!item) return store.drafts.remove(session.userOrgKey, key);
    const { text, chips, timeOverride, removedPageKeys, homeStarter, queuedParts } = item.snapshot;
    store.drafts.schedule(session.userOrgKey, key, {
      text,
      chips,
      timeOverride,
      removedPageKeys: removedPageKeys ?? [],
      ...(homeStarter && { homeStarter }),
      ...(queuedParts && { queuedParts }),
      ...(item.steerIds?.length && { steerIds: item.steerIds }),
    });
  });
}

// The chat's settled steer ids and the messages still in flight, kept across a reload of this tab.
function writeLedger(sid: Sid): void {
  const store = drain?.store;
  const session = store?.state.sessions[sid];
  if (!store || !session?.userOrgKey || session.record?.ephemeral) return;
  const steering = [...steersInFlight]
    .filter(([, entry]) => entry.sid === sid)
    .map(([id, entry]) => ({ id, text: entry.snapshot.text }));
  store.drafts.schedule(session.userOrgKey, steerLedgerSid(sid), {
    text: "",
    chips: [],
    timeOverride: null,
    removedPageKeys: [],
    steerIds: [...(settledSteers.get(sid) ?? [])].slice(-SETTLED_KEPT),
    ...(steering.length && { steering }),
  });
}

function settle(sid: Sid, steerId: string): void {
  const ids = settledSteers.get(sid) ?? new Set<string>();
  ids.add(steerId);
  settledSteers.set(sid, ids);
  writeLedger(sid);
}

function settled(sid: Sid, steerId: string): boolean {
  return !!settledSteers.get(sid)?.has(steerId);
}

// A message in flight when the tab reloaded has no known fate: it goes back to the queue, held.
function restoreLedger(store: QueueStore, sid: Sid, userOrgKey: string): void {
  if (settledSteers.has(sid)) return;
  const ledger = store.drafts.read(userOrgKey, steerLedgerSid(sid));
  settledSteers.set(sid, new Set(ledger?.steerIds ?? []));
  for (const steer of ledger?.steering ?? [])
    if (steer.text.trim() && !settled(sid, steer.id))
      queueFirst(sid, textSnapshot(steer.text), true, steer.id);
}

// Messages queued before a reload are held: their answer is gone, so they wait for the user to send them.
function restoreStored(store: QueueStore, sid: Sid): void {
  const session = store.state.sessions[sid];
  if (!session?.userOrgKey || session.record?.ephemeral) return;
  if (queues.has(sid)) return restoreLedger(store, sid, session.userOrgKey);
  const items: QueuedMessage[] = [];
  for (const key of queuedDraftSids(sid)) {
    const stored = store.drafts.read(session.userOrgKey, key);
    if (!stored || !holdsDraft({ ...stored, images: [] })) continue;
    const snapshot: ComposerSnapshot = {
      text: stored.text,
      chips: stored.chips,
      images: [],
      mentions: [],
      timeOverride: stored.timeOverride,
      removedPageKeys: stored.removedPageKeys,
      ...(stored.homeStarter && { homeStarter: true }),
      ...(stored.queuedParts && { queuedParts: stored.queuedParts }),
    };
    items.push({
      text: stored.text,
      at: Date.now(),
      snapshot,
      held: true,
      ...(stored.steerIds?.length && { steerIds: stored.steerIds }),
    });
  }
  if (items.length) queues.set(sid, items);
  restoreLedger(store, sid, session.userOrgKey);
}

// What decides an in-flight or replayed steer: each chat's last steer states and whether its answer runs.
function steerWatchKey(store: QueueStore): string {
  const parts: string[] = [];
  for (const [sid, session] of Object.entries(store.state.sessions)) {
    const steers = session ? lastSteers(session) : [];
    if (!session || (!steers.length && !inFlightOf(sid).length)) continue;
    const states = steers.map((steer) => `${steer.id}=${steer.state}`).join(",");
    parts.push(`${sid}:${isRunning(session.turn)}:${states}:${inFlightOf(sid).join(",")}`);
  }
  return parts.join("|");
}

// A steer the agent read, or the session holds, is let go; any other goes first in the queue once its
// answer ends, since the server drops a copy that already arrived. Read ones also leave the queue.
function settleSteers(store: QueueStore): void {
  for (const [sid, session] of Object.entries(store.state.sessions)) {
    if (!session) continue;
    const ended = !isRunning(session.turn);
    const steers = new Map(lastSteers(session).map((steer) => [steer.id, steer]));
    for (const steerId of inFlightOf(sid)) {
      const state = steers.get(steerId)?.state;
      const known = state === "read" || state === "pending";
      if (!known && state !== "unread" && !ended) continue;
      const entry = steersInFlight.get(steerId)!;
      steersInFlight.delete(steerId);
      if (known) settle(sid, steerId);
      else queueFirst(sid, entry.snapshot, ended, steerId);
    }
    dropArrived(sid, steers);
    // After a reload no tab holds it in flight; only the last answer's unread steers can still be queued.
    if (!ended || steersPosting.has(sid)) continue;
    const queued = new Set(queuedOf(sid).flatMap((item) => item.steerIds ?? []));
    for (const steer of steers.values()) {
      if (steer.state !== "unread" || settled(sid, steer.id)) continue;
      if (queued.has(steer.id)) settle(sid, steer.id);
      else queueFirst(sid, textSnapshot(steer.text), true, steer.id);
    }
  }
}

// A queued copy of a steer the agent read after all is no longer needed; a merged item keeps its other parts.
function dropArrived(sid: Sid, steers: Map<string, { state: SteerState }>): void {
  const items = queuedOf(sid);
  const arrived = (id?: string) => ["read", "pending"].includes(steers.get(id ?? "")?.state ?? "");
  if (!items.some((item) => item.steerIds?.some(arrived))) return;
  putQueued(
    sid,
    items.flatMap((item) => {
      if (!item.steerIds?.some(arrived)) return [item];
      const parts = item.snapshot.queuedParts?.filter((part) => !arrived(part.steerId)) ?? [];
      return parts.length ? [withParts(item, parts)] : [];
    }),
  );
}

function withParts(
  item: QueuedMessage,
  parts: NonNullable<ComposerSnapshot["queuedParts"]>,
): QueuedMessage {
  const text = parts.map((part) => part.text).join("\n\n");
  const steerIds = parts.flatMap((part) => (part.steerId ? [part.steerId] : []));
  return {
    text,
    at: item.at,
    snapshot: { ...item.snapshot, text, queuedParts: steerIds.length ? parts : undefined },
    ...(item.held && { held: true as const }),
    ...(item.heldBy && { heldBy: item.heldBy }),
    ...(steerIds.length && { steerIds }),
  };
}

function lastSteers(session: { messages?: QueueMessage[] }): {
  id: string;
  text: string;
  state: SteerState;
}[] {
  const blocks = session.messages?.at(-1)?.contentBlocks ?? [];
  return blocks.flatMap((block) => (block.type === "steer" && block.steer ? [block.steer] : []));
}

function inFlightOf(sid: Sid): string[] {
  return [...steersInFlight].filter(([, entry]) => entry.sid === sid).map(([steerId]) => steerId);
}

function textSnapshot(text: string): ComposerSnapshot {
  return { text, chips: [], images: [], mentions: [], timeOverride: null, removedPageKeys: [] };
}

// Page chips come with the page, so they alone are not a draft.
function holdsDraft(composer: QueueComposer): boolean {
  return (
    /[^@\s]/.test(composer.text) ||
    composer.images.length > 0 ||
    composer.chips.some((chip) => chip.provenance !== "page")
  );
}

/** Everything staged in a composer, copied so later edits there leave it alone. */
export function snapshotOf(composer: QueueComposer): ComposerSnapshot {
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
    queuedParts: snapshot.queuedParts,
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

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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shallowRef } from "vue";

import type { AssistantHint } from "./assistantStore.types";
import type { AssistantHintChannel } from "./hints";
import {
  COALESCE_MS,
  HELLO_TIMEOUT_MS,
  LIVE_LOCK_PREFIX,
  SLOW_RETRY_MS,
  STATE_EVERY_MS,
  STATE_STALE_MS,
  createLiveSync,
  type LifecycleHandlers,
  type LiveSync,
} from "./liveSync";

const USER_ONLY: ReadonlySet<string> = new Set(["live_org", "live_state", "live_want"]);

interface LockEntry {
  name: string;
  cb: (lock: { name: string }) => Promise<unknown>;
  resolve(value: unknown): void;
  reject(err: unknown): void;
}

/** Exclusive Web Locks with a FIFO queue and abortable requests. */
class FakeLocks {
  held = new Set<string>();
  queue: LockEntry[] = [];
  request = vi.fn(
    (name: string, opts: { signal?: AbortSignal }, cb: LockEntry["cb"]) =>
      new Promise((resolve, reject) => {
        const entry: LockEntry = { name, cb, resolve, reject };
        opts.signal?.addEventListener("abort", () => {
          const at = this.queue.indexOf(entry);
          if (at < 0) return;
          this.queue.splice(at, 1);
          reject(new DOMException("aborted", "AbortError"));
        });
        this.queue.push(entry);
        this.pump();
      }),
  );

  pump(): void {
    for (const entry of [...this.queue]) {
      if (this.held.has(entry.name)) continue;
      this.queue.splice(this.queue.indexOf(entry), 1);
      this.held.add(entry.name);
      void entry.cb({ name: entry.name }).then((value) => {
        this.held.delete(entry.name);
        entry.resolve(value);
        this.pump();
      });
    }
  }
}

interface OpenStream {
  url: string;
  send(msg: unknown): void;
  close(): void;
}

class Browser {
  tabs: Tab[] = [];
  locks = new FakeLocks();
  streams: OpenStream[] = [];
  respond: ((url: string) => Response | null) | null = null;
  fetch = vi.fn(async (url: string) => {
    const planned = this.respond?.(url);
    if (planned) return planned;
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (ctrl = c) });
    const encoder = new TextEncoder();
    this.streams.push({
      url,
      send: (msg) => ctrl.enqueue(encoder.encode(`data: ${JSON.stringify(msg)}\n\n`)),
      close: () => ctrl.close(),
    });
    return new Response(body, { status: 200 });
  });

  get last(): OpenStream {
    return this.streams[this.streams.length - 1];
  }

  deliver(from: Tab, hint: AssistantHint, key: string): void {
    for (const tab of this.tabs)
      if (tab !== from && (USER_ONLY.has(hint.type) || tab.org.value === key))
        void Promise.resolve().then(() => tab.receive(hint));
  }
}

class Tab {
  org = shallowRef("o1");
  enabled = shallowRef(true);
  visibleNow = true;
  protocol = "h2";
  lifecycle!: LifecycleHandlers;
  applied = new Map<string, number>();
  targets = new Map<string, number>();
  handlers = new Map<string, Set<(hint: AssistantHint) => void>>();
  read = vi.fn(async (org: string) => {
    this.applied.set(org, Math.max(this.applied.get(org) ?? 0, this.targets.get(org) ?? 0));
  });
  readHistory = vi.fn();
  poke = vi.fn();
  noteLiveFallback = vi.fn();
  noteListTarget = vi.fn((org: string, version: number) => {
    if (version <= (this.applied.get(org) ?? 0)) return false;
    this.targets.set(org, Math.max(this.targets.get(org) ?? 0, version));
    return true;
  });
  live!: LiveSync;

  constructor(
    private browser: Browser,
    opts: { org?: string; visible?: boolean; protocol?: string; locks?: boolean; on?: boolean },
  ) {
    this.org.value = opts.org ?? "o1";
    this.visibleNow = opts.visible ?? true;
    this.protocol = opts.protocol ?? "h2";
    this.enabled.value = opts.on ?? true;
    browser.tabs.push(this);
    const hints = {
      post: (hint: AssistantHint) => browser.deliver(this, hint, this.org.value),
      postFor: (key: string, hint: AssistantHint) => browser.deliver(this, hint, key),
      on: (type: string, handler: (hint: AssistantHint) => void) => {
        const set = this.handlers.get(type) ?? new Set();
        set.add(handler);
        this.handlers.set(type, set);
        return () => set.delete(handler);
      },
      userHash: () => "u1",
      rebind: () => undefined,
      bindUser: async () => undefined,
      close: () => undefined,
    } as unknown as AssistantHintChannel;
    this.live = createLiveSync({
      enabled: () => this.enabled.value,
      org: () => this.org.value,
      email: () => "u@example.com",
      hints,
      userOrgKey: async (_email, org) => org,
      locks: opts.locks === false ? null : (browser.locks as unknown as LockManager),
      fetch: (url) => browser.fetch(url),
      baseUrl: () => "",
      protocol: () => this.protocol,
      visible: () => this.visibleNow,
      onLifecycle: (handlers) => {
        this.lifecycle = handlers;
        return () => undefined;
      },
      read: this.read,
      readHistory: this.readHistory,
      poke: this.poke,
      versions: {
        noteListTarget: this.noteListTarget,
        appliedListVersion: (org) => this.applied.get(org) ?? 0,
        noteLiveFallback: this.noteLiveFallback,
      },
      now: () => Date.now(),
      random: () => 0.5,
    });
  }

  receive(hint: AssistantHint): void {
    for (const handler of this.handlers.get(hint.type) ?? []) handler(hint);
  }

  setVisible(visible: boolean): void {
    this.visibleNow = visible;
    this.lifecycle.visibility(visible);
  }
}

const flush = () => vi.advanceTimersByTimeAsync(0);

const started = {
  v: 1,
  type: "turn_started",
  org: "o1",
  sid: "s1",
  turnId: "t1",
  origin: "chat",
  at: 1_764_501_239_000,
};

describe("live sync", () => {
  let browser: Browser;

  beforeEach(() => {
    vi.useFakeTimers();
    browser = new Browser();
  });

  afterEach(() => {
    for (const tab of browser.tabs) tab.live.stop();
    vi.useRealTimers();
  });

  it("opens no stream and takes no lock while the capability is off, and keeps the poll", async () => {
    const tab = new Tab(browser, { on: false });
    await flush();
    expect(browser.fetch).not.toHaveBeenCalled();
    expect(browser.locks.request).not.toHaveBeenCalled();
    expect(tab.live.mode.value).toBe("off");
    expect(tab.live.polls("o1")).toBe(true);
    expect(tab.live.applied("o1")).toBeNull();
    expect(tab.noteLiveFallback).toHaveBeenLastCalledWith("o1", null);

    tab.enabled.value = true;
    await flush();
    expect(browser.fetch).toHaveBeenCalledTimes(1);
    expect(browser.last.url).toBe("/api/o1/ai/events");
  });

  it("elects one leader per browser, streams every tab's org, and hands over when the leader leaves", async () => {
    const a = new Tab(browser, { org: "o1" });
    await flush();
    const b = new Tab(browser, { org: "o2" });
    await flush();
    expect(browser.locks.request).toHaveBeenCalledTimes(2);
    expect(browser.locks.request.mock.calls[0][0]).toBe(`${LIVE_LOCK_PREFIX}u1`);
    expect(browser.fetch).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(browser.fetch).toHaveBeenCalledTimes(2);
    expect(browser.last.url).toBe("/api/o1/ai/events?orgs=o2");

    a.lifecycle.pagehide();
    await flush();
    expect(browser.fetch).toHaveBeenCalledTimes(3);
    // The tab that left announced its org before this tab listened, so only o2 is streamed.
    expect(browser.last.url).toBe("/api/o2/ai/events");
    expect(b.live.mode.value).toBe("fallback");
  });

  it("relays a server change to the other tab, which reads past its own applied version", async () => {
    const a = new Tab(browser, {});
    await flush();
    const b = new Tab(browser, {});
    await flush();
    browser.last.send({ v: 1, k: "hello", versions: { o1: 4 }, refused: [], degraded: false });
    await flush();
    expect(a.live.mode.value).toBe("live");
    expect(b.live.mode.value).toBe("live");
    expect(a.live.polls("o1")).toBe(false);
    expect(b.live.polls("o1")).toBe(false);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(a.read).toHaveBeenCalledTimes(1);
    expect(b.read).toHaveBeenCalledTimes(1);
    expect(b.live.applied("o1")).toBe(4);

    browser.last.send({ v: 1, k: "chat", org: "o1", version: 5, hint: started });
    browser.last.send({ v: 1, k: "version", org: "o1", version: 6 });
    await flush();
    expect(b.noteListTarget).toHaveBeenCalledWith("o1", 6);
    expect(b.poke).toHaveBeenCalledWith("s1");
    expect(b.read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(b.read).toHaveBeenCalledTimes(2);
    expect(b.live.applied("o1")).toBe(6);
    expect(a.live.applied("o1")).toBe(6);
  });

  it("reads again when a read comes back behind the announced version", async () => {
    const a = new Tab(browser, {});
    await flush();
    a.read.mockImplementationOnce(async () => undefined);
    browser.last.send({ v: 1, k: "hello", versions: { o1: 9 }, refused: [], degraded: false });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(a.read).toHaveBeenCalledTimes(2);
    expect(a.live.applied("o1")).toBe(9);
  });

  it("keeps one read in flight while newer chat-list versions arrive", async () => {
    const a = new Tab(browser, {});
    await flush();
    let finish: () => void = () => undefined;
    a.read.mockImplementationOnce(
      (org) =>
        new Promise<void>((resolve) => {
          finish = () => {
            a.applied.set(org, 1);
            resolve();
          };
        }),
    );
    browser.last.send({ v: 1, k: "hello", versions: { o1: 1 }, refused: [], degraded: false });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    browser.last.send({ v: 1, k: "version", org: "o1", version: 2 });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(a.read).toHaveBeenCalledTimes(1);

    finish();
    await flush();
    expect(a.read).toHaveBeenCalledTimes(2);
    expect(a.live.applied("o1")).toBe(2);
  });

  it("keeps reading on a timer when every reread came back behind", async () => {
    const a = new Tab(browser, {});
    await flush();
    a.read.mockImplementation(async () => undefined);
    browser.last.send({ v: 1, k: "hello", versions: { o1: 9 }, refused: [], degraded: false });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(a.read).toHaveBeenCalledTimes(3);
    expect(a.live.polls("o1")).toBe(false);
    a.read.mockRestore();
    await vi.advanceTimersByTimeAsync(STATE_EVERY_MS);
    expect(a.live.applied("o1")).toBe(9);
  });

  it("puts an org that leaves the streamed set back on the poll", async () => {
    const a = new Tab(browser, { org: "o1" });
    await flush();
    browser.last.send({ v: 1, k: "hello", versions: { o1: 1 }, refused: [], degraded: false });
    await flush();
    expect(a.live.polls("o1")).toBe(false);
    a.org.value = "o2";
    await vi.advanceTimersByTimeAsync(2_000);
    expect(browser.last.url).toBe("/api/o2/ai/events?orgs=o1");
    await vi.advanceTimersByTimeAsync(STATE_STALE_MS + STATE_EVERY_MS);
    expect(browser.last.url).toBe("/api/o2/ai/events");
    expect(a.live.polls("o1")).toBe(true);
  });

  it("polls until hello, falls back on no hello in 10 s and retries with jitter", async () => {
    const a = new Tab(browser, {});
    await flush();
    expect(a.live.polls("o1")).toBe(true);
    expect(a.live.reason.value).toBe("no_hello");

    await vi.advanceTimersByTimeAsync(HELLO_TIMEOUT_MS);
    expect(a.noteLiveFallback).toHaveBeenLastCalledWith("o1", "no_hello");
    expect(browser.fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(browser.fetch).toHaveBeenCalledTimes(2);

    browser.last.send({ v: 1, k: "hello", versions: { o1: 0 }, refused: [], degraded: false });
    await flush();
    expect(a.live.polls("o1")).toBe(false);
    expect(a.noteLiveFallback).toHaveBeenLastCalledWith("o1", null);
  });

  it("stays on the poll over HTTP/1.1 and without Web Locks", async () => {
    const h1 = new Tab(browser, { protocol: "http/1.1" });
    const noLocks = new Tab(browser, { locks: false, org: "o2" });
    await flush();
    expect(browser.fetch).not.toHaveBeenCalled();
    expect(browser.locks.request).not.toHaveBeenCalled();
    expect(h1.live.reason.value).toBe("h1");
    expect(noLocks.live.reason.value).toBe("no_locks");
    expect(h1.live.polls("o1")).toBe(true);
  });

  it("backs off five minutes on a cap refusal and reconnects soon after an early close", async () => {
    browser.respond = () =>
      new Response(JSON.stringify({ code: "rate_limited", scope: "cap" }), { status: 429 });
    const a = new Tab(browser, {});
    await flush();
    expect(a.live.reason.value).toBe("cap");
    await vi.advanceTimersByTimeAsync(SLOW_RETRY_MS - 1);
    expect(browser.fetch).toHaveBeenCalledTimes(1);

    browser.respond = null;
    await vi.advanceTimersByTimeAsync(1);
    expect(browser.fetch).toHaveBeenCalledTimes(2);
    browser.last.send({ v: 1, k: "hello", versions: {}, refused: [], degraded: false });
    await flush();
    expect(a.live.mode.value).toBe("live");
    browser.last.close();
    await flush();
    expect(a.live.reason.value).toBe("early_close");
    await vi.advanceTimersByTimeAsync(1_999);
    expect(browser.fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(browser.fetch).toHaveBeenCalledTimes(3);
  });

  it("reads the refusal's wire code from error_code: draining retries soon, disabled waits", async () => {
    const envelope = (status: number, body: object, retryAfter?: string) =>
      new Response(JSON.stringify(body), {
        status,
        headers: retryAfter ? { "Retry-After": retryAfter } : {},
      });
    browser.respond = () =>
      envelope(503, { code: "history_unavailable", error_code: "draining" }, "1");
    const a = new Tab(browser, {});
    await flush();
    expect(a.live.reason.value).toBe("draining");
    browser.respond = () =>
      envelope(503, {
        code: "not_enabled",
        error_code: "live_sync_disabled",
        reason: "old_cluster",
      });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(browser.fetch).toHaveBeenCalledTimes(2);
    expect(a.live.reason.value).toBe("old_cluster");
    await vi.advanceTimersByTimeAsync(SLOW_RETRY_MS - 1);
    expect(browser.fetch).toHaveBeenCalledTimes(2);
  });

  it("polls while the server is degraded or refuses an org, and stops once it is healthy", async () => {
    const a = new Tab(browser, { org: "o1" });
    await flush();
    browser.last.send({ v: 1, k: "hello", versions: { o1: 1 }, refused: [], degraded: true });
    await flush();
    expect(a.live.reason.value).toBe("degraded");
    browser.last.send({ v: 1, k: "ctl", state: "healthy" });
    await flush();
    expect(a.live.polls("o1")).toBe(false);

    browser.last.send({ v: 1, k: "bye", retry_ms: 0, reason: "max_age" });
    await flush();
    expect(browser.fetch).toHaveBeenCalledTimes(2);
    browser.last.send({ v: 1, k: "hello", versions: {}, refused: ["o1"], degraded: false });
    await flush();
    expect(a.live.reason.value).toBe("org_refused");
  });

  it("marks a hidden tab dirty and reads only when it returns", async () => {
    new Tab(browser, {});
    await flush();
    const b = new Tab(browser, { visible: false });
    await flush();
    browser.last.send({ v: 1, k: "hello", versions: { o1: 0 }, refused: [], degraded: false });
    browser.last.send({ v: 1, k: "chat", org: "o1", version: 3, hint: started });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(b.read).not.toHaveBeenCalled();
    expect(b.poke).not.toHaveBeenCalled();

    browser.last.send({
      v: 1,
      k: "chat",
      org: "o1",
      version: 4,
      hint: { v: 1, type: "history_changed", sid: "s2", op: "rename", at: started.at },
    });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(b.readHistory).not.toHaveBeenCalled();

    b.setVisible(true);
    expect(b.readHistory).toHaveBeenCalledWith("o1");
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(b.read).toHaveBeenCalledTimes(1);
    expect(b.live.applied("o1")).toBe(4);
  });

  it("hands the stream from a hidden leader to a tab that becomes visible", async () => {
    const a = new Tab(browser, {});
    await flush();
    const b = new Tab(browser, { visible: false });
    await flush();
    expect(browser.locks.request).toHaveBeenCalledTimes(1);

    a.setVisible(false);
    await flush();
    expect(browser.fetch).toHaveBeenCalledTimes(1);
    b.setVisible(true);
    await flush();
    expect(browser.fetch).toHaveBeenCalledTimes(2);
    expect(browser.streams[0].url).toBe(browser.last.url);
    expect(browser.locks.held.size).toBe(1);
  });

  it("releases a hidden leader after 60 s when nobody asks", async () => {
    const a = new Tab(browser, {});
    await flush();
    a.setVisible(false);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(browser.locks.held.size).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(browser.locks.held.size).toBe(0);
  });

  it("stops after a signed-out bye and does not reconnect", async () => {
    const a = new Tab(browser, {});
    await flush();
    browser.last.send({ v: 1, k: "bye", retry_ms: 0, reason: "signed_out" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(browser.fetch).toHaveBeenCalledTimes(1);
    expect(a.live.polls("o1")).toBe(true);
  });

  it("retries slowly when the stream answers 401, so queued tabs do not hammer it", async () => {
    browser.respond = () => new Response("{}", { status: 401 });
    const a = new Tab(browser, {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(browser.fetch).toHaveBeenCalledTimes(1);
    expect(a.live.polls("o1")).toBe(true);
  });
});

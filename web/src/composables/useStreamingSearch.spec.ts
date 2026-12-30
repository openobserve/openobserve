// Copyright 2026 OpenObserve Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import store from "@/test/unit/helpers/store";
import { flushPromises } from "@vue/test-utils";

// Mock modules
vi.mock("@/stores", () => ({
  default: {
    state: {
      API_ENDPOINT: "http://localhost:5080",
    },
  },
}));

vi.mock("@/utils/zincutils", () => ({
  getUUID: vi.fn(() => "test-uuid-1234-5678-9012"),
}));

const { notifyAuthzUnavailable } = vi.hoisted(() => ({ notifyAuthzUnavailable: vi.fn() }));
vi.mock("@/services/http", () => ({
  attemptTokenRefresh: vi.fn(),
  notifyAuthzUnavailable,
}));

// Mock Web Worker
class MockWorker {
  workerDataSent: any = null;
  onmessage: ((event: any) => void) | null = null;

  // Define postMessage as a method that can be spied on
  postMessage(msg: any) {
    // Just track the message, don't auto-trigger responses
    // Tests will manually trigger onmessage when needed
    if (msg.action == "cancelStream") {
      this.workerDataSent = { ...msg };
    }
  }

  terminate = vi.fn();
}

// Mock ReadableStream
class MockReadableStream {
  constructor(private chunks: any[] = []) {}
  getReader() {
    return {
      read: vi.fn().mockImplementation(() => {
        if (this.chunks.length > 0) {
          return Promise.resolve({ value: this.chunks.shift(), done: false });
        }
        return Promise.resolve({ done: true });
      }),
      cancel: vi.fn(),
    };
  }
}
let httpStreaming: any;
let mockFetch: any;
let mockWorker: MockWorker;

mockWorker = new MockWorker();
// A function, not an arrow, so `new Worker()` can construct it.
const WorkerConstructor = vi.fn().mockImplementation(function () {
  return mockWorker;
});

// Mock Worker globally - need to set it on window object directly
Object.defineProperty(window, "Worker", {
  writable: true,
  configurable: true,
  value: WorkerConstructor,
});
vi.stubGlobal("Worker", WorkerConstructor);

import { attemptTokenRefresh } from "@/services/http";
import appStore from "@/stores";

describe("useHttpStreaming", () => {
  beforeEach(async () => {
    // Reset modules to clear the module-scoped streamWorker variable
    vi.resetModules();

    vi.clearAllMocks();

    // Set Worker on window in beforeEach to ensure it's available
    Object.defineProperty(window, "Worker", {
      writable: true,
      configurable: true,
      value: WorkerConstructor,
    });

    mockFetch = vi.fn();
    global.fetch = mockFetch;

    // Reset the mock worker and spy on postMessage BEFORE creating worker
    mockWorker.onmessage = null;
    vi.spyOn(mockWorker, "postMessage");
    WorkerConstructor.mockClear();

    // Re-import the composable after resetting modules
    const useStreamingSearchModule = await import("./useStreamingSearch");
    const useHttpStreamingFn = useStreamingSearchModule.default;

    // Initialize composable
    httpStreaming = useHttpStreamingFn();

    // IMPORTANT: mock these if your composable uses `ref({})` internally
    httpStreaming.abortControllers.value = {};
    httpStreaming.traceMap.value = {};
    vi.spyOn(httpStreaming, "onData");
  });

  afterEach(() => {
    vi.clearAllMocks();
    // Clean up Worker mock
    // @ts-ignore - Cleaning up window.Worker
    delete global.Worker;
    vi.unstubAllGlobals();
  });

  describe("initiateStreamConnection", () => {
    const mockHandlers = {
      data: vi.fn(),
      error: vi.fn(),
      complete: vi.fn(),
      reset: vi.fn(),
    };

    const mockData: any = {
      queryReq: {
        query: {
          sql: 'SELECT * FROM "default"',
          start_time: 1750062322477000,
          end_time: 1750062327477000,
          size: 0,
          sql_mode: "full",
          track_total_hits: true,
        },
      },
      type: "search",
      isPagination: false,
      traceId: "0534c2294079426a86bd88b137752535",
      org_id: "test-org",
      searchType: "ui",
      pageType: "logs",
    };
    // TODO: Fix Worker mocking - the module-scoped streamWorker variable makes it difficult to properly mock
    it.skip("should successfully initiate a stream connection", async () => {
      vi.spyOn(httpStreaming, "onError");

      const mockStream = new MockReadableStream();
      const mockResponse = {
        ok: true,
        body: mockStream as any,
      };

      mockFetch.mockResolvedValueOnce(mockResponse);

      // Start the stream connection
      const streamPromise = httpStreaming.fetchQueryDataWithHttpStream(mockData, mockHandlers);

      // Wait for the worker to be set up
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Now trigger worker messages after the worker's onmessage handler is set
      if (mockWorker.onmessage) {
        mockWorker.onmessage({
          data: {
            type: "search_response_hits",
            traceId: mockData.traceId,
            data: { some: "mock-data" },
          },
        } as any);

        mockWorker.onmessage({
          data: {
            type: "end",
            traceId: mockData.traceId,
            data: "end",
          },
        } as any);
      }

      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Ensure fetch is called correctly
      expect(mockFetch).toHaveBeenCalledWith(
        `${store.state.API_ENDPOINT}/api/test-org/_search_stream?type=logs&search_type=ui&use_cache=true`,
        expect.objectContaining({
          method: "POST",
          credentials: "include",
          headers: expect.objectContaining({
            "Content-Type": "application/json",
            traceparent: expect.any(String),
          }),
          body: JSON.stringify(mockData.queryReq),
        }),
      );

      //this will tell us that onData have been called once
      expect(mockHandlers.data).toHaveBeenCalledTimes(1);

      await streamPromise;
    });

    it("keeps the HTTP status when the error body has a status of its own", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: vi.fn().mockResolvedValue({ status: "error", error: "invalid promql query" }),
        body: new MockReadableStream() as any,
      });

      await httpStreaming.fetchQueryDataWithHttpStream(mockData, mockHandlers);
      await flushPromises();

      expect(mockHandlers.error).toHaveBeenCalledWith(
        mockData,
        expect.objectContaining({ content: expect.objectContaining({ status: 400 }) }),
      );
    });

    it.each([
      ["the x-o2-authz header", { "x-o2-authz": "unavailable" }, "{}"],
      ["the authz_unavailable error_code", {}, '{"error_code":"authz_unavailable"}'],
      ["the header on a non-JSON body", { "x-o2-authz": "unavailable" }, "<html>down</html>"],
    ])(
      "raises the shared outage toast for a 503 named by %s and still reports the error",
      async (_, headers, body) => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        mockFetch.mockResolvedValueOnce(new Response(body, { status: 503, headers }));

        await httpStreaming.fetchQueryDataWithHttpStream(mockData, mockHandlers);
        await flushPromises();

        expect(notifyAuthzUnavailable).toHaveBeenCalledTimes(1);
        expect(mockHandlers.error).toHaveBeenCalledWith(
          mockData,
          expect.objectContaining({
            content: expect.objectContaining({ status: 503, error_code: "authz_unavailable" }),
          }),
        );
      },
    );

    it("shows no outage toast and reports nothing when the search is cancelled while the 503 body is read", async () => {
      let rejectBody: (e: unknown) => void = () => {};
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 503,
        headers: new Headers({ "x-o2-authz": "unavailable" }),
        json: () => new Promise((_, reject) => (rejectBody = reject)),
      });

      await httpStreaming.fetchQueryDataWithHttpStream(mockData, mockHandlers);
      await flushPromises();
      httpStreaming.cancelStreamQueryBasedOnRequestId({
        trace_id: mockData.traceId,
        org_id: mockData.org_id,
      });
      rejectBody(new DOMException("aborted", "AbortError"));
      await flushPromises();

      expect(notifyAuthzUnavailable).not.toHaveBeenCalled();
      expect(mockHandlers.error).not.toHaveBeenCalled();
    });

    it("shows no outage toast for a 503 that is not a permission-service outage", async () => {
      mockFetch.mockResolvedValueOnce(new Response('{"error_code":"draining"}', { status: 503 }));

      await httpStreaming.fetchQueryDataWithHttpStream(mockData, mockHandlers);
      await flushPromises();

      expect(notifyAuthzUnavailable).not.toHaveBeenCalled();
      expect(mockHandlers.error).toHaveBeenCalledTimes(1);
    });

    it("starts the worker before the response arrives", () => {
      mockFetch.mockReturnValueOnce(new Promise(() => {}));
      void httpStreaming.fetchQueryDataWithHttpStream(mockData, mockHandlers);
      expect(WorkerConstructor).toHaveBeenCalledTimes(1);
    });

    it("lets a caller skip the result cache without the clear_cache flag", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: vi.fn().mockResolvedValue({ message: "x" }),
        body: new MockReadableStream() as any,
      });

      await httpStreaming.fetchQueryDataWithHttpStream(
        { ...mockData, use_cache: false },
        mockHandlers,
      );
      await flushPromises();

      expect(mockFetch).toHaveBeenCalledWith(
        `${store.state.API_ENDPOINT}/api/test-org/_search_stream?type=logs&search_type=ui&use_cache=false`,
        expect.anything(),
      );
    });

    it("should throw an error when the stream connection fails", async () => {
      vi.spyOn(httpStreaming, "onError");

      const mockStream = new MockReadableStream();
      const mockResponse = {
        ok: false,
        status: 500,
        json: vi.fn().mockResolvedValue({ message: "Internal Server Error" }),
        body: mockStream as any,
      };

      mockFetch.mockResolvedValueOnce(mockResponse);

      await httpStreaming.fetchQueryDataWithHttpStream(mockData, mockHandlers);
      await flushPromises();

      // Ensure fetch is called correctly
      expect(mockFetch).toHaveBeenCalledWith(
        `${store.state.API_ENDPOINT}/api/test-org/_search_stream?type=logs&search_type=ui&use_cache=true`,
        expect.objectContaining({
          method: "POST",
          credentials: "include",
          headers: expect.objectContaining({
            "Content-Type": "application/json",
            traceparent: expect.any(String),
          }),
          body: JSON.stringify(mockData.queryReq),
        }),
      );

      mockWorker.onmessage?.({
        data: {
          type: "search_response_hits",
          traceId: mockData.traceId,
          data: { some: "mock-data" },
        },
      });

      mockWorker.onmessage?.({
        data: {
          type: "end",
          traceId: mockData.traceId,
          data: "end",
        },
      });

      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 20));
      //this will tell us that onData have been called once
      expect(mockHandlers.data).toHaveBeenCalledTimes(0);
    });
    it("should call onError for non-abort errors", async () => {
      const mockNetworkError = new Error("Network failure");

      mockFetch.mockImplementationOnce(() => {
        throw mockNetworkError;
      });

      vi.spyOn(httpStreaming, "onError");
      httpStreaming.traceMap.value[mockData.traceId] = {
        data: [],
        error: [mockHandlers.error],
        complete: [],
        abortController: new AbortController(),
      };

      await httpStreaming.fetchQueryDataWithHttpStream(mockData, mockHandlers);
      expect(mockHandlers.error).toHaveBeenCalledTimes(2);

      expect(mockHandlers.error).toHaveBeenCalledWith(mockData, {
        content: { trace_id: mockData.traceId, message: "Network failure" },
        type: "error",
      });
    });

    it.each([
      [502, "<html>bad gateway</html>", "HTTP 502"],
      [403, "<html>forbidden</html>", "HTTP 403"],
    ])(
      "passes status %i and a non-empty message of a non-JSON Response to the error handler",
      async (status, body, message) => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        mockFetch.mockResolvedValueOnce(new Response(body, { status }));
        httpStreaming.traceMap.value[mockData.traceId] = {
          data: [],
          error: [mockHandlers.error],
          complete: [],
          abortController: new AbortController(),
        };

        await httpStreaming.fetchQueryDataWithHttpStream(mockData, mockHandlers);
        await flushPromises();

        expect(mockHandlers.error).toHaveBeenCalledWith(
          mockData,
          expect.objectContaining({
            type: "error",
            content: expect.objectContaining({ status, message }),
          }),
        );
      },
    );

    it("passes the message of a rejected fetch to the error handler", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      mockFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      httpStreaming.traceMap.value[mockData.traceId] = {
        data: [],
        error: [mockHandlers.error],
        complete: [],
        abortController: new AbortController(),
      };

      await httpStreaming.fetchQueryDataWithHttpStream(mockData, mockHandlers);
      await flushPromises();

      expect(mockHandlers.error).toHaveBeenCalledWith(
        mockData,
        expect.objectContaining({
          type: "error",
          content: expect.objectContaining({ message: "Failed to fetch" }),
        }),
      );
    });

    describe("a stream that stops early or whose trace id is reused (real worker)", () => {
      const event = (type: string, data: unknown) =>
        `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
      const ERROR = event("error", { code: 500, message: "failed" });
      const id = mockData.traceId;
      let bodies: ReadableStreamDefaultController<Uint8Array>[];
      let signals: AbortSignal[];
      let toWorker: any[];
      let replies: any[];
      let holdReplies: boolean;
      let releaseReplies: () => void;

      // Worker messages take a task each way, so the reader is already waiting when a reply lands.
      const later = (deliver: () => void) => void setTimeout(deliver, 0);
      const settle = async () => {
        for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
      };
      const send = async (index: number, text: string) => {
        bodies[index].enqueue(new TextEncoder().encode(text));
        await settle();
      };
      const start = async (overrides = {}) => {
        const handlers = { data: vi.fn(), error: vi.fn(), complete: vi.fn(), ...overrides };
        await httpStreaming.fetchQueryDataWithHttpStream(mockData, handlers);
        await settle();
        return handlers;
      };
      const percents = (handlers: any) =>
        handlers.data.mock.calls.map((call: any) => call[1].content.percent);
      const cancel = () =>
        httpStreaming.cancelStreamQueryBasedOnRequestId({ trace_id: id, org_id: "test-org" });
      // Streams the worker still holds: started, but neither ended nor cancelled.
      const heldByWorker = () => {
        const held = new Set();
        for (const { action, traceId } of toWorker) {
          if (action === "startStream") held.add(traceId);
          if (action === "endStream" || action === "cancelStream") held.delete(traceId);
        }
        return held.size;
      };

      beforeEach(async () => {
        bodies = [];
        signals = [];
        toWorker = [];
        replies = [];
        holdReplies = false;
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const page: any = { onmessage: null };
        const workerSelf: any = { onmessage: null, location: window.location };
        workerSelf.postMessage = (data: unknown) =>
          later(() => (holdReplies ? replies.push(data) : page.onmessage({ data })));
        page.postMessage = (data: unknown) => {
          toWorker.push(data);
          later(() => workerSelf.onmessage({ data }));
        };
        page.reply = (data: unknown) => page.onmessage({ data });
        vi.stubGlobal("self", workerSelf);
        await import("@/workers/streamWorker.js");
        vi.stubGlobal("Worker", function () {
          return page;
        });
        mockFetch.mockImplementation(async (_url: string, { signal }: RequestInit) => {
          signals.push(signal!);
          const body = new ReadableStream({ start: (controller) => void bodies.push(controller) });
          return { ok: true, body };
        });
        releaseReplies = () => {
          holdReplies = false;
          replies.splice(0).forEach(page.reply);
        };
      });

      it("keeps a newer stream alive when the older one fails late", async () => {
        const first = await start();
        await send(0, ERROR);
        const second = await start();
        bodies[0].error(new TypeError("network error"));
        await settle();
        await send(1, event("progress", { percent: 20 }));

        expect(first.error).toHaveBeenCalledTimes(1);
        expect(second.error).not.toHaveBeenCalled();
        expect(percents(second)).toEqual([20]);
      });

      it("does not complete a newer stream when the older one ends late", async () => {
        await start();
        await send(0, ERROR);
        const second = await start();
        bodies[0].close();
        await settle();

        expect(second.complete).not.toHaveBeenCalled();
        await send(1, `${event("progress", { percent: 20 })}data: [[DONE]]\n\n`);
        bodies[1].close();
        await settle();
        expect(percents(second)).toEqual([20]);
        expect(second.complete).toHaveBeenCalledTimes(1);
      });

      it("never mixes late chunks of the older stream into the newer one", async () => {
        const [head, tail] = ['event: progress\ndata: {"percent":', "0}\n\n"];
        await start();
        await send(0, ERROR + head);
        const second = await start();
        await send(1, `${head}2`);
        await send(0, `1${tail}${event("progress", { percent: 11 })}`);
        await send(1, tail);

        expect(percents(second)).toEqual([20]);
        expect(second.error).not.toHaveBeenCalled();
      });

      it("drops worker replies of the older stream that arrive after the newer one started", async () => {
        const first = await start();
        holdReplies = true;
        await send(0, event("progress", { percent: 10 }) + ERROR);
        cancel();
        const second = await start();
        releaseReplies();

        expect(first.data).not.toHaveBeenCalled();
        expect(second.data).not.toHaveBeenCalled();
        expect(second.error).not.toHaveBeenCalled();
      });

      it("ignores a response that arrives after its request was replaced", async () => {
        let respond!: (response: unknown) => void;
        mockFetch.mockImplementationOnce(() => new Promise((resolve) => (respond = resolve)));
        const first = await start();
        cancel();
        const second = await start();
        respond({ ok: false, status: 500, json: async () => ({ message: "late" }) });
        await settle();
        await send(0, event("progress", { percent: 20 }));

        expect(first.error).not.toHaveBeenCalled();
        expect(second.error).not.toHaveBeenCalled();
        expect(percents(second)).toEqual([20]);
      });

      it("keeps a stream that an error handler starts after cancelling the old one", async () => {
        let second: any;
        await start({
          error: vi.fn(() => {
            cancel();
            second = start();
          }),
        });
        await send(0, ERROR);
        second = await second;
        await send(1, event("progress", { percent: 20 }));

        expect(percents(second)).toEqual([20]);
      });

      it("frees the worker and aborts the read after an error that ends the search", async () => {
        const handlers = await start();
        await send(0, `${ERROR}event: progress\ndata: {"per`);

        expect(handlers.error).toHaveBeenCalledTimes(1);
        expect(heldByWorker()).toBe(0);
        expect(signals[0].aborted).toBe(true);
      });

      it.each([
        ["one query of a multi search fails", event("error", { code: 500, query_index: 0 })],
        ["one event does not parse", "event: progress\ndata: {bad\n\n"],
      ])("reads the rest without using it when %s", async (_, failure) => {
        const handlers = await start();
        await send(0, `${failure}event: progress\ndata: {"per`);
        expect(heldByWorker()).toBe(0);
        await send(0, 'cent":20}\n\n');
        await send(0, event("error", { code: 500, query_index: 1 }));

        expect(signals[0].aborted).toBe(false);
        // An empty queue: the page keeps reading, so the server's other queries are not blocked.
        expect(bodies[0].desiredSize).toBe(1);
        bodies[0].close();
        await settle();
        expect(handlers.error).toHaveBeenCalledTimes(1);
        expect(handlers.data).not.toHaveBeenCalled();
        expect(handlers.complete).not.toHaveBeenCalled();
      });

      it("frees the stream when an error handler throws", async () => {
        await start({
          error: () => {
            throw new Error("handler broke");
          },
        });
        await send(0, 'event: progress\ndata: {"per');
        await expect(httpStreaming.onError(id, {})).rejects.toThrow("handler broke");
        await settle();

        expect(heldByWorker()).toBe(0);
        expect(httpStreaming.traceMap.value).toEqual({});
        expect(httpStreaming.abortControllers.value).toEqual({});
      });

      describe("the trace id can be used again after", () => {
        const unauthorized = { ok: false, status: 401, json: async () => ({}) };
        // A DOMException is an Error in browsers, but not in jsdom.
        const aborted = () => Object.assign(new Error("aborted"), { name: "AbortError" });
        const expectOneError = (handlers: any, message: string) => {
          expect(handlers.error).toHaveBeenCalledTimes(1);
          expect(handlers.error.mock.calls[0][1].content.message).toBe(message);
          expect(handlers.complete).not.toHaveBeenCalled();
        };
        const expectReusable = async () => {
          expect(httpStreaming.traceMap.value).toEqual({});
          expect(httpStreaming.abortControllers.value).toEqual({});
          const calls = mockFetch.mock.calls.length;
          const next = await start();
          expect(mockFetch).toHaveBeenCalledTimes(calls + 1);
          await send(bodies.length - 1, event("progress", { percent: 20 }));
          expect(percents(next)).toEqual([20]);
        };

        beforeEach(() => {
          vi.mocked(attemptTokenRefresh).mockReset();
        });

        it("a read is aborted that the page did not cancel", async () => {
          const handlers = await start();
          bodies[0].error(aborted());
          await settle();

          expectOneError(handlers, "aborted");
          await expectReusable();
        });

        it("a fetch is aborted that the page did not cancel", async () => {
          mockFetch.mockRejectedValueOnce(aborted());
          const handlers = await start();

          expectOneError(handlers, "aborted");
          await expectReusable();
        });

        it("a read is aborted while a server error waits in the worker", async () => {
          const handlers = await start();
          holdReplies = true;
          await send(0, ERROR);
          bodies[0].error(aborted());
          await settle();
          releaseReplies();

          expectOneError(handlers, "aborted");
          expect(heldByWorker()).toBe(0);
          await expectReusable();
        });

        it.each(["cancelStreamQueryBasedOnRequestId", "closeStream", "closeStreamWithError"])(
          "%s aborts it, without a callback",
          async (close) => {
            const reading = await start();
            httpStreaming[close]({ trace_id: id, org_id: "test-org" });
            bodies[0].error(aborted());
            await settle();

            let abortFetch!: (error: unknown) => void;
            mockFetch.mockImplementationOnce(
              () => new Promise((_, reject) => (abortFetch = reject)),
            );
            const fetching = await start();
            httpStreaming[close]({ trace_id: id, org_id: "test-org" });
            abortFetch(aborted());
            await settle();

            for (const handlers of [reading, fetching]) {
              expect(handlers.error).not.toHaveBeenCalled();
              expect(handlers.complete).not.toHaveBeenCalled();
            }
            await expectReusable();
          },
        );

        it("the retry fetch fails after a successful token refresh", async () => {
          vi.mocked(attemptTokenRefresh).mockResolvedValue("renewed");
          mockFetch.mockResolvedValueOnce(unauthorized);
          mockFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
          const handlers = await start();

          expectOneError(handlers, "Failed to fetch");
          await expectReusable();
        });

        it("the token refresh fails before the stream starts", async () => {
          vi.mocked(attemptTokenRefresh).mockRejectedValue(new Error("Refresh failed"));
          mockFetch.mockResolvedValueOnce(unauthorized);
          const handlers = await start();

          expect(handlers.error).not.toHaveBeenCalled();
          await expectReusable();
        });

        it("the token refresh fails in the middle of the stream", async () => {
          vi.mocked(attemptTokenRefresh).mockRejectedValue(new Error("Refresh failed"));
          const handlers = await start();
          bodies[0].error({ status: 401 });
          await settle();

          expect(handlers.error).not.toHaveBeenCalled();
          await expectReusable();
        });
      });

      it("frees the worker when the reader fails halfway through an event", async () => {
        const handlers = await start();
        await send(0, 'event: progress\ndata: {"per');
        expect(heldByWorker()).toBe(1);
        bodies[0].error(new TypeError("network error"));
        await settle();

        expect(handlers.error).toHaveBeenCalledTimes(1);
        expect(heldByWorker()).toBe(0);
      });

      it("does not abort a stream that ends normally", async () => {
        const handlers = await start();
        await send(0, `${event("progress", { percent: 100 })}data: [[DONE]]\n\n`);
        bodies[0].close();
        await settle();

        expect(handlers.complete).toHaveBeenCalledTimes(1);
        expect(signals[0].aborted).toBe(false);
        expect(heldByWorker()).toBe(0);
      });

      it("cancels only its own stream when several run at once", async () => {
        const first = await start();
        const other = { data: vi.fn(), error: vi.fn(), complete: vi.fn() };
        await httpStreaming.fetchQueryDataWithHttpStream({ ...mockData, traceId: "other" }, other);
        await settle();
        cancel();
        await send(1, event("progress", { percent: 30 }));

        expect(signals.map(({ aborted }) => aborted)).toEqual([true, false]);
        expect(first.data).not.toHaveBeenCalled();
        expect(percents(other)).toEqual([30]);
      });
    });

    // TODO: Fix Worker mocking
    it.skip("should cancel the stream and clean up resources", async () => {
      const traceId = "0534c2294079426a86bd88b137752535";
      const orgId = "test-org";

      // First, initialize a stream to create the worker
      const mockStream = new MockReadableStream();
      const mockResponse = {
        ok: true,
        body: mockStream as any,
      };
      mockFetch.mockResolvedValueOnce(mockResponse);

      const streamData = { ...mockData, traceId };
      httpStreaming.fetchQueryDataWithHttpStream(streamData, mockHandlers);

      // Wait for worker to be initialized
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Mock AbortController and add it to abortControllers
      const abortFn = vi.fn();
      const mockAbortController = { abort: abortFn };
      httpStreaming.abortControllers.value[traceId] = mockAbortController as any;

      // Add to traceMap
      httpStreaming.traceMap.value[traceId] = { some: "metadata" } as any;

      // Call the cancel function
      httpStreaming.cancelStreamQueryBasedOnRequestId({
        trace_id: traceId,
        org_id: orgId,
      });

      // Assert AbortController abort was called
      expect(abortFn).toHaveBeenCalled();

      // Assert AbortController is removed
      expect(httpStreaming.abortControllers.value[traceId]).toBeUndefined();

      // Assert traceMap is cleaned
      expect(httpStreaming.traceMap.value[traceId]).toBeUndefined();

      // Assert worker received cancel message
      // Check the most recent postMessage call after startStream
      await flushPromises();

      const cancelCall = mockWorker.postMessage.mock.calls.find(
        (call: any) => call[0]?.action === "cancelStream",
      );
      expect(
        cancelCall,
        `postMessage was called ${mockWorker.postMessage.mock.calls.length} times with: ${JSON.stringify(mockWorker.postMessage.mock.calls)}`,
      ).toBeDefined();
      expect(cancelCall[0]).toEqual({
        action: "cancelStream",
        traceId: traceId,
      });
    });

    // TODO: Fix Worker mocking
    it.skip("should abort all controllers, send 'closeAll' to worker, clear traceMap, and reset activeStreamId", async () => {
      const traceId1 = "0534c2294079426a86bd88b13775253115";
      const traceId2 = "0534c2294079426a86bd88b13775253116";

      // First, initialize a stream to create the worker
      const mockStream = new MockReadableStream();
      const mockResponse = {
        ok: true,
        body: mockStream as any,
      };
      mockFetch.mockResolvedValueOnce(mockResponse);

      const streamData = { ...mockData, traceId: traceId1 };
      httpStreaming.fetchQueryDataWithHttpStream(streamData, mockHandlers);

      // Wait for worker to be initialized
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Setup mock AbortControllers
      const abortFn = vi.fn();
      const mockAbortController = { abort: abortFn };
      httpStreaming.abortControllers.value[traceId1] = mockAbortController as any;
      httpStreaming.abortControllers.value[traceId2] = mockAbortController as any;
      httpStreaming.traceMap.value[traceId1] = { some: "metadata" };
      httpStreaming.traceMap.value[traceId2] = { some: "metadata" };

      // Set active stream ID
      httpStreaming.activeStreamId.value = traceId1;

      // Call the function
      httpStreaming.closeStream();

      // Assert 'closeAll' message was sent to worker
      const closeAllCall = mockWorker.postMessage.mock.calls.find(
        (call: any) => call[0].action === "closeAll",
      );
      expect(closeAllCall).toBeDefined();
      expect(closeAllCall[0]).toEqual({ action: "closeAll" });

      // Assert all abort controllers were removed
      expect(httpStreaming.abortControllers.value).toEqual({});

      // Assert activeStreamId was reset
      expect(httpStreaming.activeStreamId.value).toBeNull();

      // Assert traceMap was cleared
      expect(httpStreaming.traceMap.value).toEqual({});
    });
    // TODO: Fix Worker mocking
    it.skip("should abort all controllers, send 'closeAll' to worker, clear traceMap, and reset activeStreamId (closeStreamWithError)", async () => {
      const traceId1 = "0534c2294079426a86bd88b13775253117";
      const traceId2 = "0534c2294079426a86bd88b13775253118";

      // First, initialize a stream to create the worker
      const mockStream = new MockReadableStream();
      const mockResponse = {
        ok: true,
        body: mockStream as any,
      };
      mockFetch.mockResolvedValueOnce(mockResponse);

      const streamData = { ...mockData, traceId: traceId1 };
      httpStreaming.fetchQueryDataWithHttpStream(streamData, mockHandlers);

      // Wait for worker to be initialized
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Setup mock AbortControllers
      const abortFn = vi.fn();
      const mockAbortController = { abort: abortFn };
      httpStreaming.abortControllers.value[traceId1] = mockAbortController as any;
      httpStreaming.abortControllers.value[traceId2] = mockAbortController as any;

      httpStreaming.traceMap.value[traceId1] = { some: "metadata" };
      httpStreaming.traceMap.value[traceId2] = { some: "metadata" };

      // Set active stream ID
      httpStreaming.activeStreamId.value = traceId1;

      // Call the function under test
      httpStreaming.closeStreamWithError();

      // Assert 'closeAll' message was sent to worker
      const closeAllCall = mockWorker.postMessage.mock.calls.find(
        (call: any) => call[0].action === "closeAll",
      );
      expect(closeAllCall).toBeDefined();
      expect(closeAllCall[0]).toEqual({ action: "closeAll" });

      // Assert all abort controllers were removed
      expect(httpStreaming.abortControllers.value).toEqual({});

      // Assert activeStreamId was reset
      expect(httpStreaming.activeStreamId.value).toBeNull();

      // Assert traceMap was cleared
      expect(httpStreaming.traceMap.value).toEqual({});
    });
    it("should convert a response with results and other fields into the expected WebSocket response format", () => {
      const traceId = "abc-123";
      const mockResponse = {
        results: [{ id: 1, name: "test" }],
        streaming_aggs: { count: 5 },
        time_offset: { minutes: 10 },
      };
      const type = "search_response_hits";

      const result = httpStreaming.convertToWsResponse(traceId, mockResponse, type);

      expect(result).toEqual({
        content: {
          results: mockResponse.results,
          streaming_aggs: mockResponse.streaming_aggs,
          time_offset: mockResponse.time_offset,
          trace_id: traceId,
        },
        type: type,
      });
    });

    it("should handle missing results and use response directly as results", () => {
      const traceId = "0534c2294079426a86bd88b13775253119";
      const mockResponse = {
        value: 42,
        streaming_aggs: null,
      };
      const type = "progress";

      const result = httpStreaming.convertToWsResponse(traceId, mockResponse, type);

      expect(result).toEqual({
        content: {
          results: mockResponse,
          streaming_aggs: mockResponse.streaming_aggs,
          time_offset: {},
          trace_id: traceId,
        },
        type: type,
      });
    });

    describe("401 handling", () => {
      const mockData401: any = {
        queryReq: {
          query: {
            sql: 'SELECT * FROM "default"',
            start_time: 1750062322477000,
            end_time: 1750062327477000,
            size: 0,
            sql_mode: "full",
            track_total_hits: true,
          },
        },
        type: "values",
        isPagination: false,
        traceId: "401-trace-id-aabbccddeeff0011",
        org_id: "test-org",
        searchType: "ui",
        pageType: "logs",
      };

      const mock401Handlers = {
        data: vi.fn(),
        error: vi.fn(),
        complete: vi.fn(),
        reset: vi.fn(),
      };

      beforeEach(() => {
        vi.mocked(attemptTokenRefresh).mockReset();
        mock401Handlers.data.mockReset();
        mock401Handlers.error.mockReset();
        mock401Handlers.complete.mockReset();
        mock401Handlers.reset.mockReset();
      });

      it("should attempt token refresh and retry fetch when initial response is 401", async () => {
        // First fetch returns 401; second fetch returns a successful (but empty) response.
        // The values endpoint produces a GET request with no body, so the response
        // needs no readable body for this test — we just verify the retry.
        mockFetch
          .mockResolvedValueOnce({
            ok: false,
            status: 401,
            json: vi.fn().mockResolvedValue({ message: "Unauthorized" }),
          })
          .mockResolvedValueOnce({
            ok: false,
            status: 500,
            json: vi.fn().mockResolvedValue({ message: "Server Error" }),
            body: null,
          });

        vi.mocked(attemptTokenRefresh).mockResolvedValue(undefined);

        await httpStreaming.fetchQueryDataWithHttpStream(mockData401, mock401Handlers);
        await flushPromises();

        expect(attemptTokenRefresh).toHaveBeenCalledTimes(1);
        // The URL passed to attemptTokenRefresh should contain the values endpoint
        expect(vi.mocked(attemptTokenRefresh).mock.calls[0][0]).toContain("_values_stream");
        // fetch must have been called twice (initial + retry)
        expect(mockFetch).toHaveBeenCalledTimes(2);
      });

      it("should return early without calling onError when token refresh fails on 401", async () => {
        mockFetch.mockResolvedValueOnce({
          ok: false,
          status: 401,
          json: vi.fn().mockResolvedValue({ message: "Unauthorized" }),
        });

        vi.mocked(attemptTokenRefresh).mockRejectedValue(new Error("Refresh failed"));

        const onErrorSpy = vi.spyOn(httpStreaming, "onError");

        await httpStreaming.fetchQueryDataWithHttpStream(mockData401, mock401Handlers);
        await flushPromises();

        // Only one fetch attempt — no retry after failed refresh
        expect(mockFetch).toHaveBeenCalledTimes(1);
        // onError must NOT be called — the composable returns early silently
        expect(onErrorSpy).not.toHaveBeenCalled();
      });

      it("opens the ended dialog without a refresh or retry when a root session gets a 401", async () => {
        // The composable was imported after resetModules, so this is its copy of the flag.
        const { supportSessionEnded } = await import("@/utils/supportSession");
        (appStore.state as any).zoConfig = { support_session: { actor: "eng@staff.test" } };
        mockFetch.mockResolvedValueOnce({ ok: false, status: 401, json: vi.fn() });

        await httpStreaming.fetchQueryDataWithHttpStream(mockData401, mock401Handlers);
        await flushPromises();
        delete (appStore.state as any).zoConfig;

        expect(supportSessionEnded.value).toBe(true);
        expect(attemptTokenRefresh).not.toHaveBeenCalled();
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      // TODO: The mid-stream 401 path (Path 2) fires inside the async IIFE that
      // reads the stream via a ReadableStream reader. Reaching that catch block
      // requires the fetch to succeed and then the reader to throw an object with
      // { status: 401 }. The module-scoped streamWorker and the Worker constructor
      // mock complexity (the worker receives the stream only after postMessage
      // "startStream") make it impractical to control reader throw timing without
      // deep restructuring of the mock setup. This test is skipped until the
      // Worker mock infrastructure is fixed to support mid-stream scenarios.
      it.skip("should call onError after token refresh on mid-stream 401", async () => {
        // Requires fetch to succeed AND the stream reader to throw { status: 401 }.
        // Worker mock complexity prevents reliable simulation — see TODO above.
      });
    });
  });
  describe("a search that matches nothing", () => {
    it("completes once the stream ends, with no hits and no error", async () => {
      const handlers = { data: vi.fn(), error: vi.fn(), complete: vi.fn(), reset: vi.fn() };
      vi.stubGlobal("Worker", function () {
        return mockWorker;
      });
      // The worker answers the end of the stream the way streamWorker.js does.
      vi.mocked(mockWorker.postMessage).mockImplementation((msg: any) => {
        if (msg.action === "endStream") {
          mockWorker.onmessage?.({ data: { type: "end", traceId: msg.traceId } });
        }
      });
      mockFetch.mockResolvedValueOnce({ ok: true, body: new MockReadableStream([]) as any });
      await httpStreaming.fetchQueryDataWithHttpStream(
        {
          queryReq: { query: { sql: 'SELECT a FROM "default"', start_time: 1, end_time: 2 } },
          type: "search",
          traceId: "trace-empty",
          org_id: "test-org",
          searchType: "ui",
          pageType: "logs",
        },
        handlers,
      );
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(handlers.complete).toHaveBeenCalledTimes(1);
      expect(handlers.error).not.toHaveBeenCalled();
      expect(handlers.data).not.toHaveBeenCalled();
      expect(httpStreaming.traceMap.value["trace-empty"]).toBeUndefined();
      vi.restoreAllMocks();
    });
  });

  describe("a dashboard panel stream that ends with or without [[DONE]]", () => {
    const hitsEvent =
      'event: search_response_hits\ndata: {"results":{"hits":[{"a":1}]},"time_offset":{}}\n\n';

    const runPanelStream = async (body: string) => {
      // The worker module binds to `self`; the Worker URL is resolved against `self.location`.
      const workerSelf: { onmessage: ((e: { data: unknown }) => void) | null } & Record<
        string,
        unknown
      > = { onmessage: null, location: window.location };
      workerSelf.postMessage = (msg: unknown) => mockWorker.onmessage?.({ data: msg });
      vi.stubGlobal("self", workerSelf);
      await import("@/workers/streamWorker.js");
      vi.stubGlobal("Worker", function () {
        return mockWorker;
      });
      vi.mocked(mockWorker.postMessage).mockImplementation((msg: unknown) =>
        workerSelf.onmessage?.({ data: msg }),
      );

      const { usePanelSearchHandlers } = await import("./dashboard/usePanelSearchHandlers");
      const state = {
        data: [] as unknown[],
        resultMetaData: [] as unknown[],
        loading: true,
        loadingTotal: 0,
        loadingCompleted: 0,
        loadingProgressPercentage: 0,
        isPartialData: false,
        isOperationCancelled: false,
        errorDetail: { message: "", code: "" },
        metadata: { queries: [] },
      };
      const saveCurrentStateToCache = vi.fn();
      const panel = usePanelSearchHandlers({
        state,
        processApiError: vi.fn(),
        saveCurrentStateToCache,
        loadData: vi.fn(),
        removeTraceId: vi.fn(),
      });

      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: new MockReadableStream([new TextEncoder().encode(body)]) as any,
      });
      await httpStreaming.fetchQueryDataWithHttpStream(
        {
          queryReq: { query: { sql: 'SELECT a FROM "default"', start_time: 1, end_time: 2 } },
          type: "search",
          traceId: "trace-panel",
          org_id: "test-org",
          searchType: "dashboards",
          pageType: "logs",
          meta: { currentQueryIndex: 0 },
        },
        {
          data: panel.handleSearchResponse,
          error: panel.handleSearchError,
          complete: panel.handleSearchClose,
        },
      );
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { state, saveCurrentStateToCache };
    };

    afterEach(() => vi.restoreAllMocks());

    it("keeps the panel partial and uncached when the body ends before [[DONE]]", async () => {
      const { state, saveCurrentStateToCache } = await runPanelStream(hitsEvent);

      expect(state.data[0]).toEqual([{ a: 1 }]);
      expect(state.loading).toBe(false);
      expect(state.isPartialData).toBe(true);
      expect(saveCurrentStateToCache).not.toHaveBeenCalled();
      expect(httpStreaming.traceMap.value["trace-panel"]).toBeUndefined();
    });

    it("completes and caches the panel when the body carries [[DONE]]", async () => {
      const { state, saveCurrentStateToCache } = await runPanelStream(
        `${hitsEvent}data: [[DONE]]\n\n`,
      );

      expect(state.data[0]).toEqual([{ a: 1 }]);
      expect(state.loading).toBe(false);
      expect(state.isPartialData).toBe(false);
      expect(saveCurrentStateToCache).toHaveBeenCalledTimes(1);
    });
  });

  describe("mid-stream network failure", () => {
    const handlers = { data: vi.fn(), error: vi.fn(), complete: vi.fn(), reset: vi.fn() };
    const request: any = {
      queryReq: { query: { sql: 'SELECT * FROM "default"', start_time: 1, end_time: 2 } },
      type: "search",
      isPagination: false,
      traceId: "trace-net",
      org_id: "test-org",
      searchType: "ui",
      pageType: "logs",
    };

    const failRead = async (error: unknown) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      // The shared vi.fn Worker mock cannot be called with `new`; a plain function can.
      vi.stubGlobal("Worker", function () {
        return mockWorker;
      });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: {
          getReader: () => ({
            read: vi.fn().mockRejectedValue(error),
            releaseLock: vi.fn(),
          }),
        },
      });
      await httpStreaming.fetchQueryDataWithHttpStream(request, handlers);
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { warn, err };
    };

    afterEach(() => vi.restoreAllMocks());

    it.each([
      "network error",
      "Load failed",
      "Failed to fetch",
      "NetworkError when attempting to fetch resource.",
    ])("warns instead of erroring on a %s TypeError and still reports it", async (message) => {
      const { warn, err } = await failRead(new TypeError(message));
      expect(err).not.toHaveBeenCalledWith("Error reading stream:", expect.anything());
      expect(warn).toHaveBeenCalledWith("Error reading stream:", expect.any(TypeError));
      expect(handlers.error).toHaveBeenCalled();
    });

    it("keeps logging other read failures as errors", async () => {
      const { err } = await failRead(new Error("worker exploded"));
      expect(err).toHaveBeenCalledWith("Error reading stream:", expect.any(Error));
    });

    it("passes the read failure message to the error handler", async () => {
      handlers.error.mockClear();
      await failRead(new TypeError("Failed to fetch"));
      expect(handlers.error.mock.calls[0][1].content.message).toBe("Failed to fetch");
    });

    it("keeps an own enumerable status on an Error in the error content", async () => {
      handlers.error.mockClear();
      await failRead(Object.assign(new Error("denied"), { status: 403 }));
      const content = handlers.error.mock.calls[0][1].content;
      expect(content.status).toBe(403);
      expect(content.message).toBe("denied");
    });
  });

  describe("WebSocket response converters", () => {
    const traceId = "0534c2294079426a86bd88b13775253120";

    describe("convertToWsError", () => {
      it("should convert error response correctly", () => {
        const errorResponse = { message: "Something went wrong", code: 500 };

        const result = httpStreaming.convertToWsError(traceId, errorResponse);

        expect(result).toEqual({
          content: {
            ...errorResponse,
            trace_id: traceId,
          },
          type: "error",
        });
      });
    });

    describe("convertToWsEventProgress", () => {
      it("should convert progress response with percent", () => {
        const response = { percent: 75 };

        const result = httpStreaming.convertToWsEventProgress(traceId, response, "progress");

        expect(result).toEqual({
          content: {
            percent: 75,
          },
          type: "event_progress",
        });
      });

      it("should handle undefined percent safely", () => {
        const response = {};

        const result = httpStreaming.convertToWsEventProgress(traceId, response, "progress");

        expect(result).toEqual({
          content: {
            percent: undefined,
          },
          type: "event_progress",
        });
      });
    });

    describe("convertToWsEnd", () => {
      it("should convert end response properly", () => {
        const result = httpStreaming.convertToWsEnd(traceId, {}, "end");

        expect(result).toEqual({
          content: {
            end: true,
          },
          type: "end",
        });
      });
    });

    describe("wsMapper", () => {
      it("should map types to the correct converter function", () => {
        expect(httpStreaming.wsMapper["search_response_hits"]).toBe(
          httpStreaming.convertToWsResponse,
        );
        expect(httpStreaming.wsMapper["search_response_metadata"]).toBe(
          httpStreaming.convertToWsResponse,
        );
        expect(httpStreaming.wsMapper["progress"]).toBe(httpStreaming.convertToWsEventProgress);
        expect(httpStreaming.wsMapper["error"]).toBe(httpStreaming.convertToWsError);
        expect(httpStreaming.wsMapper["end"]).toBe(httpStreaming.convertToWsEnd);
      });
    });
  });
});

const activeStreams = new Map();
const MAX_UNFINISHED_FRAME_BYTES = 10 * 1024 * 1024;

function utf8ByteLength(text) {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

// Regex targets only 19+ digit integers — nanosecond epoch timestamps.
const NS_FIELDS_RE = /(?<!\\)"(start_time|end_time)"\s*:\s*(\d{19,})/g;

// Matches bare JSON integers with 16+ digits; kept in sync with web/src/utils/nsFieldsPatch.ts.
const UNSAFE_INT_RE = /(?<!\\)"((?:[^"\\]|\\.)*)"\s*:\s*(-?\d{16,})(?=\s*[,}\]])/g;
const MAX_SAFE_INTEGER_DIGITS = "9007199254740991";

function exceedsMaxSafeInteger(digits) {
  const unsigned = digits[0] === "-" ? digits.slice(1) : digits;
  return unsigned.length !== MAX_SAFE_INTEGER_DIGITS.length
    ? unsigned.length > MAX_SAFE_INTEGER_DIGITS.length
    : unsigned > MAX_SAFE_INTEGER_DIGITS;
}

// Quotes integers outside JS safe range so JSON.parse does not round them; start_time/end_time stay numeric.
function patchUnsafeIntegers(text) {
  UNSAFE_INT_RE.lastIndex = 0;
  return text.replace(UNSAFE_INT_RE, (match, key, digits) => {
    if (key === "start_time" || key === "end_time") return match;
    return exceedsMaxSafeInteger(digits) ? `"${key}":"${digits}"` : match;
  });
}

function safeParseJson(text, patchNs) {
  const withNs = patchNs ? text.replace(NS_FIELDS_RE, '"$1":$2,"_$1_ns":"$2"') : text;
  return JSON.parse(patchUnsafeIntegers(withNs));
}

function extractData(line) {
  return line.startsWith("data:") ? line.slice(6) : line.slice(5);
}

// Stores incomplete chunks in an array and scans only `tail + text` to avoid O(N^2) ConsString flattening.
export function extractCompleteFrames(state, text, chunkByteLength) {
  state.chunks ??= [];
  state.tail ??= "";
  state.bufferedBytes ??= 0;

  if (!text) {
    if (typeof chunkByteLength === "number" && chunkByteLength > 0) {
      const nextBuffered = state.bufferedBytes + chunkByteLength;
      if (nextBuffered > MAX_UNFINISHED_FRAME_BYTES) {
        state.chunks = [];
        state.bufferedBytes = 0;
        state.tail = "";
        throw new RangeError("SSE unfinished frame buffer exceeded 10 MB limit");
      }
      state.bufferedBytes = nextBuffered;
    }
    return [];
  }

  const tailLen = state.tail.length;
  const window = state.tail + text;
  let lfIdx = window.indexOf("\n\n", 0);
  let crlfIdx = window.indexOf("\r\n\r\n", 0);

  if (lfIdx === -1 && crlfIdx === -1) {
    const addedBytes = typeof chunkByteLength === "number" ? chunkByteLength : utf8ByteLength(text);
    const nextBuffered = state.bufferedBytes + addedBytes;
    if (nextBuffered > MAX_UNFINISHED_FRAME_BYTES) {
      state.chunks = [];
      state.bufferedBytes = 0;
      state.tail = "";
      throw new RangeError("SSE unfinished frame buffer exceeded 10 MB limit");
    }
    state.chunks.push(text);
    state.bufferedBytes = nextBuffered;
    state.tail = window.length > 3 ? window.slice(-3) : window;
    return [];
  }

  const frames = [];
  let frameStart = 0;
  let hasPrefix = state.chunks.length > 0;

  while (lfIdx !== -1 || crlfIdx !== -1) {
    let delimIdx;
    let delimLen;
    if (lfIdx !== -1 && (crlfIdx === -1 || lfIdx < crlfIdx)) {
      delimIdx = lfIdx;
      delimLen = 2;
    } else {
      delimIdx = crlfIdx;
      delimLen = 4;
    }

    let frame;
    if (hasPrefix) {
      const prefix = state.chunks.join("");
      frame =
        delimIdx < tailLen
          ? prefix.slice(0, prefix.length - (tailLen - delimIdx))
          : prefix + text.slice(0, delimIdx - tailLen);
      state.chunks = [];
      state.bufferedBytes = 0;
      hasPrefix = false;
    } else {
      frame = window.slice(frameStart, delimIdx);
    }

    if (frame.trim()) frames.push(frame);
    frameStart = delimIdx + delimLen;
    if (lfIdx !== -1 && lfIdx < frameStart) lfIdx = window.indexOf("\n\n", frameStart);
    if (crlfIdx !== -1 && crlfIdx < frameStart) crlfIdx = window.indexOf("\r\n\r\n", frameStart);
  }

  const remainder = window.slice(frameStart);
  const remainderBytes = remainder ? utf8ByteLength(remainder) : 0;
  if (remainderBytes > MAX_UNFINISHED_FRAME_BYTES) {
    state.chunks = [];
    state.bufferedBytes = 0;
    state.tail = "";
    throw new RangeError("SSE unfinished frame buffer exceeded 10 MB limit");
  }
  if (remainder) {
    state.chunks = [remainder];
    state.bufferedBytes = remainderBytes;
    state.tail = remainder.length > 3 ? remainder.slice(-3) : remainder;
  } else {
    state.chunks = [];
    state.bufferedBytes = 0;
    state.tail = "";
  }
  return frames;
}

function decodeChunk(state, chunk) {
  if (typeof chunk === "string") return chunk;
  if (chunk instanceof ArrayBuffer || ArrayBuffer.isView(chunk)) {
    state.decoder ??= new TextDecoder();
    return state.decoder.decode(chunk, { stream: true });
  }
  return "";
}

export const handleWorkerMessage = async (event) => {
  const { action, traceId, chunk } = event.data;

  switch (action) {
    case "startStream":
      activeStreams.set(traceId, {
        chunks: [],
        bufferedBytes: 0,
        tail: "",
        decoder: null,
        patchNs: !!event.data.patchNsFields,
        done: false,
      });
      break;

    case "processChunk":
      if (activeStreams.has(traceId)) {
        processChunk(traceId, chunk);
      }
      break;

    case "endStream": {
      const state = activeStreams.get(traceId);
      if (state?.decoder) {
        const tail = state.decoder.decode();
        if (tail) processChunk(traceId, tail);
      }
      self.postMessage({
        type: "end",
        traceId,
        data: { partial: state?.done !== true },
      });
      activeStreams.delete(traceId);
      break;
    }

    case "cancelStream":
      activeStreams.delete(traceId);
      break;

    case "closeAll":
      activeStreams.clear();
      break;
  }
};

if (typeof self !== "undefined") {
  self.onmessage = handleWorkerMessage;
}

function processChunk(traceId, chunk) {
  const state = activeStreams.get(traceId);
  if (!state) return;

  try {
    const rawByteLength =
      chunk instanceof ArrayBuffer || ArrayBuffer.isView(chunk) ? chunk.byteLength : undefined;
    const text = decodeChunk(state, chunk);
    const lines = extractCompleteFrames(state, text, rawByteLength);
    const batch = [];

    for (let i = 0; i < lines.length; i++) {
      try {
        const msgLines = lines[i].split(/\r?\n/);

        if (msgLines.length > 1) {
          const eventType = msgLines[0].startsWith("event:")
            ? msgLines[0].slice(7).trim()
            : msgLines[0].slice(6).trim();

          if (msgLines[1]?.startsWith("data:") || msgLines[1]?.startsWith("data: ")) {
            const data = extractData(msgLines[1]);

            try {
              const json = safeParseJson(data, state.patchNs);
              batch.push({
                type: eventType,
                traceId,
                data: json,
              });
            } catch (parseErr) {
              batch.push({
                type: "error",
                traceId,
                data: { message: "Error parsing data", error: parseErr.toString() },
              });
            }
          }
        }

        if (msgLines[0]?.startsWith("data:") || msgLines[0]?.startsWith("data: ")) {
          const data = extractData(msgLines[0]);
          if (data.trim() === "[[DONE]]") state.done = true;
          try {
            const json = safeParseJson(data, state.patchNs);
            batch.push({
              type: "data",
              traceId,
              data: json,
            });
          } catch {
            batch.push({
              type: "data",
              traceId,
              data: data,
            });
          }
        }
      } catch (e) {
        batch.push({
          type: "error",
          traceId,
          data: { message: "Error processing message", error: e.toString() },
        });
      }
    }

    if (batch.length === 1) {
      self.postMessage(batch[0]);
    } else if (batch.length > 1) {
      self.postMessage({
        type: "batch",
        traceId,
        events: batch,
      });
    }
  } catch (error) {
    if (error instanceof RangeError) {
      activeStreams.delete(traceId);
    }
    self.postMessage({
      type: "error",
      traceId,
      data: { message: "Stream processing error", error: error.toString() },
    });
  }
}

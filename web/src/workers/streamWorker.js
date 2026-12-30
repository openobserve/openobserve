// Worker to handle stream processing
// This offloads decoding and parsing from the main thread

// Per-traceId pieces of the unfinished message, joined only once its "\n\n" arrives.
let activeBuffers = {};

// Per-traceId flag: true only for traces streams where nanosecond start_time/end_time
// fields need exact string copies injected before JSON.parse rounds them.
let patchNsMap = {};

// Per-traceId flag: true once the server's `[[DONE]]` sentinel arrived; a body that ends without it was cut short.
let doneMap = {};

// Regex targets only 19+ digit integers — nanosecond epoch timestamps.
// µs (16-digit) and ms (13-digit) values are safely representable and untouched.
// (?<!\\) skips escaped-quote sequences inside JSON string values.
const NS_FIELDS_RE = /(?<!\\)"(start_time|end_time)"\s*:\s*(\d{19,})/g;

// Matches any bare JSON integer value — any field name, any nesting depth —
// with 16+ digits, the digit count of Number.MAX_SAFE_INTEGER (9007199254740991),
// the minimum length where precision loss becomes possible. Kept in sync with
// web/src/utils/nsFieldsPatch.ts, which this worker cannot import (no ES modules
// here without bundler support).
const UNSAFE_INT_RE = /(?<!\\)"((?:[^"\\]|\\.)*)"\s*:\s*(-?\d{16,})(?=\s*[,}\]])/g;
const MAX_SAFE_INTEGER_DIGITS = "9007199254740991"; // Number.MAX_SAFE_INTEGER

function exceedsMaxSafeInteger(digits) {
  const unsigned = digits[0] === "-" ? digits.slice(1) : digits;
  return unsigned.length !== MAX_SAFE_INTEGER_DIGITS.length
    ? unsigned.length > MAX_SAFE_INTEGER_DIGITS.length
    : unsigned > MAX_SAFE_INTEGER_DIGITS;
}

// Quotes any integer field value outside JS's safe integer range so JSON.parse
// can't silently round it — e.g. a user-defined `userid` field (#14376). Skips
// start_time/end_time, which patchNs handles separately (kept numeric, with an
// exact-value shadow field) since other code still expects them to be numbers.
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

// Helper function to extract data from message line
function extractData(line) {
  return line.startsWith("data:") ? line.slice(6) : line.slice(5);
}

// Handle messages from main thread
self.onmessage = async (event) => {
  const { action, traceId, chunk } = event.data;

  switch (action) {
    case "startStream":
      // For Safari compatibility, we receive chunks instead of streams
      activeBuffers[traceId] = [];
      patchNsMap[traceId] = !!event.data.patchNsFields;
      doneMap[traceId] = false;
      break;

    case "processChunk":
      // Process individual chunk (Safari compatibility)
      if (activeBuffers[traceId] !== undefined) {
        processChunk(traceId, chunk);
      }
      break;

    case "endStream":
      // Stream ended, send end notification
      self.postMessage({
        type: "end",
        traceId,
        data: { partial: doneMap[traceId] !== true },
      });

      delete activeBuffers[traceId];
      delete patchNsMap[traceId];
      delete doneMap[traceId];
      break;

    case "cancelStream":
      delete activeBuffers[traceId];
      delete patchNsMap[traceId];
      delete doneMap[traceId];
      break;

    case "closeAll":
      activeBuffers = {};
      patchNsMap = {};
      doneMap = {};
      break;
  }
};

// The pieces never hold a "\n\n", so only the new chunk and the seam before it need a scan.
// Rescanning the whole buffer per chunk made one large message cost quadratic time.
function takeCompleteMessages(traceId, chunk) {
  const pieces = activeBuffers[traceId];
  const splitDelimiter = chunk.startsWith("\n") && pieces[pieces.length - 1]?.endsWith("\n");
  if (chunk) pieces.push(chunk);
  if (!splitDelimiter && !chunk.includes("\n\n")) return [];

  activeBuffers[traceId] = [];
  const messages = pieces.join("").split("\n\n");
  const restLength = messages.pop().length;
  // The rest always lies inside the last chunk; slicing it there lets the joined string be freed.
  if (restLength) activeBuffers[traceId].push(chunk.slice(-restLength));
  return messages;
}

// Process a chunk for a given traceId
function processChunk(traceId, chunk) {
  try {
    const lines = takeCompleteMessages(traceId, chunk).filter((line) => line.trim());

    // Collect all parsed events from this chunk into a batch
    const batch = [];

    // Process each complete line
    for (let i = 0; i < lines.length; i++) {
      try {
        const msgLines = lines[i].split("\n");
        // Check if this is an event line

        if (msgLines.length > 1) {
          const eventType = msgLines[0].startsWith("event:")
            ? msgLines[0].slice(7).trim()
            : msgLines[0].slice(6).trim();

          //TODO: Logic is duplicated for event:search_response and event:search_response_hits
          // Create method to handle this
          if (msgLines[1]?.startsWith("data:") || msgLines[1]?.startsWith("data: ")) {
            const data = extractData(msgLines[1]);

            try {
              // Try to parse as JSON
              const json = safeParseJson(data, patchNsMap[traceId]);

              batch.push({
                type: eventType,
                traceId,
                data: json,
              });
            } catch (parseErr) {
              // If JSON parsing fails, send raw data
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
          if (data.trim() === "[[DONE]]") doneMap[traceId] = true;
          try {
            // Try to parse as JSON
            const json = safeParseJson(data, patchNsMap[traceId]);
            batch.push({
              type: "data",
              traceId,
              data: json,
            });
          } catch (parseErr) {
            // If JSON parsing fails, send raw data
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

    // Send all events from this chunk as a single batch message
    if (batch.length === 1) {
      // Single event — send directly for backwards compatibility
      self.postMessage(batch[0]);
    } else if (batch.length > 1) {
      // Multiple events — send as batch
      self.postMessage({
        type: "batch",
        traceId,
        events: batch,
      });
    }
  } catch (error) {
    // Send error to main thread
    self.postMessage({
      type: "error",
      traceId,
      data: { message: "Stream processing error", error: error.toString() },
    });
  }
}

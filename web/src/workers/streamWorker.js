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

// Fixed length on purpose: a repeat that spans a string overflows the regex stack at a few MiB.
// Kept in sync with web/src/utils/nsFieldsPatch.ts, which this worker cannot import.
const UNSAFE_INT_START_RE = /[:\s-]\d{16}/g;
const WHITESPACE_RE = /\s/;
const MAX_SAFE_INTEGER_DIGITS = "9007199254740991"; // Number.MAX_SAFE_INTEGER

function exceedsMaxSafeInteger(digits) {
  const unsigned = digits[0] === "-" ? digits.slice(1) : digits;
  return unsigned.length !== MAX_SAFE_INTEGER_DIGITS.length
    ? unsigned.length > MAX_SAFE_INTEGER_DIGITS.length
    : unsigned > MAX_SAFE_INTEGER_DIGITS;
}

function isEscaped(text, index) {
  let start = index;
  while (text[start - 1] === "\\") start--;
  return (index - start) % 2 === 1;
}

function skipWhitespace(text, index, step) {
  for (; ; index += step) {
    const code = text.charCodeAt(index);
    if (code === 32 || (code >= 9 && code <= 13)) continue;
    if (!(code >= 160 && WHITESPACE_RE.test(text[index]))) return index;
  }
}

// Returns the index of the quote that closes the field name before `valueStart`, or -1.
function fieldNameEnd(text, valueStart) {
  const colon = skipWhitespace(text, valueStart - 1, -1);
  if (text[colon] !== ":") return -1;
  const quote = skipWhitespace(text, colon - 1, -1);
  return text[quote] === '"' && !isEscaped(text, quote) ? quote : -1;
}

// Quotes integer fields beyond ±(2^53-1) so JSON.parse can't round them (#14376); start_time and
// end_time stay numeric because patchNs handles them.
function patchUnsafeIntegers(text) {
  let patched = "";
  let copied = 0;
  let nameStart = -1;
  let inString = false;
  let nextQuote = text.indexOf('"');
  UNSAFE_INT_START_RE.lastIndex = 0;
  while (UNSAFE_INT_START_RE.test(text)) {
    let end = UNSAFE_INT_START_RE.lastIndex;
    let start = end - 16;
    while (text[end] >= "0" && text[end] <= "9") end++;
    UNSAFE_INT_START_RE.lastIndex = end;
    if (text[start - 1] === "-") start--;

    const digits = text.slice(start, end);
    if (!exceedsMaxSafeInteger(digits)) continue;
    if (!/[,}\]]/.test(text.charAt(skipWhitespace(text, end, 1)))) continue;
    const nameEnd = fieldNameEnd(text, start);
    if (nameEnd < 0) continue;
    // Pair quotes up to here: `":123...,` can also be the start of a string value.
    for (; nextQuote !== -1 && nextQuote <= nameEnd; nextQuote = text.indexOf('"', nextQuote + 1)) {
      if (isEscaped(text, nextQuote)) continue;
      if (!inString) nameStart = nextQuote;
      inString = !inString;
    }
    if (inString) continue;
    const name = text.slice(nameStart + 1, nameEnd);
    if (name === "start_time" || name === "end_time") continue;

    patched += `${text.slice(copied, nameEnd + 1)}:"${digits}"`;
    copied = end;
  }
  return copied ? patched + text.slice(copied) : text;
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

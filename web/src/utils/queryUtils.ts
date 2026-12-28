// Copyright 2026 OpenObserve Inc.

import { browserCron, CRON_SHORTHANDS, isServerCron } from "@/utils/alerts/scheduleOverlap";
import config from "../aws-exports";
import { useStore } from "vuex";
import CronExpressionParser from "cron-parser";
import { getFunctionErrorMessage } from "@/utils/timezone";
import { toMessages } from "@/utils/dashboard/panelDiagnostics";
import { gt, type TranslateFn } from "@/types/i18n";

export const getPath = () => {
  const pos = window.location.pathname.indexOf("/web/");
  const path =
    window.location.origin == "http://localhost:8081"
      ? pos > -1
        ? "/web/"
        : "/"
      : pos > -1
        ? window.location.pathname.slice(0, pos + 5)
        : "";
  return config.isCloud == "true" ? path : path;
};

export const getImageURL = (image_path: string) => {
  return getPath() + "src/assets/" + image_path;
};

export const queryIndexSplit = (query: string, splitWord: string) => {
  const lowerCaseQuery: string = query.toLowerCase();
  const lowerCaseSplitWord: string = splitWord.toLowerCase();

  const splitWordIndex = lowerCaseQuery.indexOf(lowerCaseSplitWord);

  if (splitWordIndex === -1) {
    return [query, ""];
  }

  const beforeSplit = query.slice(0, splitWordIndex);
  const afterSplit = query.slice(splitWordIndex + splitWord.length);

  return [beforeSplit, afterSplit];
};

export function addSpacesToOperators(input: string): string {
  let result = "";
  let i = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let parenDepth = 0;
  while (i < input.length) {
    const char = input[i];
    const nextChar = input[i + 1];
    const prevChar = i > 0 ? input[i - 1] : "";
    if (char === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
    } else if (char === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
    }
    if (!inSingleQuote && !inDoubleQuote) {
      if (char === "(") {
        parenDepth++;
      } else if (char === ")") {
        parenDepth--;
      }
    }

    const shouldProcessOperators = !inSingleQuote && !inDoubleQuote && parenDepth === 0;

    if (shouldProcessOperators) {
      if (i < input.length - 1) {
        const twoChar = char + nextChar;
        if (twoChar === "!=" || twoChar === "<>" || twoChar === "<=" || twoChar === ">=") {
          if (prevChar && prevChar !== " ") {
            result += " ";
          }
          result += twoChar;
          if (i + 2 < input.length && input[i + 2] !== " ") {
            result += " ";
          }
          i += 2;
          continue;
        }
      }
      if (char === "!" && nextChar === " " && i + 2 < input.length && input[i + 2] === "=") {
        if (prevChar && prevChar !== " ") {
          result += " ";
        }
        result += "!=";
        if (i + 3 < input.length && input[i + 3] !== " ") {
          result += " ";
        }
        i += 3;
        continue;
      }
      if (char === "=" || char === ">" || char === "<") {
        if (prevChar && prevChar !== " ") {
          result += " ";
        }
        result += char;
        if (nextChar && nextChar !== " ") {
          result += " ";
        }
        i++;
        continue;
      }
    }
    result += char;
    i++;
  }
  return result;
}

export const mergeRoutes: any = (route1: any, route2: any) => {
  const mergedRoutes = [];

  for (const r1 of route1) {
    const matchingRoute = route2.find((r2: any) => r2.path === r1.path && r2.name === r1.name);

    if (matchingRoute) {
      const mergedChildren = mergeRoutes(r1.children || [], matchingRoute.children || []);
      mergedRoutes.push({
        ...r1,
        children: mergedChildren.length ? mergedChildren : undefined,
      });

      route2 = route2.filter((r2: any) => r2 !== matchingRoute);
    } else {
      mergedRoutes.push({ ...r1 });
    }
  }

  mergedRoutes.push(...route2);

  return mergedRoutes;
};

const isObject = (obj: any) => obj !== null && typeof obj === "object";

const isValidKey = (key: string) => {
  return key !== "__proto__" && key !== "constructor" && key !== "prototype";
};

export const mergeDeep = (target: any, source: any) => {
  if (isObject(target) && isObject(source)) {
    for (const key in source) {
      if (isValidKey(key) && Object.prototype.hasOwnProperty.call(source, key)) {
        if (isObject(source[key])) {
          if (!target[key]) target[key] = {};
          mergeDeep(target[key], source[key]);
        } else {
          target[key] = source[key];
        }
      }
    }
  }
  return target;
};

export const validateEmail = (email: string) => {
  try {
    if (email != null) {
      const re = /\S+@\S+\.\S+/;
      return re.test(email);
    } else {
      return false;
    }
  } catch (e) {
    console.log(`Error: Error while validatig email id ${email}`);
    return undefined;
  }
};

export const isValidResourceName = (name: string) => {
  const roleNameRegex = /^[^:#?&%'"/\s]+$/;
  return roleNameRegex.test(name);
};

export const escapeSingleQuotes = (value: any) => {
  return value?.replace(/'/g, "''");
};

/** Up to two characters on each side of a value inside its '…' literal: the caller's quotes or the author's text. */
export interface SqlLiteralSides {
  before: string;
  after: string;
}

const OWN_QUOTES: SqlLiteralSides = { before: "'", after: "'" };

/** The quoted pieces and chr(92) terms that the search service and the client parser both read as `value`. Only a
 * backslash or quote that touches a quote starts a new piece, since the client parser rejects `LIKE 'a' || 'b'`. */
export const sqlLiteralTerms = (
  value: string,
  { before, after }: SqlLiteralSides = OWN_QUOTES,
): string[] => {
  const terms: string[] = [];
  let piece = "";
  const cut = () => {
    if (piece) terms.push(`'${piece.replace(/'/g, "''")}'`);
    piece = "";
  };
  const parts = value.match(/\\+|[^\\]/gu) ?? [];
  for (const [k, part] of parts.entries()) {
    // The client parser reads `\'` as an escaped quote; a placeholder after the value may start with a quote.
    const quoteNext = k === parts.length - 1 ? /^['${]/.test(after) : parts[k + 1] === "'";
    if (part[0] === "\\" && quoteNext) {
      cut();
      terms.push(...Array.from(part, () => "chr(92)"));
      continue;
    }
    // The service's reprint drops a quote that follows a quote or a backslash.
    if (part === "'" && piece.endsWith("'")) cut();
    piece += part;
  }
  cut();
  if (terms[0] === "chr(92)" || (value.startsWith("'") && /(\\|'')$/.test(before))) {
    terms.unshift("''");
  }
  if (terms.at(-1) === "chr(92)" || (value.endsWith("'") && /^(''|[${])/.test(after))) {
    terms.push("''");
  }
  return terms;
};

/** The body of a '…' SQL literal: its terms joined with `||`, inside the quotes the caller writes. */
export const escapeSqlLiteral = (value: string, sides: SqlLiteralSides = OWN_QUOTES): string =>
  sqlLiteralTerms(value, sides).join(" || ").slice(1, -1);

/** `value` as a whole SQL string: one literal, or its pieces in parentheses, the only form the client parser takes
 * after LIKE. */
export const sqlStringExpr = (value: string): string => {
  const terms = sqlLiteralTerms(value);
  return terms.length > 1 ? `(${terms.join(" || ")})` : `'${escapeSqlLiteral(value)}'`;
};

/** Values written as `a', 'b` inside the author's '…', where only the first and last touch the author's text. */
export const escapeSqlLiteralList = (values: string[], sides: SqlLiteralSides): string =>
  values
    .map((value, k) =>
      escapeSqlLiteral(value, {
        before: k === 0 ? sides.before : "'",
        after: k === values.length - 1 ? sides.after : "'",
      }),
    )
    .join("', '");

export const splitQuotedString = (input: any) => {
  if (input == null) {
    return input;
  }

  input = input.trim();

  const regex = /'([^']*?)'|"([^"]*?)"|([^,()]+)/g;

  const result = [];

  let match;
  while ((match = regex.exec(input)) !== null) {
    const value = match[1] || match[2] || match[3];

    const trimmedValue = value.trim();

    if (trimmedValue) {
      result.push(trimmedValue);
    }
  }

  return result;
};

export const arraysMatch = (arr1: Array<any>, arr2: Array<any>) => {
  if (arr1.length !== arr2.length) return false;

  arr1 = arr1.slice().sort();
  arr2 = arr2.slice().sort();

  for (let i = 0; i < arr1.length; i++) {
    if (arr1[i] !== arr2[i]) return false;
  }

  return true;
};

export const deepCopy = (value: any) => {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch (error) {
    console.error("Error deep copying value", error);
    return value;
  }
};

export const mergeAndRemoveDuplicates = (arr1: string[], arr2: string[]): string[] => {
  return [...new Set([...arr1, ...arr2])];
};

export const maxLengthCharValidation = (val: string = "", char_length: number = 50) => {
  // A Quasar `rules` entry: callers pass the function itself, so there is no
  // call site that could hand in a `t` — resolve through the global instance.
  return (
    (val && val.length <= char_length) ||
    gt("common.maxCharactersAllowed", {
      length: char_length,
    })
  );
};

export const validateUrl = (val: string) => {
  try {
    const url = new URL(val);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch (error) {
    return "Please provide correct URL.";
  }
};

export const getWebSocketUrl = (
  request_id: string,
  org_identifier: string,
  apiEndPoint: string,
) => {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${apiEndPoint.split("//")[1]}/api/${org_identifier}/ws/v2/${request_id}`;
};

export const isWebSocketEnabled = () => {
  return false;
};

export const isStreamingEnabled = (_data?: unknown) => {
  return true;
};

export const getIngestionURL = () => {
  const store = useStore();
  let ingestionURL: string = store.state.API_ENDPOINT;
  if (
    Object.hasOwn(store.state.zoConfig, "ingestion_url") &&
    store.state.zoConfig.ingestion_url !== ""
  ) {
    ingestionURL = store.state.zoConfig.ingestion_url;
  }
  return ingestionURL;
};

export const getEndPoint = (ingestionURL: string) => {
  /**
   * Resolve against the page origin rather than requiring an absolute URL.
   *
   * A same-origin deployment (and the proxied dev servers) sets the endpoint to
   * a RELATIVE value — "/" is the common one, which becomes "" once the store
   * strips its trailing slash. `new URL("")` throws, and because this runs in
   * the setup() of every ingestion card, that single throw took down the whole
   * Data Sources page instead of degrading one field.
   *
   * The second argument is the documented fix for exactly this: it makes a
   * relative or empty input resolve to where the app is actually served from,
   * which is also the correct answer for a same-origin ingest endpoint.
   */
  const base = typeof window !== "undefined" ? window.location.origin : "http://localhost";
  let url: URL;
  try {
    url = new URL(ingestionURL, base);
  } catch {
    // Still unusable (a malformed absolute URL) — fall back to the origin so
    // the card renders with a wrong-but-editable host rather than crashing.
    url = new URL(base);
  }

  const endpoint = {
    // Keep the caller's own string when it gave one: the snippets embed it
    // verbatim, and rewriting an absolute URL here would change what users copy.
    url: ingestionURL || url.origin,
    host: url.hostname,
    port: url.port || (url.protocol === "https:" ? "443" : "80"),
    protocol: url.protocol.replace(":", ""),
    tls: url.protocol === "https:" ? "On" : "Off",
  };
  return endpoint;
};

export function getCronIntervalDifferenceInSeconds(cronExpression: string) {
  try {
    // `utc` is a cron-parser v4 option; v5 types only accept `tz` — cast keeps runtime unchanged
    const interval = CronExpressionParser.parse(browserCron(cronExpression), {
      currentDate: new Date(),
      utc: true,
    } as Parameters<typeof CronExpressionParser.parse>[1]);

    const firstExecution = interval.next();
    const secondExecution = interval.next();

    return (secondExecution.getTime() - firstExecution.getTime()) / 1000;
  } catch (err) {
    throw new Error("Invalid cron expression");
  }
}

export const getCronIntervalInMinutes = (cronExpression: string): number => {
  try {
    // `utc` is a cron-parser v4 option; v5 types only accept `tz` — cast keeps runtime unchanged
    const interval = CronExpressionParser.parse(browserCron(cronExpression), {
      currentDate: new Date(),
      utc: true,
    } as Parameters<typeof CronExpressionParser.parse>[1]);

    const first = interval.next();
    const second = interval.next();

    const diffMs = second.getTime() - first.getTime();
    const diffMinutes = diffMs / (1000 * 60);

    return diffMinutes;
  } catch (err) {
    throw new Error("Invalid cron expression");
  }
};

export function isAboveMinRefreshInterval(
  value: number,
  config: { min_auto_refresh_interval?: string | number },
) {
  const minInterval = Number(config?.min_auto_refresh_interval) || 1;
  return value >= minInterval;
}

export const describeCron = (t: TranslateFn, cronExpression: string, timezone?: string): string => {
  if (!cronExpression || !cronExpression.trim()) return "";
  try {
    const written = cronExpression.trim();
    if (!isServerCron(written)) return t("common.invalidCronSixFields");

    const parts = (CRON_SHORTHANDS[written] ?? written).split(/\s+/);
    const [sec, min, hour, dom, month, dow, year] = parts;
    // No words here name a year, so a schedule limited to one gets none rather than a wrong date.
    if (year && year !== "*") {
      CronExpressionParser.parse(browserCron(written));
      return "";
    }
    const tz = timezone || "UTC";
    const tzLabel = tz.replace(/_/g, " ");

    const isEvery = (f: string) => f === "*";
    const getStep = (f: string) => {
      const m = f.match(/^\*\/(\d+)$/);
      return m ? parseInt(m[1]) : null;
    };
    const getFixed = (f: string) => {
      const m = f.match(/^(\d+)$/);
      return m ? parseInt(m[1]) : null;
    };

    const minStep = getStep(min);
    const hourStep = getStep(hour);
    const fixedMin = getFixed(min);
    const fixedHour = getFixed(hour);
    const fixedSec = getFixed(sec);

    if (
      fixedSec === 0 &&
      minStep &&
      isEvery(hour) &&
      isEvery(dom) &&
      isEvery(month) &&
      isEvery(dow)
    ) {
      return t("common.cronEveryNMinutes", { count: minStep }, minStep);
    }

    if (
      fixedSec === 0 &&
      fixedMin === 0 &&
      hourStep &&
      isEvery(dom) &&
      isEvery(month) &&
      isEvery(dow)
    ) {
      return t("common.cronEveryNHours", { count: hourStep }, hourStep);
    }

    if (
      fixedSec === 0 &&
      fixedMin !== null &&
      fixedHour !== null &&
      isEvery(dom) &&
      isEvery(month) &&
      isEvery(dow)
    ) {
      const hh = String(fixedHour).padStart(2, "0");
      const mm = String(fixedMin).padStart(2, "0");
      return t("common.cronDailyAt", { time: `${hh}:${mm}`, timezone: tzLabel });
    }

    if (
      fixedSec === 0 &&
      fixedMin !== null &&
      isEvery(hour) &&
      isEvery(dom) &&
      isEvery(month) &&
      isEvery(dow)
    ) {
      return t("common.cronEveryHourAtMinute", { minute: fixedMin });
    }

    const interval = CronExpressionParser.parse(browserCron(written), {
      currentDate: new Date(),
      tz,
    });
    const next = interval.next();
    const nextDate = new Date(next.getTime());
    const nextStr = nextDate.toLocaleString("en-GB", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    return t("common.cronNextCheckAt", { time: nextStr, timezone: tzLabel });
  } catch {
    return t("common.invalidCronExpression");
  }
};

export const convertMinutesToCron = (minutes: number): string => {
  if (!minutes || minutes <= 0) {
    return "";
  }

  // A step restarts at the top of its parent unit (*/7 minutes fires at :56 then :00), so it
  // only keeps the interval when it divides that unit. Anything else has no cron step.
  if (minutes < 60) return 60 % minutes === 0 ? `0 */${minutes} * * * *` : "";
  if (minutes < 1440 && minutes % 60 === 0 && 24 % (minutes / 60) === 0)
    return `0 0 */${minutes / 60} * * *`;
  if (minutes === 1440) return "0 0 0 * * *";
  // Day of month restarts on the 1st, so weekly has to use day of week instead.
  if (minutes === 10080) return "0 0 0 * * SUN";
  return "";
};

export const processQueryMetadataErrors = (metadata: any, timezone: string = "UTC"): string => {
  if (!metadata || metadata.length === 0) {
    return "";
  }

  const combinedWarnings: string[] = [];

  if (Array.isArray(metadata[0])) {
    metadata.forEach((queryChunks: any[]) => {
      queryChunks.forEach((chunk: any) => {
        if (chunk?.function_error && chunk?.new_start_time && chunk?.new_end_time) {
          const combinedMessage = getFunctionErrorMessage(
            chunk.function_error,
            chunk.new_start_time,
            chunk.new_end_time,
            timezone,
          );
          combinedWarnings.push(combinedMessage);
        } else if (chunk?.function_error) {
          combinedWarnings.push(...toMessages(chunk.function_error));
        }
      });
    });
  } else {
    const query = metadata[0];
    if (query?.function_error && query?.new_start_time && query?.new_end_time) {
      const combinedMessage = getFunctionErrorMessage(
        query.function_error,
        query.new_start_time,
        query.new_end_time,
        timezone,
      );
      combinedWarnings.push(combinedMessage);
    } else if (query?.function_error) {
      combinedWarnings.push(...toMessages(query.function_error));
    }
  }

  const dedupedWarnings = mergeAndRemoveDuplicates(combinedWarnings, []);
  return dedupedWarnings.join("\n");
};

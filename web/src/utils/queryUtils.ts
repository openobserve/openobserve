// Copyright 2026 OpenObserve Inc.

import config from "../aws-exports";
import { useStore } from "vuex";
import { getFunctionErrorMessage } from "@/utils/timezone";
import { toMessages } from "@/utils/dashboard/panelDiagnostics";
import { gt } from "@/types/i18n";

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

export function isAboveMinRefreshInterval(
  value: number,
  config: { min_auto_refresh_interval?: string | number },
) {
  const minInterval = Number(config?.min_auto_refresh_interval) || 1;
  return value >= minInterval;
}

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
  if (minutes === 10080) return "0 0 0 * * 0";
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

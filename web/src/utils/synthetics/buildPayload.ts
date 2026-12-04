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
import { DateTime } from "luxon";
import type {
  BrowserCheck,
  BrowserCheckFrequency,
  BrowserCheckSchedule,
  BrowserStep,
  HttpCheckConfig,
  ProtocolCheck,
  ProtocolCheckType,
  SshCheckConfig,
  TcpCheckConfig,
  TlsCheckConfig,
  WireStep,
  WriteOnlyMeta,
} from "@/types/synthetics";
import { convertDateToTimestamp } from "@/utils/timezone";
import { mapWireSteps } from "./mapRecordedStep";
import { buildV2Steps } from "./buildV2Steps";
import { startFromScheduleFields } from "./scheduleStart";
import {
  cookieHasSecret,
  isKept,
  isSetMarker,
  readSlot,
  slotKey,
  writeSlot,
  writeStepValue,
} from "./writeOnly";
import { useLocalTimezone } from "../storage";
import { RUNTIME_PLAYWRIGHT_TEST } from "./playwrightScript";

// ── Outbound: BrowserCheck → API payload ─────────────────────────────────────

function buildFrequency(s: BrowserCheckSchedule): BrowserCheckFrequency {
  if (s.type === "cron") {
    return {
      type: "cron",
      cron: s.cron ?? "",
      timezone: s.timezone,
    };
  }

  const unit = s.intervalUnit ?? "minutes";
  const intervalValue = s.intervalValue ?? (unit === "hours" ? 1 : 5);

  const freq: BrowserCheckFrequency = {
    type: unit as BrowserCheckFrequency["type"],
    interval: intervalValue,
    cron: "",
  };

  if (s.timezone) freq.timezone = s.timezone;

  return freq;
}

/**
 * Computes the top-level `start` (microseconds) + tz_offset from the schedule.
 * NOTE: for "Schedule Now" this also writes the browser timezone back onto
 * `check.schedule.timezone`, except over a cron schedule's own chosen zone.
 */
function computeStart(check: BrowserCheck): { start: number; tz_offset: number } {
  const { schedule, tz_offset } = check;
  if (startFromScheduleFields(check)) {
    const { startDate = "", startTime = "" } = schedule;
    // Schedule Later: use the user-chosen date/time/timezone
    const [y, m, d] = startDate.split("-");
    const dateForConversion = `${d}-${m}-${y}`; // ISO → DD-MM-YYYY
    const converted = convertDateToTimestamp(
      dateForConversion,
      startTime,
      schedule.timezone ?? "UTC",
    );
    return { start: converted.timestamp, tz_offset: converted.offset };
  }
  // Schedule Now: always use browser timezone (matches CreateReport.vue)
  const now = new Date();
  const dd = String(now.getDate()).padStart(2, "0");
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const yyyy = now.getFullYear();
  const hh = String(now.getHours()).padStart(2, "0");
  const min = String(now.getMinutes()).padStart(2, "0");
  const browserTz = useLocalTimezone() || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const converted = convertDateToTimestamp(`${dd}-${mm}-${yyyy}`, `${hh}:${min}`, browserTz);
  if (schedule.type !== "cron" || !schedule.timezone) check.schedule.timezone = browserTz;
  return { start: converted.timestamp, tz_offset: converted.offset ?? tz_offset ?? 0 };
}

export function buildCreateBrowserTestPayload(check: BrowserCheck): Record<string, unknown> {
  const {
    journey,
    schedule,
    rum,
    capture,
    auth,
    variables,
    secrets,
    headers,
    cookies,
    notifications,
    url,
    folder,
    browserDevices,
    browserConfigExtras: extras,
    retries,
    waitBeforeRetrySecs,
    cooldownMins,
    alertIfFails,
    tz_offset: _tz_offset,
    writeOnly: _writeOnly,
    replacedSlots: _replacedSlots,
    script,
    scriptRevision: _scriptRevision,
    ...rest
  } = check;
  // The server ignores a body `script_revision`; dropping the read-only echo keeps the payload honest.
  delete (rest as Record<string, unknown>).script_revision;
  delete (rest as Record<string, unknown>).browser_mode;

  const { start, tz_offset: resolvedTzOffset } = computeStart(check);
  const isScript = extras?.runtime === RUNTIME_PLAYWRIGHT_TEST || !!script;

  return {
    ...rest, // name, description, enabled, tags, locations
    type: "browser",
    target: url, // url → target
    folder_id: folder, // folder → folder_id
    tz_offset: resolvedTzOffset,
    start,

    collect_rum_data: rum.collect,
    session_replay: rum.sessionReplay,

    retries: retries ?? 0,
    wait_before_retry_secs: waitBeforeRetrySecs ?? 5,
    alert_if_fails: alertIfFails ?? 1,
    cooldown_mins: cooldownMins ?? 0,

    destinations: notifications.destinations,
    // With no destination the picker is hidden, so a hidden override is cleared.
    template: notifications.destinations.length ? (check.template ?? null) : null,

    variables: (variables ?? []).map(({ id: _id, name, value, secure, example }) => ({
      name,
      value: writeSlot(check, slotKey.variable(name), value),
      secure: secure ?? false,
      example: example ?? "",
    })),

    frequency: buildFrequency(schedule),

    config: {
      // One step format, so no version key: the server refuses unknown fields,
      // and `steps_version` is now one of them. Steps are built field by field
      // rather than spread, for the same reason. A journey that cannot be built
      // throws here — the save gate is what stops it getting this far.
      steps: isScript
        ? []
        : buildV2Steps(journey).map((wire, i) =>
            journey[i]?.valueSet ? { ...wire, value: writeStepValue(journey[i]) } : wire,
          ),
      browser_devices: browserDevices ?? [{ browser: "chromium", device: "desktop" }],
      // Defaults apply on create only; on edit the stored values win. A script signature
      // covers timeout_ms as stored, so an omitted value stays omitted.
      ...(extras?.timeout_ms !== undefined
        ? { timeout_ms: extras.timeout_ms }
        : !isScript && { timeout_ms: 30000 }),
      ...(extras?.journey_budget_ms !== undefined && {
        journey_budget_ms: extras.journey_budget_ms,
      }),
      ...(extras?.test_id_attr !== undefined && { test_id_attr: extras.test_id_attr }),
      ...(isScript
        ? { runtime: RUNTIME_PLAYWRIGHT_TEST }
        : extras?.runtime !== undefined && { runtime: extras.runtime }),
      ...(isScript &&
        script && {
          script: {
            filename: script.filename,
            source: script.source,
            // Exact, because a signature covers it; the field turns an emptied input into null.
            grep: script.grep ?? null,
            env: [...script.env],
            signature: script.signature ?? null,
            signed_revision: script.signed_revision ?? null,
          },
        }),
      capture: {
        screenshot: capture?.screenshot ?? "on-fail",
        // A trace can hold session data, so a script check stores none unless asked.
        trace: capture?.trace ?? (isScript ? "off" : "on-fail"),
        video: extras?.video ?? "off",
      },
      ...(!isScript &&
        secrets?.length && {
          secrets: secrets.map(({ id: _id, ...s }) => ({
            ...s,
            value: writeSlot(check, slotKey.browserSecret(s.name), s.value),
          })),
        }),
      ...(!isScript &&
        headers?.length && {
          headers: headers.map(({ id: _id, ...h }) => ({
            ...h,
            value: writeSlot(
              check,
              slotKey.header(h.key ?? (h as { name?: string }).name),
              h.value,
            ),
          })),
        }),
    },

    // Cookies ride at the top level (like auth/variables) so the backend
    // encrypts their values at rest and injects them via _AUTH_COOKIES.
    ...(!isScript &&
      cookies?.length && {
        cookies: cookies.map(({ name, value, domain, path, secure }) => ({
          name,
          value: writeSlot(check, slotKey.cookie(name, domain), value),
          domain,
          ...(path !== undefined && { path }),
          ...((secure !== undefined || cookieHasSecret(value)) && {
            secure: cookieHasSecret(value) || !!secure,
          }),
        })),
      }),

    ...(!isScript &&
      auth && {
        auth: {
          type: auth.type,
          username: auth.username,
          password: writeSlot(check, slotKey.authPassword(), auth.password),
        },
      }),
  };
}

// ── Outbound: ProtocolCheck (http/tcp/tls/ssh) → API payload ─────────────────

/** Assertion values ride as JSON — send numerics as numbers ("200" → 200). */
function coerceAssertionValue(value: string): string | number {
  const trimmed = value.trim();
  if (trimmed !== "" && !Number.isNaN(Number(trimmed))) return Number(trimmed);
  return value;
}

function buildProtocolConfig(check: ProtocolCheck): Record<string, unknown> {
  switch (check.checkType) {
    case "http": {
      const c = check.http as HttpCheckConfig;
      return {
        method: c.method,
        timeout_ms: c.timeout_ms,
        follow_redirects: c.follow_redirects,
        headers: c.headers
          .filter((h) => h.name.trim())
          .map(({ name, value, secure }) => ({
            name,
            value: writeSlot(check, slotKey.header(name), value),
            ...(secure !== undefined && { secure }),
          })),
        ...((isKept(check, slotKey.body()) || c.body.trim()) && {
          body: writeSlot(check, slotKey.body(), c.body),
        }),
        assertions: c.assertions
          .filter((a) => a.field)
          .map((a) => ({
            field: a.field,
            operator: a.operator,
            value: coerceAssertionValue(a.value),
          })),
      };
    }
    case "tcp": {
      const c = check.tcp as TcpCheckConfig;
      return {
        port: c.port,
        timeout_ms: c.timeout_ms,
        ...(c.response_contains.trim() && { response_contains: c.response_contains }),
      };
    }
    case "tls": {
      const c = check.tls as TlsCheckConfig;
      return {
        port: c.port,
        timeout_ms: c.timeout_ms,
        min_days_until_expiry: c.min_days_until_expiry,
        verify_chain: c.verify_chain,
        verify_hostname: c.verify_hostname,
      };
    }
    case "ssh": {
      const c = check.ssh as SshCheckConfig;
      return {
        port: c.port,
        username: c.username,
        auth: { type: c.authType, secret: writeSlot(check, slotKey.sshSecret(), c.secret) },
        timeout_ms: c.timeout_ms,
      };
    }
  }
}

export function buildCreateProtocolCheckPayload(check: ProtocolCheck): Record<string, unknown> {
  const { start, tz_offset } = computeStart(check);

  return {
    name: check.name,
    description: check.description ?? "",
    tags: check.tags,
    type: check.checkType,
    target: check.url,
    enabled: check.enabled,
    folder_id: check.folder,
    tz_offset,
    start,
    locations: check.locations,

    retries: check.retries ?? 0,
    wait_before_retry_secs: check.waitBeforeRetrySecs ?? 5,
    alert_if_fails: check.alertIfFails ?? 1,
    cooldown_mins: check.cooldownMins ?? 0,

    destinations: check.notifications.destinations,
    // With no destination the picker is hidden, so a hidden override is cleared.
    template: check.notifications.destinations.length ? (check.template ?? null) : null,

    variables: (check.variables ?? []).map(({ name, value, secure, example }) => ({
      name,
      value: writeSlot(check, slotKey.variable(name), value),
      secure: secure ?? false,
      example: example ?? "",
    })),

    environments: check.environments ?? [],

    frequency: buildFrequency(check.schedule),
    config: buildProtocolConfig(check),

    ...(check.checkType === "http" &&
      check.auth && {
        auth: {
          type: check.auth.type,
          username: check.auth.username,
          password: writeSlot(check, slotKey.authPassword(), check.auth.password),
        },
      }),
  };
}

// ── Per-type defaults for a fresh protocol check ─────────────────────────────

export function defaultProtocolConfig(type: ProtocolCheckType): Partial<ProtocolCheck> {
  switch (type) {
    case "http":
      return {
        http: {
          method: "GET",
          headers: [],
          body: "",
          follow_redirects: true,
          timeout_ms: 10000,
          assertions: [{ field: "status_code", operator: "eq", value: "200" }],
        },
      };
    case "tcp":
      return { tcp: { port: null, timeout_ms: 10000, response_contains: "" } };
    case "tls":
      return {
        tls: {
          port: 443,
          timeout_ms: 10000,
          min_days_until_expiry: 30,
          verify_chain: true,
          verify_hostname: true,
        },
      };
    case "ssh":
      return {
        ssh: { port: 22, username: "", authType: "password", secret: "", timeout_ms: 10000 },
      };
  }
}

// ── Inbound: API response → BrowserCheck ─────────────────────────────────────

function mapFrequencyToSchedule(freq: any, start?: number): BrowserCheck["schedule"] {
  if (!freq) return { type: "interval", intervalValue: 5, intervalUnit: "minutes" };

  if (freq.type === "cron") {
    return {
      type: "cron",
      cron: freq.cron,
      timezone: freq.timezone,
    };
  }

  const intervalValue = freq.interval ?? 5;
  // Map API frequency type back to schedule unit (seconds → minutes for display)
  const unit = freq.type === "seconds" ? "minutes" : (freq.type ?? "minutes");

  // timezone is optional on the wire (API-created checks omit it) — a bare
  // .toLowerCase() here threw and silently blanked the whole edit form.
  const timezone = (freq.timezone ?? "").toLowerCase().startsWith("browser time")
    ? Intl.DateTimeFormat().resolvedOptions().timeZone
    : freq.timezone;

  // On edit, always show as "Schedule Later" with date/time from `start`
  return {
    type: "interval",
    intervalValue,
    intervalUnit: unit as BrowserCheckSchedule["intervalUnit"],
    ...(start && {
      startType: "later" as const,
      timezone: freq.timezone,
      startDate: DateTime.fromMillis(start / 1000, { zone: timezone ?? "UTC" }).toFormat(
        "yyyy-MM-dd",
      ),
      startTime: DateTime.fromMillis(start / 1000, { zone: timezone ?? "UTC" }).toFormat("HH:mm"),
    }),
  };
}

function pickBrowserConfigExtras(config: any): BrowserCheck["browserConfigExtras"] {
  if (!config) return undefined;
  const out: NonNullable<BrowserCheck["browserConfigExtras"]> = {};
  if (typeof config.journey_budget_ms === "number")
    out.journey_budget_ms = config.journey_budget_ms;
  if (typeof config.test_id_attr === "string") out.test_id_attr = config.test_id_attr;
  if (typeof config.runtime === "string") out.runtime = config.runtime;
  if (typeof config.timeout_ms === "number") out.timeout_ms = config.timeout_ms;
  if (typeof config.capture?.video === "string") out.video = config.capture.video;
  return Object.keys(out).length ? out : undefined;
}

export function mapResponseToBrowserCheck(data: Record<string, unknown>): BrowserCheck {
  const {
    config,
    frequency,
    collect_rum_data,
    session_replay,
    destinations,
    retries,
    wait_before_retry_secs,
    alert_if_fails,
    cooldown_mins,
    template,
    target,
    folder_id,
    variables,
    start,
    auth: apiAuth,
    cookies: apiCookies,
    script_revision,
    browser_mode: _browserMode,
    ...rest
  } = data as any;
  const writeOnly: Record<string, WriteOnlyMeta> = {};

  return {
    ...rest,
    writeOnly,
    start: start ?? undefined,
    url: target,
    folder: folder_id,

    rum: {
      collect: collect_rum_data ?? true,
      sessionReplay: session_replay ?? false,
    },

    capture: {
      screenshot: config?.capture?.screenshot ?? "on-fail",
      trace: config?.capture?.trace ?? "on-fail",
    },

    schedule: mapFrequencyToSchedule(frequency, start),

    notifications: {
      destinations: destinations ?? [],
    },
    template: (template as string | null | undefined) ?? null,

    retries: retries ?? 0,
    waitBeforeRetrySecs: wait_before_retry_secs ?? 5,
    alertIfFails: alert_if_fails ?? 1,
    cooldownMins: cooldown_mins ?? 0,

    browserDevices: config?.browser_devices,

    // Allowlisted pick (not a spread of `config`, which can hold secrets).
    browserConfigExtras: pickBrowserConfigExtras(config),
    ...(config?.script && { script: mapScript(config.script) }),
    ...(script_revision && {
      scriptRevision: {
        updated_by: String(script_revision.updated_by ?? ""),
        updated_at: Number(script_revision.updated_at ?? 0),
        sha256: String(script_revision.sha256 ?? ""),
      },
    }),

    // No `preserveWire`: a stored version-2 step is poorer than what
    // buildWireFromStep rebuilds from the UI fields, so keeping it would shadow
    // the correct reconstruction — which is how a reloaded `select` came to
    // replay as "select nothing". See MapWireStepOptions.
    journey: readStepValues(config?.steps ?? []),

    ...(variables?.length && {
      variables: (variables as any[]).map((v) => ({
        name: v.name,
        value: readSlot(v.value, slotKey.variable(v.name ?? ""), writeOnly),
        secure: v.secure ?? false,
        example: v.example ?? "",
      })),
    }),
    ...(apiAuth && {
      auth: {
        type: (apiAuth as any).type,
        username: (apiAuth as any).username,
        password: readSlot((apiAuth as any).password, slotKey.authPassword(), writeOnly),
      },
    }),
    ...(config?.secrets && {
      secrets: (config.secrets as any[]).map((sec) => ({
        ...sec,
        value: readSlot(sec.value, slotKey.browserSecret(sec.name ?? ""), writeOnly),
      })),
    }),
    ...(config?.headers && {
      headers: (config.headers as any[]).map((h) => ({
        ...h,
        value: readSlot(h.value, slotKey.header(h.key ?? h.name ?? ""), writeOnly),
      })),
    }),
    // Cookies are top-level on the wire (encrypted at rest server-side).
    ...(apiCookies?.length && {
      cookies: (apiCookies as any[]).map((c) => ({
        name: c.name,
        value: readSlot(c.value, slotKey.cookie(c.name ?? "", c.domain ?? ""), writeOnly),
        domain: c.domain,
        ...(typeof c.path === "string" && { path: c.path }),
        ...(typeof c.secure === "boolean" && { secure: c.secure }),
      })),
    }),
  } as BrowserCheck;
}

function mapScript(raw: any): NonNullable<BrowserCheck["script"]> {
  return {
    filename: String(raw?.filename ?? ""),
    source: String(raw?.source ?? ""),
    grep: typeof raw?.grep === "string" ? raw.grep : null,
    env: Array.isArray(raw?.env) ? raw.env.map(String) : [],
    signature: typeof raw?.signature === "string" ? raw.signature : null,
    signed_revision: typeof raw?.signed_revision === "number" ? raw.signed_revision : null,
  };
}

// A server-held step value keeps its stored id (a keep matches by step id); the set
// marker becomes `valueSet` plus an empty value, so the editor never holds it.
function readStepValues(stored: WireStep[]): BrowserStep[] {
  return mapWireSteps(stored).map((step, i) => {
    const wire = stored[i] as WireStep & { id?: unknown; value?: unknown };
    if (!isSetMarker(wire.value)) return step;
    const id = typeof wire.id === "string" && wire.id ? wire.id : step.id;
    const { updated_at, updated_by } = wire.value;
    return { ...step, id, value: "", valueSet: { updated_at, updated_by } };
  });
}

// ── Inbound: API response → ProtocolCheck (http/tcp/tls/ssh edits) ───────────

export function mapResponseToProtocolCheck(data: Record<string, unknown>): ProtocolCheck {
  const base = mapResponseToBrowserCheck(data);
  const type = (data as any).type as ProtocolCheckType;
  const cfg = ((data as any).config ?? {}) as Record<string, any>;
  const check: ProtocolCheck = { ...base, checkType: type };
  const writeOnly = (check.writeOnly ??= {});

  switch (type) {
    case "http":
      check.http = {
        method: cfg.method ?? "GET",
        headers: (cfg.headers ?? []).map((h: any) => ({
          name: h.name ?? "",
          value: readSlot(h.value, slotKey.header(h.name ?? ""), writeOnly),
          ...(typeof h.secure === "boolean" && { secure: h.secure }),
        })),
        body: readSlot(cfg.body, slotKey.body(), writeOnly),
        follow_redirects: cfg.follow_redirects ?? true,
        timeout_ms: cfg.timeout_ms ?? 10000,
        assertions: (cfg.assertions ?? []).map((a: any) => ({
          field: a.field ?? "",
          operator: a.operator ?? "eq",
          value: a.value != null ? String(a.value) : "",
        })),
      };
      break;
    case "tcp":
      check.tcp = {
        port: cfg.port ?? null,
        timeout_ms: cfg.timeout_ms ?? 10000,
        response_contains: cfg.response_contains ?? "",
      };
      break;
    case "tls":
      check.tls = {
        port: cfg.port ?? 443,
        timeout_ms: cfg.timeout_ms ?? 10000,
        min_days_until_expiry: cfg.min_days_until_expiry ?? 30,
        verify_chain: cfg.verify_chain ?? true,
        verify_hostname: cfg.verify_hostname ?? true,
      };
      break;
    case "ssh":
      check.ssh = {
        port: cfg.port ?? 22,
        username: cfg.username ?? "",
        authType: cfg.auth?.type === "private_key" ? "private_key" : "password",
        secret: readSlot(cfg.auth?.secret, slotKey.sshSecret(), writeOnly),
        timeout_ms: cfg.timeout_ms ?? 10000,
      };
      break;
  }
  return check;
}

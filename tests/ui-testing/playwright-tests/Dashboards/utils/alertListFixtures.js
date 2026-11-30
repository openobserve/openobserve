/**
 * API fixtures for the dashboard alert list panel specs.
 *
 * Each test gets its own alerts folder so the panel (filtered to that folder) never sees
 * alerts created by parallel workers. Everything is named with ALERT_LIST_PREFIX so the
 * pre-test cleanup (cleanup.spec.js / apiCleanup.completeCascadeCleanup) sweeps leftovers.
 */

const {
  uniq,
  urls,
  api,
  simpleAlert,
  realtimeAlert,
  createAlertFolder,
  listAlertsInFolder,
  deleteAlertInFolder,
  deleteAlertFolder,
} = require("../../utils/alerts-api-helpers.js");
const testLogger = require("../../utils/test-logger.js");

export const ALERT_LIST_PREFIX = "e2e_alertlist_";

// None of these alerts ever fires, but an alert needs a destination. example.com passes the
// destination SSRF guard everywhere, unlike the shared fixture destination that points at the
// instance's own ingest.
export const ALERT_LIST_DESTINATION = `${ALERT_LIST_PREFIX}dest`;
const DESTINATION_URL = "https://example.com/e2e-alert-list";

// The global setup always ingests e2e_automate, so the alerts' stream exists on every run.
const STREAM = "e2e_automate";

let destinationOnce = null;

/** Create the shared destination once per worker (an existing one is reused). */
export function ensureAlertListDestination(page) {
  if (!destinationOnce) {
    destinationOnce = (async () => {
      const body = { name: ALERT_LIST_DESTINATION, url: DESTINATION_URL, method: "post", type: "http", headers: {}, template: "" };
      const created = await api(page, "post", `${urls().v1}/alerts/destinations`, body);
      if (created.ok()) return;
      const existing = await api(page, "get", `${urls().v1}/alerts/destinations/${ALERT_LIST_DESTINATION}`);
      if (!existing.ok()) {
        throw new Error(`create destination -> ${created.status()}: ${await created.text()}`);
      }
    })().catch((error) => {
      destinationOnce = null; // let the next test retry rather than inherit the failure
      throw error;
    });
  }
  return destinationOnce;
}

/** A disabled scheduled alert: the panel shows it as "paused". */
export function pausedAlert(name) {
  return { ...simpleAlert(name), stream_name: STREAM, enabled: false, destinations: [ALERT_LIST_DESTINATION] };
}

/** An enabled real-time alert whose condition never matches, so it has no outcome ("unknown"). */
export function idleRealtimeAlert(name) {
  const alert = realtimeAlert(name);
  alert.stream_name = STREAM;
  alert.destinations = [ALERT_LIST_DESTINATION];
  alert.query_condition.conditions.conditions.conditions = [
    { filterType: "condition", column: "kubernetes_namespace_name", operator: "=", value: "e2e_never_matches", logicalOperator: "AND" },
  ];
  return alert;
}

/** Create `payload` in the given folder; throws unless the server accepts it. */
export async function createAlertInFolder(page, folderId, payload) {
  const response = await api(page, "post", `${urls().v2}/alerts?folder=${folderId}`, payload);
  if (!response.ok()) {
    throw new Error(`create alert "${payload.name}" -> ${response.status()}: ${await response.text()}`);
  }
}

/** { alertName: alertId } for every alert in the folder. */
export async function alertIdsByName(page, folderId) {
  const list = await listAlertsInFolder(page, folderId);
  return Object.fromEntries(list.map((alert) => [alert.name, alert.alert_id]));
}

/**
 * A fresh folder with two paused alerts and one never-evaluated alert. Names sort as
 * pausedA < pausedM < live, while state order puts live (unknown) before the paused ones.
 *
 * `onCreated(fx)` runs as soon as the folder exists, before any alert is created, so the
 * caller can register it for cleanup even when a later step of the seed fails.
 */
export async function seedAlertListFolder(page, { onCreated } = {}) {
  await ensureAlertListDestination(page);
  // uniq appends "_<random>", so the folder and every alert name start with ALERT_LIST_PREFIX.
  const prefix = uniq(ALERT_LIST_PREFIX.slice(0, -1));
  const folderId = await createAlertFolder(page, prefix);
  if (!folderId) throw new Error(`create alert folder "${prefix}" returned no folderId`);
  const names = {
    pausedA: `${prefix}_a_paused`,
    pausedM: `${prefix}_m_paused`,
    live: `${prefix}_z_live`,
  };
  const fx = { prefix, folderId, names, ids: {} };
  onCreated?.(fx);
  await createAlertInFolder(page, folderId, pausedAlert(names.pausedA));
  await createAlertInFolder(page, folderId, pausedAlert(names.pausedM));
  await createAlertInFolder(page, folderId, idleRealtimeAlert(names.live));
  fx.ids = await alertIdsByName(page, folderId);
  testLogger.info("Seeded alert list folder", { folder: prefix, folderId, alerts: Object.keys(fx.ids) });
  return fx;
}

/** Delete every alert in the folder (including ones a test added) and then the folder. */
export async function cleanupAlertListFolder(page, fx) {
  if (!fx) return;
  const ids = await alertIdsByName(page, fx.folderId).catch(() => fx.ids);
  for (const id of Object.values(ids)) {
    await deleteAlertInFolder(page, id, fx.folderId);
  }
  await deleteAlertFolder(page, fx.folderId);
  testLogger.info("Cleaned up alert list folder", { folderId: fx.folderId });
}

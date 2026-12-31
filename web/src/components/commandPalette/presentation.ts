import type { I18nKey } from "@/types/i18n";
import type { ResourceKind } from "@/ts/interfaces/resources";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import type { NavGateContext } from "@/lib/core/Navbar/ONavbar.types";
import { featureState } from "@/utils/featureGate";
export const KIND_LABELS: Record<ResourceKind, I18nKey> = {
  dashboard: "menu.dashboard",
  alert: "menu.alerts",
  stream: "menu.index",
  function: "function.header",
  pipeline: "menu.pipeline",
  synthetic: "menu.synthetic",
  user: "iam.basicUsers",
  service_account: "iam.serviceAccounts",
};
export const KIND_ICONS: Record<ResourceKind, IconName> = {
  dashboard: "dashboard",
  alert: "notifications",
  stream: "storage",
  function: "code",
  pipeline: "account-tree",
  synthetic: "monitor-heart",
  user: "person",
  service_account: "manage-accounts",
};
export const PEER_KINDS: ResourceKind[] = [
  "stream",
  "dashboard",
  "alert",
  "pipeline",
  "function",
  "synthetic",
  "user",
  "service_account",
];
export function enabledResourceKinds(
  hasRoute: (_name: string) => boolean,
  context: NavGateContext,
  syntheticsEnabled: boolean,
): ResourceKind[] {
  const signalEnabled = ["logs", "metrics", "traces"].some(
    (signal) =>
      hasRoute(signal) &&
      featureState(context.features, signal) === "enabled" &&
      !context.hiddenMenus.has(signal),
  );
  const routeNames: Record<ResourceKind, string> = {
    stream: "logs",
    dashboard: "dashboards",
    alert: "alertList",
    function: "functionList",
    pipeline: "pipelines",
    synthetic: "synthetics",
    user: "users",
    service_account: "serviceAccounts",
  };
  return PEER_KINDS.filter((kind) => {
    if (context.hiddenMenus.has(routeNames[kind])) return false;
    if (kind === "stream") return signalEnabled;
    if (!hasRoute(routeNames[kind])) return false;
    if (kind === "service_account") return context.serviceAccount;
    if (kind === "synthetic" && !syntheticsEnabled) return false;
    const features: Partial<Record<ResourceKind, string>> = {
      dashboard: "dashboards",
      alert: "alerts",
      function: "pipelines",
      pipeline: "pipelines",
      synthetic: "synthetics",
    };
    const feature = features[kind];
    return !feature || featureState(context.features, feature) === "enabled";
  });
}

/**
 * Modules whose list page filters by `?folder=`, with the palette row of the page that hosts them.
 * SLOs live in the alert folders, so both hosts read the `alerts` folder type; a `spare` module
 * repeats another module's folders and only fills the slots the others leave.
 */
export const FOLDER_MODULES = [
  { key: "dashboards", type: "dashboards", page: "dashboards:", route: "dashboards" },
  { key: "alerts", type: "alerts", page: "alertList:", route: "alertList" },
  { key: "slos", type: "alerts", page: "sloList:", route: "sloList", spare: true },
  { key: "reports", type: "reports", page: "reports:", route: "reports" },
  { key: "synthetics", type: "synthetics", page: "synthetics:", route: "synthetics" },
  { key: "downtimes", type: "downtimes", page: "downtimes:", route: "downtimes" },
  { key: "prompts", type: "prompts", page: "aiPrompts:", route: "aiPrompts" },
] as const;

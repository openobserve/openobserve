/// <reference types="vite/client" />

// Build-time constants injected by Vite
declare const __COMMIT_HASH__: string;
declare const __BUILD_TIME__: number;

// en-US.json minus the lazily loaded blocks, and each such block (locale-blocks plugin in vite.config.ts).
declare module "*en-US.json?without=serviceVersions,autoresolve,starterPacks,aiToolset,aiMemory,alertCalibration,statusPages,slackApp,deviceSources,cicdSources,dbmSources,correlation,telemetryAdvisor,secrets,alerts,alertStarter" {
  const messages: Omit<
    typeof import("./src/locales/languages/en-US.json"),
    | "serviceVersions"
    | "autoresolve"
    | "starterPacks"
    | "aiToolset"
    | "aiMemory"
    | "alertCalibration"
    | "statusPages"
    | "slackApp"
    | "deviceSources"
    | "cicdSources"
    | "dbmSources"
    | "correlation"
    | "telemetryAdvisor"
    | "secrets"
    | "alerts"
    | "alertStarter"
  >;
  export default messages;
}
// en-US.json keys the first screen names; the rest merge in as their section chunks load (scripts/localeSplitPlugin.ts).
declare module "*en-US.json?split" {
  const messages: Omit<
    typeof import("./src/locales/languages/en-US.json"),
    | "serviceVersions"
    | "autoresolve"
    | "starterPacks"
    | "aiToolset"
    | "aiMemory"
    | "alertCalibration"
    | "statusPages"
    | "slackApp"
    | "deviceSources"
    | "cicdSources"
    | "correlation"
    | "alerts"
    | "alertStarter"
  >;
  export default messages;
}
declare module "virtual:locale-section-loaders" {
  const loaders: Record<string, (() => Promise<unknown>) | undefined>;
  export default loaders;
}
declare module "*en-US.json?block=serviceVersions" {
  const block: (typeof import("./src/locales/languages/en-US.json"))["serviceVersions"];
  export default block;
}
declare module "*en-US.json?block=autoresolve" {
  const block: (typeof import("./src/locales/languages/en-US.json"))["autoresolve"];
  export default block;
}
declare module "*en-US.json?block=starterPacks" {
  const block: (typeof import("./src/locales/languages/en-US.json"))["starterPacks"];
  export default block;
}
declare module "*en-US.json?block=aiToolset" {
  const block: (typeof import("./src/locales/languages/en-US.json"))["aiToolset"];
  export default block;
}
declare module "*en-US.json?block=aiMemory" {
  const block: (typeof import("./src/locales/languages/en-US.json"))["aiMemory"];
  export default block;
}
declare module "*en-US.json?block=alertCalibration" {
  const block: (typeof import("./src/locales/languages/en-US.json"))["alertCalibration"];
  export default block;
}
declare module "*en-US.json?block=statusPages" {
  const block: (typeof import("./src/locales/languages/en-US.json"))["statusPages"];
  export default block;
}
declare module "*en-US.json?block=slackApp" {
  const block: (typeof import("./src/locales/languages/en-US.json"))["slackApp"];
  export default block;
}
declare module "*en-US.json?block=deviceSources" {
  const block: (typeof import("./src/locales/languages/en-US.json"))["deviceSources"];
  export default block;
}
declare module "*en-US.json?block=cicdSources" {
  const block: (typeof import("./src/locales/languages/en-US.json"))["cicdSources"];
  export default block;
}
declare module "*en-US.json?block=dbmSources" {
  const block: (typeof import("./src/locales/languages/en-US.json"))["dbmSources"];
  export default block;
}
declare module "*en-US.json?block=correlation" {
  const block: (typeof import("./src/locales/languages/en-US.json"))["correlation"];
  export default block;
}
declare module "*en-US.json?block=telemetryAdvisor" {
  const block: (typeof import("./src/locales/languages/en-US.json"))["telemetryAdvisor"];
  export default block;
}
declare module "*en-US.json?block=secrets" {
  const block: (typeof import("./src/locales/languages/en-US.json"))["secrets"];
  export default block;
}
declare module "*en-US.json?block=alerts" {
  const block: (typeof import("./src/locales/languages/en-US.json"))["alerts"];
  export default block;
}
declare module "*en-US.json?block=alertStarter" {
  const block: (typeof import("./src/locales/languages/en-US.json"))["alertStarter"];
  export default block;
}

// Virtual modules provided by unplugin-icons — resolved at build time, never at runtime.
declare module "~icons/*" {
  import type { FunctionalComponent, SVGAttributes } from "vue";
  const component: FunctionalComponent<SVGAttributes>;
  export default component;
}

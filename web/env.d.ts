/// <reference types="vite/client" />

// Build-time constants injected by Vite
declare const __COMMIT_HASH__: string;
declare const __BUILD_TIME__: number;

// en-US.json minus the lazily loaded blocks, and each such block (locale-blocks plugin in vite.config.ts).
declare module "*en-US.json?without=serviceVersions,autoresolve,starterPacks,aiToolset,aiMemory,alerts.incidents.v2,alerts.incidents.owner,alerts.incidents.list" {
  const messages: Omit<
    typeof import("./src/locales/languages/en-US.json"),
    "serviceVersions" | "autoresolve" | "starterPacks" | "aiToolset" | "aiMemory"
  >;
  export default messages;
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
declare module "*en-US.json?block=alerts.incidents.v2" {
  const block: (typeof import("./src/locales/languages/en-US.json"))["alerts"]["incidents"]["v2"];
  export default block;
}

declare module "*en-US.json?block=alerts.incidents.owner" {
  const block: (typeof import("./src/locales/languages/en-US.json"))["alerts"]["incidents"]["owner"];
  export default block;
}
declare module "*en-US.json?block=alerts.incidents.list" {
  const block: (typeof import("./src/locales/languages/en-US.json"))["alerts"]["incidents"]["list"];
  export default block;
}

// Virtual modules provided by unplugin-icons — resolved at build time, never at runtime.
declare module "~icons/*" {
  import type { FunctionalComponent, SVGAttributes } from "vue";
  const component: FunctionalComponent<SVGAttributes>;
  export default component;
}

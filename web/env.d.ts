/// <reference types="vite/client" />

// Build-time constants injected by Vite
declare const __COMMIT_HASH__: string;
declare const __BUILD_TIME__: number;

// Chromium only: true when the user turned on Data Saver, so the app skips idle prefetch.
interface Navigator {
  connection?: { saveData?: boolean };
}

// en-US.json keys the first screen names; the rest merge in as their section chunks load (scripts/localeSplitPlugin.ts).
declare module "*en-US.json?split" {
  const messages: typeof import("./src/locales/languages/en-US.json");
  export default messages;
}
declare module "virtual:locale-section-loaders" {
  const loaders: Record<string, (() => Promise<unknown>) | undefined>;
  export default loaders;
}

// The other languages by file name. Only a build divides them; elsewhere `first` is the whole file.
declare module "virtual:locale-text-loaders" {
  type LoadText = () => Promise<{ default: Record<string, unknown> }>;
  const loaders: Record<string, { first: LoadText; rest?: LoadText } | undefined>;
  export default loaders;
  /** en-US sections whose text in another language comes with `first`. */
  export const signInSections: string[];
}

// Virtual modules provided by unplugin-icons — resolved at build time, never at runtime.
declare module "~icons/*" {
  import type { FunctionalComponent, SVGAttributes } from "vue";
  const component: FunctionalComponent<SVGAttributes>;
  export default component;
}

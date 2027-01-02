// Copyright 2026 OpenObserve Inc.

// Explicit build-time imports only: unplugin-icons ships exactly what is listed, like glyphRegistry.ts.

import type { Component } from "vue";
import type { GlyphName } from "./glyphRegistry";
import { lazyIcons } from "./lazyIcons";
import type { LazyMonoLogoKey } from "./monoLogoRegistry.lazy";

import Docker from "~icons/mdi/docker";

const lazyMonoLogo = lazyIcons<LazyMonoLogoKey>(() =>
  import("./monoLogoRegistry.lazy").then((m) => m.lazyMonoLogos),
);

/** Prefix marking a stored icon value as a single-colour brand logo. */
export const MONO_LOGO_PREFIX = "mono:";

export const MONO_LOGO_REGISTRY = {
  kafka: lazyMonoLogo("ApacheKafka"),
  kubernetes: lazyMonoLogo("Kubernetes"),
  docker: Docker,
  terraform: lazyMonoLogo("Terraform"),
  ansible: lazyMonoLogo("Ansible"),
  linux: lazyMonoLogo("Linux"),
  aws: lazyMonoLogo("Aws"),
  azure: lazyMonoLogo("MicrosoftAzure"),
  gcp: lazyMonoLogo("GoogleCloud"),
  java: lazyMonoLogo("LanguageJava"),
  python: lazyMonoLogo("LanguagePython"),
  rust: lazyMonoLogo("LanguageRust"),
  go: lazyMonoLogo("LanguageGo"),
  nodejs: lazyMonoLogo("NodeJs"),
  dotnet: lazyMonoLogo("DotNet"),
  typescript: lazyMonoLogo("LanguageTypescript"),
  react: lazyMonoLogo("ReactLogo"),
  vue: lazyMonoLogo("VueJs"),
  graphql: lazyMonoLogo("GraphQl"),
  github: lazyMonoLogo("GitHub"),
  gitlab: lazyMonoLogo("GitLab"),
  jira: lazyMonoLogo("Jira"),
  slack: lazyMonoLogo("Slack"),
  macos: lazyMonoLogo("Apple"),
  windows: lazyMonoLogo("MicrosoftWindows"),
  office365: lazyMonoLogo("MicrosoftOffice"),
  googleworkspace: lazyMonoLogo("Google"),
} as const satisfies Partial<Record<GlyphName, Component>>;

export type MonoLogoName = keyof typeof MONO_LOGO_REGISTRY;

/** Build the stored token for a mono logo, e.g. "mono:docker". */
export function monoLogoToken(name: MonoLogoName): string {
  return `${MONO_LOGO_PREFIX}${name}`;
}

/** True when the token names a mono logo (known or not). */
export function isMonoLogoToken(token: string | null | undefined): boolean {
  return !!token?.startsWith(MONO_LOGO_PREFIX);
}

/** The logo component for a mono token, or null when it isn't a known one. */
export function resolveMonoLogo(token: string | null | undefined): Component | null {
  if (!isMonoLogoToken(token)) return null;
  const name = token!.slice(MONO_LOGO_PREFIX.length);
  return Object.hasOwn(MONO_LOGO_REGISTRY, name) ? MONO_LOGO_REGISTRY[name as MonoLogoName] : null;
}

// Copyright 2026 OpenObserve Inc.

export function actionItemSearchTerm(value: string | undefined): string | undefined {
  // Rust trims Unicode White_Space, which differs from JavaScript's trim().
  const trimmedStart = value?.replace(/^\p{White_Space}+/u, "") ?? "";
  const term = Array.from(trimmedStart)
    .slice(0, 200)
    .join("")
    .replace(/\p{White_Space}+$/u, "");
  return term || undefined;
}

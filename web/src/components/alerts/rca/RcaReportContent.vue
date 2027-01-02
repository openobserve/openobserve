<!-- Copyright 2026 OpenObserve Inc.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
-->

<template>
  <div
    data-test="rca-report-content"
    class="rca-content text-sm whitespace-pre-wrap"
    :class="{ 'rca-content--dark': isDarkMode }"
    v-html="html"
  />
</template>

<script setup lang="ts">
defineProps<{
  /** Sanitized report HTML wrapped in `.rca-report-content`. */
  html: string;
  isDarkMode: boolean;
}>();
</script>

<style scoped>
/* keep(generated-content): the RCA report is markdown rendered through
   `v-html="html"` above — the .rca-report-content wrapper and all
   of its children are built and sanitized as an HTML string by renderRcaReport in
   utils/incidents/rcaReportMarkdown.ts, so there is no template to hang Tailwind utilities on. This
   is ladder step 5 of O2_STYLE_MIGRATION_PLAN.md §3.1.

   `:deep()` is required and deliberate: v-html children never receive the scope id, so a
   plain scoped selector would not match them. The report reads as a printed document:
   neutral tokens only, no accent colour. Each one flips in dark mode on its own. */
:deep(.rca-report-content) {
  font-family: var(--font-sans);
  line-height: 1.6;
  overflow-wrap: break-word;
  color: var(--color-text-body);

  .rca-h1,
  .rca-h2,
  .rca-h3,
  .rca-h4 {
    color: var(--color-text-heading);
  }

  .rca-h1 {
    border-bottom-color: var(--color-text-heading);
  }

  .rca-h2 {
    border-bottom-color: var(--color-border-default);
  }

  .rca-ul,
  .rca-ol {
    list-style-position: outside;
  }

  .rca-ul {
    list-style-type: disc;
  }

  .rca-code-block {
    background-color: var(--color-surface-subtle);
    border-color: var(--color-border-default);
  }

  .rca-inline-code {
    background-color: var(--color-surface-subtle);
  }

  .rca-table {
    border-collapse: collapse;
    /* eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel table border must not scale with text or it smears at fractional zoom */
    border: 1px solid var(--color-border-default);

    thead {
      background-color: var(--color-surface-subtle);
    }

    th,
    td {
      padding: 0.5rem 0.75rem;
      /* eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel table border must not scale with text or it smears at fractional zoom */
      border: 1px solid var(--color-border-default);
      font-size: var(--text-compact);
      text-align: start;
      vertical-align: top;
    }

    th {
      color: var(--color-text-heading);
      font-weight: 600;
    }

    tbody tr:hover {
      background-color: transparent;
    }

    td.rca-first-cell {
      min-width: 10rem;
      color: var(--color-text-heading);
      font-weight: 600;
      white-space: nowrap;
    }
  }

  .rca-blockquote {
    border-inline-start-color: var(--color-border-strong);
  }

  hr {
    border-top-color: var(--color-border-default);
  }

  em {
    color: var(--color-text-secondary);
  }
}
</style>

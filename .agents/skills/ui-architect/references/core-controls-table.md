# Core — Controls & Table

Authoring reference for O2's core control components (Button, Navbar, RefreshButton, Splitter, ToggleGroup) and the OTable data-grid family. Every prop/variant/size/emit/slot below is transcribed from the actual `.types.ts` and `<script setup>` source — nothing invented.

## Table of Contents

- [OButton](#obutton)
- [OButtonGroup](#obuttongroup)
- [ONavbar](#onavbar)
- [ONavGroup](#onavgroup)
- [ORefreshButton](#orefreshbutton)
- [OSplitter](#osplitter)
- [OToggleGroup](#otogglegroup)
- [OToggleGroupItem](#otogglegroupitem)
- [OFormToggleGroup](#oformtogglegroup)
- [OTable](#otable)
- [OTable cell renderers](#otable-cell-renderers)
- [Cut cell text — the shared tooltip](#cut-cell-text--the-shared-tooltip)

---

### OButton

**Import:** `@/lib/core/Button/OButton.vue`
**Use when:** Any clickable action — form submit, toolbar action, icon button, destructive confirm, CTA. Design is baked into each variant/size; there are no style-override props.
**Don't use for:** Navigation between routes — use a router-link/`MenuLink` styled tile. For a segmented on/off choice, use [OToggleGroup](#otogglegroup). For a set of buttons joined into one control, wrap in [OButtonGroup](#obuttongroup).
**Key props:**

- `variant` (default `"primary"`) — one of: `primary`, `secondary`, `outline`, `ghost`, `ghost-primary`, `ghost-muted`, `ghost-subtle`, `ghost-destructive`, `ghost-success`, `ghost-warning`, `ghost-neutral`, `outline-destructive`, `sidebar-toggle`, `panel-collapse`, `sidebar-button`, `destructive`, `ai-gradient`, `on-dark-primary`, `on-dark-ghost`, `warning`, `pending`, `preview-slack`, `preview-teams`, `preview-email`, `preview-action`, `webinar-dismiss`, `pricing-chip`, `outline-primary`, and the four tinted-fill variants `tint-teal`, `tint-purple`, `tint-blue`, `tint-orange` (soft categorical fill for tiles that identify an entity by colour, e.g. a cluster code; not for status)
- `size` (default `"md"`) — one of: `xs`, `chip`, `sm`, `sm-action`, `md`, `cta`, `lg`, `icon`, `icon-xs`, `icon-xs-circle`, `icon-xs-sq`, `icon-chip`, `icon-sm`, `icon-md`, `icon-lg`, `icon-circle`, `icon-circle-sm`, `icon-toolbar`, `icon-panel`, `sidebar-button`, `sm-toolbar`, `chip-12`
- `iconLeft` (`IconName`) — renders an OIcon before the label; `#icon-left` slot takes precedence if present
- `iconRight` (`IconName`) — renders an OIcon after the label; `#icon-right` slot takes precedence if present
- `loading` (boolean, default `false`) — shows a centered spinner overlay, keeps dimensions, disables interaction
- `disabled` (boolean, default `false`) — disables interaction (loading also disables)
- `active` (boolean, default `false`) — forces primary/selected appearance regardless of variant
- `block` (boolean, default `false`) — full-width flex button
- `type` (`"button"` | `"submit"` | `"reset"`, default `"button"`) — only meaningful when `as="button"`
- `as` / `asChild` (`PrimitiveProps` from reka-ui) — render as a different element/child
  **Slots:** `default` (label), `icon-left`, `icon-right`
  **Emits:** `click` (`MouseEvent`) — suppressed while `disabled` or `loading`
  **Example:**

```vue
<OButton
  variant="primary"
  size="md"
  type="submit"
  :loading="saving"
  @click="save"
>
  Save
</OButton>

<OButton
  variant="ghost-destructive"
  size="icon-sm"
  icon-left="delete"
  @click="remove"
/>
```

**Family:** OButtonGroup (joins multiple OButtons into one segmented control)

---

### OButtonGroup

**Import:** `@/lib/core/Button/OButtonGroup.vue`
**Use when:** Joining 2+ OButtons into a single control with shared corners and dividers (e.g. a split action, segmented toolbar cluster).
**Don't use for:** A single button (use [OButton](#obutton) directly). A mutually-exclusive selector where one option stays "on" — use [OToggleGroup](#otogglegroup) instead.
**Key props:**

- `orientation` (`"horizontal"` | `"vertical"`, default `"horizontal"`)
- `align` (`"stretch"` | `"center"` | `"start"` | `"end"`, default `"stretch"`) — cross-axis alignment of children
- `radius` (`"sm"` | `"md"` | `"lg"`, default `"md"`) — must match the inner buttons' radius; use `"sm"` when children use `size="chip"` or `size="icon-chip"`
- The group never clips overflow (a clip hides a child's offset focus outline) and lifts the focused child with `z-1`; each child paints its own outer corners, so wrap non-OButton children that need clipping yourself
  **Slots:** `default` (one or more OButton children)
  **Emits:** none
  **Example:**

```vue
<OButtonGroup radius="md">
  <OButton variant="outline" size="sm">Day</OButton>
  <OButton variant="outline" size="sm">Week</OButton>
  <OButton variant="outline" size="sm">Month</OButton>
</OButtonGroup>
```

**Family:** OButton

---

### ONavbar

**Import:** `@/lib/core/Navbar/ONavbar.vue`
**Use when:** Rendering the app's left sidebar rail. It reshapes a flat `linksList` into rail entries (plain links, link+flyout groups, pure flyout groups) via `groupNavLinks`, with ArrowUp/ArrowDown/Tab keyboard navigation.
**Don't use for:** In-page tab strips or section navs — this is specifically the global left rail. Sub-page flyout rows are rendered by its child [ONavGroup](#onavgroup).
**Key props:**

- `linksList` (`NavItem[]`, required) — flat list of nav items (`{ title, icon, link, name, exact?, display?, hide?, badge? }`)
- `miniMode` (boolean, default `false`) — passes `mini` down to each MenuLink
- `visible` (boolean, default `true`) — toggles `v-show` on the `<nav>`
  **Slots:** none (`default?: never`)
  **Emits:** `menu-hover` (`routePath: string`) — fired on tile mouseenter
  **Example:**

```vue
<ONavbar :links-list="navLinks" :mini-mode="collapsed" @menu-hover="prefetch" />
```

**Family:** ONavGroup (renders the hover flyout tiles inside the rail); `navGroups.ts` supplies `groupNavLinks` + `GATE_PREDICATES`

---

### ONavGroup

**Import:** `@/lib/core/Navbar/ONavGroup.vue`
**Use when:** Internally by [ONavbar](#onavbar) to render a rail tile that reveals a hover flyout of sub-pages. Two modes: link+subnav (`parentItem` set — tile navigates AND reveals children on hover) or pure group (no `parentItem` — click pins the flyout). Only one flyout is open at a time (module-scoped coordinator).
**Don't use for:** Direct use in feature code — it is an ONavbar building block. Standalone dropdown menus should use the overlay dropdown components.
**Key props:**

- `groupKey` (string, required) — unique key; drives the single-open coordinator
- `title` (string, required) / `icon` (string, required)
- `children` (`SubnavChild[]`, required) — flyout rows; filtered by `router.hasRoute` and per-item `gate` predicates
- `parentItem` (`{ link; title; icon; name }`, optional) — when set, the tile navigates here and the flyout is hover-only
  **Slots:** none (renders MenuLink tile + teleported flyout internally)
  **Emits:** none declared (forwards `mouseenter` from ONavbar's binding)
  **Example:**

```vue
<!-- Emitted by ONavbar; not typically hand-authored -->
<ONavGroup
  group-key="data"
  title="Data"
  icon="database"
  :children="dataSubnav"
  :parent-item="dataItem"
/>
```

**Family:** ONavbar (parent)

---

### ORefreshButton

**Import:** `@/lib/core/RefreshButton/ORefreshButton.vue`
**Use when:** A manual "refresh now" control that also shows a staleness dot (green <30s, amber 30s–5min, red >5min) and a live relative-time label ("2m ago") of the last query run.
**Don't use for:** A plain icon action with no staleness indicator — use [OButton](#obutton) with `size="icon"`. Auto-refresh interval selection is a separate control.
**Key props:**

- `lastRunAt` (`number | null`, default `null`) — Unix ms timestamp of the last completed query; drives the dot color and relative label
- `loading` (boolean, default `false`) — spins the icon, disables the button, forces the idle dot
- `disabled` (boolean, default `false`) — disables independently of loading
- `variant` (`"ghost"` | `"outline"`, default `"ghost"`) — `outline` beside a bordered date picker in a page header
- `layout` (`"split"` | `"inline"`, default `"split"`) — `inline` puts the age inside the button ([⟳ | 2m ago]); the age hides below md
- `dataTest` / `shortcutId` — keep a page's own selector; show the page's refresh shortcut in the tooltip

  **Every page refreshes with this button.** A page header is `DateTime` + `ORefreshButton layout="inline" variant="outline"`, the same as the dashboards list and Database Monitoring; no hand-rolled refresh button with its own "checked just now" text. When an absolute range fills the header below lg, pass `:last-run-at="null"` there so the button drops to its icon.
  **Slots:** none
  **Emits:** `click` (`MouseEvent`) — suppressed while `loading` or `disabled`
  **Example:**

```vue
<ORefreshButton
  :last-run-at="lastQueryTs"
  :loading="isFetching"
  @click="runQuery"
/>
```

**Family:** standalone (wraps OButton internally)

---

### OSplitter

**Import:** `@/lib/core/Splitter/OSplitter.vue`
**Use when:** Two resizable panes with a draggable separator (keyboard-accessible: Arrow keys step, Home/End jump to limits). Content goes in the `before` and `after` slots; the split position is `v-model`-bound.
**Don't use for:** Static two-column layouts that don't resize (use flex/grid). Note the value unit is configurable via `unit` (`'%'` default or `'px'`), despite the project's general no-`px` rule — this is a measurement value, not a style.
**Key props:**

- `modelValue` (number, required) — split position in `unit`; `v-model`
- `horizontal` (boolean, default `false`) — `false` = vertical split (side-by-side, col-resize); `true` = horizontal split (stacked, row-resize)
- `unit` (`"px"` | `"%"`, default `"%"`) — unit of `modelValue` and `limits`
- `limits` (`[number, number]`, default `[0, 0]`) — min/max; when `[0,0]` falls back to `[0,100]` for `%` or `[0,1000]` for `px`
- `disable` (boolean, default `false`) — locks the separator (dims it, ignores drag/keys)
- `separator` (boolean, default `true`) — set `false` to hide the separator element
- `separatorClass` (string) / `separatorStyle` (`StyleValue`) — extra class/style on the separator
- `beforeClass` (string) — extra class on the before pane
  **Slots:** `before`, `after`, `separator` (custom separator content)
  **Emits:** `update:modelValue` (`value: number`)
  **Example:**

```vue
<OSplitter v-model="splitPos" :limits="[20, 80]" class="h-full">
  <template #before><QueryList /></template>
  <template #after><ResultPane /></template>
</OSplitter>
```

**Family:** standalone (uses the `useResizer` composable)

---

### OToggleGroup

**Import:** `@/lib/core/ToggleGroup/OToggleGroup.vue`
**Use when:** A segmented control — a horizontal (or vertical) bar of mutually-exclusive (`type="single"`) or multi-select (`type="multiple"`) pills sharing one track. Ideal for view switches (Logs/Table), density toggles, mode pickers. Built on reka-ui `ToggleGroupRoot`.
**Don't use for:** A binary on/off setting — use a switch/checkbox. Joined action buttons that each fire a command — use [OButtonGroup](#obuttongroup). Form-bound toggles — use [OFormToggleGroup](#oformtogglegroup).
**Key props:**

- `type` (`"single"` | `"multiple"`, default `"single"`) — in `single` mode empty/null selections are ignored so one item always stays active
- `modelValue` (`AcceptableValue | AcceptableValue[]`) — active value(s); `v-model`
- `variant` (`"default"` | `"primary"`, default `"default"`) — use `primary` when the bar sits on a primary-colored surface (e.g. dashboard query bar)
- `orientation` (`"horizontal"` | `"vertical"`, default `"horizontal"`)
- `disabled` (boolean, default `false`) — disables all items
- `label` (string) — text label beside the bar; for rich content use the `label` slot
- `labelPosition` (`"left"` | `"right"` | `"top"`, default `"left"`)
- `mobileDropdown` (boolean, default `false`) — below md a single-select horizontal group renders as a dropdown whose trigger shows the active item. Use it on every toolbar filter strip so it doesn't claim its own phone row. Data-tests: trigger `<group data-test>-dropdown-btn`, items `<item data-test>-item`. `AppTabs` forwards it. See [responsive § Toolbars](responsive.md#toolbars-one-row-filters-become-a-dropdown).
  **Slots:** `default` (OToggleGroupItem children), `label` (overrides the `label` prop)
  **Emits:** `update:modelValue` (`AcceptableValue | AcceptableValue[]`)
  **Example:**

```vue
<OToggleGroup v-model="view" label="View">
  <OToggleGroupItem value="logs" icon-left="list">Logs</OToggleGroupItem>
  <OToggleGroupItem value="table" icon-left="table">Table</OToggleGroupItem>
</OToggleGroup>
```

**Family:** OToggleGroupItem (children), OFormToggleGroup (form-bound wrapper)

---

### OToggleGroupItem

**Import:** `@/lib/core/ToggleGroup/OToggleGroupItem.vue`
**Use when:** Each option inside an [OToggleGroup](#otogglegroup) / [OFormToggleGroup](#oformtogglegroup). Active state shows a white chip with shadow (`data-state=on`).
**Don't use for:** Anything outside a ToggleGroup — it relies on reka-ui `ToggleGroupItem` context.
**Key props:**

- `value` (`AcceptableValue`, required) — unique option value
- `size` (`"md"` | `"sm"` | `"xs"`, default `"md"`) — `md` full toolbar, `sm` small toolbar, `xs` compact inline
- `disabled` (boolean, default `false`) — disables only this item (wrapper keeps `cursor-not-allowed` + tooltip visible)
- `tooltip` (string) — hover tooltip (OTooltip); useful to explain a disabled item
- `iconLeft` (string) / `iconRight` (string) — OIcon registry names; `icon-left`/`icon-right` slots take precedence
  **Slots:** `default` (label), `icon-left`, `icon-right`
  **Emits:** none (selection is handled by the parent ToggleGroupRoot)
  **Example:**

```vue
<OToggleGroupItem
  value="json"
  size="sm"
  icon-left="code"
  tooltip="Raw JSON"
>JSON</OToggleGroupItem>
```

**Family:** OToggleGroup (parent)

---

### OFormToggleGroup

**Import:** `@/lib/core/ToggleGroup/OFormToggleGroup.vue`
**Use when:** A segmented toggle bar bound to an OForm field. It is the OForm* wrapper around OToggleGroup — auto-binds the active value to a TanStack field by `name` (model-value ← field state, change → `handleChange` + `handleBlur`) and renders field errors below the bar.
**Don't use for:** Toggles outside an `<OForm>` (warns in DEV) — use plain [OToggleGroup](#otogglegroup) with your own `v-model`.
**Key props:** accepts everything OToggleGroup accepts **except** `modelValue` (auto-bound), plus:

- `name` (string, required) — field name; must match a key in the parent OForm's `defaultValues`
- `type`, `variant`, `orientation`, `disabled`, `label`, `labelPosition` — passed through to OToggleGroup (same defaults)
  **Slots:** `default` (OToggleGroupItem children), `label`
  **Emits:** none (changes are pushed into the form field, not emitted)
  **Example:**

```vue
<OForm :default-values="{ severity: 'warn' }">
  <OFormToggleGroup name="severity" label="Severity">
    <OToggleGroupItem value="info">Info</OToggleGroupItem>
    <OToggleGroupItem value="warn">Warn</OToggleGroupItem>
    <OToggleGroupItem value="error">Error</OToggleGroupItem>
  </OFormToggleGroup>
</OForm>
```

**Family:** OToggleGroup, OToggleGroupItem

---

### OTable

**Import:** `@/lib/core/Table/OTable.vue`
**Use when:** Any tabular data grid — CRUD listings, log/trace tables, dashboards. Built on TanStack `@tanstack/vue-table`. Supports client or server pagination/sorting/filtering, selection, row expansion, tree mode, virtual scroll, column resize/reorder/pin/persistence, and prebuilt cell renderers.
**Don't use for:** A simple static key/value list or definition list (use plain markup). The `sub-components/` folder (OTableHeader, OTableBodyRow, etc.) is **internal** — never import those directly; drive everything through OTable props/slots.

**Key props (grouped by concern):**

- **Data**
  - `data` (`TData[]`, required) — row array
  - `columns` (`OTableColumnDef<TData>[]`, required) — column defs (shape below)
  - `rowKey` (string, default `"id"`) — unique row identifier field
  - `tableId` (string) — instance id; required for `persistColumns`

- **Pagination** (`pagination`: `"client"` | `"server"` | `"none"`, default `"client"`)
  - `pageSize` (number, default `20`), `pageSizeOptions` (number[], default `[20, 50, 100, 250, 500]`)
  - ⚠️ A custom `pageSize` **must be a member of `pageSizeOptions`** — otherwise
    the "Records per page" select renders with nothing selected (e.g.
    `:page-size="10"` against the default options). Prefer the default `20`;
    only override `pageSize` together with a matching `pageSizeOptions`.
  - `currentPage` (number, 1-based) — `v-model:currentPage` for server mode
  - `totalCount` (number) — required for server-side pagination
  - `keepPageOnDataChange` (boolean, default false) — don't reset page when `data` changes

- **Sorting** (`sorting`: `"client"` | `"server"` | `"none"`, default `"client"`)
  - `sortBy` (string), `sortOrder` (`"asc"` | `"desc"`) — server-side `v-model` pair
  - `sortFieldMap` (`Record<string,string>`) — TanStack column id → backend field name

- **Filtering** (`filterMode`: `"client"` | `"server"`, default `"client"`)
  - `globalFilter` (string) `v-model`, `globalFilterPlaceholder` (default `"Search..."`)
  - `showGlobalFilter` (boolean, default `true`) — built-in search bar

- **Selection** (`selection`: `"none"` | `"single"` | `"multiple"`, default `"none"`)
  - `selectedIds` (string[]) `v-model:selectedIds`
  - `isRowSelectable` (`(row) => boolean`) — disable a row's checkbox

- **Expansion / tree** (`expansion`: `"none"` | `"single"` | `"multiple"` | `"tree"`, default `"none"`)
  - `expandedIds` (string[]) `v-model:expandedIds`
  - `getRowExpansionEnabled` (`(row) => boolean`), `expandOnRowClick` (boolean | `(row)=>boolean`)
  - `getSubRows` (`(row) => TData[]`)
  - `tree` (boolean) — inline-chevron tree mode; `getChildren` (default `row.children`), `getRowWarning` (renders `#tree-warning` row), `treeColumnId` (which column hosts the chevron)

- **Columns / persistence**
  - `showIndex` (boolean) — auto-inject a fixed-width `#` index column
  - `enableColumnResize`, `enableColumnReorder`, `enableColumnPin` (all default `false`)
  - `columnVisibility` (`Record<string,boolean>`) — initial visibility
  - `persistColumns` (boolean, default `false`) — persist widths + visibility to localStorage (needs `tableId`)

- **Display / layout**
  - `loading` (default false), `streaming` (default false — pulsing incremental indicator), `error` (`string|null`), `emptyMessage`
    - A refetch (`loading` true again after a settled, non-empty answer) keeps the last rows on screen; if it runs past 150 ms they dim to 60% and the bottom bar pulses. Reading, scrolling, copying and row/cell clicks keep working; selection, reorder, the context menu and the actions column are blocked until it settles. A first load, or the load after an error or an empty answer, shows the skeleton.
    - `loadingResetKey` — bind the folder, tab or entity the rows belong to; changing it drops the kept rows, so a switch shows the skeleton instead of the previous context's rows.
    - `skeletonOnRefetch` — skeleton on every load, for tables whose old rows mislead once the query changes (log search results).
  - `dense` (default `true`), `bordered` (default `true`), `frame` (default `false` — outer frame border), `striped` (default false)
  - `stickyHeader` (default `true`), `showHeader` (default `true`), `wrap` (default false), `horizontalScroll` (natural-width cells + horizontal scroll; pair with `wrap=false`)
  - `cellOverflowTooltip` (default `true`) — the shared full-text tooltip on cut body cells; pass `false` for a table whose reveal is Wrap / row expansion (logs, correlated logs). See [Cut cell text](#cut-cell-text--the-shared-tooltip)
  - `fillHeight` (default `true` — set false to shrink to content), `virtualScroll` (default false, `virtualScrollItemSize` default `48`), `maxHeight`, `width`
    - Empty state: fill-height tables let the empty state fill the available
      space; non-fill-height tables reserve a `min-h-75` floor so the empty
      state has presence. In a height-constrained card, keep `fillHeight`
      (default) so the empty state never forces a scrollbar.
  - Row styling: `rowClass`, `getRowStyle`, `getRowStatusColor` (4px left status bar), `getCellStyle`, `enableCellCopy`
  - Highlight: `highlightText`, `highlightFields`

**`OTableColumnDef` shape:**

```ts
interface OTableColumnDef<TData = any> {
  id: string; // unique id (also default accessorKey)
  header: string | Component; // header text or render component
  accessorKey?: string; // key in the row object
  accessorFn?: (row: TData) => any; // custom accessor
  cell?: string | Component; // custom cell renderer
  size?: number;
  minSize?: number;
  maxSize?: number; // width hints (px → rem)
  sortable?: boolean;
  filterable?: boolean;
  resizable?: boolean;
  pinnable?: boolean;
  pinned?: "left" | "right" | false;
  hideable?: boolean;
  isAction?: boolean; // action col = compact, no data
  footer?: string | Component;
  aggregate?: "sum" | "avg" | "count" | "min" | "max";
  meta?: {
    align?: "left" | "center" | "right";
    headerClass?: string;
    cellClass?: string;
    isName?: boolean; // primary name column (weight 500)
    format?: (value: any, row: any) => any;
    cellOverflowTooltip?: boolean; // false = this column never shows the cut-cell tooltip (secret columns)
    actionCount?: number; // buttons a hand-written actions cell draws; ignored when the table has rowActions
    link?: (row: any) => RouteLocationRaw | (() => void) | undefined; // name cell opens the item
    [key: string]: any;
  };
}
```

**Row actions (`rowActions`).** Pass the list once on the table; the `isAction`
column draws it and sizes itself to the declared list, three buttons at most (so
no `meta.actionCount`), the same while loading and loaded. Declare a two-state
action as one entry, or the column reserves a button no row draws. A
`#cell-<actions column id>` slot, when present, wins.

```ts
interface OTableRowAction<TData = any> {
  id: string; // "edit" is placed first, "delete" last and destructive; any other id keeps array order
  label: I18nText | ((row: TData) => I18nText); // tooltip, aria-label and menu text
  icon: IconName | ((row: TData) => IconName);
  onSelect: (row: TData) => void;
  visible?: (row: TData) => boolean;
  items?: (row: TData) => { id: string; label: I18nText; description?: I18nText; disabled?: boolean | I18nText; onSelect: () => void }[]; // choices of this action
  disabled?: (row: TData) => boolean | I18nText; // true, or the reason shown in the tooltip
  inline?: boolean | ((row: TData) => boolean); // stays inline when more than three exist; at most two are honoured
  tone?: "destructive" | "success" | ((row: TData) => "destructive" | "success" | undefined);
  shortcut?: string | ((row: TData) => string); // data-row-action it answers; defaults to id
  loading?: (row: TData) => boolean | { label?: I18nText; dataTest?: string }; // spinner replaces the button
  badge?: (row: TData, placement: "inline" | "menu" | "more") => boolean | { label?: I18nText; dataTest?: string };
  dataTest?: (row: TData, index: number) => string; // inline button; the menu item appends "-menu"
}
```

- md and up: up to three visible actions are inline, end-aligned. More than three:
  two inline (those marked `inline`, else the first two) plus a "More actions" menu.
- Below md: one kebab holds every visible action in the same order.
- **`items(row)`** gives an action several choices: it shows only when it returns at
  least one; one item runs directly, two or more open a dropdown from the inline button
  (`<data-test>-item-<id>`) or an `ODropdownSub` in the menu (`<data-test>-menu`).
- **A two-state action is one entry** (Enable/Disable, Block/Unblock): `label`, `icon`,
  `tone` and `shortcut` read the row. `tone: "destructive"` is for a non-delete action
  that destroys or stops something (Cancel query); a reversible Disable stays neutral.
  `"success"` is for Enable. In the menu only destructive is coloured.
- **Shortcuts.** Each inline button carries `data-row-action="<shortcut>"`; an action
  inside the menu keeps a hidden in-row proxy, so the row shortcuts reach it too.
- **`loading(row)`** swaps the button for a spinner (data-test `<dataTest>-spinner`
  unless the mark names one). **`badge(row, placement)`** draws a dot on the inline
  button, on the menu item, and (`"more"`) on the menu trigger; its `label` names the
  marked part. Use it for a kept unsaved copy.
- **Table props.** `row-actions-more-data-test` (string or `(row, index) => string`)
  names the menu trigger; a page that had `<x>-row-more-actions` passes it.
  `#row-actions="{ row, index }"` replaces the buttons on the rows
  `:row-actions-slot="(row) => boolean"` names (every row without the prop), for
  example a "managed" tag on system rows.
- **Overflow.** The actions column stays pinned. When the columns cannot fit even
  at their `minSize` the table scrolls sideways under it, so nothing is out of
  reach. The scrollbar and the table's minimum width share one threshold, which
  counts an `autoWidth` filler at its `minSize`.

**Name link (`meta.link`).** The column renders `ONameLinkCell`
(`@/lib/core/Table/cells`): a `RouterLink` for a route, a button for a callback,
plain text when `link` returns `undefined`. Its data-test is
`<table data-test>-name-link`. A page that keeps a custom `#cell-name` slot puts
`<ONameLinkCell :to="…">{{ row.name }}</ONameLinkCell>` inside it.

**Server mode — check the backend BEFORE you write the column.** In
`sorting="server"` the table does not sort anything: it emits the column **id** as
the `sort` field and the backend does the work. OpenObserve's list endpoints match
that field against a fixed list and **fall through to a default on anything else**
(`stream_comparator`'s `_ => a.name.cmp(&b.name)` is typical) — no 400, no console
error, just rows quietly ordered by something else. Symptom: the header shows its
arrow, the rows re-order, and the order is wrong.

- Open the handler and read its sort match/allow-list. A column gets
  `sortable: true` **only if a key exists for it**; otherwise `sortable: false`
  plus a one-line comment naming the missing key. Never leave a control that
  silently lies.
- Name the column `id` after the backend key (`doc_time_max`, not `lastIngested`)
  so the mapping is obvious, or map it explicitly via `sortFieldMap`.
- **Derived columns can't be rescued client-side.** Under server pagination you
  hold one page of N rows, so sorting a computed ratio locally would just reorder
  that page. Either add the sort key to the backend or ship the column unsorted.
- Same reasoning for `filterMode="server"` and any `keyword`/facet param: if the
  endpoint ignores it, the UI shows an unfiltered list as if it were filtered.
- **The dev UI usually talks to a REMOTE backend**, not your working tree —
  `web/.env`'s `VITE_OPENOBSERVE_ENDPOINT` points at a shared dev deployment. A
  Rust change in your branch is not live there, so "the API ignores my new
  param" is expected until it deploys. Confirm which is which before debugging the
  frontend: check the request in DevTools (the param IS being sent), then check
  whether the endpoint you're hitting is local.

**Column hygiene** — mistakes that keep recurring:

- **Never hand-roll a `#` index column.** A data column with `accessorKey: "id"`
  is draggable, resizable, hideable, and its numbers stop matching the visible
  rows the moment the table is sorted or filtered. Pass `showIndex` and let OTable
  render the fixed gutter.
- **Hide conditional columns by id, not by position** — `columns.splice(2, 1)`
  silently removes the wrong column as soon as someone inserts one above it. Use
  `columns.filter((c) => c.id !== "region")`.
- **Size a column for its header plus the sort chevron.** The shared `COL.*`
  presets fit typical _values_, not long labels — `COL.sizeBytes` truncates
  "Compressed Size" to "Compressed Si…". Set an explicit `size` (+ `minSize` floor)
  when the header is longer than the numbers under it.
- **`persistColumns` persists widths as well as visibility**, keyed by `tableId`
  in localStorage. Once a user drags a column, later changes to that column's
  default `size` never reach them — test width changes in a fresh profile, and
  point users at the column menu's reset action.
- **One number per numeric cell.** Two values in one right-aligned cell means
  neither owns the column's edge and both look indented at random; give the second
  value its own column.

**Main emits:**

- Pagination: `update:currentPage`, `update:pageSize`, `pagination-change`
- Sorting: `update:sortBy`, `update:sortOrder`, `sort-change`
- Filter: `update:globalFilter`, `filter-change`
- Selection: `update:selectedIds`, `selection-change` (emits selected rows)
- Expansion: `update:expandedIds`
- Row: `row-click`, `row-dblclick`, `row-auxclick` (middle button), `row-mouseenter`, `row-mouseleave`, `cell-click`
- Columns: `column-order-change`, `column-visibility-change`, `update:columnSizes`
- Virtual scroll: `scroll`, `scroll-end`

**Always supply `#error` when `error` can be set.** Without the slot, OTable falls back to a solid red banner carrying the raw server string — a different failure look on every page. Use `<template #error="{ message }"><OEmptyState preset="load-error" :description="raw(message)" @action="onRefresh()" /></template>`, with Retry wired to the page's own refresh handler.

**Main slots:** `cell` (scoped `{ row, column, value, table }`), `top`, `toolbar` (inside the frame, above header), `toolbar-trailing`, `header-actions`, `selection-actions` (bulk-action buttons for the footer), `footer-note` (a footer line the pager cannot say), `pagination-bar` (a caller-drawn pager, scoped with pagination state/actions), `loading`, `loading-banner`, `empty`, `error` (`{ message }`), `expansion` (`{ row }`), `tree-warning` (`{ row }`)

#### Footer

**A footer is never hand-built.** Every paginated `OTable` draws the same bar, the
same one-row height in every state: the pager ("Showing x – y of z", page size,
page buttons) on the end edge, and on the start edge the first of these that
applies — otherwise nothing, not even a wrapper:

1. **Rows selected and `#selection-actions` provided** → "N of M selected", a
   divider, then the slot. M is `data.length` in client mode and `totalCount` in
   server mode, with a `+` when `totalCountExact` is false; when N exceeds M the
   text is "N selected".
2. **`#footer-note` provided** → the note, in the bar's small secondary text, in
   the width left of the pager.

Neither renders while the table is loading, and both live in the built-in bar:
with `pagination="none"` or a `#pagination-bar` there is no bar, so they render
nothing. There is **no total label** — the `footerTitle` prop and the bare row
count are gone, and so are `#bottom` and `customPaginationBar`.

- **`#selection-actions`** takes the bulk-action buttons and nothing else: no
  wrapper, no `v-if` on the selection length, no margin / height / padding
  classes. Every button is `size="sm"`, a destructive action comes last, and no
  label carries a count — the bar already prints it, once.
- **`#footer-note`** is for what the pager cannot say: a cap or truncation,
  partial data, "filtered x of y", a second figure, a conclusion. A line that only
  restates the row total is not a note — delete it. Put the `v-if` on the
  `<template>` so the note exists only in the states where it says more, and give
  it one root element; a root with `max-md:hidden` leaves no empty row on a phone.
- **`#pagination-bar`** (scope: `currentPage`, `pageSize`, `totalPages`,
  `totalRows`, `isFirstPage`, `isLastPage`, `setPageSize`, `firstPage`, `prevPage`,
  `nextPage`, `lastPage`) replaces the built-in bar with a pager the caller draws,
  and still renders with `pagination="none"`. Only the dashboard panel table
  (`TableRenderer.vue`) needs it — a list page never does.

The slot content adds no padding, height or typography: the bar owns all three.
Below md the count and actions take a full row above the pager and a note takes
its own row. A leftover `#bottom` fails `npm run type-check:app`; because vue-tsc
never reads a `// @ts-nocheck` file, `OTable.callSites.spec.ts` also scans every
SFC for the removed `#bottom`, `footer-title` and `custom-pagination-bar`, and for
footer slots on a table without the built-in bar (`pagination="none"` or
`#pagination-bar`).

**Exposed (template ref):** `table` (TanStack instance), `toggleAllRows`, `clearSelection`, `resetColumnSizes`, `resetColumnOrder`, `resetPersistedColumns`, `scrollToTop`, `getRows`

**Example:**

```vue
<script setup lang="ts">
import { ref } from "vue";
import OTable from "@/lib/core/Table/OTable.vue";
import { OTimeCell, OUserCell } from "@/lib/core/Table/cells";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";

const rows = ref([/* ... */]);
const selectedIds = ref<string[]>([]);

const columns: OTableColumnDef[] = [
  {
    id: "name",
    header: "Name",
    accessorKey: "name",
    sortable: true,
    meta: { isName: true },
  },
  { id: "owner", header: "Owner", accessorKey: "owner", cell: OUserCell },
  {
    id: "createdAt",
    header: "Created",
    accessorKey: "created_at",
    cell: OTimeCell,
    size: 200,
  },
  { id: "actions", header: "", isAction: true, hideable: false },
];
</script>

<template>
  <OTable
    :data="rows"
    :columns="columns"
    row-key="id"
    selection="multiple"
    v-model:selected-ids="selectedIds"
    :page-size="50"
    @row-click="openRow"
  >
    <template #cell="{ column, row, value }">
      <template v-if="column.id === 'actions'">
        <OButton
          variant="ghost"
          size="icon-sm"
          icon-left="edit"
          @click.stop="edit(row.original)"
        />
      </template>
    </template>

    <!-- The footer shows "N of M selected" and these buttons only while rows are selected. -->
    <template #selection-actions>
      <OButton variant="outline" size="sm" icon-left="download" @click="exportSelected">
        {{ t("common.export") }}
      </OButton>
      <OButton variant="outline-destructive" size="sm" icon-left="delete" @click="deleteSelected">
        {{ t("common.delete") }}
      </OButton>
    </template>
  </OTable>
</template>
```

**Column widths and headers that read.**

- **Size the column the reader came for.** Unsized columns share the leftover
  evenly, so a statement column got ~175px of a 1,180px table and truncated every
  query while When / Took / Status sat half empty. Give the primary column an
  explicit `size` (Top queries 520, Deadlocks 560, Slowest calls 480) with a
  one-line comment saying why.
- **A header names its column, nothing more.** Qualifiers ("(est.)", "(lifetime)")
  are what the ellipsis eats first; put the explanation in `meta.headerTooltip`.
  The tooltip anchors to the whole header cell, so it costs no width and no icon.
- **Good news drops the count.** An empty table whose `#empty` says "All clear"
  must not print "0 of 0" beneath it; pass an empty `#pagination-bar` (or the
  wrapper's `#bottom`) for that case only.

**Family:** cell renderers (below); `OTable.types.ts` exports `OTableColumnDef`, the mode/param types, and `COL`/`TABLE_*` size constants. `sub-components/` is internal.

---

### OTable cell renderers

Prebuilt cell components — pass as a column's `cell`. Import individually or from the barrel `@/lib/core/Table/cells`.

- **OTimeCell** (`@/lib/core/Table/cells/OTimeCell.vue`) — the one timestamp renderer: relative ("2m ago") by default, `mode="absolute"` / `"date"` for full datetime; `unit` interprets numeric values (`auto`/`iso`/`s`/`ms`/`us`/`ns`); muted `empty-label` for zero/empty.
- **OUserCell** (`@/lib/core/Table/cells/OUserCell.vue`) — person/owner/created-by column; renders email or explicit `name` as cut plain text (full identity on hover when cut), dash when empty.
- **ONumberCell** (`@/lib/core/Table/cells/ONumberCell.vue`) — consistent numeric rendering (tabular-nums); `format` = `number`/`compact`/`bytesFromMB`/`durationSec`/`durationMs`/`durationUs`/`durationNs`/`percent`. Pair the column with `meta.align: "right"`.
- **OCodeCell** (`@/lib/core/Table/cells/OCodeCell.vue`) — monospace identifiers / SQL / tokens, cut with "…" (full value on hover only when cut) and optional hover copy button (`copy`, default true). **`:tooltip="false"` for secrets** (tokens, credentials) — it also keeps the table's own tooltip off that cell.
- **ODataBarCell** (`@/lib/core/Table/cells/ODataBarCell.vue`) — value with a proportional background bar (width = value/`max`, caller supplies the column max and pre-formatted `display`); `variant` `default`/`warning`/`danger` for threshold columns. ⚠️ **Client-paginated tables only:** the caller can only compute `max` over the rows it holds, so on a server-paginated table the bar means "biggest on this page" — the scale shifts as you page and the same row draws a different bar. There, drop the bars and let sortable numbers rank the rows.

Also exported from the barrel: `statusVariant`, `humanizeStatus` helpers (+ `StatusTone`, `StatusVariantResult` types) for status badge styling.

### Custom cell templates

For renders not covered by prebuilt cells, use a slot template `#cell-{id}`:

```vue
<OTable :columns="columns" :data="rows">
  <!-- Slot receives { row } — row is the full data record -->
  <template #cell-enabled="{ row }">
    <OSwitch
      :model-value="row.enabled"
      @update:model-value="toggleEnabled(row, $event)"
    />
  </template>

  <template #cell-status="{ row }">
    <OBadge :variant="getStatusVariant(row.status)">
      {{ row.status }}
    </OBadge>
  </template>

  <template #cell-actions="{ row }">
    <div class="flex gap-1">
      <OButton variant="ghost" size="sm" icon-left="edit" @click="edit(row)" />
      <OButton variant="ghost" size="sm" icon-left="delete" @click="remove(row)" />
    </div>
  </template>
</OTable>
```

**Important:** Access row data directly (`row.enabled`, `row.status`, `row.id`), not via `row.original`. The `row` object _is_ the data record with all properties accessible.

### Cut cell text — the shared tooltip

`OTable` shows **one shared tooltip per table**: when the mouse rests 0.7 s on a body cell whose text is cut with "…", it shows the full text. Cells that fit show nothing. It is measured only on hover, so cells carry no per-cell cost. **Plain cell text and simple `#cell-*` slots need nothing** — don't add `truncate`, a `title` or an `OTooltip` for this.

**Switch it off where it must not show:**

| Case | Do this |
|---|---|
| A column holds secrets (token, API key, webhook / signed URL, credential) | column `meta: { cellOverflowTooltip: false }` |
| The whole table has its own reveal — a Wrap toggle or row expansion (logs, correlated logs, span events) | `<OTable :cell-overflow-tooltip="false">` |
| One element inside a slot must stay silent | `<OTruncatedText :tooltip="false">` / `<OCodeCell :tooltip="false">` — they mark the element so the table skips it |

A plain `<span class="truncate">` in a cell is **not** an opt-out — the table still shows its full text on hover.

**It steps aside on its own** when the cut element (or a parent/child in the cell) already has its own tooltip that will show — an `OTruncatedText`, an `OTooltip`, a native `title` — so there are never two bubbles. It opens on the side away from a `#cell-hover-actions` toolbar.

**Cells with several parts** (a row of tags, label pairs, a value plus a delta badge): the shared tooltip reads the cell's raw text, which has no separators — three tags `Trace 0` `Annotation 0` `Manual 1` read as `trace0annotation0manual1`. Give such a cell its own tooltip text:

```vue
<!-- a list of tags: one tooltip with commas -->
<template #cell-tags="{ row }">
  <OTruncatedText
    as="div"
    class="flex flex-nowrap items-center gap-1"
    :tooltip="raw(row.tags.join(', '))"
  >
    <OTag v-for="tag in row.tags" :key="tag" class="shrink-0">{{ tag }}</OTag>
  </OTruncatedText>
</template>

<!-- one long text + a small badge: cut the text only, keep the badge visible -->
<template #cell-name="{ row }">
  <div class="flex min-w-0 items-center">
    <OTruncatedText>{{ row.name }}</OTruncatedText>
    <OTag v-if="row.isPng" type="reportTag" value="png" class="ms-1 shrink-0" />
  </div>
</template>
```

Tables that never cut (`wrap`, or `horizontal-scroll` with content-sized columns) never show it, so they need no opt-out.

// Copyright 2026 OpenObserve Inc.

/**
 * Composite alerts page object.
 *
 * SELECTOR CONTRACT
 * -----------------
 * O2 form components render the consumer's `data-test` on a WRAPPER and put the
 * interactive node on a suffixed child. Targeting the wrapper silently fails
 * (Playwright cannot fill a div), so every accessor here resolves to the real
 * node:
 *
 *   OInput / OTextarea -> `${dt}-field`     (the native input/textarea)
 *   OSelect            -> `${dt}-trigger`   (opens), `${dt}-option` (rows,
 *                                            each mirroring `data-test-value`)
 *   OSwitch            -> `${dt}-btn`
 *
 * The child picker is an "Add alert" button plus one lettered OSelect slot per
 * child — there is NO search-and-pick field. Slots are positional: index 0 is
 * always A, and the expression the user edits is lettered ("A && B") while the
 * stored form is `{alert_id}`.
 */

import { expect } from '@playwright/test';
const { getOrgIdentifier } = require('../../playwright-tests/utils/cloud-auth.js');
const { holdGet } = require('../../playwright-tests/utils/route-hold.js');
const { getAlert } = require('../../playwright-tests/utils/alerts-api-helpers.js');
const {
  ALERT_FORM,
  expandOptionalSettings,
  expectNoAlertSaveWithin,
  waitForAlertForm,
  watchAlertSaves,
} = require('./alertSectionHelpers.js');

const CANDIDATES_URL = /\/api\/v2\/[^/]+\/alerts\?.*alert_type=all/;

export class CompositeAlertsPage {
  constructor(page) {
    this.page = page;
    this.locators = {
      // ---- alert list -------------------------------------------------
      listTab: (tab) => `[data-test="alert-list-tab-${tab}"]`,
      listBadge: (id) => `[data-test="alert-list-composite-badge-${id}"]`,
      listChildCount: (id) => `[data-test="alert-list-child-count-${id}"]`,
      listExpression: (id) => `[data-test="alert-list-composite-expression-${id}"]`,
      listReferenceCount: (id) => `[data-test="alert-list-reference-count-${id}"]`,
      listEnableToggle: (name) => `[data-test="alert-list-${name}-pause-start-alert"]`,
      listNameCell: (name) => `[data-test="alert-list-${name}-name-cell"]`,
      listLastTriggeredCell: '[data-test="o2-table-cell-last_triggered_at"]',
      listLastSatisfiedCell: '[data-test="o2-table-cell-last_satisfied_at"]',

      // ---- references drawer ------------------------------------------
      referenceChip: '[data-test="alerts-composite-reference-chip"]',
      referenceDrawer: '[data-test="alerts-composite-reference-drawer"]',
      referenceConflict: '[data-test="alerts-composite-reference-conflict"]',
      referenceParent: (id) => `[data-test="alerts-composite-reference-parent-${id}"]`,
      referenceClose: '[data-test="alerts-composite-reference-close"]',

      // ---- create / edit form -----------------------------------------
      typeTab: '[data-test="add-alert-type-tab-composite"]',
      // The form's own section is empty: every part teleports into the editor's sections.
      formRoot: '[data-test="alerts-composite-form"]',
      form: '[data-test="alerts-composite-sub-alerts-row"]',
      save: '[data-test="add-alert-submit-btn"]',

      // ---- child selector ---------------------------------------------
      childAdd: '[data-test="alerts-composite-child-add"]',
      childCap: '[data-test="alerts-composite-child-cap"]',
      childEmpty: '[data-test="alerts-composite-child-empty"]',
      selectedChild: (id) => `[data-test="alerts-composite-selected-child-${id}"]`,
      // OSelect base: selectOption() derives -trigger/-popover/-search/-option.
      childSelectBase: (id) => `alerts-composite-child-select-${id}`,
      childRemove: (id) => `[data-test="alerts-composite-child-remove-${id}"]`,

      // ---- expression builder ------------------------------------------
      expressionLive: '[data-test="alerts-composite-expression-live"]',
      expressionInput: '[data-test="alerts-composite-expression-input-field"]',
      expressionInsert: (id) => `[data-test="alerts-composite-expression-insert-${id}"]`,
      expressionAnd: '[data-test="alerts-composite-expression-and"]',
      expressionOr: '[data-test="alerts-composite-expression-or"]',
      expressionNot: '[data-test="alerts-composite-expression-not"]',
      expressionOpenGroup: '[data-test="alerts-composite-expression-open-group"]',
      expressionCloseGroup: '[data-test="alerts-composite-expression-close-group"]',
      expressionUnused: '[data-test="alerts-composite-expression-unused"]',
      operandTray: (id) => `[data-test="alerts-composite-operand-tray-${id}"]`,
      expressionError: '[data-test="alerts-composite-expression-error"]',
      advancedToggle: '[data-test="alerts-composite-expression-advanced-toggle"]',
      advancedField: '[data-test="alerts-composite-expression-advanced-field"]',

      // ---- settings -----------------------------------------------------
      stalePolicyBase: 'alerts-composite-stale-policy',
      stalePolicyHelp: '[data-test="alerts-composite-stale-policy-help"]',

      // ---- live preview --------------------------------------------------
      preview: '[data-test="alerts-composite-preview"]',
      previewResult: '[data-test="alerts-composite-preview-result"]',
      previewSteps: '[data-test="alerts-composite-preview-steps"]',
      previewWarning: (code) => `[data-test="alerts-composite-preview-warning-${code}"]`,
      previewStale: (id) => `[data-test="alerts-composite-preview-stale-${id}"]`,
      previewError: (code) => `[data-test="alerts-composite-preview-error-${code}"]`,

      // ---- clone dialog (AlertList.vue clone flow) ------------------------
      cloneButton: (name) => `[data-test="alert-list-${name}-clone-alert"]`,
      cloneDialog: '[data-test="alert-list-form-dialog"]',
      cloneNameInputField: '[data-test="to-be-clone-alert-name-field"]',
      cloneStreamType: '[data-test="to-be-clone-stream-type"]',
      cloneStreamName: '[data-test="to-be-clone-stream-name"]',
      cloneSubmitButton: '[data-test="alert-list-form-dialog"] [data-test="o-dialog-primary-btn"]',
      cloneCancelButton: '[data-test="alert-list-form-dialog"] [data-test="o-dialog-secondary-btn"]',
      cloneFolderPicker: '[data-test="alert-list-form-dialog"] [data-test="alerts-index-dropdown-stream_type"]',
      toastMessage: '[data-test="o-toast-message"]',

      // ---- detail --------------------------------------------------------
      detail: '[data-test="alerts-composite-detail"]',
      detailExpressionLive: '[data-test="alerts-composite-detail-expression-live"]',
      detailExpression: '[data-test="alerts-composite-detail-expression"]',
      detailConfig: '[data-test="alerts-composite-detail-config"]',
      detailStalePolicy: '[data-test="alerts-composite-detail-stale-policy"]',
      detailChild: (id) => `[data-test="alerts-composite-detail-child-${id}"]`,
      detailChildLink: (id) => `[data-test="alerts-composite-detail-child-link-${id}"]`,
      detailStaleReason: (id) => `[data-test="alerts-composite-detail-stale-reason-${id}"]`,
      detailLevelAt: (id) => `[data-test="alerts-composite-detail-level-at-${id}"]`,
      missingJob: '[data-test="alerts-composite-detail-missing-job"]',

      // ---- status timeline -------------------------------------------------
      timeline: '[data-test="alerts-composite-timeline"]',
      timelineWindow: (w) => `[data-test="alerts-composite-timeline-window-${w}"]`,
      timelineLevel: (id) => `[data-test="alerts-composite-timeline-level-${id}"]`,
      timelineEmpty: '[data-test="alerts-composite-timeline-empty"]',
    };
  }

  // ===================== navigation =====================

  async openList() {
    await this.page.goto(`/web/alerts?org_identifier=${getOrgIdentifier()}&folder=default&state=all`);
  }

  /**
   * The /alerts/add route, not the list's starter: AlertList's own refetches also query
   * `alert_type=all`, which would blur the candidate-fetch assertions these specs make.
   */
  async openCreate() {
    await this.page.goto(`/web/alerts/add?org_identifier=${getOrgIdentifier()}&folder=default`);
    await waitForAlertForm(this.page);
  }

  async openEdit(id) {
    await this.page.goto(`/web/alerts/edit/${id}?org_identifier=${getOrgIdentifier()}&folder=default`);
  }

  async openDetail(id) {
    await this.page.goto(`/web/alerts/detail/${id}?org_identifier=${getOrgIdentifier()}&folder=default`);
  }

  // ===================== alert list =====================

  listTab(tab = 'composite') {
    return this.page.locator(this.locators.listTab(tab));
  }

  /**
   * Switch the list's type filter and wait for the refetch it triggers.
   *
   * Waits on the list request rather than a fixed delay: a sleep long enough
   * for a loaded shared env is dead time on every other run, and still too
   * short on the slowest one.
   */
  async openListTab(tab = 'composite') {
    const refetched = this.page
      .waitForResponse(
        (response) =>
          /\/api\/v2\/[^/]+\/alerts\?/.test(response.url()) && response.status() === 200,
        { timeout: 30000 },
      )
      .catch(() => null);
    await this.listTab(tab).click();
    await refetched;
    // reka-ui ToggleGroupItem reports on/off, not the active/inactive that
    // OTab uses — asserting 'active' here silently never matches.
    await expect(this.listTab(tab)).toHaveAttribute('data-state', 'on');
  }

  listBadge(id) {
    return this.page.locator(this.locators.listBadge(id));
  }

  listChildCount(id) {
    return this.page.locator(this.locators.listChildCount(id));
  }

  listExpression(id) {
    return this.page.locator(this.locators.listExpression(id));
  }

  listReferenceCount(id) {
    return this.page.locator(this.locators.listReferenceCount(id));
  }

  listEnableToggle(name) {
    return this.page.locator(this.locators.listEnableToggle(name));
  }

  listNameCell(name) {
    return this.page.locator(this.locators.listNameCell(name));
  }

  /** The whole table row a composite occupies, reached via its rendered name. */
  listRowByName(name) {
    return this.page.locator('tr', { has: this.page.locator(this.locators.listNameCell(name)) });
  }

  listLastTriggeredCell(name) {
    return this.listRowByName(name).locator(this.locators.listLastTriggeredCell);
  }

  listLastSatisfiedCell(name) {
    return this.listRowByName(name).locator(this.locators.listLastSatisfiedCell);
  }

  /** The whole table row a composite occupies, reached via its badge. */
  listRow(id) {
    return this.page.locator(this.locators.listBadge(id)).locator('xpath=ancestor::tr[1]');
  }

  // ===================== references drawer =====================

  referenceChip() {
    return this.page.locator(this.locators.referenceChip);
  }

  referenceDrawer() {
    return this.page.locator(this.locators.referenceDrawer);
  }

  referenceConflict() {
    return this.page.locator(this.locators.referenceConflict);
  }

  referenceParent(id) {
    return this.page.locator(this.locators.referenceParent(id));
  }

  referenceClose() {
    return this.page.locator(this.locators.referenceClose);
  }

  async openReferences() {
    await this.referenceChip().first().click();
    await expect(this.referenceDrawer()).toBeVisible();
  }

  /**
   * Delete a row from the list and return WITHOUT asserting the outcome.
   *
   * `alertManagement.searchAndDeleteAlert` waits for the "Alert deleted" toast,
   * which never arrives when the alert is a composite child — the delete is
   * refused with 409 and the references drawer opens instead. Blocked deletes
   * are exactly what these specs assert, so the caller decides what success
   * means here.
   */
  async attemptRowDelete(name) {
    const kebab = this.page.locator(`[data-test="alert-list-${name}-more-options"]`);
    await kebab.waitFor({ state: 'visible', timeout: 20000 });
    await kebab.click();
    const remove = this.page.locator(`[data-test="alert-list-${name}-delete-alert"]`);
    await remove.waitFor({ state: 'visible', timeout: 10000 });
    await remove.click();
    await this.page
      .locator('[data-test="confirm-dialog"] [data-test="o-dialog-primary-btn"]')
      .click();
  }

  // ===================== form shell =====================

  /** The composite form as the user sees it: its child picker row in "What should we watch?". */
  form() {
    return this.page.locator(this.locators.form);
  }

  typeTab() {
    return this.page.locator(this.locators.typeTab);
  }

  save() {
    return this.page.locator(this.locators.save);
  }

  /**
   * Save is never disabled since 48e220f385: an invalid draft labels it "Fix N issue(s)" (alerts.form.save.fixIssues).
   * Clicking it must send nothing and leave the form open with `stillShown`, the error that blocks it, on screen.
   */
  async expectSaveBlockedByIssues(stillShown) {
    const saves = watchAlertSaves(this.page);
    await this.save().click();
    await expect(this.save()).toHaveText(/^\s*Fix [1-9]\d* issues?\s*$/, { timeout: 15000 });
    await expect(this.page.locator(ALERT_FORM.saveReason).first()).toBeVisible({ timeout: 5000 });
    await expectNoAlertSaveWithin(this.page, saves);
    await expect(this.form()).toBeVisible();
    await expect(stillShown).toBeVisible();
  }

  /** A draft the server has not passed holds Save with a reason beside it, as in AddAlert.spec "says why beside Save". */
  async expectSaveHeldWithReason(stillShown) {
    const saves = watchAlertSaves(this.page);
    await this.save().click();
    await expect(this.page.locator(ALERT_FORM.saveReason).first()).toBeVisible({ timeout: 15000 });
    await expectNoAlertSaveWithin(this.page, saves);
    await expect(this.form()).toBeVisible();
    await expect(stillShown).toBeVisible();
  }

  /**
   * Switch the wizard to Composite mode and wait until it can actually accept a
   * child.
   *
   * Entering composite mode kicks off an async fetch of every candidate alert,
   * and "Add alert" is a no-op until it lands — it picks the first unselected
   * option and silently returns when there are none. Waiting only for the form
   * to render therefore races, and the race is the common case on a cold page.
   */
  async chooseCompositeType() {
    const optionsLoaded = this.waitForChildOptions();
    await this.typeTab().click();
    await expect(this.typeTab()).toHaveAttribute('data-state', 'on');
    await expect(this.page.locator(this.locators.formRoot)).toHaveCount(1);
    await expect(this.form()).toBeVisible();
    await optionsLoaded;
  }

  /** Parks the candidate-children GET; returns { requested, release }. */
  async holdCandidateLoad() {
    return holdGet(this.page, CANDIDATES_URL);
  }

  /** Narrows the candidate-children response to `alertIds`. */
  async limitCandidatesTo(alertIds) {
    await this.page.route(CANDIDATES_URL, async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      json.list = json.list.filter((alert) => alertIds.includes(alert.alert_id));
      await route.fulfill({ response, json });
    });
  }

  /** Resolve once the candidate-children fetch has returned. */
  waitForChildOptions(timeout = 30000) {
    return this.page
      .waitForResponse(
        (response) =>
          /\/api\/v2\/[^/]+\/alerts\?/.test(response.url())
          && response.url().includes('alert_type=all')
          && response.status() === 200,
        { timeout },
      )
      .catch(() => null);
  }

  // ===================== child selector =====================

  childAdd() {
    return this.page.locator(this.locators.childAdd);
  }

  childCap() {
    return this.page.locator(this.locators.childCap);
  }

  childEmpty() {
    return this.page.locator(this.locators.childEmpty);
  }

  selectedChild(id) {
    return this.page.locator(this.locators.selectedChild(id));
  }

  childRemove(id) {
    return this.page.locator(this.locators.childRemove(id));
  }

  /** Slot rows in visual order; index 0 is slot A. */
  selectedChildRows() {
    return this.page.locator('[data-test^="alerts-composite-selected-child-"]');
  }

  /**
   * Append the next unselected alert. The button picks the first free option
   * itself, so the caller cannot choose — use `replaceChild` to pin an id.
   */
  async addChild() {
    await this.childAdd().click();
  }

  /**
   * Pick a value from an O2 OSelect by its `data-test-value`.
   *
   * Two things make the naive open-then-click flaky, and both bite only at
   * scale or in sequence:
   *
   *   - A searchable OSelect renders a windowed list, so an option can be
   *     absent from the DOM entirely until the search box narrows to it. The
   *     child picker hits this as soon as the org holds more than a screenful
   *     of alerts, which is any parallel run.
   *   - Reka keeps the popover mounted through its close animation, and while
   *     it is there it intercepts pointer events. A second selection opened
   *     before that unmount races it and the click lands on the dying overlay.
   *
   * @param {string} base  the consumer `data-test` on the OSelect
   * @param {string} value the option's `data-test-value`
   * @param {string} [searchText] typed into the search box when the select has one
   */
  async selectOption(base, value, searchText) {
    const popover = this.page.locator(`[data-test="${base}-popover"]`);
    const option = this.page.locator(`[data-test="${base}-option"][data-test-value="${value}"]`);

    const trigger = this.page.locator(`[data-test="${base}-trigger"]`);
    // OSelect closes when its scroll container moves, so let the snapping column settle before opening.
    await trigger.scrollIntoViewIfNeeded();
    await this.page.waitForTimeout(600);
    await trigger.click();
    await expect(popover).toBeVisible();

    if (searchText) {
      const search = this.page.locator(`[data-test="${base}-search"]`);
      if (await search.count()) await search.fill(searchText);
    }
    await expect(option).toBeVisible();
    await option.click();

    await expect(popover).toBeHidden();
  }

  /**
   * Repoint an occupied slot at `next`, keeping the slot's position/letter.
   *
   * `next` is the whole {id, name} child, not an id: the name is what gets
   * typed into the select's search box. Passing a bare id used to surface as a
   * 15s locator timeout with no hint of the real cause, so it is rejected here.
   */
  async replaceChild(currentId, next) {
    if (typeof next !== 'object' || !next?.id || !next?.name) {
      throw new TypeError(
        `replaceChild expects a {id, name} child, received ${JSON.stringify(next)}`,
      );
    }
    await this.selectOption(this.locators.childSelectBase(currentId), next.id, next.name);
    await expect(this.selectedChild(next.id)).toBeVisible();
  }

  /**
   * Add a slot, then point it at `child`.
   *
   * Two steps because "Add alert" takes the first unselected option rather than
   * one the caller chooses — so pinning a specific child always means adding,
   * then replacing whatever landed there.
   *
   * @param {{id: string, name: string}} child
   */
  async addChildById(child) {
    if (typeof child !== 'object' || !child?.id || !child?.name) {
      throw new TypeError(
        `addChildById expects a {id, name} child, received ${JSON.stringify(child)}`,
      );
    }
    const before = await this.selectedChildRows().count();
    await this.addChild();
    await expect(this.selectedChildRows()).toHaveCount(before + 1);
    if (await this.selectedChild(child.id).count()) return;
    const landedOn = await this.selectedChildRows().nth(before).getAttribute('data-test');
    const currentId = landedOn.replace('alerts-composite-selected-child-', '');
    await this.replaceChild(currentId, child);
  }

  async removeChild(id) {
    await this.childRemove(id).click();
    await expect(this.selectedChild(id)).toHaveCount(0);
  }

  /**
   * The options a slot currently offers, as alert ids.
   *
   * Only what the select has RENDERED: a searchable OSelect windows its list,
   * so treat this as "does not offer" evidence for a small fixture set, never
   * as the complete option universe. `searchText` narrows the list first so the
   * fixtures under test are inside the window; `settleOn` is the option value to
   * wait for before reading, so the filtered list is not read mid-render.
   */
  async optionIdsFor(id, searchText, settleOn) {
    const base = this.locators.childSelectBase(id);
    const popover = this.page.locator(`[data-test="${base}-popover"]`);
    await this.page.locator(`[data-test="${base}-trigger"]`).click();
    await expect(popover).toBeVisible();

    // The picker's list is WINDOWED, so a snapshot of the rendered options is only
    // the truth about what is offered when every candidate fits the window. On an
    // org holding more than a screenful of alerts — any parallel run, and every run
    // on a shared cloud org — an alert that IS offered can be absent from the DOM
    // until the search narrows to it. Narrow first, then read.
    if (searchText) {
      const search = this.page.locator(`[data-test="${base}-search"]`);
      if (await search.count()) await search.fill(searchText);
    }
    // Settle on the filtered list having rendered, rather than reading mid-render.
    if (settleOn) {
      await expect(
        this.page.locator(`[data-test="${base}-option"][data-test-value="${settleOn}"]`)
      ).toBeVisible();
    }

    const ids = await this.page
      .locator(`[data-test="${base}-option"]`)
      .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-test-value')));
    await this.page.keyboard.press('Escape');
    await expect(popover).toBeHidden();
    return ids;
  }

  // ===================== expression builder =====================

  expressionLive() {
    return this.page.locator(this.locators.expressionLive);
  }

  expressionInput() {
    return this.page.locator(this.locators.expressionInput);
  }

  expressionInsert(id) {
    return this.page.locator(this.locators.expressionInsert(id));
  }

  expressionAnd() {
    return this.page.locator(this.locators.expressionAnd);
  }

  expressionOr() {
    return this.page.locator(this.locators.expressionOr);
  }

  expressionNot() {
    return this.page.locator(this.locators.expressionNot);
  }

  expressionOpenGroup() {
    return this.page.locator(this.locators.expressionOpenGroup);
  }

  expressionCloseGroup() {
    return this.page.locator(this.locators.expressionCloseGroup);
  }

  expressionUnused() {
    return this.page.locator(this.locators.expressionUnused);
  }

  operandTray(id) {
    return this.page.locator(this.locators.operandTray(id));
  }

  expressionError() {
    return this.page.locator(this.locators.expressionError);
  }

  advancedToggle() {
    return this.page.locator(this.locators.advancedToggle);
  }

  advancedField() {
    return this.page.locator(this.locators.advancedField);
  }

  /** Overwrite the lettered expression ("A && B"), not the stored `{id}` form. */
  async fillExpression(lettered) {
    await this.expressionInput().fill(lettered);
  }

  /** Reveal the raw `{id}` textarea. Idempotent: the toggle reports its state in aria-expanded. */
  async openAdvanced() {
    const toggle = this.advancedToggle();
    await expect(toggle).toBeVisible();
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(this.advancedField()).toBeVisible();
  }

  async fillAdvancedExpression(raw) {
    await this.openAdvanced();
    await this.advancedField().fill(raw);
  }

  // ===================== settings =====================

  /** The stale policy is a folded optional setting of "When should we alert you?". */
  async showStalePolicy() {
    await expandOptionalSettings(this.page, 'condition');
  }

  stalePolicyHelp() {
    return this.page.locator(this.locators.stalePolicyHelp);
  }

  /** @param {'use_last_state'|'treat_as_false'|'treat_as_true'} value */
  async selectStalePolicy(value) {
    await this.showStalePolicy();
    await this.selectOption(this.locators.stalePolicyBase, value);
    await expect.poll(() => this.stalePolicyValue()).toBe(value);
  }

  async stalePolicyValue() {
    await this.showStalePolicy();
    return this.page
      .locator('[data-test="alerts-composite-stale-policy"]')
      .getAttribute('data-value');
  }

  // ===================== live preview =====================

  preview() {
    return this.page.locator(this.locators.preview);
  }

  previewResult() {
    return this.page.locator(this.locators.previewResult);
  }

  previewSteps() {
    return this.page.locator(this.locators.previewSteps);
  }

  /** One row per operand, then the result row last. */
  previewStepRows() {
    return this.previewSteps().locator('li');
  }

  /** The result row reads `expression→True|False`, and for an AND of every operand it must agree with their rows. */
  async expectPreviewResultOfAnd(expression) {
    const rows = this.previewStepRows();
    const result = rows.last();
    await expect(result).toContainText(new RegExp(`${expression}\\s*→\\s*(True|False)$`));
    // Operand truths flip once the scheduler evaluates the new alerts, so read operands and result from one render.
    await expect(async () => {
      const texts = await rows.allTextContents();
      const operands = texts.slice(0, -1);
      expect(operands.length, 'one row per operand').toBeGreaterThan(0);
      const truths = operands.map((text) => {
        const match = /→\s*(true|false)$/.exec(text.trim());
        expect(match, `operand row must end in →true or →false: ${text}`).not.toBeNull();
        return match[1] === 'true';
      });
      const expected = truths.every(Boolean) ? 'True' : 'False';
      expect(texts[texts.length - 1].trim(), 'result row must equal AND of the operand rows').toMatch(
        new RegExp(`${expression}\\s*→\\s*${expected}$`)
      );
    }).toPass({ timeout: 30000 });
  }

  previewWarning(code) {
    return this.page.locator(this.locators.previewWarning(code));
  }

  previewStale(id) {
    return this.page.locator(this.locators.previewStale(id));
  }

  previewError(code) {
    return this.page.locator(this.locators.previewError(code));
  }

  // ===================== detail =====================

  detail() {
    return this.page.locator(this.locators.detail);
  }

  detailExpression() {
    return this.page.locator(this.locators.detailExpression);
  }

  detailExpressionLive() {
    return this.page.locator(this.locators.detailExpressionLive);
  }

  detailConfig() {
    return this.page.locator(this.locators.detailConfig);
  }

  detailStalePolicy() {
    return this.page.locator(this.locators.detailStalePolicy);
  }

  /** The composite_condition as stored, read back through the API (GET /api/v2/{org}/alerts/{id}). */
  async savedCompositeCondition(id) {
    const alert = await getAlert(this.page, id);
    expect(alert, `GET of composite ${id} must return the alert`).toBeTruthy();
    return alert.composite_condition;
  }

  detailChild(id) {
    return this.page.locator(this.locators.detailChild(id));
  }

  detailChildLink(id) {
    return this.page.locator(this.locators.detailChildLink(id));
  }

  detailStaleReason(id) {
    return this.page.locator(this.locators.detailStaleReason(id));
  }

  detailLevelAt(id) {
    return this.page.locator(this.locators.detailLevelAt(id));
  }

  missingJob() {
    return this.page.locator(this.locators.missingJob);
  }

  // ===================== status timeline =====================

  timeline() {
    return this.page.locator(this.locators.timeline);
  }

  timelineWindow(w) {
    return this.page.locator(this.locators.timelineWindow(w));
  }

  timelineLevel(id) {
    return this.page.locator(this.locators.timelineLevel(id));
  }

  timelineEmpty() {
    return this.page.locator(this.locators.timelineEmpty);
  }

  /** @param {'1h'|'4h'|'1d'} w */
  async selectTimelineWindow(w) {
    await this.timelineWindow(w).click();
  }

  // ===================== shared assertions =====================

  bodyHasNoHorizontalOverflow() {
    return this.page.locator('body').evaluate((body) => body.scrollWidth <= body.clientWidth);
  }

  // ===================== clone dialog =====================

  cloneButton(name) {
    return this.page.locator(this.locators.cloneButton(name));
  }

  cloneDialog() {
    return this.page.locator(this.locators.cloneDialog);
  }

  cloneNameInputField() {
    return this.page.locator(this.locators.cloneNameInputField);
  }

  cloneStreamTypeSelect() {
    return this.page.locator(this.locators.cloneStreamType);
  }

  cloneStreamNameSelect() {
    return this.page.locator(this.locators.cloneStreamName);
  }

  cloneSubmitButton() {
    return this.page.locator(this.locators.cloneSubmitButton);
  }

  cloneCancelButton() {
    return this.page.locator(this.locators.cloneCancelButton);
  }

  cloneFolderPicker() {
    return this.page.locator(this.locators.cloneFolderPicker);
  }

  successToast(message) {
    return this.page.locator(this.locators.toastMessage).filter({ hasText: message }).first();
  }

  async openCompositeTab() {
    await this.openListTab('composite');
  }

  async clickCloneButton(name) {
    await this.cloneButton(name).click();
  }

  async fillCloneName(name) {
    await this.cloneNameInputField().fill(name);
  }

  async submitClone() {
    await this.cloneSubmitButton().click();
  }

  async cancelClone() {
    await this.cloneCancelButton().click();
  }

  async selectCloneFolder(folderId) {
    await this.cloneFolderPicker().locator('[data-test$="-trigger"]').first().click();
    const option = this.page
      .locator(`[data-test="alerts-index-dropdown-stream_type-option"][data-test-value="${folderId}"]`)
      .first();
    await expect(option).toBeVisible({ timeout: 10000 });
    await option.click();
  }

  async expectCloneDialogVisible() {
    await expect(this.cloneDialog()).toBeVisible({ timeout: 10000 });
  }

  async expectCloneDialogHidden() {
    await expect(this.cloneDialog()).toBeHidden({ timeout: 10000 });
  }

  async expectCloneNamePrefilled(name) {
    await expect(this.cloneNameInputField()).toHaveValue(name);
  }

  async expectStreamSelectsHidden() {
    await expect(this.cloneStreamTypeSelect()).toHaveCount(0);
    await expect(this.cloneStreamNameSelect()).toHaveCount(0);
  }

  async expectCloneSuccessToast() {
    await expect(this.successToast('Alert Cloned Successfully')).toBeVisible({ timeout: 30000 });
  }
}

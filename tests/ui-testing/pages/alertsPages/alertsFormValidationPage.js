// Copyright 2026 OpenObserve Inc.

import { expect } from '@playwright/test';
const testLogger = require('../../playwright-tests/utils/test-logger.js');
const { openNavFlyoutChild } = require('../commonActions.js');
import {
  expandOptionalSettings,
  expectAlertFilterBuilder,
  goToAlertSection,
  openAlertBuilder,
  openNewAlertForm,
  selectAlertStreamName,
  selectAlertStreamType,
} from './alertSectionHelpers.js';
const { FilterBuilderDriver } = require('../generalPages/filterBuilderPage.js');
const { getAuthHeaders, getOrgIdentifier } = require('../../playwright-tests/utils/cloud-auth.js');
import { selectOSelectOption } from './oselectHelpers.js';

export class AlertsFormValidationPage {
  /**
   * @param {import('@playwright/test').Page} page
   */
  constructor(page) {
    this.page = page;

    // ── Navigation ──────────────────────────────────────────────────────────
    // Destinations and Templates left Settings for the Reliability nav group,
    // so they are reached through its flyout rather than a settings tab.

    // ── Destinations list ────────────────────────────────────────────────────
    this.addDestinationBtn = '[data-test="alert-destination-list-add-alert-btn"]';
    this.addDestinationTitle = '[data-test="add-destination-title"]';

    // ── Prebuilt destination selector ────────────────────────────────────────
    // The PrebuiltDestinationSelector renders one card per type. We click the
    // "Custom" card to enter the custom/webhook flow that exposes Name + URL.
    this.prebuiltDestinationSelector = '[data-test="prebuilt-destination-selector"]';
    // Generic "Custom" tile within the selector (text-based, kept as comment;
    // real interaction uses selectCustomDestinationType helper)

    // ── AddDestination — name field ──────────────────────────────────────────
    // OInput data-test="add-destination-name-input" generates:
    //   -field  → native <input> (fill)
    //   -error  → error message span
    this.destNameInputField = '[data-test="add-destination-name-input-field"]';
    this.destNameError      = '[data-test="add-destination-name-input-error"]';

    // ── AddDestination — template select (custom webhook) ───────────────────
    // OSelect data-test="add-destination-template-select" generates:
    //   -popover → dropdown panel
    //   -error   → error message span
    this.destTemplateSelectError = '[data-test="add-destination-template-select-error"]';
    this.destTemplateSelect = '[data-test="add-destination-template-select"]';

    // ── AddDestination — URL field ───────────────────────────────────────────
    // OInput data-test="add-destination-url-input" generates -field / -error
    this.destUrlInputField = '[data-test="add-destination-url-input-field"]';
    this.destUrlError      = '[data-test="add-destination-url-input-error"]';

    // ── AddDestination — action buttons ─────────────────────────────────────
    this.destSubmitBtn = '[data-test="add-destination-submit-btn"]';
    this.destCancelBtn = '[data-test="add-destination-cancel-btn"]';

    // ── AddDestination — tabs (custom type selection) ────────────────────────
    this.destTabsContainer = '[data-test="add-destination-tabs"]';

    // ── Prebuilt form — Slack webhook URL field ──────────────────────────────
    // OInput data-test="slack-webhook-url-input" generates -field / -error
    this.slackWebhookField = '[data-test="slack-webhook-url-input-field"]';
    this.slackWebhookError = '[data-test="slack-webhook-url-input-error"]';
    this.slackSetupMethodWebhook = '[data-test="slack-setup-method-webhook"]';

    // ── Templates list ───────────────────────────────────────────────────────
    this.addTemplateBtn   = '[data-test="template-list-add-btn"]';
    this.addTemplateTitle = '[data-test="add-template-title"]';

    // ── AddTemplate — name field ─────────────────────────────────────────────
    // OInput data-test="add-template-name-input" generates -field / -error
    this.templateNameInputField = '[data-test="add-template-name-input-field"]';
    this.templateNameError      = '[data-test="add-template-name-input-error"]';

    // ── AddTemplate — body editor (data-test on the wrapper div) ────────────
    this.templateBodyEditorTitle = '[data-test="add-template-body-input-title"]';
    this.templateBodyEditor      = '[data-test="template-body-editor"]';
    this.templateModeCustomTab   = '[data-test="tab-custom"]';

    // ── AddTemplate — action buttons ─────────────────────────────────────────
    this.templateSubmitBtn = '[data-test="add-template-submit-btn"]';
    this.alertSubmitBtn = '[data-test="add-alert-submit-btn"]';
    this.templateCancelBtn = '[data-test="add-template-cancel-btn"]';

    // ── ImportAlert ───────────────────────────────────────────────────────────
    // The Import button on the Alerts list page
    this.alertImportBtn         = '[data-test="alert-import"]';
    // BaseImport shared buttons (test-prefix="alert")
    this.alertImportJsonBtn     = '[data-test="alert-import-json-btn"]';
    this.alertImportJsonFileTab = '[data-test="tab-import_json_file"]';
    this.alertImportFileInput   = '[data-test="alert-import-json-file-input"]';

    // ── ImportDestination ─────────────────────────────────────────────────────
    // The Import button on the Destinations list page
    this.destinationImportBtn     = '[data-test="destination-import"]';
    // BaseImport shared buttons (test-prefix="destination")
    this.destImportJsonBtn        = '[data-test="destination-import-json-btn"]';
    this.destImportJsonFileTab    = '[data-test="tab-import_json_file"]';
    this.destImportFileInput      = '[data-test="destination-import-json-file-input"]';

    // ── Toast messages ────────────────────────────────────────────────────────
    this.toastError   = '[data-test-variant="error"]';
    this.toastSuccess = '[data-test-variant="success"]';
    this.toastMessage = '[data-test="o-toast-message"]';
    this.importJsonEmptyMessage = 'JSON string is empty';
    this.alertImportNothingMessage = 'Choose a valid JSON file or paste JSON to import';

    // ── Alert wizard — navigation ─────────────────────────────────────────────

    // ── AlertSettings (step 3 of alert wizard) ───────────────────────────────
    this.alertSettingsSilenceDuration = '[data-test="alert-settings-silence-duration-input-field"]';
    this.alertSettingsSilenceError    = '[data-test="alert-settings-silence-error"]';
    this.alertRefreshDestinationsBtn  = '[data-test="alert-settings-refresh-destinations-btn"]';

    // ── QueryConfig (step 2 of alert wizard) ─────────────────────────────────
    this.queryModeCustomTab           = '[data-test="query-mode-custom"]';
    this.queryModeSqlTab              = '[data-test="query-mode-sql"]';
    this.queryModePromqlTab           = '[data-test="query-mode-promql"]';
    this.alertTriggerOperatorSelect   = '[data-test="alert-trigger-operator-select"]';
    this.alertTriggerThresholdInput   = '[data-test="alert-trigger-threshold-input-field"]';
    this.alertTriggerThresholdError   = '[data-test="alert-trigger-threshold-input-error"]';

    // ── Alert wizard step 1 stream selectors ─────────────────────────────────
    this.wizardStreamTypeDropdown     = '[data-test="add-alert-stream-type-select-dropdown"]';
    this.wizardStreamNameDropdown     = '[data-test="add-alert-stream-name-select-dropdown"]';
    this.wizardStreamTypeTrigger      = '[data-test="add-alert-stream-type-select-dropdown-trigger"]';
    this.wizardStreamNameTrigger      = '[data-test="add-alert-stream-name-select-dropdown-trigger"]';
    this.alertQueryEditor             = '[data-test="query-editor"]:visible';

    // ── Condition builder (shared FilterBuilder, prefix "alert-conditions") ──
    this.conditions = new FilterBuilderDriver(page, 'alert-conditions');
    this.conditionsError = '[data-test="alert-conditions-error"]';
    this.conditionsClear = '[data-test="alert-conditions-clear"]';
    this.conditionsEmptyRow = '[data-test="alert-conditions-empty-row"]';
    this.conditionsFieldRows = '[data-test^="alert-conditions-suggest-item-"]';
  }

  // ── Navigation helpers ─────────────────────────────────────────────────────

  async navigateToAlertsList() {
    testLogger.info('Navigating to Alerts list page');
    const alertsMenuLink = '[data-test="menu-link-\\/alerts-item"]';
    await this.page.locator(alertsMenuLink).waitFor({ state: 'visible', timeout: 10000 });
    await this.page.locator(alertsMenuLink).click();
  }

  async navigateToDestinations() {
    testLogger.info('Navigating to Reliability > Notification Destinations');
    await openNavFlyoutChild(this.page, 'destinations');
    await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
  }

  async navigateToTemplates() {
    testLogger.info('Navigating to Reliability > Templates');
    await openNavFlyoutChild(this.page, 'templates');
    await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
  }

  // ── AddDestination helpers ─────────────────────────────────────────────────

  /**
   * Opens the Add Destination drawer and selects the "Custom" type so that
   * the webhook / name / URL fields become visible.
   */
  async openAddDestinationCustom() {
    testLogger.info('Opening Add Destination form (Custom type)');
    await this.page.locator(this.addDestinationBtn).click();
    await this.page.locator(this.addDestinationTitle).waitFor({ state: 'visible', timeout: 10000 });

    // Select "Custom" destination type from the prebuilt selector
    await this.selectCustomDestinationType();
  }

  /**
   * Clicks the Custom tile inside the PrebuiltDestinationSelector.
   */
  async selectCustomDestinationType() {
    testLogger.info('Selecting Custom destination type');
    // The selector renders tiles with a data-test on each option card.
    // The Custom card text is "Custom"; we use getByText scoped to the selector.
    const selector = this.page.locator(this.prebuiltDestinationSelector);
    await selector.waitFor({ state: 'visible', timeout: 10000 });
    // The card renders t('alerts.customDestination') = "Custom Destination"
    await selector.locator('[data-test="destination-type-card"][data-type="custom"]').click();
    // After selecting Custom, the tabs + name + URL inputs should appear
    await this.page.locator(this.destTabsContainer).waitFor({ state: 'visible', timeout: 10000 });
  }

  /**
   * Opens Add Destination and selects Slack so the prebuilt webhook URL field appears.
   */
  async openAddDestinationSlack() {
    testLogger.info('Opening Add Destination form (Slack type)');
    await this.page.locator(this.addDestinationBtn).click();
    await this.page.locator(this.addDestinationTitle).waitFor({ state: 'visible', timeout: 10000 });

    const selector = this.page.locator(this.prebuiltDestinationSelector);
    await selector.waitFor({ state: 'visible', timeout: 10000 });
    // Prebuilt cards expose data-type="<type.id>" (slack/custom/…) — pick by id.
    await selector.locator('[data-test="destination-type-card"][data-type="slack"]').click();
    // Cloud and enterprise default to a guided method with no webhook field; the
    // webhook card renders on every edition (SlackDestinationSetup.vue), so pick it.
    await this.page.locator(this.slackSetupMethodWebhook).first().click({ timeout: 10000 });
    await this.page.locator(this.slackWebhookField).waitFor({ state: 'visible', timeout: 10000 });
  }

  async clickDestinationSubmit() {
    testLogger.info('Clicking destination submit button');
    await this.page.locator(this.destSubmitBtn).click();
  }

  async fillDestinationName(name) {
    testLogger.info('Filling destination name', { name });
    await this.page.locator(this.destNameInputField).fill(name);
  }

  async selectDestinationTemplate(templateName) {
    testLogger.info('Selecting destination template', { templateName });
    await selectOSelectOption(this.page, this.destTemplateSelect, templateName, { search: true });
  }

  /** Reads the saved destination back from the API, the real effect of a create. */
  async getSavedDestination(name) {
    const baseUrl = process.env.ZO_BASE_URL || 'http://localhost:5080';
    const res = await this.page.request.get(
      `${baseUrl}/api/${getOrgIdentifier()}/alerts/destinations/${encodeURIComponent(name)}`,
      { headers: getAuthHeaders() },
    );
    expect(res.status(), `GET destination ${name}`).toBe(200);
    return res.json();
  }

  async deleteDestinationViaApi(name) {
    const baseUrl = process.env.ZO_BASE_URL || 'http://localhost:5080';
    const res = await this.page.request.delete(
      `${baseUrl}/api/${getOrgIdentifier()}/alerts/destinations/${encodeURIComponent(name)}`,
      { headers: getAuthHeaders() },
    );
    expect(res.status(), `DELETE destination ${name}`).toBe(200);
  }

  async fillDestinationUrl(url) {
    testLogger.info('Filling destination URL', { url });
    await this.page.locator(this.destUrlInputField).fill(url);
  }

  async fillSlackWebhookUrl(url) {
    testLogger.info('Filling Slack webhook URL', { url });
    await this.page.locator(this.slackWebhookField).fill(url);
  }

  async waitForDestinationNameError() {
    await this.page.locator(this.destNameError).waitFor({ state: 'visible', timeout: 5000 });
  }

  async waitForDestinationUrlError() {
    await this.page.locator(this.destUrlError).waitFor({ state: 'visible', timeout: 5000 });
  }

  async waitForDestinationTemplateError() {
    await this.page.locator(this.destTemplateSelectError).waitFor({ state: 'visible', timeout: 5000 });
  }

  async waitForSlackWebhookError() {
    await this.page.locator(this.slackWebhookError).waitFor({ state: 'visible', timeout: 5000 });
  }

  // ── AddTemplate helpers ────────────────────────────────────────────────────

  async openAddTemplate() {
    testLogger.info('Opening Add Template form');
    await this.page.locator(this.addTemplateBtn).click();
    await this.page.locator(this.addTemplateTitle).waitFor({ state: 'visible', timeout: 10000 });
  }

  async clickTemplateSubmit() {
    testLogger.info('Clicking template submit button');
    await this.page.locator(this.templateSubmitBtn).click();
  }

  async fillTemplateName(name) {
    testLogger.info('Filling template name', { name });
    await this.page.locator(this.templateNameInputField).fill(name);
  }

  async fillTemplateBodyViaEditor(content) {
    testLogger.info('Filling template body via Monaco editor');
    // A new template opens in "content" mode; the raw Monaco body lives under the
    // always-rendered "custom" mode tab (AddTemplate.vue add-template-mode-tabs).
    const customTab = this.page.locator(this.templateModeCustomTab);
    await customTab.click({ timeout: 10000 });
    await expect(customTab).toHaveAttribute('data-state', 'on', { timeout: 5000 });
    // Drive Monaco via window.monaco — typing char-by-char triggers Monaco's
    // bracket/quote auto-close and mangles the JSON. setValue writes the literal
    // string and fires onDidChangeModelContent so the editor's v-model updates.
    const editor = this.page.locator(this.templateBodyEditor);
    await editor.click();
    await this.page.waitForFunction(
      () => Boolean(window.monaco?.editor?.getEditors?.()?.length),
      null,
      { timeout: 15000 },
    );
    await this.page.evaluate((value) => {
      const eds = window.monaco.editor.getEditors();
      const ed = eds[eds.length - 1];
      ed.setValue(value);
    }, content);
    // The editor's update:query emit is debounced (500ms). Wait until Monaco
    // actually holds the value before allowing the submit to read formData.body.
    await this.page.waitForFunction(
      (value) => {
        const eds = window.monaco?.editor?.getEditors?.() || [];
        return eds.some((e) => (e.getValue?.() || '').trim() === value.trim());
      },
      content,
      { timeout: 10000 },
    );
  }

  async waitForTemplateNameError() {
    await this.page.locator(this.templateNameError).waitFor({ state: 'visible', timeout: 5000 });
  }

  // ── ImportAlert helpers ────────────────────────────────────────────────────

  async openImportAlert() {
    testLogger.info('Opening Import Alert page');
    await this.page.locator(this.alertImportBtn).waitFor({ state: 'visible', timeout: 10000 });
    await this.page.locator(this.alertImportBtn).click();
    // Wait for the BaseImport component to render the import button
    await this.page.locator(this.alertImportJsonBtn).waitFor({ state: 'visible', timeout: 10000 });
  }

  async clickAlertImportSubmit() {
    testLogger.info('Clicking Alert import submit button');
    await this.page.locator(this.alertImportJsonBtn).click();
  }

  async expectEmptyAlertImportRefused() {
    await this.expectEmptyImportRefused(this.alertImportJsonBtn, this.alertImportNothingMessage);
  }

  async switchToAlertFileTab() {
    testLogger.info('Switching to file import tab (Alert)');
    await this.page.locator(this.alertImportJsonFileTab).click();
    await this.page.locator(this.alertImportFileInput).waitFor({ state: 'visible', timeout: 5000 });
  }

  // ── ImportDestination helpers ──────────────────────────────────────────────

  async openImportDestination() {
    testLogger.info('Opening Import Destination page');
    await this.page.locator(this.destinationImportBtn).waitFor({ state: 'visible', timeout: 10000 });
    await this.page.locator(this.destinationImportBtn).click();
    await this.page.locator(this.destImportJsonBtn).waitFor({ state: 'visible', timeout: 10000 });
  }

  async clickDestinationImportSubmit() {
    testLogger.info('Clicking Destination import submit button');
    await this.page.locator(this.destImportJsonBtn).click();
  }

  async expectEmptyDestinationImportRefused() {
    await this.expectEmptyImportRefused(this.destImportJsonBtn);
  }

  async switchToDestinationFileTab() {
    testLogger.info('Switching to file import tab (Destination)');
    await this.page.locator(this.destImportJsonFileTab).click();
    await this.page.locator(this.destImportFileInput).waitFor({ state: 'visible', timeout: 5000 });
  }

  /**
   * BaseImport disables Import only mid-import, so an empty editor or file tab is refused on click:
   * en-US alerts.import.nothingToImport for alerts, alert_destinations.import.jsonStringEmpty for destinations.
   */
  async expectEmptyImportRefused(importBtnSelector, message = this.importJsonEmptyMessage) {
    const importBtn = this.page.locator(importBtnSelector);
    await expect(importBtn).toBeEnabled();
    await importBtn.click();
    await expect(
      this.page.locator(this.toastError).filter({ hasText: message }).first(),
    ).toBeVisible({ timeout: 8000 });
    // The refusal resets BaseImport's importing flag and stays on the import page.
    await expect(importBtn).toBeEnabled();
  }

  // ── Locator getters ────────────────────────────────────────────────────────

  getDestNameErrorLocator()           { return this.page.locator(this.destNameError); }
  getDestUrlErrorLocator()            { return this.page.locator(this.destUrlError); }
  getDestTemplateSelectErrorLocator() { return this.page.locator(this.destTemplateSelectError); }
  getDestNameInputFieldLocator()      { return this.page.locator(this.destNameInputField); }
  getSlackWebhookErrorLocator()       { return this.page.locator(this.slackWebhookError); }
  getTemplateNameErrorLocator()       { return this.page.locator(this.templateNameError); }
  getToastSuccessLocator()            { return this.page.locator(this.toastSuccess); }
  getToastErrorLocator()              { return this.page.locator(this.toastError); }
  getAlertImportJsonBtnLocator()      { return this.page.locator(this.alertImportJsonBtn); }
  getDestImportJsonBtnLocator()       { return this.page.locator(this.destImportJsonBtn); }

  // ── AlertSettings locator getters ────────────────────────────────────────
  getAlertSettingsSilenceDurationLocator() { return this.page.locator(this.alertSettingsSilenceDuration); }
  getAlertSettingsSilenceErrorLocator()    { return this.page.locator(this.alertSettingsSilenceError); }
  getAlertRefreshDestinationsBtnLocator()  { return this.page.locator(this.alertRefreshDestinationsBtn); }

  // ── QueryConfig locator getters ───────────────────────────────────────────
  getQueryModeCustomTabLocator()           { return this.page.locator(this.queryModeCustomTab); }
  getQueryModeSqlTabLocator()              { return this.page.locator(this.queryModeSqlTab); }
  getQueryModePromqlTabLocator()           { return this.page.locator(this.queryModePromqlTab); }
  getAlertTriggerOperatorSelectLocator()   { return this.page.locator(this.alertTriggerOperatorSelect); }
  getAlertTriggerThresholdInputLocator()   { return this.page.locator(this.alertTriggerThresholdInput); }
  getAlertTriggerThresholdErrorLocator()   { return this.page.locator(this.alertTriggerThresholdError); }

  // ── Alert wizard step 1 stream selector getters ───────────────────────────
  getWizardStreamTypeDropdownLocator()     { return this.page.locator(this.wizardStreamTypeDropdown); }
  getWizardStreamNameDropdownLocator()     { return this.page.locator(this.wizardStreamNameDropdown); }
  getWizardStreamTypeTriggerLocator()      { return this.page.locator(this.wizardStreamTypeTrigger); }
  getWizardStreamNameTriggerLocator()      { return this.page.locator(this.wizardStreamNameTrigger); }
  getAlertQueryEditorLocator()             { return this.page.locator(this.alertQueryEditor); }

  // ── Condition builder getters ─────────────────────────────────────────────
  async clickAlertSubmit()                     { await this.page.locator(this.alertSubmitBtn).click(); }

  /** Clicks submit and resolves with the v2 alert-create response it fires. */
  async submitAlertAndWaitForSave() {
    const saved = this.page.waitForResponse(
      (r) => /\/api\/v2\/[^/]+\/alerts(\?|$)/.test(r.url()) && r.request().method() === 'POST',
      { timeout: 30000 },
    );
    await this.clickAlertSubmit();
    return saved;
  }
  getConditionsErrorLocator()                  { return this.page.locator(this.conditionsError); }

  /**
   * Builds a condition on the `position`-th listed column through the builder's picker.
   */
  async addFilterCondition(position = 0, operator = '=', value = 'e2e') {
    testLogger.info('Adding a condition through the condition builder', { position, operator });
    // A text field: a number field refuses text such as 'e2e' for `=`.
    await goToAlertSection(this.page, 'watch');
    await expectAlertFilterBuilder(this.page);
    await this.conditions.addConditionOnListedField(position, operator, value, { type: 'Text' });
  }

  // ── Alert wizard helpers ───────────────────────────────────────────────────

  /** Navigates to the Alerts list and opens the blank form through the starter menu. */
  async openAddAlertWizard() {
    testLogger.info('Opening the new alert form');
    await this.navigateToAlertsList();
    await openNewAlertForm(this.page);
  }

  /** No wizard Next any more: Build It Myself swaps the "Count events" sentence for the mode, filter and threshold rows. */
  async clickWizardNext() {
    testLogger.info('Opening Build It Myself (no wizard Next button)');
    await openAlertBuilder(this.page);
    await expectAlertFilterBuilder(this.page);
  }

  /** Cooldown ("Notify at most every") and the other scheduled extras sit in section 2's folded optional settings. */
  async openOptionalConditionSettings() {
    await expandOptionalSettings(this.page, 'condition');
  }

  /**
   * Switches the AND/OR in front of the second condition line.
   */
  async clickFilterConditionToggleOperator() {
    testLogger.info('Clicking the AND/OR connector of the second condition');
    await this.conditions.toggleConnector('1');
  }

  async selectWizardStreamType(typeLabel) {
    testLogger.info('Selecting alert wizard stream type: ' + typeLabel);
    // streamTypes are the lowercase values logs/metrics/traces (AddAlert.vue)
    const value = typeLabel.trim().toLowerCase();
    await selectAlertStreamType(this.page, value);
  }

  async selectWizardStreamName(streamName) {
    testLogger.info('Selecting alert wizard stream name: ' + streamName);
    await selectAlertStreamName(this.page, streamName);
  }

  /**
   * Opens the builder's field picker for a new condition.
   */
  /**
   * The alert builder is horizontal since 48e220f385 (QueryConfig layout="horizontal"), so an empty rule is the
   * bar input alone: no Where row, no condition token and no Clear.
   */
  async expectEmptyConditionBuilder() {
    await goToAlertSection(this.page, 'watch');
    await expect(this.conditions.root).toBeVisible();
    await expect(this.conditions.chips).toHaveCount(0);
    await expect(this.page.locator(this.conditionsClear)).toHaveCount(0);
    await expect(this.page.locator(this.conditionsEmptyRow)).toHaveCount(0);
    await expect(this.conditions.barInput).toBeVisible();
    await expect(this.conditions.barInput).toBeEnabled();
  }

  /** The picker the bar input opened lists the stream's fields. */
  async expectFieldPickerListsFields() {
    await expect(this.conditions.suggestList).toBeVisible();
    await expect(this.page.locator(this.conditionsFieldRows).first()).toBeVisible();
  }

  async openFilterConditionColumnPopover() {
    testLogger.info('Opening the condition builder field picker');
    await goToAlertSection(this.page, 'watch');
    await expectAlertFilterBuilder(this.page);
    await this.conditions.openNewCondition();
  }
}

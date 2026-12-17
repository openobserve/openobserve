/**
 * AlertCreationWizard - Handles all alert creation workflows
 *
 * This module contains methods for creating different types of alerts:
 * - Real-time alerts with conditions
 * - Scheduled alerts with SQL/PromQL queries
 * - Multi-condition alerts with AND/OR logic
 *
 * Every flow opens the blank form through the list's starter menu, names the alert in the header,
 * and picks exactly the requested stream and destination; nothing falls back to "the first one".
 */

import { expect } from '@playwright/test';
import testLogger from '../../playwright-tests/utils/test-logger.js';
import MonacoEditorHelper from '../../playwright-tests/utils/MonacoEditorHelper.js';
import { openOSelectDropdown } from './oselectHelpers.js';
import { FilterBuilderDriver } from '../generalPages/filterBuilderPage.js';
import { discardEditorDraftIfAsked } from './editorDraftHelpers.js';
import {
    expandOptionalSettings,
    fillAlertName,
    goToAlertSection,
    openAlertAdvancedTab,
    openAlertBuilder,
    openAlertRulesTab,
    openNewAlertForm,
    pickAlertDestination,
    selectAlertKind,
    selectAlertStreamName,
    selectAlertStreamType,
    settleIntoView,
} from './alertSectionHelpers.js';

const SILENCE_INPUT = '[data-test="alert-settings-silence-duration-input-field"]';
const PERIOD_INPUT = '[data-test="alert-settings-period-input-field"]';
const MEASURE_ROW = '[data-test="alert-condition-measure"]';
const THRESHOLD_ROW_LOGS = '[data-test="alert-if-row-logs"]';
const GROUP_BY_PICKER = '[data-test="alert-group-by-picker"]';
const QUERY_EDITOR_DIALOG = '[data-test="query-editor-dialog"]';
const ALERT_TYPE_VALUES = {
    Scheduled: 'false',
    'Real-time': 'true',
    Realtime: 'true',
    Anomaly: 'anomaly',
    'Anomaly Detection': 'anomaly',
    Composite: 'composite',
};

export class AlertCreationWizard {
    constructor(page, commonActions, locators) {
        this.page = page;
        this.commonActions = commonActions;
        this.locators = locators;
        this.currentAlertName = '';
        this.conditions = new FilterBuilderDriver(page, 'alert-conditions');
    }

    /** Names the alert through the header's inline edit. */
    async fillAlertNameField(name) {
        await fillAlertName(this.page, name);
    }

    /** Picks the stream by its exact name; a stream that never lists fails instead of picking another. */
    async selectStreamByName(streamName) {
        await selectAlertStreamName(this.page, streamName);
    }

    /** Opens the blank form through the starter, names it, and picks the stream type and stream. */
    async _startAlert(alertName, streamType, streamName) {
        this.currentAlertName = alertName;
        await openNewAlertForm(this.page);
        await this.fillAlertNameField(alertName);
        await selectAlertStreamType(this.page, streamType);
        await this.selectStreamByName(streamName);
        testLogger.info('Alert setup complete', { alertName, streamType, streamName });
    }

    /** Realtime keeps "Notify at most every" in section 3; scheduled folds it into section 2's optional settings. */
    async _setSilenceMinutes(minutes, { realtime }) {
        if (realtime) await goToAlertSection(this.page, 'notify');
        else await expandOptionalSettings(this.page, 'condition');
        const silence = this.page.locator(SILENCE_INPUT).first();
        await expect(silence).toBeVisible({ timeout: 10000 });
        await silence.fill(String(minutes));
        await expect(silence).toHaveValue(String(minutes));
    }

    /** Saves and proves it landed: the create request returns 2xx and the success toast shows. */
    async _saveAndConfirm(alertName) {
        const saved = this.page.waitForResponse(
            (r) => /\/api\/v2\/[^/]+\/alerts(\?|$)/.test(r.url()) && r.request().method() === 'POST',
            { timeout: 45000 },
        );
        const submit = this.page.locator(this.locators.alertSubmitButton).first();
        await expect(submit).toBeEnabled({ timeout: 15000 });
        await submit.click();
        const response = await saved;
        expect(response.ok(), `alert save failed: ${response.status()} ${await response.text()}`).toBeTruthy();
        await expect(
            this.page
                .locator('[data-test="o-toast-message"]')
                .filter({ hasText: this.locators.alertSuccessMessage })
                .first(),
        ).toBeVisible({ timeout: 30000 });
        testLogger.info('Alert saved', { alertName });
    }

    /** Opens the full query editor drawer from the SQL or PromQL mode row. */
    async _openQueryEditor() {
        const viewEditorBtn = this.page.locator(this.locators.viewEditorButton);
        await expect(viewEditorBtn).toBeVisible({ timeout: 10000 });
        await viewEditorBtn.click();
        await expect(this.page.locator(QUERY_EDITOR_DIALOG)).toBeVisible({ timeout: 15000 });
    }

    /** Runs the editor's query, then closes the drawer through its back arrow. */
    async _runAndCloseQueryEditor() {
        const dialog = this.page.locator(QUERY_EDITOR_DIALOG);
        await this.page.locator(this.locators.runQueryButton).click();
        await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
        await dialog.locator('[data-test="add-alert-back-btn"]').first().click();
        await expect(this.page.locator(`${QUERY_EDITOR_DIALOG}[data-state="open"]`)).toHaveCount(0, { timeout: 15000 });
    }

    /**
     * Create a real-time alert with one condition on `column`.
     * @param {string} streamName - Name of the stream
     * @param {string} column - Column name for condition
     * @param {string} value - Value for condition
     * @param {string} destinationName - Name of the destination
     * @param {string} randomValue - Random string for unique naming
     */
    async createAlert(streamName, column, value, destinationName, randomValue) {
        const randomAlertName = 'Automation_Alert_' + randomValue;
        await this._startAlert(randomAlertName, 'logs', streamName);
        await this._selectAlertType('Real-time');
        // The default "Each event" sentence hides the filter builder; Build It Myself shows it.
        await openAlertBuilder(this.page);

        await goToAlertSection(this.page, 'watch');
        await this.conditions.addCondition(column, 'Contains', value);

        await this._setSilenceMinutes(0, { realtime: true });
        await pickAlertDestination(this.page, destinationName);
        await this._saveAndConfirm(randomAlertName);
        return randomAlertName;
    }

    /**
     * Create a real-time alert on the first column the builder lists.
     * @param {string} streamName - Name of the stream
     * @param {string} destinationName - Name of the destination
     * @param {string} randomValue - Random string for unique naming
     */
    async createAlertWithDefaults(streamName, destinationName, randomValue) {
        const randomAlertName = 'Automation_Alert_' + randomValue;
        await this._startAlert(randomAlertName, 'logs', streamName);
        await this._selectAlertType('Real-time');
        // The default "Each event" sentence hides the filter builder; Build It Myself shows it.
        await openAlertBuilder(this.page);

        await goToAlertSection(this.page, 'watch');
        await this.conditions.addConditionOnListedField(0, 'Contains', 'test');

        await this._setSilenceMinutes(0, { realtime: true });
        await pickAlertDestination(this.page, destinationName);
        await this._saveAndConfirm(randomAlertName);
        return randomAlertName;
    }

    /** After a save the editor closes back onto the folder's list, which shows the new row. */
    async _expectBackOnList(alertName) {
        const createdAlertRow = this.page
            .locator('[data-test="alert-list-table"] tbody tr')
            .filter({ hasText: alertName })
            .first();
        await expect(createdAlertRow).toBeVisible({ timeout: 30000 });
    }

    /**
     * Create a scheduled alert with an SQL query and a ">= 1" threshold over 15 minutes.
     * @param {string} streamName - Name of the stream
     * @param {string} destinationName - Name of the destination
     * @param {string} randomValue - Random string for unique naming
     * @param {string} [sqlQuery] - SQL to save the alert on; defaults to the e2e_automate query
     */
    async createScheduledAlertWithSQL(streamName, destinationName, randomValue, sqlQuery = null) {
        const randomAlertName = 'auto_scheduled_alert_' + randomValue;
        await this._startAlert(randomAlertName, 'logs', streamName);
        await this._selectAlertType('Scheduled');

        // The default "Count events" sentence hides the mode row; Build It Myself shows it.
        await openAlertBuilder(this.page);
        const sqlTab = this.page.locator('[data-test="query-mode-sql"]');
        await expect(sqlTab).toBeVisible({ timeout: 10000 });
        await sqlTab.click();
        await expect(sqlTab).toHaveAttribute('data-state', 'on', { timeout: 5000 });

        await this._openQueryEditor();
        await this._replaceSqlEditorQuery(sqlQuery || 'SELECT kubernetes_labels_name FROM "e2e_automate" where kubernetes_labels_name = \'ziox-querier\'');
        await this._runAndCloseQueryEditor();

        const thresholdOperatorSelect = this.page.locator('[data-test="alert-trigger-operator-select"]').first();
        await settleIntoView(this.page, thresholdOperatorSelect);
        await openOSelectDropdown(this.page, thresholdOperatorSelect);
        await this.page.locator('[data-test="alert-trigger-operator-select-option"][data-test-value=">="]').first().click();
        await expect(thresholdOperatorSelect.locator('[data-test$="-trigger"]').first())
            .toHaveAttribute('data-test-selected-value', '>=', { timeout: 5000 });

        const thresholdInput = this.page.locator('[data-test="alert-trigger-threshold-input-field"]').first();
        await expect(thresholdInput).toBeVisible({ timeout: 5000 });
        await thresholdInput.fill('1');

        // Saved with period=15, so the 15-minute window is asserted on the alert, not left at the default 10.
        const periodInput = this.page.locator(PERIOD_INPUT).first();
        await expect(periodInput).toBeVisible({ timeout: 5000 });
        await periodInput.fill('15');
        await expect(periodInput).toHaveValue('15');

        await pickAlertDestination(this.page, destinationName);
        await this._saveAndConfirm(randomAlertName);
        await this._expectBackOnList(randomAlertName);
        testLogger.info('Successfully created scheduled alert', { alertName: randomAlertName });
        return randomAlertName;
    }

    /**
     * Create a real-time alert with two conditions joined by AND.
     * @param {string} streamName - Name of the stream
     * @param {string} destinationName - Name of the destination
     * @param {string} randomValue - Random string for unique naming
     */
    async createAlertWithMultipleConditions(streamName, destinationName, randomValue) {
        const randomAlertName = 'auto_multicond_alert_' + randomValue;
        await this._startAlert(randomAlertName, 'logs', streamName);
        await this._selectAlertType('Real-time');
        // The default "Each event" sentence hides the filter builder; Build It Myself shows it.
        await openAlertBuilder(this.page);

        // 'test' and 'validation' match the log field of the ingested validation data.
        await goToAlertSection(this.page, 'watch');
        await this.conditions.addConditionOnListedField(0, 'Contains', 'test');
        await this.conditions.addConditionOnListedField(1, 'Contains', 'validation');
        await this.conditions.expectConnector('1', 'AND');
        testLogger.info('Verified AND operator between conditions');

        await this._setSilenceMinutes(0, { realtime: true });
        await pickAlertDestination(this.page, destinationName);
        await this._saveAndConfirm(randomAlertName);
        return randomAlertName;
    }

    /**
     * Test condition operator toggle (AND to OR) during alert creation
     * @param {string} streamName - Name of the stream
     * @param {string} randomValue - Random string for unique naming
     * @returns {Object} Result with toggleSuccessful and message
     */
    async testConditionOperatorToggle(streamName, randomValue) {
        await this._startAlert('auto_toggle_test_' + randomValue, 'logs', streamName);
        await this._selectAlertType('Real-time');
        // The default "Each event" sentence hides the filter builder; Build It Myself shows it.
        await openAlertBuilder(this.page);

        await goToAlertSection(this.page, 'watch');
        await this.conditions.addConditionOnListedField(0, 'Contains', 'test');
        await this.conditions.addConditionOnListedField(1, 'Contains', 'validation');
        await this.conditions.expectConnector('1', 'AND');

        await this.conditions.toggleConnector('1');
        const toggleSuccessful = (await this.conditions.connectors.first().textContent())?.trim() === 'OR';
        const message = toggleSuccessful
            ? 'Successfully toggled from AND to OR via the connector chip'
            : 'Connector chip did not switch to OR';
        testLogger.info(message);

        await this.page.locator(this.locators.alertBackButton).click();
        await discardEditorDraftIfAsked(this.page);
        await expect(this.page.locator('[data-test="add-alert-sections"]')).toHaveCount(0, { timeout: 15000 });

        return { toggleSuccessful, message };
    }

    /**
     * Add a condition group (AND/OR) to the open builder
     */
    async addConditionGroup() {
        await goToAlertSection(this.page, 'watch');
        await this.conditions.addGroup();
        testLogger.info('Added condition group');
    }

    /**
     * Toggle the AND/OR operator for conditions
     */
    async toggleConditionOperator() {
        await this.conditions.toggleConnector('1');
        testLogger.info('Toggled condition operator');
    }

    /**
     * Delete a specific condition by index
     * @param {number} index - Index of the condition to delete (0-based)
     */
    async deleteCondition(index = 0) {
        await this.conditions.removeChipAt(index);
        testLogger.info('Deleted condition', { index });
    }

    getCurrentAlertName() {
        return this.currentAlertName;
    }

    /** One type tab per kind (add-alert-type-tab-<false|true|anomaly|composite>). */
    async _selectAlertType(typeName) {
        const value = ALERT_TYPE_VALUES[typeName] ?? typeName.toLowerCase();
        await selectAlertKind(this.page, value);
    }

    /** "Advanced" opens the Advanced tab; every other old tab name is the Alert Rules tab. */
    async _switchToTab(tabName) {
        if (String(tabName).toLowerCase() === 'advanced') await openAlertAdvancedTab(this.page);
        else await openAlertRulesTab(this.page);
        testLogger.info('Switched editor tab', { tabName });
    }

    async _switchToAdvancedTab() {
        await this._switchToTab('Advanced');
    }

    async _switchToAlertRulesTab() {
        await this._switchToTab('Alert Rules');
    }

    async _replaceSqlEditorQuery(query) {
        const monacoEditor = this.page.locator(this.locators.sqlEditorDialog).locator('.monaco-editor').last();
        await monacoEditor.waitFor({ state: 'visible', timeout: 30000 });
        // The dialog pre-fills `SELECT * FROM "<stream>"` once the stream loads; typing over a late pre-fill glues both into invalid SQL.
        await new MonacoEditorHelper(this.page).setContentVerified(monacoEditor, query, 30000);
        testLogger.info('Entered SQL query', { query });
    }

    /** Picks an option of an unlabelled OSelect (its trigger) by value; the listbox renders at the page root. */
    async _pickUnlabelledOption(trigger, value) {
        await settleIntoView(this.page, trigger);
        await trigger.click();
        const option = this.page.locator(`[role="option"][data-test-value="${value}"]`).first();
        await expect(option).toBeVisible({ timeout: 10000 });
        await option.click();
    }

    /**
     * Create a scheduled alert that counts a field per group (Builder mode with a measure and Per).
     * @param {string} streamName - Name of the log stream
     * @param {string} destinationName - Name of the destination
     * @param {string} randomValue - Random string for unique naming
     */
    async createScheduledAlertWithAggregation(streamName, destinationName, randomValue) {
        const randomAlertName = 'auto_agg_alert_' + randomValue;
        await this._startAlert(randomAlertName, 'logs', streamName);
        await this._selectAlertType('Scheduled');

        await openAlertBuilder(this.page);
        // A string column avoids type_coercion errors ("Contains" on an Int64 column like _timestamp fails in DataFusion).
        await this.conditions.addCondition('level', 'Contains', 'test');

        const measure = this.page.locator(MEASURE_ROW).first();
        await expect(measure).toBeVisible({ timeout: 10000 });
        await this._pickUnlabelledOption(measure.locator('button[type="button"]').first(), 'count');
        // A measure needs its field, or Save stops on "Column is required when using an aggregate function".
        const fieldTrigger = measure.locator('button[type="button"]').nth(1);
        await settleIntoView(this.page, fieldTrigger);
        await fieldTrigger.click();
        const firstField = this.page.locator('[role="listbox"] [role="option"]').first();
        await expect(firstField).toBeVisible({ timeout: 10000 });
        await firstField.click();

        const groupBy = this.page.locator(GROUP_BY_PICKER).first();
        await openOSelectDropdown(this.page, groupBy);
        const firstGroup = this.page.locator('[data-test="alert-group-by-picker-option"]').first();
        await expect(firstGroup).toBeVisible({ timeout: 10000 });
        await firstGroup.click();
        await this.page.keyboard.press('Escape');
        await expect(groupBy.locator('[data-test="alert-group-by-picker-trigger"]'))
            .not.toHaveAttribute('data-test-selected-value', '', { timeout: 5000 });

        const havingValue = this.page.locator(`${THRESHOLD_ROW_LOGS} input[type="number"]`).first();
        await expect(havingValue).toBeVisible({ timeout: 10000 });
        await havingValue.fill('1');

        const periodInput = this.page.locator(PERIOD_INPUT).first();
        await expect(periodInput).toBeVisible({ timeout: 5000 });
        await periodInput.fill('15');

        await pickAlertDestination(this.page, destinationName);
        await this._saveAndConfirm(randomAlertName);
        return randomAlertName;
    }

    /**
     * Create a scheduled alert with PromQL query for metrics streams
     * This tests the fix for bug #9967 - cannot save alert when selecting PromQL mode
     *
     * @param {string} metricsStreamName - Name of the metrics stream (e.g., 'e2e_test_cpu_usage')
     * @param {string} promqlQuery - PromQL query string (e.g., 'e2e_test_cpu_usage')
     * @param {string} destinationName - Name of the destination
     * @param {string} randomValue - Random string for unique naming
     * @param {Object} promqlCondition - PromQL condition config
     * @param {string} [promqlCondition.operator='>='] - Operator for promql condition
     * @param {number} [promqlCondition.value=1] - Value for promql condition
     */
    async createScheduledAlertWithPromQL(metricsStreamName, promqlQuery, destinationName, randomValue, promqlCondition = {}) {
        const randomAlertName = 'auto_promql_alert_' + randomValue;
        const operator = promqlCondition.operator || '>=';
        const conditionValue = promqlCondition.value !== undefined ? promqlCondition.value : 1;

        // Must be metrics: the PromQL mode only exists for metrics streams.
        await this._startAlert(randomAlertName, 'metrics', metricsStreamName);
        await this._selectAlertType('Scheduled');

        await openAlertBuilder(this.page);
        const promqlTab = this.page.locator('[data-test="query-mode-promql"]');
        await expect(promqlTab).toBeVisible({ timeout: 10000 });
        await promqlTab.click();
        await expect(promqlTab).toHaveAttribute('data-state', 'on', { timeout: 5000 });

        await this._openQueryEditor();
        const monacoEditor = this.page.locator(this.locators.promqlEditorDialog).locator('.monaco-editor').last();
        await monacoEditor.waitFor({ state: 'visible', timeout: 30000 });
        await new MonacoEditorHelper(this.page).setContentVerified(monacoEditor, promqlQuery, 30000);
        await this._runAndCloseQueryEditor();

        const operatorSelect = this.page.locator('[data-test="alert-threshold-operator-select"]').first();
        await expect(operatorSelect).toBeVisible({ timeout: 10000 });
        await settleIntoView(this.page, operatorSelect);
        await openOSelectDropdown(this.page, operatorSelect);
        await this.page.locator(`[data-test="alert-threshold-operator-select-option"][data-test-value="${operator}"]`).first().click();
        await expect(operatorSelect.locator('[data-test$="-trigger"]').first())
            .toHaveAttribute('data-test-selected-value', operator, { timeout: 5000 });

        const valueInput = this.page.locator('[data-test="alert-threshold-value-input-field"]').first();
        await expect(valueInput).toBeVisible({ timeout: 5000 });
        await valueInput.fill(String(conditionValue));
        testLogger.info('Set PromQL condition', { operator, value: conditionValue });

        const periodInput = this.page.locator(PERIOD_INPUT).first();
        await expect(periodInput).toBeVisible({ timeout: 5000 });
        await periodInput.fill('15');

        await pickAlertDestination(this.page, destinationName);
        await this._saveAndConfirm(randomAlertName);
        return randomAlertName;
    }
}

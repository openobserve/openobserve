// Copyright 2026 OpenObserve Inc.

/**
 * The sectioned Add Alert form (openobserve#17703): the three sections, the intent chips and their
 * sentence, Show SQL, the schedule gap note, Would Have Fired, Test it, the in-form library drawer,
 * the draft dialogs, Edit JSON and the "?" shortcuts. Saved state is read back through the API.
 */

import { expect } from '@playwright/test';
const testLogger = require('../../playwright-tests/utils/test-logger.js');
const { getOrgIdentifier } = require('../../playwright-tests/utils/cloud-auth.js');
const { readAlert } = require('../../playwright-tests/utils/alert-form-fixtures.js');
const MonacoEditorHelper = require('../../playwright-tests/utils/MonacoEditorHelper.js');
const { FilterBuilderDriver } = require('../generalPages/filterBuilderPage.js');
import { selectOSelectOption } from './oselectHelpers.js';
import { clearEditorDrafts } from './editorDraftHelpers.js';
import {
    ALERT_FORM,
    fillAlertName,
    goToAlertSection,
    openAlertBuilder,
    openNewAlertForm,
    pickAlertDestination,
    expectNoAlertSaveWithin,
    isAlertSaveRequest,
    readAlertName,
    selectAlertStreamName,
    selectAlertStreamType,
    settleIntoView,
    waitForAlertForm,
    watchAlertSaves,
} from './alertSectionHelpers.js';

const EVALUATE_URL = /\/api\/v2\/[^/]+\/alerts\/evaluate(\?|$)/;

export class AlertFormSectionsPage {
    constructor(page) {
        this.page = page;
        this.conditions = new FilterBuilderDriver(page, 'alert-conditions');
        this.l = {
            formBody: '[data-test="add-alert-form-body"]',
            sectionLocked: (id) => `[data-test="add-alert-section-${id}-locked"]`,
            sectionTitle: (id) => `[data-test="add-alert-section-${id}-title"]`,
            chip: (id) => `[data-test="add-alert-intent-${id}"]`,
            sentence: '[data-test="add-alert-intent-sentence"]',
            slotField: '[data-test="add-alert-intent-slot-field"]',
            slotFieldTrigger: '[data-test="add-alert-intent-slot-field-trigger"]',
            slotValueTrigger: '[data-test="add-alert-intent-slot-value-trigger"]',
            slotMeasure: '[data-test="add-alert-intent-slot-measure"]',
            slotMeasureTrigger: '[data-test="add-alert-intent-slot-measure-trigger"]',
            slotThreshold: '[data-test="add-alert-intent-slot-threshold-input-field"]',
            thresholdWaits: '[data-test="add-alert-intent-threshold-waits"]',
            showSqlToggle: '[data-test="add-alert-show-sql-toggle"]',
            sqlPreview: '[data-test="add-alert-sql-preview"]',
            builderThreshold: '[data-test="alert-trigger-threshold-input-field"]',
            lookBack: '[data-test="alert-settings-period-input-field"]',
            checkEvery: '[data-test="alert-check-every-input-field"]',
            gapNote: '[data-test="alert-check-every-gap"]',
            gapNoteText: '[data-test="alert-check-every-gap-text"]',
            gapNoteAction: '[data-test="alert-check-every-gap-action"]',
            backtest: '[data-test="add-alert-backtest"]',
            backtestResult: '[data-test="add-alert-backtest-result-text"]',
            testIt: '[data-test="alert-preview-test-it"]',
            testRun: '[data-test="alert-test-run"]',
            testRunSummary: '[data-test="alert-test-run-summary"]',
            testRunFailed: '[data-test="alert-test-run-failed"]',
            saveReasonLink: '[data-test="add-alert-save-reason-link"]',
            folderTrigger: '[data-test="add-alert-header-folder-select"] [data-test="inline-select-folder-dropdown-trigger"]',
            libraryLink: '[data-test="add-alert-library-link"]',
            libraryDrawer: '[data-test="add-alert-library-drawer"]',
            libraryRows: '[data-test="alert-starter-library-rows"] [role="listitem"]',
            libraryTotal: '[data-test="alert-starter-library-total"]',
            libraryFallback: '[data-test="alert-starter-library-scope-fallback"]',
            libraryRowOpen: (id) => `[data-test="alert-starter-library-row-open-${id}"]`,
            libraryDetail: '[data-test="alert-starter-library-detail"]',
            libraryApply: '[data-test="alert-starter-library-detail-apply"]',
            leaveDialog: '[data-test="editor-draft-leave-dialog"]',
            leaveKeep: '[data-test="editor-draft-leave-dialog"] [data-test="o-dialog-secondary-btn"]',
            leaveClose: '[data-test="editor-draft-leave-dialog"] [data-test="o-dialog-close-btn"]',
            restoreDialog: '[data-test="editor-draft-restore-dialog"]',
            restoreContinue: '[data-test="editor-draft-restore-dialog"] [data-test="editor-draft-continue"]',
            moreBtn: '[data-test="add-alert-more-btn"]',
            moreEditJson: '[data-test="add-alert-more-edit-json"]',
            jsonDrawer: '[data-test="add-alert-json-editor-drawer"]',
            jsonEditor: '[data-test="add-alert-json-editor-drawer"] [data-test="common-json-editor"]',
            jsonEditorMonaco: '[data-test="add-alert-json-editor-drawer"] [data-test="common-json-editor"] .monaco-editor',
            jsonSave: '[data-test="json-editor-save"]',
            querySqlTab: '[data-test="query-mode-sql"]',
            inlineSqlEditor: '#alert-inline-sql-editor-sql',
            cheatsheet: '[data-test="shortcut-cheatsheet-dialog"]',
            cheatsheetRow: (id) => `[data-test="shortcut-cheatsheet-row-${id}"]`,
            commandPalette: '[data-test="command-palette"]',
            orgMenuList: '[data-test="organization-menu-list"]',
        };
    }

    // ── Navigation ──────────────────────────────────────────────────────────

    /** The folder's alert list, then its Add button and the starter's "Create from scratch" row. */
    async openNewFormFromList(folder = 'default') {
        await this.page.goto(`/web/alerts?org_identifier=${getOrgIdentifier()}&folder=${folder}`);
        await clearEditorDrafts(this.page);
        await openNewAlertForm(this.page);
    }

    /** The /alerts/add route itself, which keeps the form mounted when a library alert is applied. */
    async openAddRoute(folder = 'default') {
        await this.page.goto(`/web/alerts/add?org_identifier=${getOrgIdentifier()}&folder=${folder}`);
        await clearEditorDrafts(this.page);
        await waitForAlertForm(this.page);
    }

    async openAnomalyAddRoute() {
        await this.page.goto(`/web/alerts/anomaly/add?org_identifier=${getOrgIdentifier()}&folder=default`);
        await clearEditorDrafts(this.page);
        await waitForAlertForm(this.page);
    }

    async openEditRoute(id, folder = 'default') {
        await this.page.goto(`/web/alerts/edit/${id}?org_identifier=${getOrgIdentifier()}&folder=${folder}`);
        await waitForAlertForm(this.page);
    }

    async nameAlert(name) {
        await fillAlertName(this.page, name);
    }

    async pickStream(streamType, streamName) {
        await selectAlertStreamType(this.page, streamType);
        await selectAlertStreamName(this.page, streamName);
    }

    async headerName() {
        return readAlertName(this.page);
    }

    /** The header name, retried while a prefill is still landing; a string matches whole, a RegExp as given. */
    async expectHeaderName(expected) {
        await expect(this.page.locator(ALERT_FORM.nameValue).first()).toHaveText(expected, { timeout: 30000 });
    }

    // ── Sections ────────────────────────────────────────────────────────────

    async expectSectionLocked(id, text) {
        await expect(this.page.locator(ALERT_FORM.section(id))).toHaveAttribute('data-locked', '', { timeout: 15000 });
        await expect(this.page.locator(this.l.sectionLocked(id))).toHaveText(text);
    }

    async expectSectionOpen(id, title) {
        await expect(this.page.locator(ALERT_FORM.section(id))).not.toHaveAttribute('data-locked', /.*/, { timeout: 15000 });
        await expect(this.page.locator(this.l.sectionLocked(id))).toHaveCount(0);
        await expect(this.page.locator(this.l.sectionTitle(id))).toHaveText(title);
    }

    // ── Intent chips and their sentence ─────────────────────────────────────

    /** Clicks a starter chip (countWhere, percentile) and waits until it reads as picked. */
    async pickIntent(id) {
        await goToAlertSection(this.page, 'watch');
        const chip = this.page.locator(this.l.chip(id));
        await expect(chip).toBeEnabled({ timeout: 30000 });
        await chip.click();
        await expect(chip).toHaveAttribute('aria-pressed', 'true', { timeout: 30000 });
        await expect(this.page.locator(this.l.sentence)).toBeVisible({ timeout: 15000 });
        testLogger.info('Picked intent chip', { id });
    }

    /** A new logs alert on `stream` with Count events where `field` is `value`, at `threshold`. */
    async openCountEventsForm(name, stream, { field, value, threshold }) {
        await this.openNewFormFromList();
        await this.nameAlert(name);
        await this.pickStream('logs', stream);
        await this.pickIntent('countWhere');
        await this.expectSentenceWhere(field, value);
        await this.setSentenceThreshold(threshold);
    }

    async expectIntentPressed(id, pressed) {
        await expect(this.page.locator(this.l.chip(id))).toHaveAttribute('aria-pressed', String(pressed), { timeout: 15000 });
    }

    /** The Where row's field and values as the sentence holds them. */
    async expectSentenceWhere(field, values) {
        await expect(this.page.locator(this.l.slotFieldTrigger)).toHaveAttribute('data-test-selected-value', field, { timeout: 30000 });
        await expect(this.page.locator(this.l.slotValueTrigger)).toHaveAttribute('data-test-selected-value', values, { timeout: 30000 });
    }

    async pickSentenceMeasure(field) {
        await selectOSelectOption(this.page, this.l.slotMeasure, field, { search: true });
        await expect(this.page.locator(this.l.slotMeasureTrigger)).toHaveAttribute('data-test-selected-value', field);
    }

    async setSentenceThreshold(value) {
        const input = this.page.locator(this.l.slotThreshold);
        await expect(input).toBeVisible({ timeout: 15000 });
        await input.fill(String(value));
        await expect(input).toHaveValue(String(value));
    }

    async expectThresholdWaits(text) {
        await expect(this.page.locator(this.l.thresholdWaits)).toHaveText(text, { timeout: 30000 });
    }

    // ── Show SQL ────────────────────────────────────────────────────────────

    /** Opens Show SQL if it is closed and returns the SQL once it names `stream`. */
    async shownSql(stream) {
        const toggle = this.page.locator(this.l.showSqlToggle).first();
        await expect(toggle).toBeVisible({ timeout: 15000 });
        if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
        await expect(toggle).toHaveAttribute('aria-expanded', 'true');
        const preview = this.page.locator(this.l.sqlPreview);
        await expect(preview).toContainText(`"${stream}"`, { timeout: 30000 });
        return ((await preview.textContent()) ?? '').replace(/\s+/g, ' ');
    }

    /** Polls Show SQL until it contains every `has` and none of `hasNot`; the SQL is regenerated after a debounce. */
    async expectShownSql(stream, { has = [], hasNot = [] }) {
        await expect
            .poll(async () => {
                const sql = await this.shownSql(stream);
                return has.every((s) => sql.includes(s)) && hasNot.every((s) => !sql.includes(s)) ? 'ok' : sql;
            }, { timeout: 30000, message: `Show SQL must contain ${JSON.stringify(has)} and not ${JSON.stringify(hasNot)}` })
            .toBe('ok');
    }

    // ── Build It Myself rows ────────────────────────────────────────────────

    async buildItMyself() {
        await openAlertBuilder(this.page);
    }

    async addBuilderCondition(field, operator, value) {
        await goToAlertSection(this.page, 'watch');
        await this.conditions.addCondition(field, operator, value);
        await this.conditions.expectChip(field, value);
    }

    async setBuilderThreshold(value) {
        const input = this.page.locator(this.l.builderThreshold).first();
        await settleIntoView(this.page, input);
        await input.fill(String(value));
        await expect(input).toHaveValue(String(value));
    }

    async expectBuilderChip(field, value) {
        await goToAlertSection(this.page, 'watch');
        await this.conditions.expectChip(field, value);
    }

    async expectBuilderThreshold(value) {
        await expect(this.page.locator(this.l.builderThreshold).first()).toHaveValue(String(value), { timeout: 15000 });
    }

    async setLookBackMinutes(minutes) {
        const input = this.page.locator(this.l.lookBack).first();
        await settleIntoView(this.page, input);
        await input.fill(String(minutes));
        await expect(input).toHaveValue(String(minutes));
    }

    async setCheckEveryMinutes(minutes) {
        await goToAlertSection(this.page, 'condition');
        const input = this.page.locator(this.l.checkEvery).first();
        await settleIntoView(this.page, input);
        await input.fill(String(minutes));
        await input.blur();
        await expect(input).toHaveValue(String(minutes));
    }

    async expectCheckEvery(minutes) {
        await expect(this.page.locator(this.l.checkEvery).first()).toHaveValue(String(minutes), { timeout: 10000 });
    }

    async expectGapNote(text, action) {
        await expect(this.page.locator(this.l.gapNoteText)).toHaveText(text, { timeout: 15000 });
        await expect(this.page.locator(this.l.gapNoteAction)).toHaveText(action);
    }

    async applyGapFix() {
        await this.page.locator(this.l.gapNoteAction).click();
        await expect(this.page.locator(this.l.gapNote)).toHaveCount(0, { timeout: 10000 });
    }

    // ── Notify and Save ─────────────────────────────────────────────────────

    async pickDestination(name) {
        await pickAlertDestination(this.page, name);
    }

    /** Saves a new alert and returns the create answer and the alert as stored (GET by the returned id). */
    async saveAndReadBack() {
        const created = this.page.waitForResponse((r) => isAlertSaveRequest(r.request()) && r.request().method() === 'POST', { timeout: 45000 });
        const submit = this.page.locator(ALERT_FORM.submit).first();
        await expect(submit).toBeEnabled({ timeout: 15000 });
        await submit.click();
        const response = await created;
        const text = await response.text();
        const answer = text.startsWith('{') ? JSON.parse(text) : null;
        expect(response.status(), `alert save answered ${response.status()}: ${JSON.stringify(answer)}`).toBe(200);
        expect(answer?.id, `the create answer must carry the new id: ${JSON.stringify(answer)}`).toBeTruthy();
        const stored = await readAlert(this.page, answer.id);
        expect(stored.status, `GET of the saved alert: ${stored.text}`).toBe(200);
        testLogger.info('Saved alert read back', { id: answer.id, name: stored.body.name });
        return { id: answer.id, url: response.url(), alert: stored.body };
    }

    /** Clicks Save on a form that must refuse it; no alert create or update may leave the page. */
    async clickSaveExpectingNoSave() {
        const saves = watchAlertSaves(this.page);
        await this.page.locator(ALERT_FORM.submit).first().click();
        await expect(this.page.locator(ALERT_FORM.saveReason)).toBeVisible({ timeout: 15000 });
        await expectNoAlertSaveWithin(this.page, saves);
    }

    async expectSaveBlocked(buttonText, reasonText) {
        await expect(this.page.locator(ALERT_FORM.submit).first()).toHaveText(buttonText, { timeout: 15000 });
        await expect(this.page.locator(ALERT_FORM.saveReason)).toHaveText(reasonText);
    }

    /** The reason link lands on the header Name control, which shows its required error (en-US alerts.nameRequired). */
    async followSaveReasonToName() {
        await this.page.locator(this.l.saveReasonLink).click();
        await expect(this.page.locator(ALERT_FORM.nameTrigger)).toBeFocused({ timeout: 10000 });
        await expect(this.page.locator(ALERT_FORM.nameError)).toHaveText('Alert name is required.');
    }

    async expectNoSaveIssues() {
        await expect(this.page.locator(ALERT_FORM.saveReason)).toHaveCount(0);
        await expect(this.page.locator(ALERT_FORM.submit)).not.toHaveText(/Fix \d+ issue/);
    }

    // ── Would Have Fired and Test it ────────────────────────────────────────

    /** Would Have Fired renders synchronously from the form, so its absence is read once the waits line shows. */
    async expectNoBacktest() {
        await expect(this.page.locator(this.l.backtest)).toHaveCount(0);
    }

    async expectBacktestVerdict(pattern) {
        await goToAlertSection(this.page, 'condition');
        await expect(this.page.locator(this.l.backtestResult)).toHaveText(pattern, { timeout: 60000 });
    }

    /** Runs Test it and returns the evaluate answer's status; the panel shows its summary line. */
    async runTestIt() {
        const testIt = this.page.locator(this.l.testIt);
        await expect(testIt).toBeEnabled({ timeout: 30000 });
        const evaluated = this.page.waitForResponse((r) => EVALUATE_URL.test(r.url()) && r.request().method() === 'POST', { timeout: 90000 });
        await testIt.click();
        const response = await evaluated;
        await expect(this.page.locator(this.l.testRun)).toBeVisible({ timeout: 15000 });
        return response.status();
    }

    async expectTestRunSummary(pattern) {
        await expect(this.page.locator(this.l.testRunFailed)).toHaveCount(0);
        await expect(this.page.locator(this.l.testRunSummary)).toHaveText(pattern, { timeout: 90000 });
    }

    // ── Library drawer ──────────────────────────────────────────────────────

    async expectLibraryButton(text) {
        await expect(this.page.locator(this.l.libraryLink)).toHaveText(text, { timeout: 30000 });
    }

    async openLibraryDrawer() {
        await this.page.locator(this.l.libraryLink).click();
        await expect(this.page.locator(this.l.libraryDrawer)).toBeVisible({ timeout: 15000 });
        await expect(this.page.locator(this.l.libraryTotal)).toBeVisible({ timeout: 30000 });
    }

    async expectLibraryRows(count) {
        await expect(this.page.locator(this.l.libraryRows)).toHaveCount(count, { timeout: 30000 });
    }

    async expectLibraryFallbackShown() {
        await expect(this.page.locator(this.l.libraryFallback)).toBeVisible({ timeout: 15000 });
    }

    async closeLibraryDrawer() {
        await this.page.keyboard.press('Escape');
        await expect(this.page.locator(this.l.libraryDrawer)).toBeHidden({ timeout: 10000 });
    }

    /** Opens a row's detail and presses Apply to Form. */
    async applyLibraryEntry(entryId) {
        await this.page.locator(this.l.libraryRowOpen(entryId)).click();
        await expect(this.page.locator(this.l.libraryDetail)).toBeVisible({ timeout: 15000 });
        await this.page.locator(this.l.libraryApply).click();
        testLogger.info('Applied library entry', { entryId });
    }

    async expectHeaderFolder(folderId) {
        await expect(this.page.locator(this.l.folderTrigger)).toHaveAttribute('data-test-selected-value', folderId, { timeout: 15000 });
    }

    async expectStreamPicked(streamType, streamName) {
        await expect(this.page.locator(ALERT_FORM.streamTypeTrigger).first()).toHaveAttribute('data-test-selected-value', streamType, { timeout: 30000 });
        await expect(this.page.locator(ALERT_FORM.streamNameTrigger).first()).toHaveAttribute('data-test-selected-value', streamName, { timeout: 30000 });
    }

    async expectAlertKind(value) {
        await expect(this.page.locator(ALERT_FORM.typeTab(value))).toHaveAttribute('data-state', 'on', { timeout: 15000 });
    }

    /** The SQL query mode holds `sql` in its inline editor (read from the Monaco model, not the painted lines). */
    async expectSqlQueryShown(sql) {
        await expect(this.page.locator(this.l.querySqlTab)).toHaveAttribute('data-state', 'on', { timeout: 30000 });
        const editor = this.page.locator(this.l.inlineSqlEditor);
        await expect(editor).toBeAttached({ timeout: 30000 });
        await expect
            .poll(() => editor.evaluate((node) => {
                const found = window.monaco?.editor?.getEditors?.().find((e) => node.contains(e.getContainerDomNode()));
                return found ? found.getValue().replace(/\s+/g, ' ') : '';
            }), { timeout: 30000 })
            .toContain(sql);
    }

    // ── Draft dialogs ───────────────────────────────────────────────────────

    async expectLeaveDialog() {
        await expect(this.page.locator(this.l.leaveDialog)).toBeVisible({ timeout: 15000 });
    }

    async keepDraftOnLeave() {
        await this.expectLeaveDialog();
        await expect(this.page.locator(this.l.leaveKeep)).toHaveText('Keep draft');
        await this.page.locator(this.l.leaveKeep).click();
        await expect(this.page.locator(this.l.leaveDialog)).toBeHidden({ timeout: 10000 });
    }

    /** Closing the leave dialog is Stay. */
    async stayOnLeave() {
        await this.expectLeaveDialog();
        await this.page.locator(this.l.leaveClose).click();
        await expect(this.page.locator(this.l.leaveDialog)).toBeHidden({ timeout: 10000 });
    }

    /** The restore dialog opens after the remount's draft check, so its absence is watched for `ms`. */
    async expectNoRestoreDialogFor(ms) {
        const appeared = await this.page
            .locator(this.l.restoreDialog)
            .waitFor({ state: 'visible', timeout: ms })
            .then(() => true, () => false);
        expect(appeared, 'the draft dialog must not come back').toBe(false);
    }

    /** Waits until this browser holds an alert draft whose JSON contains `text`. */
    async waitForStoredDraftContaining(text) {
        await expect
            .poll(() => this.page.evaluate((needle) => Object.keys(localStorage)
                .filter((key) => key.startsWith('o2_draft:'))
                .some((key) => (localStorage.getItem(key) ?? '').includes(needle)), text), { timeout: 20000 })
            .toBe(true);
    }

    async reloadAndContinueDraft() {
        await this.page.reload();
        await expect(this.page.locator(this.l.restoreDialog)).toBeVisible({ timeout: 30000 });
        await this.page.locator(this.l.restoreContinue).click();
        await expect(this.page.locator(this.l.restoreDialog)).toBeHidden({ timeout: 10000 });
        await waitForAlertForm(this.page);
    }

    // ── Edit JSON ───────────────────────────────────────────────────────────

    async openEditJson() {
        await this.page.locator(this.l.moreBtn).click();
        await this.page.locator(this.l.moreEditJson).click();
        await expect(this.page.locator(this.l.jsonDrawer)).toBeVisible({ timeout: 15000 });
        await expect(this.page.locator(this.l.jsonEditorMonaco).first()).toBeVisible({ timeout: 30000 });
    }

    /** The alert JSON as the editor holds it. */
    async editorJson() {
        const value = await this.page.locator(this.l.jsonEditor).first().evaluate((node) => {
            const editor = window.monaco?.editor?.getEditors?.().find((e) => node.contains(e.getDomNode()));
            return editor ? editor.getValue() : null;
        });
        expect(value, 'the Edit JSON editor must hold the alert').toBeTruthy();
        return JSON.parse(value);
    }

    async replaceEditorJson(json) {
        await new MonacoEditorHelper(this.page).setContentVerified(this.page.locator(this.l.jsonEditor).first(), JSON.stringify(json), 30000);
        // The editor hands its text to the drawer after a 300 ms debounce that shows nothing in the DOM; the PUT body is checked after.
        await this.page.waitForTimeout(500);
    }

    /** Saves the drawer; returns the PUT answer's status and text and the body the page sent. */
    async saveEditJson(alertId) {
        const put = this.page.waitForResponse(
            (r) => r.url().includes(`/alerts/${alertId}`) && r.request().method() === 'PUT',
            { timeout: 45000 },
        );
        await this.page.locator(this.l.jsonSave).click();
        const response = await put;
        return { status: response.status(), text: await response.text(), sent: response.request().postDataJSON() };
    }

    async expectBackOnAlertList() {
        await expect(this.page).toHaveURL(/\/web\/alerts\?/, { timeout: 30000 });
        await expect(this.page.locator(ALERT_FORM.sections)).toHaveCount(0, { timeout: 15000 });
    }

    // ── "?" shortcuts ───────────────────────────────────────────────────────

    /** The stream picker takes focus on a new form, so focus leaves it before a bare-key shortcut. */
    async blurFocus() {
        await this.page.evaluate(() => document.activeElement?.blur());
    }

    async openShortcutCheatsheet() {
        await this.blurFocus();
        await this.page.keyboard.press('Shift+?');
        await expect(this.page.locator(this.l.cheatsheet)).toBeVisible({ timeout: 10000 });
    }

    async expectCheatsheetRows({ present = [], absent = [] }) {
        for (const id of present) await expect(this.page.locator(this.l.cheatsheetRow(id))).toBeAttached();
        for (const id of absent) await expect(this.page.locator(this.l.cheatsheetRow(id))).toHaveCount(0);
    }

    async closeWithEscape(which) {
        const target = this.page.locator(which === 'palette' ? this.l.commandPalette : this.l.cheatsheet);
        await this.page.keyboard.press('Escape');
        await expect(target).toBeHidden({ timeout: 10000 });
    }

    async openCommandPaletteWithShortcut() {
        await this.page.keyboard.press('ControlOrMeta+k');
        await expect(this.page.locator(this.l.commandPalette)).toBeVisible({ timeout: 10000 });
    }

    async openOrgSwitcherWithShortcut() {
        await this.blurFocus();
        await this.page.keyboard.press('g');
        await this.page.keyboard.press('o');
        await expect(this.page.locator(this.l.orgMenuList)).toBeVisible({ timeout: 10000 });
        await this.page.keyboard.press('Escape');
        await expect(this.page.locator(this.l.orgMenuList)).toBeHidden({ timeout: 10000 });
    }

    /** Holds the stream list and schema answers until release() so a prefill stays loading; whenHeld() resolves once a request is waiting. */
    async holdStreamLoads() {
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        let held = 0;
        const handler = async (route) => {
            held += 1;
            await gate;
            await route.continue();
        };
        await this.page.route(/\/api\/[^/]+\/streams(\?.*)?$/, handler);
        await this.page.route(/\/api\/[^/]+\/streams\/[^/]+\/schema/, handler);
        const stop = async () => {
            await this.page.unroute(/\/api\/[^/]+\/streams(\?.*)?$/, handler);
            await this.page.unroute(/\/api\/[^/]+\/streams\/[^/]+\/schema/, handler);
        };
        const whenHeld = () => expect.poll(() => held, { timeout: 30000, message: 'the prefill never asked for the held stream data' }).toBeGreaterThan(0);
        return { release: () => release(), whenHeld, stop };
    }

    /** Opens the panel's alert prefill with `hold` already in place; the caller keeps `hold` so it can release it if a step here fails. */
    async openPrefillHeld(openFromPanel, hold) {
        await openFromPanel();
        await this.page.waitForURL(/alerts\/add.*prefill=panel/, { timeout: 30000 });
        await hold.whenHeld();
    }

    /** Opens the header name editor and commits `name` with Enter, without waiting for the form body. */
    async commitHeaderName(name) {
        const trigger = this.page.locator(ALERT_FORM.nameTrigger);
        await expect(trigger).toBeVisible({ timeout: 15000 });
        await trigger.click();
        const input = this.page.locator(ALERT_FORM.nameInput);
        await input.fill(name);
        await input.press('Enter');
        await expect(input).toHaveCount(0, { timeout: 5000 });
        await expect(this.page.locator(ALERT_FORM.nameValue)).toHaveText(name, { timeout: 5000 });
    }

    /** While a prefill loads, only the header stays live: the body is inert and Save is disabled. */
    async expectPrefillLocked() {
        await expect(this.page.locator(ALERT_FORM.submit).first()).toHaveAttribute('aria-disabled', 'true', { timeout: 15000 });
        await expect(this.page.locator(this.l.formBody)).toHaveAttribute('inert', '', { timeout: 5000 });
    }

    async expectPrefillUnlocked() {
        await expect(this.page.locator(this.l.formBody)).not.toHaveAttribute('inert', /.*/, { timeout: 30000 });
        await expect(this.page.locator(ALERT_FORM.submit).first()).not.toHaveAttribute('aria-disabled', 'true', { timeout: 30000 });
    }

    /** The form's address before a step that must not leave it. */
    formUrl() {
        return this.page.url();
    }

    /** The form is still shown at the same address; the list hosts a new form at /alerts?action=add, not /alerts/add. */
    async expectStillOnForm(url) {
        await expect(this.page.locator(ALERT_FORM.sections)).toBeVisible();
        await expect(this.page).toHaveURL(url);
    }
}

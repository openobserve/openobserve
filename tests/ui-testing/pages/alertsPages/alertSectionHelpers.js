// Copyright 2026 OpenObserve Inc.

import { expect } from '@playwright/test';
const testLogger = require('../../playwright-tests/utils/test-logger.js');

/** The Alert Rules tab's three sections, top to bottom. */
export const ALERT_SECTIONS = ['watch', 'condition', 'notify'];

export const ALERT_FORM = {
    addButton: '[data-test="alert-list-add-alert-btn"]',
    starterMenu: '[data-test="create-starter-menu"]',
    starterUseForm: '[data-test="create-starter-use-form"]',
    sections: '[data-test="add-alert-sections"]',
    advancedPane: '[data-test="add-alert-advanced"]',
    tab: (key) => `[data-test="add-alert-tab-${key}"]`,
    section: (id) => `[data-test="add-alert-section-${id}"]`,
    sectionErrors: (id) => `[data-test="add-alert-section-${id}-errors"]`,
    optionalToggle: (id) => `[data-test="add-alert-section-${id}-optional-toggle"]`,
    nameRoot: '[data-test="add-alert-header-title"]',
    nameTrigger: '[data-test="add-alert-header-title-trigger"]',
    nameInput: '[data-test="add-alert-header-title-input"]',
    nameValue: '[data-test="add-alert-header-title-value"]',
    nameError: '[data-test="add-alert-header-title-error"]',
    streamTypeTrigger: '[data-test="add-alert-stream-type-select-dropdown-trigger"]',
    streamTypeOption: '[data-test="add-alert-stream-type-select-dropdown-option"]',
    streamNameTrigger: '[data-test="add-alert-stream-name-select-dropdown-trigger"]',
    streamNameSearch: '[data-test="add-alert-stream-name-select-dropdown-search"]',
    streamNameOption: '[data-test="add-alert-stream-name-select-dropdown-option"]',
    typeTab: (value) => `[data-test="add-alert-type-tab-${value}"]`,
    buildItMyself: '[data-test="add-alert-start-from-scratch"]',
    builderRow: '[data-test="add-alert-watch-row-define"]',
    filterSentenceAdd: '[data-test="add-alert-add-filters"]',
    filterSentenceChange: '[data-test="add-alert-filter-sentence-change"]',
    submit: '[data-test="add-alert-submit-btn"]',
    saveReason: '[data-test="add-alert-save-reason"]',
    destinationList: '[data-test="alert-destinations-list"]',
    destinationListOption: '[data-test="alert-destinations-list-option"]',
    destinationSelect: '[data-test="alert-destinations-select"]',
    destinationTrigger: '[data-test="alert-destinations-select-trigger"]',
    destinationSearch: '[data-test="alert-destinations-select-search"]',
    destinationOption: '[data-test="alert-destinations-select-option"]',
    // FilterBuilder takes "alert-conditions" as its dataTest prop and only prints suffixed hooks such as -root.
    filterBuilderRoot: '[data-test="alert-conditions-root"]',
};

// Saves are a POST to the alerts collection or a PUT to one alert; evaluate and generate_sql are POSTs that save nothing.
const ALERT_CREATE_URL = /\/api\/v2\/[^/]+\/alerts(\?|$)/;
const ALERT_UPDATE_URL = /\/api\/v2\/[^/]+\/alerts\/[^/?]+(\?|$)/;

/** Scrolls a control into view and waits out the scroll event; an OSelect opened in the same frame as a scroll closes again. */
export async function settleIntoView(page, locator) {
    await locator.first().scrollIntoViewIfNeeded();
    await page.waitForTimeout(400);
}

/** Waits for the sectioned editor (new or edit) to render its Alert Rules tab. */
export async function waitForAlertForm(page) {
    await expect(page.locator(ALERT_FORM.sections)).toBeVisible({ timeout: 30000 });
}

/** The list's Add button opens a starter menu; "The form" row is the only path into the blank editor. */
export async function openNewAlertForm(page) {
    const add = page.locator(ALERT_FORM.addButton);
    await expect(add).toBeEnabled({ timeout: 30000 });
    await add.click();
    const useForm = page.locator(ALERT_FORM.starterUseForm);
    await expect(useForm).toBeVisible({ timeout: 15000 });
    await useForm.click();
    await waitForAlertForm(page);
    testLogger.info('Opened the new alert form through the starter');
}

async function showTab(page, key) {
    const tab = page.locator(ALERT_FORM.tab(key));
    await expect(tab).toBeVisible({ timeout: 15000 });
    if ((await tab.getAttribute('data-state')) !== 'on') await tab.click();
    await expect(tab).toHaveAttribute('data-state', 'on', { timeout: 5000 });
}

/** Alert Rules holds the three sections; the toggle hides them while Advanced shows. */
export async function openAlertRulesTab(page) {
    await showTab(page, 'condition');
    await expect(page.locator(ALERT_FORM.sections)).toBeVisible({ timeout: 10000 });
}

/** Advanced holds message, organize and comparison settings (template, variables, tags, priority...). */
export async function openAlertAdvancedTab(page) {
    await showTab(page, 'advanced');
    await expect(page.locator(ALERT_FORM.advancedPane)).toBeVisible({ timeout: 10000 });
    testLogger.info('Opened the Advanced tab');
}

/** Scrolls the Alert Rules tab to one of its sections. */
export async function goToAlertSection(page, sectionId) {
    if (!ALERT_SECTIONS.includes(sectionId)) throw new Error(`Unknown alert section: ${sectionId}`);
    await openAlertRulesTab(page);
    const section = page.locator(ALERT_FORM.section(sectionId)).first();
    await expect(section).toBeVisible({ timeout: 15000 });
    await settleIntoView(page, section);
    testLogger.info('Scrolled to alert section', { sectionId });
}

/** Opens a section's folded "Optional settings" group, where cooldown, hold-for, recovery and similar rows live. */
export async function expandOptionalSettings(page, sectionId) {
    await goToAlertSection(page, sectionId);
    const toggle = page.locator(ALERT_FORM.optionalToggle(sectionId)).first();
    await expect(toggle).toBeVisible({ timeout: 10000 });
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true', { timeout: 5000 });
    testLogger.info('Expanded optional settings', { sectionId });
}

/** Commits a name through the header's inline edit; Enter commits without submitting. */
export async function typeAlertName(page, name) {
    const trigger = page.locator(ALERT_FORM.nameTrigger);
    await expect(trigger).toBeVisible({ timeout: 15000 });
    await trigger.click();
    const input = page.locator(ALERT_FORM.nameInput);
    await expect(input).toBeVisible({ timeout: 5000 });
    await input.fill(name);
    await input.press('Enter');
    await expect(input).toHaveCount(0, { timeout: 5000 });
}

/** Names the alert and checks the header kept exactly that name. */
export async function fillAlertName(page, name) {
    await typeAlertName(page, name);
    await expect(page.locator(ALERT_FORM.nameValue)).toHaveText(name, { timeout: 5000 });
    testLogger.info('Filled alert name', { name });
}

/** The header name as shown; a placeholder renders while the alert is unnamed. */
export async function readAlertName(page) {
    const value = page.locator(ALERT_FORM.nameValue).first();
    await expect(value).toBeVisible({ timeout: 30000 });
    return ((await value.textContent()) ?? '').trim();
}

/** Picks logs, metrics or traces in the Watch section's stream-type dropdown. */
export async function selectAlertStreamType(page, streamType) {
    await goToAlertSection(page, 'watch');
    const trigger = page.locator(ALERT_FORM.streamTypeTrigger).first();
    await expect(trigger).toBeVisible({ timeout: 15000 });
    await settleIntoView(page, trigger);
    if ((await trigger.getAttribute('data-test-selected-value')) !== streamType) {
        await trigger.click();
        const option = page.locator(`${ALERT_FORM.streamTypeOption}[data-test-value="${streamType}"]`).first();
        await expect(option).toBeVisible({ timeout: 10000 });
        await option.click();
    }
    await expect(trigger).toHaveAttribute('data-test-selected-value', streamType, { timeout: 10000 });
    testLogger.info('Selected stream type', { streamType });
}

/**
 * Picks a stream by its exact name; the list is virtual and loads late on a busy org, so it searches and
 * retries the open until that exact option renders. Never falls back to another stream.
 */
export async function selectAlertStreamName(page, streamName) {
    const trigger = page.locator(ALERT_FORM.streamNameTrigger).first();
    await expect(trigger).toBeEnabled({ timeout: 15000 });
    await settleIntoView(page, trigger);
    const option = page.locator(`${ALERT_FORM.streamNameOption}[data-test-value="${streamName}"]`).first();
    await expect(async () => {
        if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click();
        await page.locator(ALERT_FORM.streamNameSearch).fill(streamName, { timeout: 5000 });
        await expect(option).toBeVisible({ timeout: 10000 });
    }).toPass({ timeout: 90000 });
    await option.click();
    await expect(trigger).toHaveAttribute('data-test-selected-value', streamName, { timeout: 10000 });
    testLogger.info('Selected stream', { streamName });
}

/** Scheduled, Real-time, Anomaly or Composite, by the type tab's value (false/true/anomaly/composite). */
export async function selectAlertKind(page, value) {
    await goToAlertSection(page, 'watch');
    const tab = page.locator(ALERT_FORM.typeTab(value));
    await expect(tab).toBeVisible({ timeout: 10000 });
    await tab.click();
    await expect(tab).toHaveAttribute('data-state', 'on', { timeout: 5000 });
    testLogger.info('Selected alert type', { value });
}

/**
 * A new alert with a stream reads as the "Count events" sentence; Build It Myself swaps it for the raw
 * rows (query mode, filters, threshold). New alerts only: edit mode shows the rows already.
 */
export async function openAlertBuilder(page) {
    await goToAlertSection(page, 'watch');
    const scratch = page.locator(ALERT_FORM.buildItMyself);
    await expect(scratch).toBeVisible({ timeout: 15000 });
    await scratch.click();
    await expect(scratch).toHaveAttribute('aria-pressed', 'true', { timeout: 5000 });
    testLogger.info('Opened Build It Myself');
}

/**
 * Shows the query rows without changing the query: Build It Myself turns PromQL back into the builder, so it
 * is pressed only while the "Count events" sentence (a plain builder count) hides the rows.
 */
export async function showAlertQueryRows(page) {
    await goToAlertSection(page, 'watch');
    const rows = page.locator(ALERT_FORM.builderRow);
    if (!(await rows.isVisible())) await openAlertBuilder(page);
    await expect(rows).toBeVisible({ timeout: 10000 });
}

/** The alert-conditions filter builder; on a new scheduled alert it sits behind Build It Myself. */
export async function expectAlertFilterBuilder(page) {
    await expect(page.locator(ALERT_FORM.filterBuilderRoot).first()).toBeVisible({ timeout: 15000 });
}

/** The anomaly form shows its filters as a sentence; "+ Add filters" or Change opens the builder. */
export async function openAnomalyFilterBuilder(page) {
    await goToAlertSection(page, 'watch');
    const open = page.locator(`${ALERT_FORM.filterSentenceAdd}:visible, ${ALERT_FORM.filterSentenceChange}:visible`).first();
    await expect(open).toBeVisible({ timeout: 15000 });
    await open.click();
    await expect(page.locator('[data-test="anomaly-filters-row"]')).toBeVisible({ timeout: 10000 });
    testLogger.info('Opened the anomaly filter builder');
}

/** A blocked Save does not toast; its label counts the issues and the footer names the sections. */
export async function expectSaveNamesIssues(page, count = null) {
    const label = count === null ? /\bFix \d+ issues?\b/ : new RegExp(`\\bFix ${count} issues?\\b`);
    await expect(page.locator(ALERT_FORM.submit).first()).toHaveText(label, { timeout: 15000 });
    await expect(page.locator(ALERT_FORM.saveReason).first()).toBeVisible({ timeout: 5000 });
}

/** True for a request that creates or updates an alert. */
export function isAlertSaveRequest(request) {
    const url = request.url();
    if (request.method() === 'POST') return ALERT_CREATE_URL.test(url);
    return request.method() === 'PUT' && ALERT_UPDATE_URL.test(url);
}

/** Records every alert create/update the page sends until `stop()`. */
export function watchAlertSaves(page) {
    const seen = [];
    const onRequest = (request) => {
        if (isAlertSaveRequest(request)) seen.push(`${request.method()} ${request.url()}`);
    };
    page.on('request', onRequest);
    return { seen: () => [...seen], count: () => seen.length, stop: () => page.off('request', onRequest) };
}

/**
 * Asserts a watcher saw no alert save, then holds a bounded window in which a late save still fails the test.
 * The window ends early on the first save request, so a regression fails fast instead of waiting it out.
 */
export async function expectNoAlertSaveWithin(page, watcher, windowMs = 3000) {
    const late = await page
        .waitForRequest(isAlertSaveRequest, { timeout: windowMs })
        .then(
            (request) => `${request.method()} ${request.url()}`,
            (error) => {
                if (error.name === 'TimeoutError') return null;
                throw error;
            },
        );
    watcher.stop();
    expect([...watcher.seen(), ...(late ? [late] : [])], 'no alert may be saved').toEqual([]);
}

/** Closes a query-editor drawer left open; while open it takes every pointer event on the page. */
export async function closeQueryEditorDrawer(page) {
    const open = page.locator('[data-test="query-editor-dialog"][data-state="open"]');
    for (let i = 0; i < 5 && (await open.count()) > 0; i++) {
        await page.keyboard.press('Escape');
        await page.waitForTimeout(400);
    }
    await expect(open).toHaveCount(0, { timeout: 5000 });
}

/** Up to eight destinations render as checkboxes, more as a multi-select; true when the checkbox list shows. */
export async function destinationsShowAsList(page) {
    await goToAlertSection(page, 'notify');
    const field = page.locator(`${ALERT_FORM.destinationList}, ${ALERT_FORM.destinationSelect}`).first();
    await expect(field).toBeVisible({ timeout: 15000 });
    await settleIntoView(page, field);
    return (await page.locator(ALERT_FORM.destinationList).count()) > 0;
}

/** Picks exactly the named destination in either form of the field; a missing name fails. */
export async function pickAlertDestination(page, destinationName) {
    if (await destinationsShowAsList(page)) {
        const option = page
            .locator(ALERT_FORM.destinationListOption)
            .filter({ has: page.getByText(destinationName, { exact: true }) })
            .first();
        await expect(option).toBeVisible({ timeout: 10000 });
        const box = option.locator('[role="checkbox"]').first();
        if ((await box.getAttribute('aria-checked')) !== 'true') await box.click();
        await expect(box).toHaveAttribute('aria-checked', 'true', { timeout: 5000 });
        testLogger.info('Picked destination', { destinationName });
        return;
    }
    const trigger = page.locator(ALERT_FORM.destinationTrigger).first();
    await trigger.click();
    await page.locator(ALERT_FORM.destinationSearch).fill(destinationName);
    const choice = page
        .locator(ALERT_FORM.destinationOption)
        .filter({ has: page.getByText(destinationName, { exact: true }) })
        .first();
    await expect(choice).toBeVisible({ timeout: 15000 });
    await choice.click();
    await expect(choice).toHaveAttribute('aria-selected', 'true', { timeout: 5000 });
    await page.keyboard.press('Escape');
    testLogger.info('Picked destination', { destinationName });
}

/** Unpicks every selected destination in either form of the field. */
export async function clearAlertDestinations(page) {
    if (await destinationsShowAsList(page)) {
        const checked = page.locator(`${ALERT_FORM.destinationListOption} [role="checkbox"][aria-checked="true"]`);
        while (await checked.count()) {
            await checked.first().click();
        }
        await expect(checked).toHaveCount(0);
        return;
    }
    await page.locator(ALERT_FORM.destinationTrigger).first().click();
    const selected = page.locator(`${ALERT_FORM.destinationOption}[aria-selected="true"]`);
    while (await selected.count()) {
        await selected.first().click();
    }
    await expect(selected).toHaveCount(0);
    await page.keyboard.press('Escape');
}

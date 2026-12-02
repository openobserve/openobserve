// Copyright 2026 OpenObserve Inc.

const testLogger = require('../../playwright-tests/utils/test-logger.js');
import { expect } from '@playwright/test';
import { discardEditorDraftIfAsked, clearEditorDrafts } from '../alertsPages/editorDraftHelpers.js';

export class AiToolsetsFormValidationPage {
    /**
     * @param {import('@playwright/test').Page} page
     */
    constructor(page) {
        this.page = page;

        // ── Navigation ────────────────────────────────────────────────────────
        // AI Toolsets lives under Management > ai_toolsets
        this.managementMenuLink = '[data-test="menu-link-\\/management-item"]';

        // ── List page ─────────────────────────────────────────────────────────
        this.addToolsetBtn = '[data-test="ai-toolsets-add-btn"]';
        // AI Toolsets lives under Settings › Assistant › Toolsets since #17228.
        this.settingsMenuEntry = '[data-test="settings-assistant-tab"]';
        this.toolsetsTab = '[data-test="settings-assistant-tab-toolsets"]';

        // ── AddAiToolset form ─────────────────────────────────────────────────
        // OInput data-test="ai-toolset-name-input" → -field / -error
        this.nameInput      = '[data-test="ai-toolset-name-input-field"]';
        this.nameError      = '[data-test="ai-toolset-name-input-error"]';

        // Step 1 type cards: ai-toolsets-add-<presetId|custom-mcp|skill>, then Continue
        this.addCustomMcpItem = '[data-test="ai-toolsets-add-custom-mcp"]';
        this.continueBtn = '[data-test="ai-toolset-continue-btn"]';

        // MCP URL — shown once an MCP tile is picked
        // OInput data-test="ai-toolset-mcp-url" → -field / -error
        this.mcpUrlInput    = '[data-test="ai-toolset-mcp-url-field"]';
        this.mcpUrlError    = '[data-test="ai-toolset-mcp-url-error"]';

        // Action buttons (plain OButton — not dialog built-ins)
        this.saveBtn        = '[data-test="ai-toolset-save-btn"]';
        this.cancelBtn      = '[data-test="ai-toolset-cancel-btn"]';

        // Toast
        this.toastSuccess   = '[data-test-variant="success"]';
        this.toastMessage   = '[data-test="o-toast-message"]';
    }

    // ── Navigation ────────────────────────────────────────────────────────────

    /**
     * Enterprise-availability probe for the AI Toolsets feature.
     *
     * AI Toolsets is an enterprise/cloud-only feature — its route only mounts on
     * the enterprise binary. This positively detects feature presence by waiting
     * for the list-page signal (the Add Toolset button) and RETURNS A BOOLEAN:
     * true when the feature mounted, false on OSS where navigation never lands.
     * Callers gate the suite on the result (skip on OSS) instead of failing.
     *
     * @returns {Promise<boolean>} true when the AI Toolsets list page rendered
     */
    async navigateToAiToolsets() {
        testLogger.debug('Navigating to AI Toolsets page via URL');
        const orgId = process.env['ORGNAME'] || 'default';
        const baseUrl = process.env['ZO_BASE_URL'] || 'http://localhost:5080';
        await this.page.goto(`${baseUrl}/web/settings/ai_toolsets?org_identifier=${orgId}`);
        await this.page.waitForLoadState('domcontentloaded');
        await this.page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
        try {
            await this.page.locator(this.addToolsetBtn).waitFor({ state: 'visible', timeout: 15000 });
            testLogger.debug('AI Toolsets list page ready');
            return true;
        } catch {
            testLogger.debug('AI Toolsets list page not available (likely OSS build)');
            return false;
        }
    }

    /** Opens Settings on its default section, so the AI Toolsets page is reached only through the menu. */
    async openSettingsHome() {
        const orgId = process.env['ORGNAME'] || 'default';
        const baseUrl = process.env['ZO_BASE_URL'] || 'http://localhost:5080';
        await this.page.goto(`${baseUrl}/web/settings?org_identifier=${orgId}`);
        await expect(this.page.locator('[data-test="section-rail"]')).toBeVisible({ timeout: 30000 });
    }

    async openAiToolsetsFromSettingsMenu() {
        const entry = this.page.locator(this.settingsMenuEntry);
        await expect(entry, 'Settings must list Assistant').toBeVisible({ timeout: 15000 });
        await entry.click();
        await this.page.waitForURL(/\/settings\/assistant\//, { timeout: 15000 });
        const tab = this.page.locator(this.toolsetsTab);
        await expect(tab, 'Assistant settings must offer a Toolsets tab').toBeVisible({ timeout: 15000 });
        await tab.click();
        await this.page.waitForURL(/\/settings\/assistant\/toolsets/, { timeout: 15000 });
        await expect(this.page.locator(this.addToolsetBtn)).toBeVisible({ timeout: 15000 });
    }

    async expectSettingsMenuEntryActive() {
        await expect(this.page.locator(this.settingsMenuEntry)).toHaveAttribute('aria-selected', 'true', { timeout: 10000 });
        await expect(this.page.locator(this.toolsetsTab)).toHaveAttribute('aria-selected', 'true', { timeout: 10000 });
    }

    // ── List page actions ─────────────────────────────────────────────────────

    async clickAddToolset() {
        testLogger.debug('Adding a Custom MCP toolset');
        await clearEditorDrafts(this.page);
        await this.page.locator(this.addToolsetBtn).click();
        await this.page.locator(this.addCustomMcpItem).click();
        await this.page.locator(this.continueBtn).click();
        // Wait for the form to mount — name input is the first interactive field
        await this.page.locator(this.nameInput).waitFor({ state: 'visible', timeout: 10000 });
    }

    // ── Form field actions ────────────────────────────────────────────────────

    async fillName(name) {
        testLogger.debug('Filling toolset name', { name });
        await this.page.locator(this.nameInput).fill(name);
    }

    async clearName() {
        testLogger.debug('Clearing toolset name');
        await this.page.locator(this.nameInput).clear();
    }

    async fillMcpUrl(url) {
        testLogger.debug('Filling MCP URL', { url });
        await this.page.locator(this.mcpUrlInput).fill(url);
    }

    // On step 1: picks a type card and continues to the form.
    async selectKind(label) {
        testLogger.debug('Selecting toolset type card', { label });
        const labelToTile = { 'MCP Server': 'custom-mcp', 'Skill': 'skill' };
        const tile = labelToTile[label] || label;
        await this.page.locator(`[data-test="ai-toolsets-add-${tile}"]`).click();
        await this.page.locator(this.continueBtn).click();
    }

    async clickSave() {
        testLogger.debug('Clicking Save button');
        await this.page.locator(this.saveBtn).click();
    }

    async clickCancel() {
        testLogger.debug('Clicking Cancel button');
        await this.page.locator(this.cancelBtn).click();
        await discardEditorDraftIfAsked(this.page);
    }

    // ── Locator getters (for expect() assertions in spec) ─────────────────────

    getNameInputLocator()    { return this.page.locator(this.nameInput); }
    getNameErrorLocator()    { return this.page.locator(this.nameError); }
    getMcpUrlInputLocator()      { return this.page.locator(this.mcpUrlInput); }
    getMcpUrlErrorLocator()      { return this.page.locator(this.mcpUrlError); }
    getSaveBtnLocator()      { return this.page.locator(this.saveBtn); }
    getCancelBtnLocator()    { return this.page.locator(this.cancelBtn); }
    getAddToolsetBtnLocator(){ return this.page.locator(this.addToolsetBtn); }
    getToastMessageLocator() { return this.page.locator(this.toastMessage); }
    getToastSuccessLocator() { return this.page.locator(this.toastSuccess); }
}

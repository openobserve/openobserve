// Copyright 2026 OpenObserve Inc.

const testLogger = require('../../playwright-tests/utils/test-logger.js');
import { expect } from '@playwright/test';

const META_ORG = '_meta';
// aiToolset.oauth.connectedAs in web/src/locales/languages/en-US.json.
const CONNECTED_AS_TEMPLATE = 'Connected as {name}';

// Fixtures served by the stubbed routes; specs read them through `pm.aiToolsetsOAuth.stub`.
const STUB = {
    toolsetId: 'ts_oauth_stub',
    sharedToolsetId: 'ts_shared_stub',
    authorizeUrl: 'https://stub-idp.example/oauth/authorize',
    tokenUrl: 'https://stub-idp.example/oauth/token',
    mcpUrl: 'https://mcp.stub-idp.example/mcp',
    connectedAs: 'stub-bot@example.com',
    code: 'stub-code',
    state: 'stub-state',
    slackLabel: 'Slack',
    slackMcpUrl: 'https://mcp.slack.com/mcp',
    slackAuthorizeUrl: 'https://stub-slack.example/oauth/authorize',
    slackTokenUrl: 'https://stub-slack.example/oauth/token',
    // The status the server reports when the vendor rejected the refresh token.
    reconnectRequiredError: 'reconnect required',
};

export class AiToolsetsOAuthPage {
    /**
     * @param {import('@playwright/test').Page} page
     */
    constructor(page) {
        this.page = page;
        this.stub = STUB;
        this.metaOrg = META_ORG;
        this.connectedAsText = CONNECTED_AS_TEMPLATE.replace('{name}', STUB.connectedAs);

        // ── List page ─────────────────────────────────────────────────────────
        this.addToolsetBtn = '[data-test="ai-toolsets-add-btn"]';
        this.viewTabs = '[data-test="ai-toolsets-view-tabs"]';

        // ── OAuth connection block (AssistantToolsetOAuthConnection.vue) ──────
        this.oauthConnection = '[data-test="ai-toolset-oauth-connection"]';
        this.redirectUri = '[data-test="ai-toolset-oauth-redirect-uri"]';
        this.redirectUriField = '[data-test="ai-toolset-oauth-redirect-uri-field"]';
        this.notConnected = '[data-test="ai-toolset-oauth-not-connected"]';
        this.connectedAs = '[data-test="ai-toolset-oauth-connected-as"]';
        this.connectBtn = '[data-test="ai-toolset-oauth-connect"]';
        this.reconnectBtn = '[data-test="ai-toolset-oauth-reconnect"]';
        this.disconnectBtn = '[data-test="ai-toolset-oauth-disconnect"]';
        this.reconnectRequired = '[data-test="ai-toolset-oauth-reconnect-required"]';
        this.regionNote = '[data-test="ai-toolset-oauth-region-note"]';

        // ── App choice (AssistantToolsetOAuthApp.vue) ─────────────────────────
        this.appShared = '[data-test="ai-toolset-oauth-app-shared"]';
        this.appNeedsAdmin = '[data-test="ai-toolset-oauth-app-needs-admin"]';
        this.appUseOwn = '[data-test="ai-toolset-oauth-app-use-own"]';
        this.appUseShared = '[data-test="ai-toolset-oauth-app-use-shared"]';

        // ── Toolset form (AssistantToolsetForm.vue) ───────────────────────────
        this.nameField = '[data-test="ai-toolset-name-input-field"]';

        // ── Own-app fields (AssistantToolsetForm.vue) ─────────────────────────
        this.ownAuthorizeUrl = '[data-test="ai-toolset-authorize-url"]';
        this.ownTokenUrl = '[data-test="ai-toolset-token-url"]';
        this.ownClientId = '[data-test="ai-toolset-client-id"]';
        this.ownClientIdField = '[data-test="ai-toolset-client-id-field"]';
        this.ownClientSecret = '[data-test="ai-toolset-client-secret"]';
        this.ownClientSecretField = '[data-test="ai-toolset-client-secret-input-field"]';
        this.saveBtn = '[data-test="ai-toolset-save-btn"]';

        // ── Shared OAuth apps tab, `_meta` only (SharedOAuthAppsTab.vue) ──────
        this.sharedAppsTab = '[data-test="ai-shared-apps-tab"]';
        this.sharedAppsRedirectUriField = '[data-test="ai-shared-apps-redirect-uri-field"]';
        this.sharedAppsRegionNote = '[data-test="ai-shared-apps-region-note"]';
        this.allowOverrideSwitch = '[data-test="ai-shared-apps-allow-override-btn"]';
        this.slackStatus = '[data-test="ai-shared-app-slack-status"]';
        this.slackEditBtn = '[data-test="ai-shared-app-slack-edit"]';
        this.slackDeleteBtn = '[data-test="ai-shared-app-slack-delete"]';
        this.slackForm = '[data-test="ai-shared-app-slack-form"]';
        this.sharedAppClientIdField = '[data-test="ai-shared-app-client-id-field"]';
        this.sharedAppClientSecretField = '[data-test="ai-shared-app-client-secret-field"]';
        this.sharedAppAuthorizeUrlField = '[data-test="ai-shared-app-authorize-url-field"]';
        this.sharedAppSaveBtn = '[data-test="ai-shared-app-save"]';
        this.sharedAppCancelBtn = '[data-test="ai-shared-app-cancel"]';

        // ── Shared overlays ───────────────────────────────────────────────────
        this.confirmDialog = '[data-test="confirm-dialog-provider"]';
        this.confirmDialogPrimary = '[data-test="confirm-dialog-provider"] [data-test="o-dialog-primary-btn"]';
        this.toastMessage = '[data-test="o-toast-message"]';
    }

    // ── Environment ───────────────────────────────────────────────────────────

    orgId() {
        return process.env['ORGNAME'] || 'default';
    }

    baseUrl() {
        return process.env['ZO_BASE_URL'] || 'http://localhost:5080';
    }

    callbackUrl() {
        return `${this.baseUrl()}/web/ai/toolsets/oauth/callback`;
    }

    /** The callback query a vendor sends back after a granted sign-in. */
    codeCallbackQuery() {
        return `code=${STUB.code}&state=${STUB.state}`;
    }

    /** The callback query a vendor sends back after a denied sign-in; the state comes back with the error. */
    deniedCallbackQuery() {
        return `error=access_denied&state=${STUB.state}`;
    }

    // ── Network stubs ─────────────────────────────────────────────────────────

    /**
     * Fulfills the custom-app toolset record and its oauth/* routes; `state` records what the page posts.
     * `options.vendor`: 'callback' redirects to the callback with `callbackQuery`, 'stay' serves a sign-in page.
     */
    async stubToolsetApi(context, state, options = {}) {
        const { callbackQuery = '', exchangeStatus = 200, vendor = 'callback' } = options;
        const api = `**/api/${this.orgId()}/ai/toolsets`;
        const id = STUB.toolsetId;
        testLogger.debug('Stubbing OAuth toolset API', { id, exchangeStatus, vendor });
        await this.stubToolsetListWith(context, [this.toolsetRecord(state)]);
        await context.route(`${api}/${id}`, (route) =>
            route.request().method() === 'GET'
                ? route.fulfill({ json: this.toolsetRecord(state) })
                : route.fulfill({ status: 405, json: { message: 'not stubbed' } }),
        );
        await context.route(`${api}/oauth/redirect_uri`, (route) =>
            route.fulfill({ json: { redirect_uri: this.callbackUrl() } }),
        );
        await context.route(`${api}/${id}/oauth/start`, (route) =>
            route.fulfill({
                json: { authorize_url: `${STUB.authorizeUrl}?client_id=stub-client&state=${STUB.state}` },
            }),
        );
        await context.route(`${api}/${id}/oauth/exchange`, (route) => {
            state.exchanges.push(route.request().postDataJSON());
            if (exchangeStatus !== 200) {
                return route.fulfill({ status: exchangeStatus, json: { message: 'stub exchange failure' } });
            }
            state.connected = true;
            state.reconnectRequired = false;
            return route.fulfill({ json: { connected_as: STUB.connectedAs } });
        });
        await context.route(`${api}/${id}/oauth/disconnect`, (route) => {
            state.disconnects.push(route.request().method());
            state.connected = false;
            return route.fulfill({ json: {} });
        });
        await context.route('https://stub-idp.example/**', (route) =>
            vendor === 'stay'
                ? route.fulfill({ contentType: 'text/html', body: '<html><body>stub sign-in</body></html>' })
                : route.fulfill({
                      status: 302,
                      headers: { location: `${this.callbackUrl()}?${callbackQuery}` },
                  }),
        );
    }

    toolsetRecord(state) {
        return {
            id: STUB.toolsetId,
            name: 'oauth-stub',
            kind: 'mcp',
            description: 'Stub authorization server',
            needs_credentials: false,
            ...(state.reconnectRequired
                ? { status: { state: 'failing', last_error: STUB.reconnectRequiredError } }
                : {}),
            data: {
                url: STUB.mcpUrl,
                timeout_seconds: 30,
                headers: {},
                auth: {
                    type: 'oauth_authorization_code',
                    authorize_url: STUB.authorizeUrl,
                    token_url: STUB.tokenUrl,
                    client_id: 'stub-client',
                    client_secret: '***',
                    ...(state.connected
                        ? { connected_as: STUB.connectedAs, access_token: '***', refresh_token: '***' }
                        : {}),
                },
            },
        };
    }

    /** The `_meta` operator routes, backed by `state` so a change shows up on the next read. */
    async stubOperatorApi(context, state) {
        const api = `**/api/${META_ORG}/ai/toolsets`;
        testLogger.debug('Stubbing _meta shared-app API');
        await context.route(`${api}/shared_apps`, (route) =>
            route.fulfill({
                json: { allow_org_override: state.allowOrgOverride, apps: [this.slackApp(state.saved)] },
            }),
        );
        await context.route(`${api}/shared_apps/slack`, (route) => {
            const method = route.request().method();
            if (method === 'PUT') {
                state.puts.push(route.request().postDataJSON());
                state.saved = state.puts[state.puts.length - 1];
                return route.fulfill({ json: this.slackApp(state.saved) });
            }
            if (method === 'DELETE') {
                state.deletes.push(route.request().url());
                state.saved = null;
                return route.fulfill({ json: {} });
            }
            return route.fulfill({ status: 405, json: { message: 'not stubbed' } });
        });
        await context.route(`${api}/shared_apps_settings`, (route) => {
            const body = route.request().postDataJSON();
            state.settingsPuts.push(body);
            state.allowOrgOverride = body.allow_org_override;
            return route.fulfill({ json: body });
        });
        await context.route(`${api}/oauth/redirect_uri`, (route) =>
            route.fulfill({ json: { redirect_uri: this.callbackUrl() } }),
        );
    }

    slackApp(saved) {
        return {
            preset_id: 'slack',
            label: STUB.slackLabel,
            configured: !!saved,
            ...(saved ? { client_id: saved.client_id, client_secret: '***' } : {}),
            authorize_url: STUB.slackAuthorizeUrl,
            token_url: STUB.slackTokenUrl,
            scope: 'search:read.public',
        };
    }

    /** What any org reads from `shared_apps/available`, plus its redirect URI. */
    async stubAvailable(context, { allowOrgOverride, presets }) {
        const api = `**/api/${this.orgId()}/ai/toolsets`;
        testLogger.debug('Stubbing shared_apps/available', { allowOrgOverride, presets });
        await context.route(`${api}/shared_apps/available`, (route) =>
            route.fulfill({ json: { allow_org_override: allowOrgOverride, presets } }),
        );
        await context.route(`${api}/oauth/redirect_uri`, (route) =>
            route.fulfill({ json: { redirect_uri: this.callbackUrl() } }),
        );
    }

    /** Serves a catalogue holding only a Slack preset whose sign-in URLs are the stub's. */
    async stubSlackPreset(context) {
        testLogger.debug('Stubbing the prebuilt catalogue with a Slack preset');
        await context.route(`**/api/${this.orgId()}/ai/toolsets/prebuilt`, (route) =>
            route.fulfill({ json: { presets: [this.slackPreset()] } }),
        );
    }

    slackPreset() {
        return {
            id: 'slack',
            kind: 'mcp',
            label: STUB.slackLabel,
            revision: 1,
            url_template: STUB.slackMcpUrl,
            auth_options: [
                {
                    type: 'oauth_authorization_code',
                    authorize_url: STUB.slackAuthorizeUrl,
                    token_url: STUB.slackTokenUrl,
                    scope: 'search:read.public',
                },
            ],
            allowed_tools: ['slack_search_public'],
            write_tools: [],
            tool_classes: [],
        };
    }

    /** The add form rejects names already listed, so an empty list keeps the preset's default name free. */
    async stubEmptyToolsetList(context) {
        await this.stubToolsetListWith(context, []);
    }

    /**
     * Serves `rows` for every list read, `permission=update|delete` included: the page opens the edit
     * form only for ids the update list returns. Matched on pathname since globs include the query.
     */
    async stubToolsetListWith(context, rows) {
        const listPath = `/api/${this.orgId()}/ai/toolsets`;
        testLogger.debug('Stubbing the toolset list', { ids: rows.map((row) => row.id) });
        await context.route(
            (url) => url.pathname.endsWith(listPath),
            (route) =>
                route.request().method() === 'GET'
                    ? route.fulfill({ json: { toolsets: rows } })
                    : route.fallback(),
        );
    }

    /** Records toolset creates instead of saving them; list reads still reach the server. */
    async stubToolsetCreate(context, created) {
        await context.route(`**/api/${this.orgId()}/ai/toolsets`, (route) => {
            if (route.request().method() !== 'POST') return route.fallback();
            created.push(route.request().postDataJSON());
            return route.fulfill({ json: { id: STUB.sharedToolsetId } });
        });
    }

    /** A Slack toolset on the installation's app, its oauth/* routes and the Slack sign-in page. */
    async stubSharedToolsetApi(context, state) {
        const api = `**/api/${this.orgId()}/ai/toolsets/${STUB.sharedToolsetId}`;
        await this.stubToolsetListWith(context, [this.sharedToolsetRecord(state.connected)]);
        await context.route(api, (route) =>
            route.request().method() === 'GET'
                ? route.fulfill({ json: this.sharedToolsetRecord(state.connected) })
                : route.fulfill({ status: 405, json: { message: 'not stubbed' } }),
        );
        await context.route(`${api}/oauth/start`, (route) =>
            route.fulfill({ json: { authorize_url: `${STUB.slackAuthorizeUrl}?state=${STUB.state}` } }),
        );
        await context.route(`${api}/oauth/exchange`, (route) => {
            state.exchanges.push(route.request().postDataJSON());
            state.connected = true;
            return route.fulfill({ json: { connected_as: STUB.connectedAs } });
        });
        await context.route('https://stub-slack.example/oauth/**', (route) => {
            state.authorizeHits.push(route.request().url());
            return route.fulfill({
                status: 302,
                headers: { location: `${this.callbackUrl()}?code=${STUB.code}&state=${STUB.state}` },
            });
        });
    }

    sharedToolsetRecord(connected) {
        return {
            id: STUB.sharedToolsetId,
            name: 'slack',
            kind: 'mcp',
            description: 'Slack',
            needs_credentials: false,
            data: {
                url: STUB.slackMcpUrl,
                timeout_seconds: 30,
                headers: {},
                preset: { id: 'slack', revision: 1 },
                auth: {
                    type: 'oauth_authorization_code',
                    app: 'shared',
                    ...(connected
                        ? { connected_as: STUB.connectedAs, access_token: '***', refresh_token: '***' }
                        : {}),
                },
            },
        };
    }

    /** Records reads of the `_meta`-only route from this org; the server answers 404 there. */
    async stubOrgSharedAppsRead(context, hits) {
        await context.route(`**/api/${this.orgId()}/ai/toolsets/shared_apps`, (route) => {
            hits.push(route.request().method());
            return route.fulfill({ status: 404, json: { message: 'not found' } });
        });
    }

    // ── Navigation ────────────────────────────────────────────────────────────

    /** Fails the test when the AI Toolsets list does not render, unlike `navigateToAiToolsets()`. */
    async openAiToolsetsList() {
        testLogger.debug('Opening AI Toolsets list');
        await this.page.goto(`${this.baseUrl()}/web/settings/ai_toolsets?org_identifier=${this.orgId()}`);
        await expect(this.page.locator(this.addToolsetBtn), 'AI Toolsets list must render on the enterprise build')
            .toBeVisible({ timeout: 30000 });
    }

    async openToolset(id = STUB.toolsetId) {
        testLogger.debug('Opening toolset form', { id });
        await this.page.goto(
            `${this.baseUrl()}/web/settings/ai_toolsets?org_identifier=${this.orgId()}&action=edit&id=${id}`,
        );
        await expect(this.page.locator(this.oauthConnection)).toBeVisible({ timeout: 30000 });
    }

    async openAddPreset(presetId) {
        testLogger.debug('Opening add form for preset', { presetId });
        await this.page.goto(
            `${this.baseUrl()}/web/settings/ai_toolsets?org_identifier=${this.orgId()}&action=add&preset=${presetId}`,
        );
        await expect(this.page.locator(this.oauthConnection)).toBeVisible({ timeout: 30000 });
    }

    async openSharedAppsTab() {
        testLogger.debug('Opening the _meta shared apps tab');
        await this.page.goto(
            `${this.baseUrl()}/web/settings/ai_toolsets?org_identifier=${META_ORG}&view=shared_apps`,
        );
        await expect(this.page.locator(this.sharedAppsTab), 'the _meta org must show the Shared OAuth apps tab')
            .toBeVisible({ timeout: 30000 });
    }

    /** A full reload drops the cached settings, so the switch shows what the server now returns. */
    async reloadSharedAppsTab() {
        testLogger.debug('Reloading the _meta shared apps tab');
        await this.page.reload();
        await expect(this.page.locator(this.sharedAppsTab)).toBeVisible({ timeout: 30000 });
    }

    async openSharedAppsViewInOrg() {
        testLogger.debug('Opening view=shared_apps in the test org', { org: this.orgId() });
        await this.page.goto(
            `${this.baseUrl()}/web/settings/ai_toolsets?org_identifier=${this.orgId()}&view=shared_apps`,
        );
        await expect(this.page.locator(this.addToolsetBtn)).toBeVisible({ timeout: 30000 });
    }

    // ── Connection actions ────────────────────────────────────────────────────

    async clickConnectAndWaitForPopup() {
        testLogger.debug('Clicking Connect');
        const [popup] = await Promise.all([
            this.page.waitForEvent('popup'),
            this.page.locator(this.connectBtn).click(),
        ]);
        return popup;
    }

    async clickReconnectAndWaitForPopup() {
        testLogger.debug('Clicking Reconnect');
        const [popup] = await Promise.all([
            this.page.waitForEvent('popup'),
            this.page.locator(this.reconnectBtn).click(),
        ]);
        return popup;
    }

    async clickDisconnect() {
        testLogger.debug('Clicking Disconnect');
        await this.page.locator(this.disconnectBtn).click();
    }

    /** Closes the popup once it shows the stub sign-in page, as a user abandoning sign-in would. */
    async closePopupOnSignInPage(popup) {
        await popup.waitForURL((url) => url.href.startsWith(STUB.authorizeUrl), { timeout: 15000 });
        testLogger.debug('Closing the sign-in popup');
        await popup.close();
    }

    async clickUseOwnApp() {
        testLogger.debug('Choosing the org own app');
        await this.page.locator(this.appUseOwn).click();
    }

    async fillOwnAppCredentials(clientId, clientSecret) {
        await this.page.locator(this.ownClientIdField).fill(clientId);
        await this.page.locator(this.ownClientSecretField).fill(clientSecret);
    }

    async clickSave() {
        testLogger.debug('Clicking Save');
        await this.page.locator(this.saveBtn).click();
    }

    // ── Shared apps actions ───────────────────────────────────────────────────

    async clickSlackEdit() {
        await this.page.locator(this.slackEditBtn).click();
        await expect(this.page.locator(this.slackForm)).toBeVisible({ timeout: 10000 });
    }

    async fillSharedAppCredentials(clientId, clientSecret) {
        await this.page.locator(this.sharedAppClientIdField).fill(clientId);
        await this.page.locator(this.sharedAppClientSecretField).fill(clientSecret);
    }

    async clickSharedAppSave() {
        await this.page.locator(this.sharedAppSaveBtn).click();
    }

    async clickSharedAppCancel() {
        await this.page.locator(this.sharedAppCancelBtn).click();
    }

    async clickSlackDelete() {
        await this.page.locator(this.slackDeleteBtn).click();
    }

    async clickConfirmDialogPrimary() {
        await this.page.locator(this.confirmDialogPrimary).click();
    }

    async toggleAllowOverride() {
        await this.page.locator(this.allowOverrideSwitch).click();
    }

    // ── Assertions ────────────────────────────────────────────────────────────

    async expectNotConnected() {
        await expect(this.page.locator(this.notConnected)).toBeVisible({ timeout: 15000 });
        await expect(this.page.locator(this.connectedAs)).toHaveCount(0);
    }

    async expectConnectedAs(text) {
        await expect(this.page.locator(this.connectedAs)).toHaveText(text, { timeout: 15000 });
        await expect(this.page.locator(this.notConnected)).toHaveCount(0);
    }

    async expectReconnectAndDisconnectVisible() {
        await expect(this.page.locator(this.reconnectBtn)).toBeVisible();
        await expect(this.page.locator(this.disconnectBtn)).toBeVisible();
    }

    async expectConnectEnabled() {
        await expect(this.page.locator(this.connectBtn)).toBeEnabled({ timeout: 15000 });
    }

    async expectRedirectUri(value) {
        await expect(this.page.locator(this.redirectUriField)).toHaveValue(value, { timeout: 15000 });
    }

    async expectRedirectUriHidden() {
        await expect(this.page.locator(this.redirectUri)).toHaveCount(0);
    }

    async expectRegionNote(text) {
        await expect(this.page.locator(this.regionNote)).toHaveText(text);
    }

    async expectReconnectRequired(text) {
        await expect(this.page.locator(this.reconnectRequired)).toHaveText(text, { timeout: 15000 });
    }

    async expectNoReconnectRequired() {
        await expect(this.page.locator(this.reconnectRequired)).toHaveCount(0, { timeout: 15000 });
    }

    /** Matches by text: the transport may raise its own toast for the same failed request. */
    async expectToastText(text) {
        const toast = this.page.locator(this.toastMessage).filter({ hasText: text });
        await expect(toast.first()).toHaveText(text, { timeout: 15000 });
    }

    async expectSharedAppNote(text) {
        await expect(this.page.locator(this.appShared)).toHaveText(text, { timeout: 30000 });
    }

    async expectSharedAppNoteHidden() {
        await expect(this.page.locator(this.appShared)).toHaveCount(0);
    }

    async expectNeedsAdmin(text) {
        await expect(this.page.locator(this.appNeedsAdmin)).toHaveText(text, { timeout: 30000 });
    }

    async expectUseOwnHidden() {
        await expect(this.page.locator(this.appUseOwn)).toHaveCount(0);
    }

    async expectUseSharedVisible() {
        await expect(this.page.locator(this.appUseShared)).toBeVisible();
    }

    async expectOwnAppFieldsVisible() {
        for (const field of [this.ownAuthorizeUrl, this.ownTokenUrl, this.ownClientId, this.ownClientSecret]) {
            await expect(this.page.locator(field)).toBeVisible({ timeout: 10000 });
        }
    }

    async expectOwnAppFieldsHidden() {
        for (const field of [this.ownAuthorizeUrl, this.ownTokenUrl, this.ownClientId, this.ownClientSecret]) {
            await expect(this.page.locator(field)).toHaveCount(0);
        }
    }

    async expectSaveDisabled() {
        await expect(this.page.locator(this.saveBtn)).toBeDisabled();
    }

    /** Enter in the name field submits the form whenever Save is enabled; fails if a create goes out within `ms`. */
    async expectEnterInNameSendsNoCreate(ms = 5000) {
        const listPath = `/api/${this.orgId()}/ai/toolsets`;
        const create = this.page.waitForRequest(
            (req) => req.method() === 'POST' && new URL(req.url()).pathname.endsWith(listPath),
            { timeout: ms },
        );
        await this.page.locator(this.nameField).press('Enter');
        await expect(create, 'a blocked save must not create the toolset').rejects.toThrow(/Timeout/);
    }

    async expectSlackStatus(text) {
        await expect(this.page.locator(this.slackStatus)).toHaveText(text, { timeout: 15000 });
    }

    async expectSharedAppsRedirectUri(value) {
        await expect(this.page.locator(this.sharedAppsRedirectUriField)).toHaveValue(value, { timeout: 15000 });
    }

    async expectSharedAppsRegionNote(text) {
        await expect(this.page.locator(this.sharedAppsRegionNote)).toHaveText(text);
    }

    async expectSharedAppAuthorizeUrl(value) {
        await expect(this.page.locator(this.sharedAppAuthorizeUrlField)).toHaveValue(value);
    }

    async expectSlackFormHidden() {
        await expect(this.page.locator(this.slackForm)).toHaveCount(0, { timeout: 10000 });
    }

    async expectSlackDeleteHidden() {
        await expect(this.page.locator(this.slackDeleteBtn)).toHaveCount(0, { timeout: 15000 });
    }

    async expectConfirmDialogText(text) {
        await expect(this.page.locator(this.confirmDialog)).toContainText(text, { timeout: 10000 });
    }

    async expectAllowOverrideChecked(checked) {
        await expect(this.page.locator(this.allowOverrideSwitch))
            .toHaveAttribute('aria-checked', String(checked), { timeout: 15000 });
    }

    async expectSharedAppsTabAbsent() {
        await expect(this.page.locator(this.sharedAppsTab)).toHaveCount(0);
        await expect(this.page.locator(this.viewTabs)).toHaveCount(0);
    }
}

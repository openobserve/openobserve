// Copyright 2026 OpenObserve Inc.
// AI Toolsets — OAuth authorization-code Connect popup E2E tests
//
// The vendor's authorization server is stubbed at the network layer: `stub-idp.example`
// answers the popup's authorize request by redirecting to the web callback page, as a real
// vendor does. The toolset record and the oauth/* routes are fulfilled by the test, so no
// vendor account, SSRF allowlist or saved toolset is needed and nothing is left to clean up.

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');

const TOOLSET_ID = 'ts_oauth_stub';
const STUB_AUTHORIZE = 'https://stub-idp.example/oauth/authorize';

const orgId = () => process.env['ORGNAME'] || 'default';
const baseUrl = () => process.env['ZO_BASE_URL'] || 'http://localhost:5080';

const toolsetRecord = (connected) => ({
    id: TOOLSET_ID,
    name: 'oauth-stub',
    kind: 'mcp',
    description: 'Stub authorization server',
    needs_credentials: false,
    data: {
        url: 'https://mcp.stub-idp.example/mcp',
        timeout_seconds: 30,
        headers: {},
        auth: {
            type: 'oauth_authorization_code',
            authorize_url: STUB_AUTHORIZE,
            token_url: 'https://stub-idp.example/oauth/token',
            client_id: 'stub-client',
            client_secret: '***',
            ...(connected
                ? {
                      connected_as: 'stub-bot@example.com',
                      access_token: '***',
                      refresh_token: '***',
                  }
                : {}),
        },
    },
});

/** Fulfills the toolset, redirect-URI and oauth/* calls; `state` records what the opener posts. */
async function stubToolsetApi(context, state, callbackQuery) {
    const api = `**/api/${orgId()}/ai/toolsets`;
    await context.route(`${api}/${TOOLSET_ID}`, (route) =>
        route.request().method() === 'GET'
            ? route.fulfill({ json: toolsetRecord(state.connected) })
            : route.fallback(),
    );
    await context.route(`${api}/oauth/redirect_uri`, (route) =>
        route.fulfill({
            json: { redirect_uri: `${baseUrl()}/web/ai/toolsets/oauth/callback` },
        }),
    );
    await context.route(`${api}/${TOOLSET_ID}/oauth/start`, (route) =>
        route.fulfill({
            json: { authorize_url: `${STUB_AUTHORIZE}?client_id=stub-client&state=stub-state` },
        }),
    );
    await context.route(`${api}/${TOOLSET_ID}/oauth/exchange`, (route) => {
        state.exchanges.push(route.request().postDataJSON());
        state.connected = true;
        return route.fulfill({ json: { connected_as: 'stub-bot@example.com' } });
    });
    // The stub authorization server: sends the browser back to the redirect URI.
    await context.route('https://stub-idp.example/**', (route) =>
        route.fulfill({
            status: 302,
            headers: { location: `${baseUrl()}/web/ai/toolsets/oauth/callback?${callbackQuery}` },
        }),
    );
}

async function openToolset(page) {
    await page.goto(
        `${baseUrl()}/web/settings/ai_toolsets?org_identifier=${orgId()}&action=edit&id=${TOOLSET_ID}`,
    );
    await expect(page.locator('[data-test="ai-toolset-oauth-connection"]')).toBeVisible({
        timeout: 30000,
    });
}

test.describe('AI Toolsets OAuth Connect popup', { tag: '@enterprise' }, () => {
    test.describe.configure({ mode: 'serial' });
    let pm;
    let available;

    test.beforeEach(async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        await navigateToBase(page);
        pm = new PageManager(page);
        if (available === undefined) {
            available = await pm.aiToolsetsFormValidation.navigateToAiToolsets();
        }
        test.skip(!available, 'AI Toolsets is an enterprise-only feature — absent in the OSS build');
    });

    test('Connect opens the vendor popup, posts the code back and shows who is connected', {
        tag: ['@ai-toolsets-oauth-connect', '@P1'],
    }, async ({ page, context }) => {
        const state = { connected: false, exchanges: [] };
        await stubToolsetApi(context, state, 'code=stub-code&state=stub-state');
        await openToolset(page);

        await expect(page.locator('[data-test="ai-toolset-oauth-not-connected"]')).toBeVisible();
        await expect(page.locator('[data-test="ai-toolset-oauth-redirect-uri"] input')).toHaveValue(
            `${baseUrl()}/web/ai/toolsets/oauth/callback`,
        );
        await expect(page.locator('[data-test="ai-toolset-oauth-region-note"]')).toBeVisible();

        const popup = page.waitForEvent('popup');
        await page.locator('[data-test="ai-toolset-oauth-connect"]').click();
        await popup;

        await expect(page.locator('[data-test="ai-toolset-oauth-connected-as"]')).toHaveText(
            'Connected as stub-bot@example.com',
            { timeout: 15000 },
        );
        expect(state.exchanges).toEqual([{ code: 'stub-code', state: 'stub-state' }]);
        await expect(page.locator('[data-test="ai-toolset-oauth-reconnect"]')).toBeVisible();
        await expect(page.locator('[data-test="ai-toolset-oauth-disconnect"]')).toBeVisible();
    });

    test('a denial in the popup exchanges nothing and leaves the toolset unconnected', {
        tag: ['@ai-toolsets-oauth-connect', '@P2'],
    }, async ({ page, context }) => {
        const state = { connected: false, exchanges: [] };
        await stubToolsetApi(context, state, 'error=access_denied');
        await openToolset(page);

        const popup = page.waitForEvent('popup');
        await page.locator('[data-test="ai-toolset-oauth-connect"]').click();
        await popup;

        await expect(page.locator('[data-test="o-toast-message"]').first()).toBeVisible({
            timeout: 15000,
        });
        expect(state.exchanges).toEqual([]);
        await expect(page.locator('[data-test="ai-toolset-oauth-not-connected"]')).toBeVisible();
    });
});

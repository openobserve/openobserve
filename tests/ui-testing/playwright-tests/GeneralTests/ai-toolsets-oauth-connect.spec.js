// Copyright 2026 OpenObserve Inc.
// The vendor is stubbed at the network layer; the toolset record and oauth/* routes are
// fulfilled by the test, so no vendor account or saved toolset is needed.

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');

// Expected copy, from aiToolset.oauth.* in web/src/locales/languages/en-US.json.
const CONNECTED_TOAST = 'Integration connected';
const DISCONNECTED_TOAST = 'Integration disconnected in this region';
const AUTHORIZATION_DENIED = 'Access was not granted. Choose Connect to try again.';
const EXCHANGE_FAILED = 'The authorization could not be completed. Please try again.';
const RECONNECT_REQUIRED = 'Reconnect required: the vendor rejected the saved connection.';
const REGION_NOTE =
    'Connection state is per region. Connect and Disconnect apply to this region only; connect each region on its own.';

test.describe('AI Toolsets OAuth Connect popup', { tag: '@enterprise' }, () => {
    test.describe.configure({ mode: 'parallel' });
    let pm;

    test.beforeEach(async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        await navigateToBase(page);
        pm = new PageManager(page);
        await pm.aiToolsetsOAuth.openAiToolsetsList();
    });

    test('Connect opens the vendor popup, posts the code back and shows who is connected', {
        tag: ['@ai-toolsets-oauth-connect', '@P1'],
    }, async ({ context }) => {
        const state = { connected: false, reconnectRequired: false, exchanges: [], disconnects: [] };
        await pm.aiToolsetsOAuth.stubToolsetApi(context, state, { callbackQuery: pm.aiToolsetsOAuth.codeCallbackQuery() });
        await pm.aiToolsetsOAuth.openToolset();

        await pm.aiToolsetsOAuth.expectNotConnected();
        await pm.aiToolsetsOAuth.expectRedirectUri(pm.aiToolsetsOAuth.callbackUrl());
        await pm.aiToolsetsOAuth.expectRegionNote(REGION_NOTE);
        await pm.aiToolsetsOAuth.expectNoReconnectRequired();

        await pm.aiToolsetsOAuth.clickConnectAndWaitForPopup();

        await pm.aiToolsetsOAuth.expectConnectedAs(pm.aiToolsetsOAuth.connectedAsText);
        await pm.aiToolsetsOAuth.expectToastText(CONNECTED_TOAST);
        expect(state.exchanges).toEqual([{ code: pm.aiToolsetsOAuth.stub.code, state: pm.aiToolsetsOAuth.stub.state }]);
        await pm.aiToolsetsOAuth.expectReconnectAndDisconnectVisible();
        testLogger.info('Connect exchanged the code once and shows the connected account');
    });

    test('a denial in the popup exchanges nothing and leaves the toolset unconnected', {
        tag: ['@ai-toolsets-oauth-connect', '@P2'],
    }, async ({ context }) => {
        const state = { connected: false, reconnectRequired: false, exchanges: [], disconnects: [] };
        await pm.aiToolsetsOAuth.stubToolsetApi(context, state, { callbackQuery: pm.aiToolsetsOAuth.deniedCallbackQuery() });
        await pm.aiToolsetsOAuth.openToolset();

        await pm.aiToolsetsOAuth.clickConnectAndWaitForPopup();

        await pm.aiToolsetsOAuth.expectToastText(AUTHORIZATION_DENIED);
        expect(state.exchanges).toEqual([]);
        await pm.aiToolsetsOAuth.expectNotConnected();
    });

    test('a failed code exchange shows the exchange error and leaves the toolset unconnected', {
        tag: ['@ai-toolsets-oauth-connect', '@P2'],
    }, async ({ context }) => {
        const state = { connected: false, reconnectRequired: false, exchanges: [], disconnects: [] };
        await pm.aiToolsetsOAuth.stubToolsetApi(context, state, {
            callbackQuery: pm.aiToolsetsOAuth.codeCallbackQuery(),
            exchangeStatus: 500,
        });
        await pm.aiToolsetsOAuth.openToolset();

        await pm.aiToolsetsOAuth.clickConnectAndWaitForPopup();

        await pm.aiToolsetsOAuth.expectToastText(EXCHANGE_FAILED);
        expect(state.exchanges).toEqual([{ code: pm.aiToolsetsOAuth.stub.code, state: pm.aiToolsetsOAuth.stub.state }]);
        await pm.aiToolsetsOAuth.expectNotConnected();
        await pm.aiToolsetsOAuth.expectConnectEnabled();
    });

    // A popup that looks closed may only have lost its opener, so there is no warning; Connect just works again.
    test('closing the popup before sign-in finishes exchanges nothing and lets Connect start again', {
        tag: ['@ai-toolsets-oauth-connect', '@P2'],
    }, async ({ context }) => {
        const state = { connected: false, reconnectRequired: false, exchanges: [], disconnects: [] };
        await pm.aiToolsetsOAuth.stubToolsetApi(context, state, { vendor: 'stay' });
        await pm.aiToolsetsOAuth.openToolset();

        const popup = await pm.aiToolsetsOAuth.clickConnectAndWaitForPopup();
        await pm.aiToolsetsOAuth.closePopupOnSignInPage(popup);

        await pm.aiToolsetsOAuth.expectConnectEnabled();
        expect(state.exchanges).toEqual([]);
        await pm.aiToolsetsOAuth.expectNotConnected();
    });

    test('Disconnect posts oauth/disconnect and shows the toolset as not connected', {
        tag: ['@ai-toolsets-oauth-connect', '@P1'],
    }, async ({ context }) => {
        const state = { connected: true, reconnectRequired: false, exchanges: [], disconnects: [] };
        await pm.aiToolsetsOAuth.stubToolsetApi(context, state);
        await pm.aiToolsetsOAuth.openToolset();
        await pm.aiToolsetsOAuth.expectConnectedAs(pm.aiToolsetsOAuth.connectedAsText);

        await pm.aiToolsetsOAuth.clickDisconnect();

        await pm.aiToolsetsOAuth.expectNotConnected();
        await pm.aiToolsetsOAuth.expectToastText(DISCONNECTED_TOAST);
        expect(state.disconnects).toEqual(['POST']);
        expect(state.exchanges).toEqual([]);
    });

    // While a reconnect is needed the form says "Not connected" (never "Connected" next to the
    // reconnect line) and offers Connect.
    test('a rejected connection shows Reconnect required until connecting again succeeds', {
        tag: ['@ai-toolsets-oauth-connect', '@P2'],
    }, async ({ context }) => {
        const state = { connected: true, reconnectRequired: true, exchanges: [], disconnects: [] };
        await pm.aiToolsetsOAuth.stubToolsetApi(context, state, { callbackQuery: pm.aiToolsetsOAuth.codeCallbackQuery() });
        await pm.aiToolsetsOAuth.openToolset();

        await pm.aiToolsetsOAuth.expectReconnectRequired(RECONNECT_REQUIRED);
        await pm.aiToolsetsOAuth.expectNotConnected();

        await pm.aiToolsetsOAuth.clickConnectAndWaitForPopup();

        await pm.aiToolsetsOAuth.expectNoReconnectRequired();
        await pm.aiToolsetsOAuth.expectConnectedAs(pm.aiToolsetsOAuth.connectedAsText);
        expect(state.exchanges).toEqual([{ code: pm.aiToolsetsOAuth.stub.code, state: pm.aiToolsetsOAuth.stub.state }]);
        expect(state.disconnects).toEqual([]);
    });
});

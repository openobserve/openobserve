// Copyright 2026 OpenObserve Inc.
// The shared-app routes, the vendor and the toolset record are stubbed at the network layer, so no
// vendor account, saved app or backend support for shared apps is needed.

const {
  test,
  expect,
  navigateToBase,
} = require("../utils/enhanced-baseFixtures.js");
const testLogger = require("../utils/test-logger.js");
const PageManager = require("../../pages/page-manager.js");
const { isCloudEnvironment } = require("../../pages/cloudPages/cloud-env.js");

// Expected copy, from aiToolset.sharedApps.* in web/src/locales/languages/en-US.json.
const CONFIGURED = "Configured";
const NOT_CONFIGURED = "Not configured";
const SAVED_TOAST = "Slack app saved";
const DELETED_TOAST = "Slack app deleted";
const DELETE_TITLE = "Delete the Slack app?";
const SHARED_NOTE = "Connects through this installation's Slack app.";
const NEEDS_ADMIN =
  "An administrator must set up the Slack app for this installation.";
const REGION_NOTE =
  "Register this URL as the redirect (callback) URL of each vendor app. Each region is configured on its own: save the app in every region, with that region's URL.";

test.describe("AI Toolsets shared OAuth apps", { tag: "@enterprise" }, () => {
  test.describe.configure({ mode: "parallel" });
  let pm;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    await pm.aiToolsetsOAuth.openAiToolsetsList();
  });

  test(
    "the operator saves an app in _meta",
    {
      tag: ["@ai-toolsets-shared-apps", "@P1"],
    },
    async ({ context }) => {
      test.skip(isCloudEnvironment(), "Shared OAuth apps live in _meta, which cloud test users cannot enter");
      const state = {
        saved: null,
        allowOrgOverride: true,
        puts: [],
        deletes: [],
        settingsPuts: [],
      };
      await pm.aiToolsetsOAuth.stubOperatorApi(context, state);
      await pm.aiToolsetsOAuth.openSharedAppsTab();

      await pm.aiToolsetsOAuth.expectSlackStatus(NOT_CONFIGURED);
      await pm.aiToolsetsOAuth.expectSharedAppsRedirectUri(
        pm.aiToolsetsOAuth.callbackUrl(),
      );
      await pm.aiToolsetsOAuth.expectSharedAppsRegionNote(REGION_NOTE);

      await pm.aiToolsetsOAuth.clickSlackEdit();
      await pm.aiToolsetsOAuth.expectSharedAppAuthorizeUrl(
        pm.aiToolsetsOAuth.stub.slackAuthorizeUrl,
      );
      await pm.aiToolsetsOAuth.fillSharedAppCredentials(
        "stub-client",
        "stub-secret",
      );
      await pm.aiToolsetsOAuth.clickSharedAppSave();

      await pm.aiToolsetsOAuth.expectSlackStatus(CONFIGURED);
      await pm.aiToolsetsOAuth.expectToastText(SAVED_TOAST);
      await pm.aiToolsetsOAuth.expectSlackFormHidden();
      expect(state.puts).toHaveLength(1);
      expect(state.puts[0]).toMatchObject({
        client_id: "stub-client",
        client_secret: "stub-secret",
        authorize_url: pm.aiToolsetsOAuth.stub.slackAuthorizeUrl,
        token_url: pm.aiToolsetsOAuth.stub.slackTokenUrl,
      });
      expect(state.deletes).toEqual([]);
    },
  );

  test(
    "the operator deletes a configured app after confirming",
    {
      tag: ["@ai-toolsets-shared-apps", "@P1"],
    },
    async ({ context }) => {
      test.skip(isCloudEnvironment(), "Shared OAuth apps live in _meta, which cloud test users cannot enter");
      const state = {
        saved: { client_id: "stub-client" },
        allowOrgOverride: true,
        puts: [],
        deletes: [],
        settingsPuts: [],
      };
      await pm.aiToolsetsOAuth.stubOperatorApi(context, state);
      await pm.aiToolsetsOAuth.openSharedAppsTab();
      await pm.aiToolsetsOAuth.expectSlackStatus(CONFIGURED);

      await pm.aiToolsetsOAuth.clickSlackDelete();
      await pm.aiToolsetsOAuth.expectConfirmDialogText(DELETE_TITLE);
      await pm.aiToolsetsOAuth.clickConfirmDialogPrimary();

      await pm.aiToolsetsOAuth.expectSlackStatus(NOT_CONFIGURED);
      await pm.aiToolsetsOAuth.expectSlackDeleteHidden();
      await pm.aiToolsetsOAuth.expectToastText(DELETED_TOAST);
      expect(state.deletes).toHaveLength(1);
      expect(state.deletes[0]).toMatch(
        /\/api\/_meta\/ai\/toolsets\/shared_apps\/slack$/,
      );
      expect(state.puts).toEqual([]);
    },
  );

  test(
    "cancelling an app edit sends nothing and keeps the app unconfigured",
    {
      tag: ["@ai-toolsets-shared-apps", "@P2"],
    },
    async ({ context }) => {
      test.skip(isCloudEnvironment(), "Shared OAuth apps live in _meta, which cloud test users cannot enter");
      const state = {
        saved: null,
        allowOrgOverride: true,
        puts: [],
        deletes: [],
        settingsPuts: [],
      };
      await pm.aiToolsetsOAuth.stubOperatorApi(context, state);
      await pm.aiToolsetsOAuth.openSharedAppsTab();

      await pm.aiToolsetsOAuth.clickSlackEdit();
      await pm.aiToolsetsOAuth.fillSharedAppCredentials(
        "stub-client",
        "stub-secret",
      );
      await pm.aiToolsetsOAuth.clickSharedAppCancel();

      await pm.aiToolsetsOAuth.expectSlackFormHidden();
      await pm.aiToolsetsOAuth.expectSlackStatus(NOT_CONFIGURED);
      expect(state.puts).toEqual([]);
      expect(state.saved).toBeNull();
    },
  );

  test(
    "turning off Allow orgs to use their own app saves the setting",
    {
      tag: ["@ai-toolsets-shared-apps", "@P2"],
    },
    async ({ context }) => {
      test.skip(isCloudEnvironment(), "Shared OAuth apps live in _meta, which cloud test users cannot enter");
      const state = {
        saved: null,
        allowOrgOverride: true,
        puts: [],
        deletes: [],
        settingsPuts: [],
      };
      await pm.aiToolsetsOAuth.stubOperatorApi(context, state);
      await pm.aiToolsetsOAuth.openSharedAppsTab();
      await pm.aiToolsetsOAuth.expectAllowOverrideChecked(true);

      await pm.aiToolsetsOAuth.toggleAllowOverride();

      await expect
        .poll(() => state.settingsPuts, { timeout: 15000 })
        .toEqual([{ allow_org_override: false }]);
      await pm.aiToolsetsOAuth.reloadSharedAppsTab();
      await pm.aiToolsetsOAuth.expectAllowOverrideChecked(false);
      expect(state.puts).toEqual([]);
    },
  );

  test(
    "an org admin picks Slack and gets the installation app",
    {
      tag: ["@ai-toolsets-shared-apps", "@P1"],
    },
    async ({ context }) => {
      const created = [];
      await pm.aiToolsetsOAuth.stubAvailable(context, {
        allowOrgOverride: true,
        presets: ["slack"],
      });
      await pm.aiToolsetsOAuth.stubSlackPreset(context);
      await pm.aiToolsetsOAuth.stubEmptyToolsetList(context);
      await pm.aiToolsetsOAuth.stubToolsetCreate(context, created);
      await pm.aiToolsetsOAuth.openAddPreset("slack");

      await pm.aiToolsetsOAuth.expectSharedAppNote(SHARED_NOTE);
      await pm.aiToolsetsOAuth.expectOwnAppFieldsHidden();
      await pm.aiToolsetsOAuth.expectRedirectUriHidden();

      await pm.aiToolsetsOAuth.clickSave();
      await expect.poll(() => created.length, { timeout: 15000 }).toBe(1);
      expect(created[0].data.auth).toEqual({
        type: "oauth_authorization_code",
        app: "shared",
      });
      expect(created[0].data.preset).toMatchObject({ id: "slack" });
    },
  );

  test(
    "with no shared app and overrides off, Slack needs an administrator and cannot be saved",
    {
      tag: ["@ai-toolsets-shared-apps", "@P1"],
    },
    async ({ context }) => {
      const created = [];
      await pm.aiToolsetsOAuth.stubAvailable(context, {
        allowOrgOverride: false,
        presets: [],
      });
      await pm.aiToolsetsOAuth.stubSlackPreset(context);
      await pm.aiToolsetsOAuth.stubEmptyToolsetList(context);
      await pm.aiToolsetsOAuth.stubToolsetCreate(context, created);
      await pm.aiToolsetsOAuth.openAddPreset("slack");

      await pm.aiToolsetsOAuth.expectNeedsAdmin(NEEDS_ADMIN);
      await pm.aiToolsetsOAuth.expectUseOwnHidden();
      await pm.aiToolsetsOAuth.expectOwnAppFieldsHidden();
      await pm.aiToolsetsOAuth.expectSaveDisabled();
      await pm.aiToolsetsOAuth.expectEnterInNameSendsNoCreate();
      expect(created).toEqual([]);
    },
  );

  test(
    "Use our own app swaps the installation app for the org's own client fields",
    {
      tag: ["@ai-toolsets-shared-apps", "@P2"],
    },
    async ({ context }) => {
      const created = [];
      await pm.aiToolsetsOAuth.stubAvailable(context, {
        allowOrgOverride: true,
        presets: ["slack"],
      });
      await pm.aiToolsetsOAuth.stubSlackPreset(context);
      await pm.aiToolsetsOAuth.stubEmptyToolsetList(context);
      await pm.aiToolsetsOAuth.stubToolsetCreate(context, created);
      await pm.aiToolsetsOAuth.openAddPreset("slack");
      await pm.aiToolsetsOAuth.expectSharedAppNote(SHARED_NOTE);

      await pm.aiToolsetsOAuth.clickUseOwnApp();

      await pm.aiToolsetsOAuth.expectOwnAppFieldsVisible();
      await pm.aiToolsetsOAuth.expectSharedAppNoteHidden();
      await pm.aiToolsetsOAuth.expectUseSharedVisible();
      await pm.aiToolsetsOAuth.expectRedirectUri(
        pm.aiToolsetsOAuth.callbackUrl(),
      );

      await pm.aiToolsetsOAuth.fillOwnAppCredentials(
        "stub-own-client",
        "stub-own-secret",
      );
      await pm.aiToolsetsOAuth.clickSave();
      await expect.poll(() => created.length, { timeout: 15000 }).toBe(1);
      expect(created[0].data.auth).toMatchObject({
        type: "oauth_authorization_code",
        authorize_url: pm.aiToolsetsOAuth.stub.slackAuthorizeUrl,
        token_url: pm.aiToolsetsOAuth.stub.slackTokenUrl,
        client_id: "stub-own-client",
        client_secret: "stub-own-secret",
      });
      expect(created[0].data.auth).not.toHaveProperty("app");
    },
  );

  test(
    "Connect reaches the stub authorize URL",
    {
      tag: ["@ai-toolsets-shared-apps", "@P1"],
    },
    async ({ context }) => {
      const state = { connected: false, exchanges: [], authorizeHits: [] };
      await pm.aiToolsetsOAuth.stubAvailable(context, {
        allowOrgOverride: true,
        presets: ["slack"],
      });
      await pm.aiToolsetsOAuth.stubSlackPreset(context);
      await pm.aiToolsetsOAuth.stubSharedToolsetApi(context, state);
      await pm.aiToolsetsOAuth.openToolset(
        pm.aiToolsetsOAuth.stub.sharedToolsetId,
      );

      await pm.aiToolsetsOAuth.expectSharedAppNote(SHARED_NOTE);
      await pm.aiToolsetsOAuth.expectRedirectUriHidden();

      await pm.aiToolsetsOAuth.clickConnectAndWaitForPopup();

      await pm.aiToolsetsOAuth.expectConnectedAs(
        pm.aiToolsetsOAuth.connectedAsText,
      );
      expect(state.authorizeHits).toEqual([
        `${pm.aiToolsetsOAuth.stub.slackAuthorizeUrl}?state=${pm.aiToolsetsOAuth.stub.state}`,
      ]);
      expect(state.exchanges).toEqual([
        {
          code: pm.aiToolsetsOAuth.stub.code,
          state: pm.aiToolsetsOAuth.stub.state,
        },
      ]);
    },
  );

  test(
    "an org other than _meta opening view=shared_apps gets the toolset list, not the shared apps tab",
    {
      tag: ["@ai-toolsets-shared-apps", "@P2"],
    },
    async ({ context }) => {
      const sharedAppsReads = [];
      await pm.aiToolsetsOAuth.stubOrgSharedAppsRead(context, sharedAppsReads);

      await pm.aiToolsetsOAuth.openSharedAppsViewInOrg();

      await pm.aiToolsetsOAuth.expectSharedAppsTabAbsent();
      expect(sharedAppsReads).toEqual([]);
    },
  );
});

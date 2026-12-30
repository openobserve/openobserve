// Layout geometry at phone, tablet and laptop widths. Vitest cannot measure real boxes, so these run in the browser.

const { test, expect } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const { ResponsiveLayoutPage, VIEWPORTS, LIST_PAGES, GATE_STATES } = require('../../pages/generalPages/responsiveLayoutPage.js');

const WIDTHS = ['phone', 'tablet', 'laptop'];

test.describe('responsive layout', () => {
  let layout;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    layout = new ResponsiveLayoutPage(page);
  });

  test('the app header keeps every control on screen and apart at phone, tablet and laptop widths', async () => {
    for (const size of WIDTHS) {
      await layout.setViewport(VIEWPORTS[size]);
      await layout.open('/alerts', layout.pageTitle);
      expect(await layout.headerFitsInViewport(), `${size}: header box inside the viewport`).toBe(true);
      expect(await layout.headerControlsOutsideViewport(), `${size}: header controls off screen`).toEqual([]);
      expect(await layout.overlappingHeaderControls(), `${size}: header controls overlapping`).toEqual([]);
    }
  });

  test('list pages show an unclipped title and a reachable primary action on a phone', async () => {
    await layout.setViewport(VIEWPORTS.phone);
    for (const target of LIST_PAGES) {
      await layout.open(target.path, layout.pageTitle);
      expect(await layout.isTitleClipped(), `${target.name}: title is clipped`).toBe(false);
      expect(await layout.isInsideViewport(layout.pageTitle), `${target.name}: title on screen`).toBe(true);
      await expect(async () => {
        expect(await layout.isPrimaryActionReachable(target.action), `${target.name}: primary action reachable`).toBe(true);
      }).toPass({ timeout: 15000 });
    }
  });

  test('an open dialog keeps its node and typed text while the window is resized and rotated', async () => {
    await layout.setViewport(VIEWPORTS.laptop);
    await layout.open('/dashboards', layout.newDashboardBtn);
    await layout.openAddDashboardDialog();
    const typed = `resize_keep_${Date.now().toString(36)}`;
    await layout.typeDashboardName(typed);
    await layout.markDashboardNameInput();

    for (const size of ['phone', 'tablet', 'landscape', 'laptop']) {
      await layout.setViewport(VIEWPORTS[size]);
      await layout.waitBoxStable(layout.addDashboardDialog);
      await expect(layout.dashboardNameInput, `${size}: input still open`).toBeVisible();
      await expect(layout.dashboardNameInput, `${size}: typed text kept`).toHaveValue(typed);
      expect(await layout.dashboardNameInputMark(), `${size}: input node was rebuilt`).toBe('kept');
      expect(await layout.isInsideViewport(layout.addDashboardDialog), `${size}: dialog on screen`).toBe(true);
    }
    await layout.cancelAddDashboard();
  });

  test('the assistant gate surface stays on screen at phone, tablet and laptop widths', async () => {
    await layout.setViewport(VIEWPORTS.laptop);
    // An entitled, configured build opens the chat instead of a gate, and some builds render no button at all.
    test.skip(!GATE_STATES.includes(await layout.assistantStateAfterLoad('/alerts')), 'assistant is not gated on this build');
    test.skip(!(await layout.gateOpensOnClick()), 'the assistant opens the chat, not a gate, on this build');

    for (const size of WIDTHS) {
      await layout.setViewport(VIEWPORTS[size]);
      await layout.open('/alerts', layout.assistantButton);
      await layout.openAssistantGate();
      expect(await layout.isInsideViewport(layout.assistantGate), `${size}: assistant gate inside viewport`).toBe(true);
    }
  });
});

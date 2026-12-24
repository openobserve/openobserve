import { expect } from "@playwright/test";
import { setupTestDashboard } from "./dashCreation.js";

// The editor seeds one x and one y field; a stacked chart also needs a breakdown, so Apply reports an error.
export async function openStackedPanelWithoutBreakdown(
  page,
  pm,
  { dashboardName, stream, panelName, expectedError },
) {
  await setupTestDashboard(page, pm, dashboardName);
  await pm.dashboardCreate.addPanel();
  await pm.chartTypeSelector.selectChartType("stacked");
  await pm.chartTypeSelector.selectStreamType("logs");
  await pm.chartTypeSelector.selectStream(stream);
  await pm.dashboardPanelActions.addPanelName(panelName);
  await pm.dashboardPanelActions.applyDashboardBtn();
  await expect(pm.dashboardPanelValidation.editorErrors).toHaveText(
    expectedError,
  );
}

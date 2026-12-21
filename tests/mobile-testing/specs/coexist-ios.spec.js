const { coexistSuite } = require('../utils/coexistSpec');
const cfg = require('../utils/config');

coexistSuite({
  name: 'iOS · OpenObserve and Datadog SDKs in one app',
  tags: ['@mobile', '@coexist', '@ios-native'],
  appId: cfg.COEXIST_IOS_APP_ID,
  screens: ['HomeViewController', 'DetailsViewController'],
  device: cfg.IOS_SIM_UDID,
  // Only one iOS SDK may own crash reporting, and the app gives it to OpenObserve.
  datadogReportsCrash: false,
  tracksEveryRequest: true,
});

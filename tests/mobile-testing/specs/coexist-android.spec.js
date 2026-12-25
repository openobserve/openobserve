const { coexistSuite } = require('../utils/coexistSpec');
const adb = require('../utils/adb');
const cfg = require('../utils/config');

coexistSuite({
  name: 'Android · OpenObserve and Datadog SDKs in one app',
  tags: ['@mobile', '@coexist', '@android-native'],
  appId: cfg.COEXIST_ANDROID_APP_ID,
  screens: ['MainActivity', 'DetailsActivity'],
  setDatadogFirst: (first) =>
    adb.shell(`settings put global coexist_datadog_first ${first ? 1 : 0}`),
  datadogReportsCrash: true,
});

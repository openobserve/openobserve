// Checks that a released SDK version reached every place a customer installs it from. No device needed.
const fs = require('fs');
const path = require('path');
const { test, expect } = require('@playwright/test');
const { get, latest } = require('../utils/sdkReleases');

const CARDS = path.join(__dirname, '../../../web/src/components/ingestion/setupCard/content');
const PODS = [
  'OpenObserveCore',
  'OpenObserveInternal',
  'OpenObserveRUM',
  'OpenObserveLogs',
  'OpenObserveTrace',
  'OpenObserveSessionReplay',
  'OpenObserveCrashReporting',
  'OpenObserveWebViewTracking',
  'OpenObserveFlags',
  'OpenObserveProfiling',
];

function documented(file, constant) {
  const match = fs
    .readFileSync(path.join(CARDS, file), 'utf8')
    .match(new RegExp(`export const ${constant} = "([^"]+)"`));
  if (!match) throw new Error(`${constant} not found in ${file}`);
  return match[1];
}

/** Every version the published React Native package pins, matched by `pattern` in one of its files. */
async function reactNativePins(file, pattern) {
  const version = await latest.reactNative();
  const text = await (
    await get(`https://unpkg.com/@openobserve/mobile-react-native@${version}/${file}`)
  ).text();
  const pins = [...new Set([...text.matchAll(pattern)].map((m) => m[1]))];
  if (!pins.length) throw new Error(`no native SDK pin found in ${file}@${version}`);
  return pins;
}

test.describe('SDK release channels agree', { tag: ['@sdk-drift'] }, () => {
  for (const pod of PODS) {
    test(`the ${pod} pod is published at the latest iOS SDK version`, async () => {
      const { versions } = await (await get(`https://trunk.cocoapods.org/api/v1/pods/${pod}`)).json();
      expect(versions.map((v) => v.name)).toContain(await latest.ios());
    });
  }

  for (const [sdk, file, constant] of [
    ['ios', 'rumIOS.ts', 'RUM_IOS_SDK_VERSION'],
    ['android', 'rumAndroid.ts', 'RUM_ANDROID_SDK_VERSION'],
    ['reactNative', 'rumReactNative.ts', 'RUM_RN_SDK_VERSION'],
  ]) {
    test(`the ${sdk} install card shows the latest SDK version`, async () => {
      expect(documented(file, constant)).toBe(await latest[sdk]());
    });
  }

  test('the React Native package pins the latest Android SDK', async () => {
    const pins = await reactNativePins(
      'android/build.gradle',
      /ai\.openobserve:o2-sdk-android-[a-z-]+:([0-9A-Za-z.-]+)/g,
    );
    expect(pins).toEqual([await latest.android()]);
  });

  test('the React Native package pins the latest iOS SDK', async () => {
    const pins = await reactNativePins(
      'OpenObserveSDKReactNative.podspec',
      /dependency 'OpenObserve[A-Za-z]+', '([^']+)'/g,
    );
    expect(pins).toEqual([await latest.ios()]);
  });
});

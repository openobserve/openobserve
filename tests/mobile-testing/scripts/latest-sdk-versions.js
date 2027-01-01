// Prints the latest SDK versions as KEY=value lines for $GITHUB_ENV, so a scheduled run tests what customers install today.
const { latest } = require('../utils/sdkReleases');

const ENV_NAMES = {
  O2_IOS_SDK_VERSION: latest.ios,
  O2_ANDROID_SDK_VERSION: latest.android,
  O2_RN_SDK_VERSION: latest.reactNative,
  DD_IOS_SDK_VERSION: latest.datadogIos,
  DD_ANDROID_SDK_VERSION: latest.datadogAndroid,
};

async function main() {
  for (const [name, resolve] of Object.entries(ENV_NAMES)) {
    try {
      console.log(`${name}=${await resolve()}`);
    } catch (e) {
      // An unset name keeps the committed pin, so one registry outage does not cancel the whole run.
      console.error(`::warning::${name}: using the committed pin, because ${e.message}`);
    }
  }
}

main();

// Latest published version of every SDK the fixtures use, read from the public registries.
const { execFileSync } = require('child_process');

async function get(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} returned ${res.status}`);
  return res;
}

function latestStable(versions) {
  const stable = versions.filter((v) => /^\d+\.\d+\.\d+$/.test(v));
  if (!stable.length) throw new Error(`no stable version in: ${versions.join(', ')}`);
  return stable.sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1);
}

function gitTags(repo) {
  const refs = execFileSync('git', ['ls-remote', '--tags', '--refs', repo], { encoding: 'utf8' });
  return [...refs.matchAll(/refs\/tags\/v?(\S+)/g)].map((m) => m[1]);
}

async function mavenVersions(artifact) {
  const xml = await (await get(`https://repo1.maven.org/maven2/${artifact}/maven-metadata.xml`)).text();
  return [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map((m) => m[1]);
}

const latest = {
  ios: async () => latestStable(gitTags('https://github.com/openobserve/openobserve-sdk-ios.git')),
  android: async () => latestStable(await mavenVersions('ai/openobserve/o2-sdk-android-rum')),
  reactNative: async () =>
    latestStable([
      (await (await get('https://registry.npmjs.org/@openobserve/mobile-react-native/latest')).json()).version,
    ]),
  datadogIos: async () => latestStable(gitTags('https://github.com/DataDog/dd-sdk-ios.git')),
  datadogAndroid: async () => latestStable(await mavenVersions('com/datadoghq/dd-sdk-android-rum')),
};

module.exports = { get, latest };

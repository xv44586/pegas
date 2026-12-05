import { readFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const dns = require('node:dns/promises');
const https = require('node:https');
const site = new URL(process.env.PEGAS_FIXTURE_SITE);
const hostname = 'forms.pegas.test';
const publicAddress = '93.184.216.34';
const ca = readFileSync(process.env.PEGAS_FIXTURE_CA);
const lookup = dns.lookup;

dns.lookup = async (name, ...options) => name === hostname
  ? [{ address: publicAddress, family: 4 }]
  : lookup(name, ...options);

for (const method of ['get', 'request']) {
  const original = https[method];
  https[method] = (url, options, receive) => {
    if (!(url instanceof URL) || url.hostname !== hostname) return original(url, options, receive);
    if (typeof options.lookup !== 'function') throw new Error('The browser fixture must use pinned address validation.');
    // Connect only the synthetic target to loopback. TLS still authenticates the registered host.
    return original(url, { ...options, ca, port: site.port,
      lookup: (name, query, callback) => options.lookup(name, query, (error, address, family) => {
        if (error || address !== publicAddress || family !== 4) return callback(new Error('Unexpected approved fixture address.'));
        callback(null, site.hostname, 4);
      }),
    }, receive);
  };
}
syncBuiltinESMExports();

const runtimePath = pathToFileURL(process.env.PEGAS_FIXTURE_PLAYWRIGHT_RUNTIME);
const { PlaywrightRuntime } = await import(runtimePath);
const { chromium } = createRequire(runtimePath)('playwright');
PlaywrightRuntime.prototype.executable = async function () { return process.env.PEGAS_TEST_CHROMIUM; };
PlaywrightRuntime.prototype.launchProfile = async function (directory, interactive) {
  // The fixture uses the browser's test keychain, never the user's system keychain.
  const context = await chromium.launchPersistentContext(directory, {
    executablePath: process.env.PEGAS_TEST_CHROMIUM, headless: true, chromiumSandbox: true, javaScriptEnabled: false,
    serviceWorkers: 'block', proxy: { server: 'http://127.0.0.1:9', bypass: '<-loopback>' }, timeout: 5000,
  });
  if (interactive) {
    await context.addCookies([{ name: 'session', value: 'taint-fixture-session', domain: hostname, path: '/',
      expires: Math.floor(Date.now() / 1000) + 3600, secure: true, httpOnly: true }]);
  }
  return { context, async cleanup() {} };
};

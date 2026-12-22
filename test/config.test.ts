import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig, parseConfig } from '../src/config.ts';

const MINIMAL = 'repo: https://example.com/site.git\nbaseBranch: main\n';

test('fills in the defaults', () => {
  const config = parseConfig(MINIMAL, '/repos/site');
  assert.equal(config.dockerfile, '/repos/site/Dockerfile');
  assert.deepEqual(config.limits, { minutes: 120, memory: '8g', usd: 10 });
  assert.deepEqual(config.services, []);
  assert.equal(config.claudeLogin, 'subscription');
});

test('resolves files against the folder of factory.yml', () => {
  const config = parseConfig(`${MINIMAL}files:\n  - { from: seed/blobs, to: App_Data/blobs }\n`, '/repos/site');
  assert.deepEqual(config.files, [{ from: '/repos/site/seed/blobs', to: 'App_Data/blobs' }]);
});

const refused: [name: string, yaml: string, message: RegExp][] = [
  ['a misspelled key', `${MINIMAL}allowHost: [example.com]`, /unknown key "allowHost"/],
  ['a host pattern', `${MINIMAL}allowHosts: ["*.example.com"]`, /not an exact lowercase host name/],
  ['a host with a scheme', `${MINIMAL}allowHosts: ["https://example.com"]`, /not an exact lowercase host name/],
  ['a service that would replace the proxy', `${MINIMAL}services: { egress: { image: x } }`, /not a usable service name/],
  ['a number where text is needed', `${MINIMAL}env: { PORT: 80 }`, /put the value in quotes/],
  ['an API key', `${MINIMAL}env: { ANTHROPIC_API_KEY: x }`, /claudeLogin/],
  ['the Azure DevOps token as a secret', `${MINIMAL}secrets: [FACTORY_ADO_TOKEN]`, /stays outside the run/],
  ['a value in place of a secret name', `${MINIMAL}secrets: ["abc=123"]`, /not their values/],
  ['an unknown login', `${MINIMAL}claudeLogin: api`, /subscription or api-key/],
  ['a limit of zero', `${MINIMAL}limits: { usd: 0 }`, /above 0/],
  ['a page without a slash', `${MINIMAL}pages: [news]`, /must start with \//],
  ['a tracker over http', `${MINIMAL}azureBoards: { organization: "http://dev.azure.com/x", project: P }`, /https URL/],
  ['a missing repo', 'baseBranch: main', /repo: expected text/],
];
for (const [name, yaml, message] of refused) {
  test(`refuses ${name}`, () => assert.throws(() => parseConfig(yaml, '/'), message));
}

test('the .NET example is valid', () => {
  const config = loadConfig(new URL('../examples/dotnet', import.meta.url).pathname);
  assert.equal(config.services[0]?.name, 'db');
});

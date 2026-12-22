import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig, parseConfig } from '../src/config.ts';

const MINIMAL = 'repo: https://example.com/site.git\nbaseBranch: main\n';
const BOARDS = `${MINIMAL}azureBoards: { organization: "https://dev.azure.com/acme", project: Site }\n`;

test('fills in the defaults', () => {
  const config = parseConfig(MINIMAL, '/repos/site');
  assert.equal(config.dockerfile, '/repos/site/Dockerfile');
  assert.deepEqual(config.limits, { minutes: 120, memory: '8g', usd: 10, rounds: 3 });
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
  ['the Azure DevOps token as a secret', `${MINIMAL}secrets: [FACTORY_ADO_TOKEN]`, /stay outside the run/],
  ['the GitHub token as a secret', `${MINIMAL}secrets: [FACTORY_GITHUB_TOKEN]`, /stay outside the run/],
  ['a value in place of a secret name', `${MINIMAL}secrets: ["abc=123"]`, /not their values/],
  ['a feed that nobody may fill', `${BOARDS}feed: { query: 11111111-2222-3333-4444-555555555555 }`, /list under people/],
  ['a query by name', `${BOARDS}people: [a@b.c]\nfeed: { query: Ready }`, /ID of a saved query/],
  ['a feed without a tracker', `${MINIMAL}people: [a@b.c]\nfeed: { query: 11111111-2222-3333-4444-555555555555 }`, /needs azureBoards/],
  ['an unknown login', `${MINIMAL}claudeLogin: api`, /subscription or api-key/],
  ['a limit of zero', `${MINIMAL}limits: { usd: 0 }`, /above 0/],
  ['half a round', `${MINIMAL}limits: { rounds: 1.5 }`, /whole number/],
  ['a page without a slash', `${MINIMAL}pages: [news]`, /must start with \//],
  ['a tracker over http', `${MINIMAL}azureBoards: { organization: "http://dev.azure.com/x", project: P }`, /https URL/],
  ['a missing repo', 'baseBranch: main', /repo: expected text/],
];
for (const [name, yaml, message] of refused) {
  test(`refuses ${name}`, () => assert.throws(() => parseConfig(yaml, '/'), message));
}

test('the examples are valid', () => {
  assert.deepEqual(loadConfig(new URL('../examples/node', import.meta.url).pathname).allowHosts, ['registry.npmjs.org']);

  const config = loadConfig(new URL('../examples/dotnet', import.meta.url).pathname);
  assert.equal(config.services[0]?.name, 'db');
});

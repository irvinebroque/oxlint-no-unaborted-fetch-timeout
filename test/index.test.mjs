import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import plugin, { rule } from '../src/index.mjs';

const root = resolve(import.meta.dirname, '..');
const oxlintBin =
  process.env.OXLINT_BIN ??
  (existsSync(join(root, 'node_modules/.bin/oxlint'))
    ? join(root, 'node_modules/.bin/oxlint')
    : 'oxlint');

function lintCases(t, cases, ruleConfig = 'error') {
  const dir = mkdtempSync(join(tmpdir(), 'oxlint-no-unaborted-fetch-timeout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, '.oxlintrc.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      categories: { correctness: 'off' },
      jsPlugins: [join(root, 'src/index.mjs')],
      rules: {
        'oxlint-no-unaborted-fetch-timeout/no-unaborted-fetch-timeout': ruleConfig,
      },
    }),
  );
  const files = [];
  for (let i = 0; i < cases.length; i++) {
    const file = `case-${i}.ts`;
    writeFileSync(join(dir, file), cases[i].code);
    files.push(file);
  }
  const result = spawnSync(oxlintBin, ['-c', configPath, '-f', 'json', '--', ...files], {
    cwd: dir,
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.ok([0, 1].includes(result.status), result.stderr || result.stdout);
  const parsed = JSON.parse(result.stdout);
  const byFile = new Map(files.map((file) => [file, []]));
  for (const diag of parsed.diagnostics) {
    assert.equal(diag.code, 'oxlint-no-unaborted-fetch-timeout(no-unaborted-fetch-timeout)');
    const list = byFile.get(diag.filename);
    assert.ok(list, `Unexpected file in diagnostics: ${diag.filename}`);
    list.push(diag);
  }
  return files.map((file, i) => ({
    ...cases[i],
    diagnostics: byFile.get(file),
  }));
}

test('exports plugin metadata and standalone rule', () => {
  assert.equal(plugin.meta.name, 'oxlint-no-unaborted-fetch-timeout');
  assert.equal(plugin.rules['no-unaborted-fetch-timeout'], rule);
});

test('flags Promise.race fetch timeouts without an active AbortSignal', (t) => {
  const results = lintCases(t, [
    {
      name: 'plain fetch(url) raced against setTimeout resolve',
      code: 'Promise.race([fetch(url), new Promise((resolve) => setTimeout(resolve, 10))]);',
    },
    {
      name: 'fetch with literal URL raced against setTimeout reject',
      code: "function run() { return Promise.race([fetch('https://example.invalid'), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 50))]); }",
    },
    {
      name: 'fetch with passive inline AbortController that is never aborted',
      code: 'function run(url) { return Promise.race([fetch(url, { signal: new AbortController().signal }), new Promise((resolve) => setTimeout(resolve, 50))]); }',
    },
    {
      name: 'timer aborts the wrong AbortController',
      code: 'function run(url) { const owner = new AbortController(), other = new AbortController(); const timer = new Promise((resolve) => setTimeout(() => { other.abort(); resolve(); }, 50)); return Promise.race([timer, fetch(url, { signal: owner.signal })]); }',
    },
    {
      name: 'fetch with signal: null',
      code: "function run() { return Promise.race([fetch('https://example.invalid', { signal: null }), new Promise((resolve) => setTimeout(resolve, 10))]); }",
    },
    {
      name: 'fetch with method option but no signal',
      code: "function run() { return Promise.race([fetch('https://example.invalid', { method: 'GET' }), new Promise((resolve) => setTimeout(resolve, 10))]); }",
    },
    {
      name: 'globalThis.fetch with computed Promise.race',
      code: "function run() { return Promise['race']([globalThis['fetch']('https://example.invalid'), new Promise((resolve) => setTimeout(resolve, 10))]); }",
    },
  ]);

  for (const item of results) {
    assert.equal(item.diagnostics.length, 1, item.name);
    assert.match(item.diagnostics[0].message, /fetch can keep running/u, item.name);
  }
});

test('distinguishes proven findings in enforce and audit modes', (t) => {
  const cases = [
    {
      name: 'two-entry race with literal https URL and direct setTimeout resolve is proven',
      code: "function load() { return Promise.race([fetch('https://example.invalid'), new Promise((resolve) => setTimeout(resolve, 50))]); }",
      proven: true,
    },
    {
      name: 'two-entry race with template https URL and arrow callback is proven',
      code: 'function load(id) { return Promise.race([fetch(`https://example.invalid/${id}`), new Promise((done) => setTimeout(() => done(), 10))]); }',
      proven: true,
    },
    {
      name: 'dynamic URL variable is advisory only',
      code: 'function load(url) { return Promise.race([fetch(url), new Promise((resolve) => setTimeout(resolve, 50))]); }',
      proven: false,
    },
    {
      name: 'fetch with init object is advisory only',
      code: "function load() { return Promise.race([fetch('https://example.invalid', { method: 'GET' }), new Promise((done) => setTimeout(done, 10))]); }",
      proven: false,
    },
    {
      name: 'conditional timer inside executor is advisory only',
      code: "function load() { return Promise.race([fetch('https://example.invalid'), new Promise((done) => enabled && setTimeout(done, 10))]); }",
      proven: false,
    },
    {
      name: 'timer extracted to a separate const is advisory only',
      code: "function load() { const timer = new Promise((done) => setTimeout(done, 10)); return Promise.race([fetch('https://example.invalid'), timer]); }",
      proven: false,
    },
  ];

  const enforced = lintCases(t, cases, ['error', 'enforce']);
  for (const item of enforced) {
    assert.equal(item.diagnostics.length, item.proven ? 1 : 0, `enforce: ${item.name}`);
    if (item.proven) {
      assert.equal(item.diagnostics[0].message.startsWith('[enforced] '), false);
    }
  }

  const audited = lintCases(t, cases, ['error', 'audit']);
  for (const item of audited) {
    assert.equal(item.diagnostics.length, 1, `audit: ${item.name}`);
    assert.equal(
      item.diagnostics[0].message.startsWith('[enforced] '),
      item.proven,
      `audit prefix: ${item.name}`,
    );
  }
});

test('allows aborted fetches, AbortSignal.timeout, Request objects, and non-deadline races', (t) => {
  const results = lintCases(t, [
    {
      name: 'fetch with external signal',
      code: 'Promise.race([fetch(url, { signal }), new Promise((resolve) => setTimeout(resolve, 10))]);',
    },
    {
      name: 'fetch with AbortSignal.timeout',
      code: "function run() { return Promise.race([fetch('https://example.invalid', { signal: AbortSignal.timeout(40) }), new Promise((resolve) => setTimeout(resolve, 50))]); }",
    },
    {
      name: 'timer aborts the same AbortController passed to fetch',
      code: 'function run(url) { const c = new AbortController(); return Promise.race([fetch(url, { signal: c.signal }), new Promise((resolve) => setTimeout(() => { c.abort(); resolve(null); }, 50))]); }',
    },
    {
      name: 'fetch with Request instance that may carry its own signal',
      code: 'function run() { return Promise.race([fetch(new Request(url, { signal })), new Promise((done) => setTimeout(done, 10))]); }',
    },
    {
      name: 'fetch with typed Request parameter',
      code: 'function run(req: Request) { return Promise.race([fetch(req), new Promise((done) => setTimeout(done, 10))]); }',
    },
    {
      name: 'Promise.race against non-timer promise',
      code: 'Promise.race([fetch(url), shared]);',
    },
    {
      name: 'setTimeout callback does not settle the promise',
      code: "function run() { return Promise.race([fetch('https://example.invalid'), new Promise((done) => setTimeout(log, 10))]); }",
    },
    {
      name: 'shadowed local fetch parameter',
      code: 'function test(fetch) { Promise.race([fetch(url), new Promise((r) => setTimeout(r, 10))]); }',
    },
    {
      name: 'spread options may contain signal',
      code: "function run(opts) { return Promise.race([fetch('https://example.invalid', { ...opts }), new Promise((r) => setTimeout(r, 10))]); }",
    },
  ]);

  for (const item of results) {
    assert.deepEqual(item.diagnostics, [], item.name);
  }
});

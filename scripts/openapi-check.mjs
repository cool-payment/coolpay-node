#!/usr/bin/env node
// Compares the committed contract snapshot (openapi/merchant-api.json) with the latest CoolPay contract.
//
//   npm run openapi:check -- --file ../coolpay-be/docs/api/merchant-api.json
//   npm run openapi:check -- --url http://127.0.0.1:3043/v1/openapi.json
//   COOLPAY_OPENAPI_SOURCE=<file or URL> npm run openapi:check
//
// Exit 0 when they are the same, 1 when the snapshot drifted (the differences are listed). With --write the
// snapshot is replaced; then run `npm run openapi:generate`, `npm test`, and `npm run test:types` and update the SDK.

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SNAPSHOT = fileURLToPath(new URL('../openapi/merchant-api.json', import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const source = flag('--file') ?? flag('--url') ?? process.env.COOLPAY_OPENAPI_SOURCE;
if (!source) {
  console.error('Usage: npm run openapi:check -- --file <path> | --url <url> [--write]');
  process.exit(2);
}

const latestText = /^https?:\/\//.test(source)
  ? await fetch(source, { headers: { accept: 'application/json' } }).then(async (res) => {
      if (!res.ok) throw new Error(`GET ${source} answered HTTP ${res.status}`);
      return res.text();
    })
  : readFileSync(source, 'utf8');

/** JSON with sorted object keys, so formatting and key order do not count as drift. */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

const snapshot = JSON.parse(readFileSync(SNAPSHOT, 'utf8'));
const latest = JSON.parse(latestText);
if (JSON.stringify(canonical(snapshot)) === JSON.stringify(canonical(latest))) {
  console.log(`openapi:check: the snapshot matches ${source} (contract ${latest.info?.version ?? '?'}).`);
  process.exit(0);
}

const operations = (doc) =>
  new Map(
    Object.entries(doc.paths ?? {}).flatMap(([path, item]) =>
      Object.entries(item)
        .filter(([method]) => ['get', 'post', 'put', 'patch', 'delete'].includes(method))
        .map(([method, op]) => [`${method.toUpperCase()} ${path}`, JSON.stringify(canonical(op))]),
    ),
  );
const before = operations(snapshot);
const after = operations(latest);
const lines = [];
for (const key of after.keys()) if (!before.has(key)) lines.push(`  + ${key} (new operation: add an SDK method)`);
for (const key of before.keys()) if (!after.has(key)) lines.push(`  - ${key} (removed operation)`);
for (const [key, value] of after) if (before.has(key) && before.get(key) !== value) lines.push(`  ~ ${key} (changed)`);
const otherKeys = ['components', 'info', 'servers', 'security', 'tags'].filter(
  (key) => JSON.stringify(canonical(snapshot[key])) !== JSON.stringify(canonical(latest[key])),
);
if (otherKeys.length) lines.push(`  ~ top-level: ${otherKeys.join(', ')}`);

console.error(`openapi:check: the snapshot differs from ${source}:`);
console.error(lines.length ? lines.join('\n') : '  (only vendor extensions or descriptions differ)');
if (args.includes('--write')) {
  writeFileSync(SNAPSHOT, `${JSON.stringify(latest, null, 2)}\n`);
  console.error('Snapshot updated. Now run: npm run openapi:generate && npm test && npm run build && npm run test:types');
}
process.exit(1);

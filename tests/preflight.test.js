import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runPreflight, checkPricingPages, htmlToText } from '../scripts/preflight.js';
import { validEvidence } from './helpers.js';

const fixedNow = Date.parse('2026-11-28T12:00:00Z');

test('preflight fails without evidence (current repo state)', async () => {
  const r = await runPreflight({ evidencePath: '/nonexistent/evidence.json', now: fixedNow, env: {} });
  assert.equal(r.ok, false);
  assert.ok(r.checks.find((c) => c.name.startsWith('provider evidence')).ok === false);
});

test('preflight CLI exits 1 by default', () => {
  const r = spawnSync(process.execPath, ['scripts/preflight.js', '--evidence', '/nonexistent.json'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /deployment blocked/);
});

test('preflight passes with fresh evidence + matching pricing pages', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zc-pf-'));
  const ep = path.join(dir, 'e.json');
  await writeFile(ep, JSON.stringify(validEvidence(fixedNow)));
  const fetchImpl = async (url) => new Response(`<p>Features pause when quotas are exhausted</p> 500,000 <b>AllocationQuota.FreeTierOnly</b> 90 days ${url}`);
  const r = await runPreflight({ evidencePath: ep, online: true, fetchImpl, now: fixedNow, env: {} });
  assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.ok)));
});

test('preflight without --online never passes', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zc-pf-'));
  const ep = path.join(dir, 'e.json');
  await writeFile(ep, JSON.stringify(validEvidence(fixedNow)));
  const r = await runPreflight({ evidencePath: ep, now: fixedNow, env: {} });
  assert.equal(r.ok, false);
});

test('pricing drift is detected', async () => {
  const watch = { pages: [{ url: 'https://a', required: ['Features pause when quotas are exhausted'], forbidden: ['overage'] }] };
  assert.equal((await checkPricingPages(watch, async () => new Response('Overage billed hourly'))).length, 1);
  assert.equal((await checkPricingPages(watch, async () => new Response('Features pause when quotas are exhausted; overage'))).length, 1);
  assert.equal((await checkPricingPages(watch, async () => new Response('x', { status: 500 }))).length, 1);
  assert.equal((await checkPricingPages(watch, async () => { throw new Error('offline'); })).length, 1);
});

test('htmlToText collapses markup', () => {
  assert.equal(htmlToText('<div>Features <b>pause</b>\n when</div>').trim(), 'Features pause when');
});

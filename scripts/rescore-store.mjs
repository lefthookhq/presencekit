#!/usr/bin/env node
/**
 * Re-scores an existing store without re-fetching: reads the stored observations and runs today's
 * health model over them. Use it after the health model changes, to see what the corpus would say
 * now instead of re-running the whole import.
 *
 *   node scripts/rescore-store.mjs .data/listings [--json] [--reclassify]
 *
 * `--reclassify` re-derives each listing's `type` from its URL with today's `guessListingType`. The
 * stored type is what the corpus recorded at import time; the re-derived one is what an import would
 * do today, so print both when a profile default changed.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { computeHealth, guessListingType } from '../dist/index.js';

const dir = process.argv[2];
if (!dir) {
  console.error('usage: rescore-store.mjs <fs-store-dir> [--json] [--reclassify]');
  process.exit(2);
}
const asJson = process.argv.includes('--json');
const reclassify = process.argv.includes('--reclassify');

const listings = JSON.parse(await readFile(join(dir, 'listings.json'), 'utf8'));

async function observationsFor(listing) {
  try {
    const raw = await readFile(join(dir, 'observations', `${listing.id}.jsonl`), 'utf8');
    return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

async function scoreAll(getType) {
  const axes = { allowed: {}, content: {}, performance: {} };
  const failing = new Map();
  const types = {};
  const typeFailing = {};
  let rescored = 0;
  for (const stored of Object.values(listings)) {
    const observations = await observationsFor(stored);
    if (observations.length === 0) continue;
    const listing = { ...stored, type: getType(stored) };
    const latest = observations[observations.length - 1];
    const previous = observations.length > 1 ? observations[observations.length - 2] : null;
    const scores = computeHealth({ listing, observation: latest, previous });
    rescored += 1;
    types[listing.type] = (types[listing.type] ?? 0) + 1;
    for (const score of scores) {
      const bucket = axes[score.axis];
      bucket[score.status] = (bucket[score.status] ?? 0) + 1;
      for (const check of score.checks) {
        if (check.ok === false) {
          failing.set(check.id, (failing.get(check.id) ?? 0) + 1);
          const perType = (typeFailing[check.id] ??= {});
          perType[listing.type] = (perType[listing.type] ?? 0) + 1;
        }
      }
    }
  }
  return {
    rescored,
    types,
    axes,
    failing: Object.fromEntries([...failing.entries()].sort((a, b) => b[1] - a[1])),
    failingByType: typeFailing,
  };
}

function print(label, result) {
  console.log(`\n${label}: re-scored ${result.rescored} listing(s) from stored observations (no network)`);
  console.log(`  types ${Object.entries(result.types).sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t} ${n}`).join(' · ')}`);
  for (const [axis, statuses] of Object.entries(result.axes)) {
    const total = Object.values(statuses).reduce((sum, count) => sum + count, 0);
    const parts = Object.entries(statuses)
      .sort((a, b) => b[1] - a[1])
      .map(([status, count]) => `${status} ${count}`);
    console.log(`  ${axis.padEnd(12)} ${String(total).padStart(4)}  ${parts.join(' · ')}`);
  }
  console.log('  failing checks');
  for (const [id, count] of Object.entries(result.failing)) {
    const perType = result.failingByType[id] ?? {};
    const detail = Object.entries(perType).sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t} ${n}`).join(', ');
    console.log(`    ${String(count).padStart(4)}  ${id}  (${detail})`);
  }
}

const stored = await scoreAll((listing) => listing.type);
const reguessed = reclassify ? await scoreAll((listing) => guessListingType(listing.url)) : null;

if (asJson) {
  console.log(JSON.stringify(reclassify ? { stored, reguessed } : stored, null, 2));
} else {
  print('stored types', stored);
  if (reguessed) print('types re-derived from URL (what an import does today)', reguessed);
}

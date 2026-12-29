import test from 'node:test';
import assert from 'node:assert/strict';
import { planDistribution, validateDistribution } from '../dist/domain.js';
import { planDistribution as publicPlan, LISTING_STATUSES, LISTING_TYPES } from '../dist/index.js';

const target = { destinationId: 'hub', type: 'registry' };
const listing = { ...target, ecosystem: 'tools', id: 'lst_1', url: 'https://hub.example/item', status: 'verified' };
function input() {
  return {
    destinations: [{ id: 'hub', name: 'Example Hub', types: ['registry', 'marketplace'] }],
    strategies: [
      { ecosystem: 'tools', priority: 'active', targets: [{ ...target }] },
      { ecosystem: 'apps', priority: 'planned', targets: [{ ...target, type: 'marketplace' }] },
    ],
    listings: [{ ...listing, internalNotes: 'private' }],
  };
}

test('one destination supports multiple channels without inflating listing counts', () => {
  const data = input();
  const original = structuredClone(data);
  const rows = planDistribution(data);
  assert.equal(planDistribution, publicPlan);
  assert.deepEqual(rows[0], {
    ...target, name: 'Example Hub', ecosystem: 'tools', priority: 'active', opportunity: false,
    listings: [{ id: listing.id, url: listing.url, status: 'verified' }],
  });
  assert.equal(rows[1].opportunity, true);
  assert.deepEqual(rows[1].listings, []);
  assert.deepEqual(data, original);
  assert.equal(planDistribution({ ...data, listings: [] })[0].opportunity, true);
  rows[0].listings[0].status = 'live';
  assert.deepEqual(data, original);
});

test('exclude and defer suppress opportunities and retain evidence', () => {
  const data = input();
  data.strategies[0].priority = 'excluded';
  data.strategies[1].priority = 'deferred';
  const rows = planDistribution(data);
  assert.deepEqual(rows.map(r => r.opportunity), [false, false]);
  assert.equal(rows[0].listings.length, 1);
  data.listings = [];
  assert.equal(planDistribution(data)[0].opportunity, false);
});

test('multiple records keep their lifecycle and exact URLs on a single channel', () => {
  const data = input();
  data.destinations[0].types = [...LISTING_TYPES, 'registry', 'directory', 'repository'];
  data.listings = LISTING_STATUSES.map(status => ({
    ...listing, id: status, status, url: 'https://hub.example/' + status,
  }));
  const records = planDistribution(data)[0].listings;
  assert.deepEqual(records.map(r => r.status), LISTING_STATUSES);
  assert.deepEqual(records.map(r => r.url), data.listings.map(l => l.url));
});

test('ambiguous assignments and invalid evidence fail closed', () => {
  for (const change of [
    d => d.destinations.push(d.destinations[0]),
    d => d.destinations[0].types.push('registry'),
    d => d.destinations[0].types.push('constructor'),
    d => d.strategies.push(d.strategies[0]),
    d => d.strategies[0].targets.push(target),
    d => d.strategies[0].targets[0].type = 'other',
    d => d.strategies[0].priority = '__proto__',
    d => d.listings.push(listing),
    d => d.listings[0].destinationId = 'other',
    d => d.listings[0].ecosystem = 'apps',
    d => d.listings[0].status = 'published',
    d => d.listings[0].url = 'javascript:void(0)',
    d => d.listings[0].url = 'https://user:pass@hub.example/',
    d => d.listings[0].url = '',
    d => d.strategies = null,
  ]) {
    const data = input();
    change(data);
    assert.throws(() => validateDistribution(data), TypeError, String(change));
  }
  assert.throws(() => validateDistribution(null), TypeError);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ListingDuplicateError, ListingOwnedError, MemoryStore, PresenceEngine } from '../dist/index.js';
import { fakeResponse, PAGE_V1 } from './helpers/fixtures.mjs';

const [alias, first, last] = ['alias', 'first', 'last'].map(path => 'https://directory.example.com/' + path);

async function fixture(operation, finalOwner) {
  const store = new MemoryStore();
  let moved = false;
  const fetcher = {
    async fetch({ url }) {
      if (moved && url === alias) {
        // The landing URL is deliberately absent from redirects, as with some fetch adapters.
        return fakeResponse(url, '<title>Landing page</title>', 200, { redirects: [first], finalUrl: last });
      }
      return fakeResponse(url, PAGE_V1);
    },
  };
  const engine = new PresenceEngine({ store, fetcher });
  await engine.init();
  const [initial] = await engine.importUrls([first], { ownerId: 'a' });
  if (finalOwner) await engine.importUrls([last], { ownerId: finalOwner });
  const pin = operation === 'fresh' ? null : (await engine.importUrls([alias], { ownerId: 'a' }))[0];
  moved = true;

  const writes = [];
  for (const key of ['putListing', 'appendObservation', 'appendHealthScores', 'appendEvent']) {
    const write = store[key].bind(store);
    store[key] = (...args) => {
      writes.push(key === 'appendEvent' ? args[0].type : key);
      return write(...args);
    };
  }
  const run = () => operation === 'check'
    ? engine.check({ ids: [pin.listing.id], ownerId: 'a' })
    : engine.importUrls([alias], { ownerId: 'a', name: 'New name' });
  return { store, writes, run, initial };
}

for (const operation of ['fresh', 'reimport', 'check']) {
  for (const owner of ['b', 'a']) {
    const verdict = owner === 'b' ? 'listing_owned' : 'listing_duplicate';
    test(operation + ': a held intermediate hop and a held destination give ' + verdict, async () => {
      const { run, writes } = await fixture(operation, owner);
      if (operation === 'check') {
        const [result] = await run();
        assert.equal(result.refusal, verdict);
        assert.equal(result.observation, null);
        assert.deepEqual(writes, ['note']);
      } else {
        await assert.rejects(run(), owner === 'b' ? ListingOwnedError : ListingDuplicateError);
        assert.deepEqual(writes, []);
      }
    });
  }

  test(operation + ': an unavailable final ownership lookup aborts before any writes', async () => {
    const { store, run, writes } = await fixture(operation, 'b');
    const find = store.findListingByUrl.bind(store);
    store.findListingByUrl = async url => {
      if (url === last) throw new Error('store unavailable');
      return find(url);
    };
    await assert.rejects(run(), /ownership lookup failed/i);
    assert.deepEqual(writes, []);
  });
}

test('a single held hop still folds into its own listing after the full chain is checked', async () => {
  const { run, store, initial } = await fixture('fresh', null);
  const [result] = await run();
  assert.equal(result.created, false);
  assert.equal(result.listing.id, initial.listing.id);
  assert.equal(result.observation.listingId, result.listing.id);
  assert.equal(result.listing.name, 'New name');
  assert.equal((await store.listListings()).length, 1);
});

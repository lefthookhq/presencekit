import test from 'node:test';
import assert from 'node:assert/strict';
import { createListingsStore } from 'presencekit/headless';
import { PresenceError } from 'presencekit/client';

test('read-only store works without DOM, coalesces busy clicks and supports unsubscribe', async () => {
  const store = createListingsStore({list: async () => []});
  const events = [];
  const stop = store.subscribe(() => events.push(store.getSnapshot().busy));
  assert.equal(store.recheck, undefined);
  assert.equal(store.toggleComparison, undefined);
  assert.equal(store.importUrl, undefined);
  const first = store.refresh();
  assert.equal(await store.refresh(), false);
  assert.equal(await first, true);
  stop();
  await store.refresh();
  assert.deepEqual(events, [true, false]);
});

test('commands reload listings, distinguish baseline from closed and clear on denial', async () => {
  let count = 0;
  let denied = false;
  const store = createListingsStore({
    list: async () => [{id:'a', changes:count}],
    importUrl: async url => { assert.equal(url, 'https://example.org'); },
    recheck: async () => { count++; },
    diff: async () => {
      if (denied) throw new PresenceError(403,'Denied');
      return null;
    }
  });
  await store.importUrl(' https://example.org ');
  await store.toggleComparison('a');
  assert.equal(store.getSnapshot().comparisons.get('a'), null);
  await store.toggleComparison('a');
  assert.equal(store.getSnapshot().comparisons.has('a'), false);
  await store.recheck('a');
  assert.equal(store.getSnapshot().listings[0].changes, 1);
  denied = true;
  await store.toggleComparison('a');
  assert.deepEqual(store.getSnapshot().listings, []);
  assert.equal(store.getSnapshot().error, 'Denied');
  await store.refresh();
  assert.equal(store.getSnapshot().error, null);
});

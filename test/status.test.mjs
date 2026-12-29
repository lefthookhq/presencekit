import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canTransition,
  assertTransition,
  ALLOWED_TRANSITIONS,
  LISTING_STATUSES,
  isListingStatus,
} from '../dist/index.js';

test('status: the documented happy path is legal', () => {
  const path = ['target', 'verified', 'applied', 'in_review', 'live'];
  for (let i = 0; i < path.length - 1; i += 1) {
    assert.equal(canTransition(path[i], path[i + 1]).ok, true, `${path[i]} → ${path[i + 1]}`);
  }
});

test('status: you cannot skip verified on the way to applied', () => {
  assert.equal(canTransition('target', 'applied').ok, false);
  assert.equal(canTransition('target', 'live').ok, false);
});

test('status: live is reachable only from in_review', () => {
  assert.equal(canTransition('applied', 'live').ok, false);
  assert.equal(canTransition('in_review', 'live').ok, true);
});

test('status: lapsed is reachable from settled states and re-verifies, never silently re-lives', () => {
  for (const from of ['live', 'rejected', 'declined', 'verified']) {
    assert.equal(canTransition(from, 'lapsed').ok, true, `${from} → lapsed`);
  }
  assert.equal(canTransition('lapsed', 'live').ok, false);
  assert.equal(canTransition('lapsed', 'verified').ok, true);
});

test('status: a no-op transition is rejected with a reason', () => {
  const result = canTransition('live', 'live');
  assert.equal(result.ok, false);
  assert.match(result.reason, /already live/);
});

test('status: assertTransition throws with the allowed set spelled out', () => {
  assert.throws(() => assertTransition('target', 'live'), /illegal transition target → live/);
});

test('status: every status appears in the transition table', () => {
  for (const status of Object.keys(ALLOWED_TRANSITIONS)) {
    assert.ok(Array.isArray(ALLOWED_TRANSITIONS[status]));
  }
  assert.equal(Object.keys(ALLOWED_TRANSITIONS).length, 8);
});

test('status: the vocabulary a route validates against is the table, and the table is closed', () => {
  // LISTING_STATUSES is what the REST door answers 400 with, so it must be the table's own keys —
  // a hand-kept list would let the door advertise a word the machine cannot take (or vice versa).
  assert.deepEqual(LISTING_STATUSES.slice().sort(), Object.keys(ALLOWED_TRANSITIONS).sort());
  assert.equal(new Set(LISTING_STATUSES).size, LISTING_STATUSES.length, 'no status is listed twice');
  for (const from of LISTING_STATUSES) {
    assert.equal(
      ALLOWED_TRANSITIONS[from].includes(from),
      false,
      `${from} offers itself, but canTransition refuses a no-op — the table would advertise a move that always 409s`,
    );
    for (const to of ALLOWED_TRANSITIONS[from]) {
      assert.ok(isListingStatus(to), `ALLOWED_TRANSITIONS.${from} offers ${to}, which is not a status`);
      assert.equal(canTransition(from, to).ok, true, `${from} → ${to} is offered but refused`);
    }
  }
  for (const bad of ['', 'shipped', 'Target', null, 42, ['live']]) {
    assert.equal(isListingStatus(bad), false, `${JSON.stringify(bad)} is not a status`);
  }
});

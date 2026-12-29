import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileListing } from '../dist/domain.js';
import { reconcileListing as fromRoot } from '../dist/index.js';

const expected = Object.freeze({
  repository: 'https://git.example/team/spark',
  server: 'io.example.team/spark',
  endpoint: 'https://spark.example/mcp',
});
const url = 'https://hub.example/servers/spark';
const input = Object.freeze({ url, expected, outcome: 'found' });
const match = record => reconcileListing({ ...input, record });

test('single structured identity anchors confirm with no network or workspace state', () => {
  assert.equal(reconcileListing, fromRoot);
  for (const [key, value] of Object.entries(expected)) {
    assert.deepEqual(match(Object.freeze({[key]: value})), { status: 'confirmed', matched: [key], conflicts: [] });
  }
  assert.deepEqual(match({ ...expected, repository: 'https://GIT.example:443/team/spark/' }), {
    status: 'confirmed', matched: ['repository','server','endpoint'], conflicts: [],
  });
});

test('weak, conflicting or malformed evidence always requires review', () => {
  for (const record of [
    undefined, null, {}, {name: 'spark', reason: expected.repository, verdict: 'listed', confidence: 1},
    {server: 'spark'}, {server: expected.server + '-fork'}, {endpoint: expected.endpoint + '/'},
    {repository: expected.repository + '/issues'}, {repository: 'https://git.example.evil.test/team/spark'},
    {endpoint: 'https://user@spark.example/mcp'}, {endpoint: expected.endpoint + '?other=1'},
    {repository: expected.repository + '#spark'}, {repository: [expected.repository]},
  ]) assert.equal(match(record).status, 'ambiguous');
  assert.deepEqual(match({...expected, endpoint: 'https://other.example/mcp'}), {
    status: 'ambiguous', matched: ['repository','server'], conflicts: ['endpoint'],
  });
});

test('provider failures and absence do not confirm even with stale anchor data', () => {
  for (const [outcome,status] of [['blocked','blocked'],['unreachable','unreachable'],['not_found','no_match']]) {
    assert.deepEqual(reconcileListing({...input, record: expected, outcome}), {status, matched: [], conflicts: []});
  }
});

test('tracked status is scoped to the supplied URL inventory', () => {
  assert.equal(reconcileListing({...input, trackedUrls: ['https://HUB.example/servers/spark']}).status, 'tracked');
  assert.equal(reconcileListing({...input, trackedUrls: [url], outcome: 'blocked'}).status, 'tracked');
  assert.equal(reconcileListing({...input, trackedUrls: [url + '?fork=true']}).status, 'ambiguous');
  assert.equal(reconcileListing({...input, trackedUrls: []}).status, 'ambiguous');
});

test('invalid trusted data is rejected without echoing input', () => {
  for (const fields of [{url:'http://hub.example'}, {url:'javascript:alert(1)'}, {url:'https://x:y@hub.example'},
    {expected: {}}, {expected: {server:'spark'}}, {expected: {repository:'https://git.example'}},
    {expected:{endpoint:'https://spark.example/mcp?token=x'}}, {outcome:'unknown'}, {trackedUrls: 'x'}]) {
    assert.throws(() => reconcileListing({...input,...fields}), TypeError);
  }
});

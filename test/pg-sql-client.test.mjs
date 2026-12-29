// A host that already owns its Postgres connection must not hand the kernel a second connection
// string: two pools against one database is exactly what a mounting host should never do. postgres.js
// (what a Supabase/Deno edge function uses) runs parameterized SQL through `.unsafe(text, params)`
// and returns rows directly, so it needs a two-line narrowing rather than its own adapter.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPostgresStore, pgClientFromSql } from '../dist/index.js';

/** A stand-in for postgres.js: callable as a tagged template, parameterized through .unsafe(). */
function fakeSql({ rowsFor } = {}) {
  const calls = [];
  const sql = (strings, ...values) => {
    calls.push({ text: String(strings.raw ? strings.raw.join('?') : strings), values });
    return Promise.resolve([]);
  };
  sql.unsafe = async (text, parameters = []) => {
    calls.push({ text, parameters });
    return rowsFor ? (rowsFor(text, parameters) ?? []) : [];
  };
  sql.end = async () => {
    throw new Error('the store ended a connection the host lent it');
  };
  return { sql, calls };
}

test('a postgres.js client is narrowed to the one method the adapter needs', async () => {
  const { sql, calls } = fakeSql();
  const client = pgClientFromSql(sql);
  const result = await client.query('select $1 as one', [1]);
  assert.deepEqual(result, { rows: [] });
  assert.deepEqual(calls, [{ text: 'select $1 as one', parameters: [1] }]);
});

test('the store runs its schema and its reads through the injected client', async () => {
  const { sql, calls } = fakeSql({
    rowsFor: (text) => (text.includes('presence_listings') ? [] : []),
  });
  const store = createPostgresStore(pgClientFromSql(sql));
  await store.init();
  assert.match(calls[0].text, /CREATE TABLE IF NOT EXISTS presence_listings/);
  assert.equal(await store.getListing('lst_missing'), null);
  assert.ok(calls.some((call) => /presence_listings/i.test(call.text)));
});

test('close() never ends a connection the host owns', async () => {
  const { sql } = fakeSql();
  const store = createPostgresStore(pgClientFromSql(sql));
  await store.init();
  await store.close(); // the fake's end() throws, so this proves ownsClient stayed false
});

test('a client without .unsafe is refused by name, not by a runtime TypeError', () => {
  assert.throws(() => pgClientFromSql({}), /needs a client with \.unsafe\(text, params\)/);
  assert.throws(() => pgClientFromSql(null), /needs a client with \.unsafe/);
});

test('a driver that already answers { rows } passes straight through createPostgresStore', async () => {
  const seen = [];
  const client = {
    async query(text, values) {
      seen.push({ text, values });
      return { rows: [] };
    },
  };
  const store = createPostgresStore(client);
  await store.init();
  assert.match(seen[0].text, /CREATE TABLE/);
});

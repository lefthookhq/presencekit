import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PresenceEngine, MemoryStore, startServer } from 'presencekit';
import { createPresenceClient } from 'presencekit/client';
import { DriftComparison, HealthIndicator } from 'presencekit/react';

test('standalone client talks to the real REST adapter without an owner argument', async t => {
  let copy = 'Before';
  const store = new MemoryStore();
  const engine = new PresenceEngine({store, fetcher: { async fetch({url}) {
    const body = '<title>Acme</title><meta name="description" content="' + copy + '">';
    return {url, finalUrl:url, body, bytes:body.length, headers:{}, status:200,
      durationMs:1, attempts:1, redirects:[], fetchedAt:new Date().toISOString()};
  }}});
  await engine.init();
  const server = await startServer({engine,port:0,tokens:{alice:'account-a',bob:'account-b'}});
  t.after(async () => { await server.close(); await store.close(); });
  const as = token => createPresenceClient({baseUrl:server.url+'/api',transport:(url,init)=>
    fetch(url,{...init,headers:{...init.headers,authorization:'Bearer '+token}})});
  const client = as('alice');
  await client.importUrl('https://example.test/partner');
  const [row] = await client.list();
  assert.equal(row.axes.performance.status,'unknown');
  assert.equal(row.changes,null);
  assert.equal(await client.diff(row.id),null);
  assert.deepEqual(await as('bob').list(),[]);
  await assert.rejects(as('bob').recheck(row.id), {status:404});
  copy = 'After';
  await client.recheck(row.id);
  const changes = await client.diff(row.id);
  assert.equal(changes[0].before,'Before');
  assert.equal(changes[0].after,'After');
  assert.equal((await client.list())[0].changes,1);
});

test('unified API supports mounts, preserves zero and blocked, and never invents ownership', async () => {
  const calls = [];
  const client = createPresenceClient({api:'seanstack',baseUrl:'/team/api/presence/',transport:async (path,init)=>{
    calls.push([path,init]);
    return Response.json({listings:[{id:'a',url:'https://example.test',axes:{
      allowed:{status:'unhealthy',score:0}, content:{status:'blocked',score:null}
    },drift:{changes:0}}]});
  }});
  const [listing] = await client.list();
  assert.equal(listing.axes.allowed.score,0);
  assert.equal(listing.axes.content.status,'blocked');
  assert.equal(listing.axes.performance.score,null);
  assert.equal(listing.changes,0);
  await client.importUrl('https://example.test');
  await client.recheck('a');
  assert.deepEqual(calls.map(([p])=>p),['/team/api/presence/listings','/team/api/presence/import','/team/api/presence/listings/a/check']);
  assert.deepEqual(JSON.parse(calls[1][1].body),{url:'https://example.test'});
  await assert.rejects(client.recheck('../accounts'));
  const html = renderToStaticMarkup(h(HealthIndicator,{listing}));
  assert.match(html,/0 · unhealthy/);
  assert.match(html,/blocked/);
  assert.match(html,/unknown/);
});

test('malformed results, authorization errors and untrusted markup',async()=>{
  const bad = response => createPresenceClient({transport:async()=>response}).list();
  await assert.rejects(bad(Response.json({})), /Expected a list/);
  await assert.rejects(bad(new Response('private details',{status:403})), {status:403,message:'You do not have access.'});
  const html = renderToStaticMarkup(h(DriftComparison,{changes:[
    {field:'description',severity:'material',before:null,after:'<script>bad</script>'}
  ]}));
  assert.match(html,/Not present/);
  assert.doesNotMatch(html,/<script>/);
});

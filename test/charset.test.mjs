/**
 * A page is decoded in the charset it declares.
 *
 * Measured before the fix, on the built CLI against a real http fixture: a page served as
 * `text/html; charset=windows-1252` whose title is `Café Brünch “Paris”` was stored as
 * `Caf� Br�nch �Paris�` — `Response.text()` is UTF-8 unconditionally, so every byte above ASCII
 * became U+FFFD — and the listing was named `Caf�`. A page that declared its encoding only with
 * `<meta charset="windows-1252">` came out as `Cr�me Br�l�e`. Both were imported `ok`, graded
 * `content:healthy`, and the corrupted title is what every later claim cites; a re-check of the same
 * page after the fix would read as material drift.
 *
 * These tests pin the rule (BOM → Content-Type → `<meta>` in the first 1024 bytes → UTF-8), the
 * C1 punctuation Node's ICU leaves as control characters, and that `bytes` is the byte count that
 * arrived rather than the UTF-8 length of the decoded string.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  bomCharset,
  charsetFromContentType,
  charsetFromMeta,
  decodePage,
  fixWindows1252,
  HttpFetcher,
  MemoryStore,
  PresenceEngine,
  META_SCAN_BYTES,
} from '../dist/index.js';

const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;

const bytes = (...parts) =>
  new Uint8Array(
    Buffer.concat(
      parts.map((part) => {
        if (typeof part === 'string') return Buffer.from(part, 'utf8');
        if (Array.isArray(part)) return Buffer.from(part);
        return Buffer.from([part]);
      }),
    ),
  );

const html = (head, body = '<p>ok</p>') =>
  `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;

// ---------------------------------------------------------------------------------------------
// The label the document declares
// ---------------------------------------------------------------------------------------------

test('charsetFromContentType: reads the parameter, with or without quotes, and nothing else', () => {
  assert.equal(charsetFromContentType('text/html; charset=windows-1252'), 'windows-1252');
  assert.equal(charsetFromContentType('text/html; charset="Windows-1252"'), 'windows-1252');
  assert.equal(charsetFromContentType('Text/HTML;charset=UTF-8; boundary=x'), 'utf-8');
  assert.equal(charsetFromContentType('text/html'), null);
  assert.equal(charsetFromContentType('text/html; charset='), null);
  assert.equal(charsetFromContentType('text/html; charset=""'), null);
  assert.equal(charsetFromContentType(null), null);
  // A parameter that merely contains the word is not the parameter.
  assert.equal(charsetFromContentType('text/html; x-charset=utf-16le'), null);
});

test('charsetFromMeta: both forms the standard defines, and only inside the first 1024 bytes', () => {
  assert.equal(charsetFromMeta(bytes(html('<meta charset="windows-1252">'))), 'windows-1252');
  assert.equal(charsetFromMeta(bytes(html("<meta charset='ISO-8859-1'>"))), 'iso-8859-1');
  assert.equal(charsetFromMeta(bytes(html('<meta charset=shift_jis>'))), 'shift_jis');
  assert.equal(
    charsetFromMeta(
      bytes(html('<meta http-equiv="Content-Type" content="text/html; charset=windows-1252">')),
    ),
    'windows-1252',
  );
  assert.equal(charsetFromMeta(bytes(html('<title>Café</title>'))), null);

  const padding = `<title>${'x'.repeat(META_SCAN_BYTES)}</title>`;
  assert.equal(
    charsetFromMeta(bytes(html(`${padding}<meta charset="windows-1252">`))),
    null,
    'a declaration after the first 1024 bytes is not a declaration',
  );
});

test('bomCharset: a byte-order mark outranks everything the document says', () => {
  assert.equal(bomCharset(bytes([0xef, 0xbb, 0xbf], '<html>')), 'utf-8');
  assert.equal(bomCharset(bytes([0xff, 0xfe], 'x')), 'utf-16le');
  assert.equal(bomCharset(bytes([0xfe, 0xff], 'x')), 'utf-16be');
  assert.equal(bomCharset(bytes('<html>')), null);
});

test('decodePage: precedence is BOM, then the header, then <meta>, then UTF-8', () => {
  const metaSaysLatin1 = bytes(html('<meta charset="windows-1252">'), '<title>Caf', 0xe9, '</title>');

  // Header declares windows-1252, <meta> says utf-8: the header wins, so 0xE9 is é.
  assert.equal(
    decodePage(metaSaysLatin1, 'text/html; charset=windows-1252').text.includes('Café'),
    true,
  );
  // <meta> alone is honoured — this is the shape that read `Cr�me`.
  const meta = decodePage(bytes(html('<meta charset="windows-1252">'), '<p>Cr', 0xe8, 'me</p>'));
  assert.equal(meta.charset, 'windows-1252');
  assert.equal(meta.source, 'meta');
  assert.match(meta.text, /Crème/);
  // BOM beats a contradicting header.
  const bom = decodePage(bytes([0xef, 0xbb, 0xbf], '<p>é</p>'), 'text/html; charset=windows-1252');
  assert.equal(bom.source, 'bom');
  assert.equal(bom.charset, 'utf-8');
  assert.match(bom.text, /é/);
  // Nothing declared: UTF-8, which is what a modern page is.
  const plain = decodePage(bytes(html('<title>Café Brünch “Paris”</title>')));
  assert.equal(plain.charset, 'utf-8');
  assert.equal(plain.source, 'utf-8');
  assert.match(plain.text, /Café Brünch “Paris”/);
  // A label the runtime cannot decode is not a reason to lose the page.
  const nonsense = decodePage(bytes(html('<title>ok</title>')), 'text/html; charset=made-up-9000');
  assert.equal(nonsense.charset, 'utf-8');
  assert.equal(nonsense.source, 'utf-8');
  assert.match(nonsense.text, /ok/);
});

test('windows-1252 C1 bytes are the punctuation the page wrote, not invisible control characters', () => {
  // Node's ICU converter leaves 0x80–0x9F as C1 controls; WHATWG maps them to typographic marks.
  assert.equal(fixWindows1252('\u0093Paris\u0094'), '“Paris”');
  assert.equal(fixWindows1252('it\u0092s'), 'it’s');
  assert.equal(fixWindows1252('\u0097 done'), '— done');
  assert.equal(fixWindows1252('a\u0081b'), 'a\uFFFDb', 'an unassigned position is a replacement char');

  const page = decodePage(
    bytes('<title>Caf', 0xe9, ' ', 0x93, 'Paris', 0x94, ' ', 0x97, ' it', 0x92, 's</title>'),
    'text/html; charset=windows-1252',
  );
  assert.equal(page.text.includes('\u0093'), false, 'no C1 control survived the decode');
  assert.match(page.text, /Café “Paris” — it’s/);
});

// ---------------------------------------------------------------------------------------------
// The adapter: one read of the bytes, decoded by the declaration, counted as they arrived
// ---------------------------------------------------------------------------------------------

async function fixture(routes) {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    const route = routes[req.url];
    if (!route) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    res.writeHead(200, route.headers);
    res.end(route.body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    hits,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const LATIN1_BODY = Buffer.concat([
  Buffer.from('<html><head><title>Caf'),
  Buffer.from([0xe9]),
  Buffer.from(' Br'),
  Buffer.from([0xfc]),
  Buffer.from('nch '),
  Buffer.from([0x93]),
  Buffer.from('Paris'),
  Buffer.from([0x94]),
  Buffer.from(
    '</title><meta name="description" content="A partner directory listing with a long enough description to pass the readability floor.">',
  ),
  Buffer.from('</head><body><h1>Caf'),
  Buffer.from([0xe9]),
  Buffer.from('</h1></body></html>'),
]);

test('HttpFetcher: a windows-1252 page is decoded as windows-1252, and bytes is the byte count', async () => {
  const a = await fixture({
    '/page': { headers: { 'content-type': 'text/html; charset=windows-1252' }, body: LATIN1_BODY },
  });
  try {
    const response = await new HttpFetcher({ minIntervalMs: 0 }).fetch({
      url: `${a.base}/page`,
      mode: 'third-party',
    });
    assert.match(response.body, /Café Brünch “Paris”/, 'the title is the page’s title');
    assert.equal(response.body.includes('\uFFFD'), false, 'no replacement character was introduced');
    assert.equal(response.charset, 'windows-1252');
    assert.equal(response.bytes, LATIN1_BODY.length, 'bytes counts what arrived, not the decoded string');
    assert.ok(
      Buffer.byteLength(response.body, 'utf8') > LATIN1_BODY.length,
      'the decoded UTF-8 length differs from the byte count — the old `bytes` reported the former',
    );
  } finally {
    await a.close();
  }
});

test('engine: the stored facts and the listing name are the page’s own words', async () => {
  const a = await fixture({
    '/page': { headers: { 'content-type': 'text/html; charset=windows-1252' }, body: LATIN1_BODY },
  });
  try {
    const engine = new PresenceEngine({
      store: new MemoryStore(),
      fetcher: new HttpFetcher({ minIntervalMs: 0 }),
      now: () => new Date('2026-12-08T12:00:00.000Z'),
    });
    await engine.init();
    const [result] = await engine.importUrls([`${a.base}/page`], { ownerId: 'owner-1' });
    assert.equal(result.listing.name, 'Café', 'the listing is named after the page, not after mojibake');
    const detail = await engine.detail(result.listing.id, { ownerId: 'owner-1' });
    const observation = detail.observations.at(-1);
    assert.equal(observation.facts.title, 'Café Brünch “Paris”');
    assert.deepEqual(observation.facts.headings, ['Café']);
    assert.equal(observation.fetch.charset, 'windows-1252', 'the observation says how it was decoded');
    assert.equal(observation.bytes, LATIN1_BODY.length);
    assert.equal(observation.contentType, 'text/html; charset=windows-1252');
  } finally {
    await a.close();
  }
});

test('CLI end to end: the imported title reads back clean, and show names the charset', async () => {
  const a = await fixture({
    '/page': { headers: { 'content-type': 'text/html; charset=windows-1252' }, body: LATIN1_BODY },
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'presencekit-charset-'));
  try {
    const run = (args) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [CLI, ...args], {
          env: { ...process.env, NODE_NO_WARNINGS: '1' },
        });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => (out += d));
        child.stderr.on('data', (d) => (err += d));
        child.on('close', (code) => resolve({ code, out, err }));
      });

    const url = `${a.base}/page`;
    const imported = await run(['import', url, '--store', `fs:${dir}/store`, '--min-interval', '0']);
    assert.equal(imported.code, 0, imported.err);
    assert.equal(imported.err.trim(), '', 'a page in another charset is not a warning');

    const listed = JSON.parse((await run(['list', '--store', `fs:${dir}/store`, '--json'])).out);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].listing.name, 'Café');

    const id = listed[0].listing.id;
    const shown = JSON.parse((await run(['show', id, '--store', `fs:${dir}/store`, '--json'])).out);
    assert.equal(shown.observations.at(-1).facts.title, 'Café Brünch “Paris”');
    assert.equal(shown.observations.at(-1).fetch.charset, 'windows-1252');
  } finally {
    await a.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

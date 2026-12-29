import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractFacts,
  htmlToText,
  normalizeUrl,
  sameUrl,
  listingIdFor,
  contentHash,
  decodeEntities,
} from '../dist/index.js';
import { PAGE_V1 } from './helpers/fixtures.mjs';

const URL = 'https://directory.example.com/partners/acme-sync';

test('extract: reads the identity fields a listing actually has', () => {
  const facts = extractFacts(PAGE_V1, URL);
  assert.equal(facts.name, 'Acme Sync');
  assert.equal(facts.title, 'Acme Sync — Partner Directory');
  assert.match(facts.description, /one API/);
  assert.equal(facts.canonical, 'https://directory.example.com/partners/acme-sync');
  assert.equal(facts.lang, 'en');
  assert.ok(facts.headings.includes('Acme Sync'));
});

test('extract: categories come from json-ld and breadcrumbs', () => {
  const facts = extractFacts(PAGE_V1, URL);
  assert.ok(facts.categories.includes('Data Integration'), facts.categories.join('|'));
  assert.ok(facts.categories.includes('Integration Platforms'), facts.categories.join('|'));
});

test('extract: links are absolute, de-duplicated and sorted; mailto/anchor dropped', () => {
  const facts = extractFacts(
    PAGE_V1 + '<a href="#top">top</a><a href="mailto:x@example.com">mail</a><a href="https://acme.example/docs">dup</a>',
    URL,
  );
  assert.ok(facts.links.includes('https://directory.example.com/partners/acme-sync/pricing'));
  assert.ok(facts.links.includes('https://acme.example/docs'));
  assert.equal(facts.links.filter((l) => l === 'https://acme.example/docs').length, 1);
  assert.ok(!facts.links.some((l) => l.startsWith('mailto:') || l.endsWith('#top')));
  assert.deepEqual([...facts.links].sort(), facts.links, 'links are sorted');
});

test('extract: images resolve og:image and img src', () => {
  const facts = extractFacts(PAGE_V1, URL);
  assert.ok(facts.images.includes('https://directory.example.com/assets/logo-512.png'));
});

test('extract: claims are sentences, not the whole page', () => {
  const facts = extractFacts(PAGE_V1, URL);
  assert.ok(facts.claims.length > 0);
  assert.ok(facts.claims.length <= 12);
  for (const claim of facts.claims) {
    assert.ok(claim.length >= 20 && claim.length <= 300, `claim length ${claim.length}: ${claim}`);
  }
});

test('extract: jsonLdTypes are surfaced for downstream checks', () => {
  const facts = extractFacts(PAGE_V1, URL);
  assert.ok(facts.jsonLdTypes.includes('Organization'));
});

test('extract: tolerates broken html and broken json-ld', () => {
  const facts = extractFacts('<title>x</title><script type="application/ld+json">{nope</script><p>hello', URL);
  assert.equal(facts.name, 'x');
  assert.deepEqual(facts.jsonLdTypes, []);
});

test('text extraction strips script/style and decodes entities', () => {
  const text = htmlToText('<style>a{}</style><p>Caf&eacute; &amp; bar</p><script>x()</script>');
  assert.ok(!text.includes('a{}'));
  assert.ok(!text.includes('x()'));
  assert.ok(text.includes('& bar'));
});

test('entities: numeric and named forms decode', () => {
  assert.equal(decodeEntities('&#8212;&#x2014;&mdash;'), '———');
});

test('normalizeUrl: strips fragments, tracking params, www and trailing slash — same listing, one row', () => {
  const a = normalizeUrl('https://www.Host.example/path/?utm_source=x&b=2#frag');
  const b = normalizeUrl('https://host.example/path?b=2');
  assert.equal(a, 'https://host.example/path?b=2');
  assert.equal(a, b, 'www, trailing slash and tracking params collapse to one identity');
  assert.ok(sameUrl('https://host.example/path/', 'https://host.example/path'));
  assert.ok(!sameUrl('https://host.example/path/a', 'https://host.example/path/b'));
});

test('listing ids are stable per normalized URL', () => {
  assert.equal(listingIdFor(URL), listingIdFor(`${URL}/?utm_campaign=z`));
  assert.notEqual(listingIdFor(URL), listingIdFor('https://other.example.com/x'));
});

test('contentHash ignores whitespace churn but not content', () => {
  assert.equal(contentHash('<p>a  b</p>'), contentHash('<p>a\nb</p>'));
  assert.notEqual(contentHash('<p>a b</p>'), contentHash('<p>a c</p>'));
});

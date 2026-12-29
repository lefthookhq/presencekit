import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guessListingType } from '../dist/index.js';

// Paths and host tokens select the health profile. All URLs are synthetic.
const CASES = [
  // partner surfaces
  ['https://directory.example.com/partners/acme-sync', 'partner_directory'],
  ['https://partners.network.example/alliance', 'partner_directory'],
  ['https://www.studio.example/partners/technology-partner-program', 'partner_directory'],
  ['https://vault.example/partners/technology-partners', 'partner_directory'],
  ['https://design.example/partner-signup', 'partner_directory'],
  ['https://tools.example/partners', 'partner_directory'],
  ['https://suite.example/cx/isv-partners', 'partner_directory'],
  ['https://secure.example/become-a-partner', 'partner_directory'],
  ['https://acme.example/referral-partners', 'partner_directory'],
  ['https://suite.example/partnernetwork/journey/build', 'partner_directory'],
  ['https://builds.example/partners/integration', 'partner_directory'],
  ['https://partneredge.erp.example/en/public/tandc.html', 'partner_directory'],
  // marketplace / app store / reviews / directories
  ['https://connector.example/apps/acme/integrations', 'marketplace'],
  ['https://marketplace.example.com/listing/acme', 'marketplace'],
  ['https://apps.shop.example/acme', 'marketplace'],
  ['https://apps.office.example/detail/acme', 'marketplace'],
  ['https://browser.example/webstore/detail/acme', 'app_store'],
  ['https://warehouse.example/en/why-us/partners/product-partners', 'partner_directory'],
  ['https://developers.sdk.example/apps-sdk/app-submission-guidelines', 'marketplace'],
  ['https://trustradius.example/reviews/acme', 'review_site'],
  ['https://directoryhub.example/developers/acme', 'other'],  // apex review site: needs a provider, not a guess
  ['https://directory.example.com/directory/saas', 'industry_directory'],
  ['https://local.directories.example.com/businesses/acme', 'industry_directory'],
  // not listings
  ['https://publisher.example/', 'other'],
  ['https://calendar.example/weather', 'other'],
  // a blog post about partnering is not a partner listing
  ['https://acme.example/blog/partnering-with-acme', 'other'],
  ['https://acme.example/resources/become-a-partner', 'other'],
  ['https://acme.example/docs/integrations/acme', 'other'],
  // /apps/<x> is a listing path even on a docs host; the *path* decides, not the subdomain
  ['https://docs.example.com/apps/acme', 'marketplace'],
  // …but a docs path is an article whatever its later segments say
  ['https://acme.example/docs/integrations/acme', 'other'],
  // junk in, other out
  ['not a url', 'other'],
];

for (const [url, expected] of CASES) {
  test(`classify: ${url} → ${expected}`, () => {
    assert.equal(guessListingType(url), expected);
  });
}

test('classify: every listing type is reachable', () => {
  const seen = new Set(
    [
      'https://x.example/partners',
      'https://x.example/marketplace',
      'https://x.example/store',
      'https://x.example/reviews',
      'https://x.example/directory',
      'https://x.example/about',
    ].map(guessListingType),
  );
  for (const type of ['partner_directory', 'marketplace', 'app_store', 'review_site', 'industry_directory', 'other']) {
    assert.ok(seen.has(type), `no URL produced ${type}`);
  }
});

test('import: a 404 page never donates its title as the listing name', async () => {
  const { MemoryStore, PresenceEngine } = await import('../dist/index.js');
  const url = 'https://directory.example.com/partners/gone';
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: {
      async fetch(request) {
        return {
          url: request.url,
          finalUrl: request.url,
          status: 404,
          headers: { 'content-type': 'text/html' },
          body: '<html><head><title>Page Not Found</title></head><body></body></html>',
          bytes: 60,
          fetchedAt: '2026-12-08T00:00:00.000Z',
          durationMs: 1,
          redirects: [],
          attempts: 1,
        };
      },
    },
    now: () => new Date('2026-12-08T12:00:00.000Z'),
  });
  await engine.init();
  const [result] = await engine.importUrls([url], { ownerId: 'owner-1' });
  assert.equal(result.listing.name, null, 'Page Not Found is not the listing name');
  assert.equal(result.health.find((s) => s.axis === 'allowed').status, 'unhealthy');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { publicContentIssues } from '../scripts/public-content.mjs';

test('fixtures accept reserved names and loopback hosts', () => {
  for (const input of ['https://directory.example/page', 'https://a.example.org', 'http://127.0.0.1:3100', 'a@b.test']) {
    assert.deepEqual(publicContentIssues('test/demo.mjs', input), []);
  }
});

test('a non-fixture URL, email or local path fails without logging its contents', () => {
  const host = ['organization', 'com'].join('.');
  for (const input of ['https://' + host, 'https://user@' + host, 'member@' + host, '/Users/' + 'someone/file']) {
    const issues = publicContentIssues('test/demo.mjs', '\n' + input);
    assert.equal(issues.length, 1);
    assert.equal(issues[0].line, 2);
    assert.ok(!JSON.stringify(issues).includes(input));
  }
});

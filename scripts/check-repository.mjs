import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publicContentIssues } from './public-content.mjs';
import { execFileSync } from 'node:child_process';

const root = new URL('../', import.meta.url);
const trackedPaths = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' });
const forbiddenDirectories = new Set([
  '.agents', '.claude', '.codex', '.data', '.presencekit', 'dist', 'node_modules',
]);
const databaseFile = /\.(?:sqlite3?|db)(?:-(?:journal|shm|wal))?$/i;
const localReview = /^review(?:[-_.]?\d+)?\.md$/i;

const findings = trackedPaths.split('\0').filter((path) => {
  const parts = path.split('/');
  const file = parts.at(-1);
  const localEnvironment = /^\.env(?:\.|$)/i.test(file) && file !== '.env.example';
  return parts.some((part) => forbiddenDirectories.has(part)) ||
    databaseFile.test(file) || localEnvironment || (parts.length === 1 && localReview.test(file));
});

if (findings.length) {
  console.error('Remove local configuration, data or review files from the tracked tree:');
  for (const path of findings) console.error(`  ${JSON.stringify(path)}`);
  process.exitCode = 1;
}

for (const path of trackedPaths.split('\0').filter(Boolean)) {
  if (path === 'pnpm-lock.yaml') continue;
  if (!/\.(?:[cm]?[jt]sx?|md|html|css|json|sh|svg|ya?ml)$/i.test(path)) continue;
  if (lstatSync(join(fileURLToPath(root), path)).isSymbolicLink()) continue;
  const text = readFileSync(join(fileURLToPath(root), path), 'utf8');
  for (const issue of publicContentIssues(path, text)) {
    // Never echo potentially private input into a CI log.
    console.error(JSON.stringify(path) + ':' + issue.line + ' ' + issue.reason);
    process.exitCode = 1;
  }
}

if (!process.exitCode) console.log('Tracked paths and text passed the repository checks.');

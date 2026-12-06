#!/usr/bin/env node
// Usage: node scripts/check-commit-authors.mjs <base> <head> [<excluded ref>...]
// Fails when a commit in <base>..<head>, minus commits reachable from the excluded refs,
// has an author name missing from .github/allowed-commit-authors.txt.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const [base, head, ...excluded] = process.argv.slice(2);
if (!base || !head) {
  console.error('usage: check-commit-authors.mjs <base> <head> [<excluded ref>...]');
  process.exit(2);
}

const allowed = new Set(
  readFileSync('.github/allowed-commit-authors.txt', 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#')),
);

const log = execFileSync(
  'git',
  ['log', '--format=%H%x09%an%x09%ae%x09%s', `${base}..${head}`, ...excluded.map((ref) => `^${ref}`), '--'],
  { encoding: 'utf8' },
);
const rejected = log.split('\n').filter(Boolean)
  .map((line) => line.split('\t'))
  .filter(([, name]) => !allowed.has(name));

if (rejected.length > 0) {
  console.error(`Commits by authors not listed in .github/allowed-commit-authors.txt (${[...allowed].join(', ')}):`);
  for (const [sha, name, email, subject] of rejected) console.error(`  ${sha.slice(0, 12)} ${name} <${email}> ${subject}`);
  process.exit(1);
}

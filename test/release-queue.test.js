import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { releasePlan } from '../scripts/release-queue.mjs';

function repository() {
  const scratch = resolve('.tmp');
  mkdirSync(scratch, { recursive: true });
  const cwd = mkdtempSync(join(scratch, 'release-plan-'));
  const git = (...args) => execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Release Test');
  git('config', 'user.email', 'release-test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  const commit = (file, subject, trailer) => {
    writeFileSync(join(cwd, file), subject + '\n');
    git('add', file);
    git('commit', '-m', subject, ...(trailer ? ['-m', trailer] : []));
    return git('rev-parse', 'HEAD');
  };
  commit('README.md', 'Published baseline');
  git('tag', 'v0.1.5');
  return { cwd, git, commit };
}

test('assigns one stable version per new commit, including documentation and merged work', () => {
  const { cwd, git, commit } = repository();
  assert.deepEqual(releasePlan(cwd, 'HEAD'), []);
  git('switch', '-c', 'feature');
  const feature = commit('feature.js', 'Add feature', 'Release-Bump: minor');
  git('switch', 'main');
  const docs = commit('README.md', 'Update documentation');
  assert.deepEqual(releasePlan(cwd, 'HEAD'), [{ source: docs, version: '0.1.6', tag: 'v0.1.6' }]);
  git('merge', '--no-ff', 'feature', '-m', 'Merge feature');
  const merge = git('rev-parse', 'HEAD');
  const initial = [
    { source: docs, version: '0.1.6', tag: 'v0.1.6' },
    { source: feature, version: '0.2.0', tag: 'v0.2.0' },
    { source: merge, version: '0.2.1', tag: 'v0.2.1' },
  ];
  assert.deepEqual(releasePlan(cwd, 'HEAD'), initial);
  const tooling = commit('tooling.txt', 'Update release tooling outside the package');
  assert.deepEqual(releasePlan(cwd, 'HEAD'), [
    ...initial, { source: tooling, version: '0.2.2', tag: 'v0.2.2' },
  ]);
});

test('rejects an invalid release instruction instead of silently releasing it', () => {
  const { cwd, commit } = repository();
  commit('README.md', 'Update documentation', 'Release-Bump: nightly');
  assert.throws(() => releasePlan(cwd, 'HEAD'), /Invalid Release-Bump trailer/);
});

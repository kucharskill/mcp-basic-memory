import { pinUvRuntime } from './pin-uv.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import https from 'node:https';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const baseTag = 'v0.1.5';
const packageFiles = ['package-lock.json', 'package.json'];
const workflowDirectory = '.github/workflows';
const mainRef = 'refs/heads/main:refs/remotes/origin/main';
const bot = {
  GIT_AUTHOR_NAME: 'github-actions[bot]', GIT_COMMITTER_NAME: 'github-actions[bot]',
  GIT_AUTHOR_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com',
  GIT_COMMITTER_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com',
};

function run(command, args, options = {}) {
  const { cwd, env = process.env, inherit = false, optional = false } = options;
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', stdio: inherit ? 'inherit' : 'pipe' });
  if (result.error) throw result.error;
  if (optional && result.status === 1) return null;
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed (${result.status ?? result.signal}): ${result.stderr ?? ''}`);
  return result.stdout?.trim();
}

const git = (cwd, ...args) => run('git', args, { cwd });
const lines = value => value ? value.split(/\r?\n/) : [];

function bump(version, kind) {
  const [major, minor, patch] = version.split('.').map(Number);
  if (kind === 'major') return `${major + 1}.0.0`;
  if (kind === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

export function releasePlan(cwd, tip, baseline = baseTag) {
  const base = git(cwd, 'rev-parse', `${baseline}^{commit}`);
  const firstParents = lines(git(cwd, 'rev-list', '--first-parent', tip));
  assert.ok(firstParents.includes(base), `${baseline} must be on the release branch's first-parent history`);
  let version = baseline.slice(1);
  let previous = base;
  const plan = [];
  for (const commit of firstParents.slice(0, firstParents.indexOf(base)).reverse()) {
    // A merge introduces its side commits and its own commit in this fixed range.
    // Using fixed ranges keeps earlier version assignments stable as main advances.
    for (const source of lines(git(cwd, 'rev-list', '--topo-order', '--reverse', `${previous}..${commit}`))) {
      const instruction = lines(git(cwd, 'show', '-s', '--format=%(trailers:key=Release-Bump,valueonly)', source));
      assert.ok(instruction.length <= 1 && instruction.every(value => ['patch', 'minor', 'major'].includes(value)),
        `Invalid Release-Bump trailer on ${source}`);
      version = bump(version, instruction[0] ?? 'patch');
      plan.push({ source, version, tag: `v${version}` });
    }
    previous = commit;
  }
  return plan;
}

function tagTarget(cwd, entry) {
  const ref = `refs/tags/${entry.tag}^{commit}`;
  const target = run('git', ['rev-parse', '--verify', '--quiet', ref], { cwd, optional: true });
  if (!target) return null;
  assert.equal(git(cwd, 'show', '-s', '--format=%P', target), entry.source, `${entry.tag} has a different source`);
  for (const file of packageFiles) {
    const metadata = JSON.parse(git(cwd, 'show', `${target}:${file}`));
    assert.equal(metadata.version, entry.version);
    if (file === 'package-lock.json') assert.equal(metadata.packages[''].version, entry.version);
  }
  const changed = lines(git(cwd, 'diff', '--name-only', entry.source, target));
  assert.ok(changed.every(file => packageFiles.includes(file) || file.startsWith(`${workflowDirectory}/`)),
    `${entry.tag} changes files other than package metadata and workflow files`);
  return target;
}

async function githubRelease(path, body) {
  const { GITHUB_API_URL, GITHUB_REPOSITORY, GH_TOKEN } = process.env;
  const payload = body === undefined ? '' : JSON.stringify(body);
  const url = `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/releases${path}`;
  // A package can take minutes to appear in npm. Open a new connection when
  // continuing with GitHub so a closed idle connection cannot break the POST.
  const response = await new Promise((resolve, reject) => {
    const request = https.request(url, {
      agent: false,
      method: body === undefined ? 'GET' : 'POST',
      signal: AbortSignal.timeout(30_000),
      headers: {
        Authorization: `Bearer ${GH_TOKEN}`, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'mcp-basic-memory-release',
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
      },
    }, message => {
      let content = '';
      message.setEncoding('utf8').on('data', chunk => { content += chunk; });
      message.once('error', reject);
      message.once('end', () => resolve({ status: message.statusCode, content }));
    });
    request.once('error', reject);
    request.end(payload);
  });
  if (body === undefined && response.status === 404) return null;
  const result = JSON.parse(response.content);
  if (response.status !== 200 && response.status !== 201) {
    throw new Error(`GitHub Releases API returned ${response.status}: ${result.message}`);
  }
  return result;
}

async function createGitHubRelease(cwd, entry) {
  const subject = git(cwd, 'show', '-s', '--format=%s', entry.source);
  const body = {
    tag_name: entry.tag, name: entry.tag, draft: false, prerelease: false,
    body: `${subject}\n\n[Source commit](https://github.com/${process.env.GITHUB_REPOSITORY}/commit/${entry.source})`,
  };
  try {
    await githubRelease('', body);
  } catch (error) {
    const existing = await githubRelease(`/tags/${entry.tag}`);
    if (!existing || existing.draft || existing.prerelease) throw error;
    console.log(`${entry.tag} release already created`);
  }
}

function prepare(cwd, entry) {
  const env = { ...process.env };
  delete env.GH_TOKEN;
  delete env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  delete env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const options = { cwd, env, inherit: true };
  const npm = (...args) => run(process.execPath, [env.npm_execpath, ...args], options);
  pinUvRuntime(cwd, env);
  npm('ci', '--ignore-scripts');
  npm('version', entry.version, '--no-git-tag-version', '--ignore-scripts', '--allow-same-version');
  npm('run', 'release:prepare');
  const dir = join(cwd, '.tmp', 'releases');
  const manifest = JSON.parse(readFileSync(join(dir, 'package-manifest.json'), 'utf8'));
  assert.equal(manifest.version, entry.version);
  const archive = join(dir, manifest.archive);
  const args = ['npx', '-y', '--package', archive, '--', manifest.name];
  npm('exec', '--yes', '--package', archive, '--', manifest.name, '--version');
  run(process.execPath, ['scripts/smoke.mjs', ...args], options);
  return { manifest, archive };
}

function versionCommit(cwd, entry, workflowSource) {
  // GitHub restricts tags pointing to workflow files that differ from its default
  // branch. Workflow files are outside the npm archive prepared from the source.
  git(cwd, 'restore', `--source=${workflowSource}`, '--staged', '--worktree', '--', workflowDirectory);
  git(cwd, 'add', '--', ...packageFiles);
  const tree = git(cwd, 'write-tree');
  const date = git(cwd, 'show', '-s', '--format=%cI', entry.source);
  return run('git', ['commit-tree', tree, '-p', entry.source, '-m', `Release ${entry.tag}`], {
    cwd, env: { ...process.env, ...bot, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
}

async function release(cwd, scratch, entry) {
  const target = tagTarget(cwd, entry);
  const previous = await githubRelease(`/tags/${entry.tag}`);
  if (previous) {
    assert.ok(target && !previous.draft && !previous.prerelease, `${entry.tag} has an unexpected GitHub Release`);
    console.log(`${entry.tag} already released for ${entry.source}`);
    return;
  }

  const worktree = join(mkdtempSync(join(scratch, 'source-')), 'checkout');
  git(cwd, 'worktree', 'add', '--detach', worktree, entry.source);
  try {
    if (target) git(worktree, 'restore', `--source=${target}`, '--', ...packageFiles);
    console.log(`Preparing ${entry.tag} from ${entry.source}`);
    const { manifest, archive } = prepare(worktree, entry);
    if (!target) git(cwd, 'fetch', 'origin', mainRef);
    const versioned = versionCommit(worktree, entry, target ?? 'origin/main');
    if (target) assert.equal(target, versioned, `${entry.tag} differs from the rebuilt versioned source`);
    else {
      git(cwd, 'tag', entry.tag, versioned);
      git(cwd, 'push', 'origin', `refs/tags/${entry.tag}`);
    }
    run(process.execPath, [join(cwd, 'scripts', 'publish-release.mjs')], { cwd: worktree, inherit: true });
    const artifact = join(scratch, 'artifacts', entry.tag);
    mkdirSync(artifact, { recursive: true });
    copyFileSync(archive, join(artifact, manifest.archive));
    copyFileSync(join(worktree, '.tmp', 'releases', 'package-manifest.json'), join(artifact, 'package-manifest.json'));

    await createGitHubRelease(cwd, entry);
  } finally {
    git(cwd, 'worktree', 'remove', '--force', worktree);
  }
}

async function main() {
  const cwd = process.cwd();
  if (process.argv[2] === '--plan') {
    console.log(JSON.stringify(releasePlan(cwd, process.argv[3] ?? 'HEAD'), null, 2));
    return;
  }
  assert.ok(process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_REF === 'refs/heads/main' &&
    process.env.GITHUB_REPOSITORY && process.env.GITHUB_API_URL && process.env.GH_TOKEN && process.env.npm_execpath,
  'Automatic publishing runs in GitHub Actions on main');
  git(cwd, 'fetch', '--tags', 'origin', mainRef);
  const scratch = resolve(cwd, '.tmp', 'automatic-releases');
  mkdirSync(scratch, { recursive: true });
  for (const entry of releasePlan(cwd, 'origin/main')) await release(cwd, scratch, entry);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();

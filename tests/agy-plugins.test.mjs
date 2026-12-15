import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { experimental_nativeRootsHostContract } from '@get-bb/plugin-sdk/host';
import { resolveAgyPluginSkillRoots } from '../agy-plugins.ts';
import hostEntry from '../host.ts';

const posix = { skip: process.platform === 'win32' };

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'agy-plugins-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function skill(dir, name = dir.split(/[\\/]/).at(-1)) {
  write(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: test\n---\n`);
}

function plugin(dir, manifest = {}, manifestPath = 'plugin.json') {
  write(join(dir, manifestPath), JSON.stringify(manifest));
  return dir;
}

function profile(root) {
  const geminiDir = join(root, 'gemini');
  return { geminiDir, appDataDir: join(geminiDir, 'antigravity-cli') };
}

function paths(roots) {
  return roots.map(({ path, origin, shape }) => ({ path, origin, shape }));
}

test('global plugins contribute their skills/ directory and manifest skills entries, unprefixed', async t => {
  const root = tempRoot(t);
  const { geminiDir, appDataDir } = profile(root);
  const listed = plugin(join(geminiDir, 'config', 'plugins', 'listed'), {
    name: 'listed', skills: ['./lib/one', './lib/group', './skills'],
  });
  skill(join(listed, 'lib', 'one'));
  skill(join(listed, 'lib', 'group', 'two'));
  skill(join(listed, 'skills', 'three'));
  const single = plugin(join(geminiDir, 'config', 'plugins', 'single'), { skills: './extra/' });
  skill(join(single, 'extra', 'four'));

  const roots = await resolveAgyPluginSkillRoots({ cwd: null, geminiDir, appDataDir });
  assert.deepEqual(paths(roots), [
    { path: join(listed, 'skills'), origin: 'user', shape: 'skills' },
    { path: join(listed, 'lib', 'one'), origin: 'user', shape: 'skill' },
    { path: join(listed, 'lib', 'group'), origin: 'user', shape: 'skills' },
    { path: join(single, 'extra'), origin: 'user', shape: 'skills' },
  ]);
  assert.ok(roots.every(entry => !('namePrefix' in entry)), 'agy lists plugin skills under their own names');
});

test('config.json plugins.<dir>.enabled beats the manifest disabled flag', async t => {
  const root = tempRoot(t);
  const { geminiDir, appDataDir } = profile(root);
  const plugins = join(geminiDir, 'config', 'plugins');
  for (const [dir, manifest] of [
    ['default-on', {}],
    ['ships-off', { disabled: true }],
    ['turned-on', { name: 'renamed', disabled: true }],
    ['turned-off', {}],
  ]) skill(join(plugin(join(plugins, dir), manifest), 'skills', dir));
  write(join(geminiDir, 'config', 'config.json'), JSON.stringify({
    plugins: { 'turned-on': { enabled: true }, 'turned-off': { enabled: false }, renamed: { enabled: false } },
  }));

  const roots = await resolveAgyPluginSkillRoots({ cwd: null, geminiDir, appDataDir });
  assert.deepEqual(roots.map(entry => entry.path), [
    join(plugins, 'default-on', 'skills'),
    join(plugins, 'turned-on', 'skills'),
  ]);
});

test('an unreadable config.json fails the answer instead of guessing plugin state', async t => {
  const root = tempRoot(t);
  const { geminiDir, appDataDir } = profile(root);
  write(join(geminiDir, 'config', 'config.json'), '{ not json');
  await assert.rejects(resolveAgyPluginSkillRoots({ cwd: null, geminiDir, appDataDir }), SyntaxError);
});

test('plugins in the app data directory count as user plugins', async t => {
  const root = tempRoot(t);
  const geminiDir = join(root, 'gemini');
  const appDataDir = join(geminiDir, 'custom-app-data');
  const installed = plugin(join(appDataDir, 'plugins', 'installed'));
  skill(join(installed, 'skills', 'five'));

  const roots = await resolveAgyPluginSkillRoots({ cwd: null, geminiDir, appDataDir });
  assert.deepEqual(paths(roots), [{ path: join(installed, 'skills'), origin: 'user', shape: 'skills' }]);
});

test('workspace plugins come from .agents/plugins and .agent/plugins up to the repository root', async t => {
  const root = tempRoot(t);
  const { geminiDir, appDataDir } = profile(root);
  const repo = join(root, 'outer', 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  const cwd = join(repo, 'packages', 'app');
  mkdirSync(cwd, { recursive: true });
  const nested = plugin(join(repo, 'packages', '.agents', 'plugins', 'nested'));
  const atRoot = plugin(join(repo, '.agents', 'plugins', 'at-root'));
  const legacy = plugin(join(repo, '.agent', 'plugins', 'legacy'));
  const aboveRoot = plugin(join(root, 'outer', '.agents', 'plugins', 'above-root'));
  const geminiNamed = plugin(join(repo, '.gemini', 'plugins', 'not-a-root'));
  for (const dir of [nested, atRoot, legacy, aboveRoot, geminiNamed]) skill(join(dir, 'skills', 'six'));
  const global = plugin(join(geminiDir, 'config', 'plugins', 'global'));
  skill(join(global, 'skills', 'seven'));

  const roots = await resolveAgyPluginSkillRoots({ cwd, geminiDir, appDataDir });
  assert.deepEqual(paths(roots), [
    { path: join(nested, 'skills'), origin: 'project', shape: 'skills' },
    { path: join(atRoot, 'skills'), origin: 'project', shape: 'skills' },
    { path: join(legacy, 'skills'), origin: 'project', shape: 'skills' },
    { path: join(global, 'skills'), origin: 'user', shape: 'skills' },
  ]);

  const withoutWorkspace = await resolveAgyPluginSkillRoots({ cwd: null, geminiDir, appDataDir });
  assert.deepEqual(withoutWorkspace.map(entry => entry.path), [join(global, 'skills')]);
});

test('workspace plugins also resolve up to non-colocated Jujutsu (.jj) repository roots', async t => {
  const root = tempRoot(t);
  const { geminiDir, appDataDir } = profile(root);
  const repo = join(root, 'outer', 'jj-repo');
  mkdirSync(join(repo, '.jj'), { recursive: true });
  const cwd = join(repo, 'services', 'api');
  mkdirSync(cwd, { recursive: true });
  const atRoot = plugin(join(repo, '.agents', 'plugins', 'at-jj-root'));
  const aboveRoot = plugin(join(root, 'outer', '.agents', 'plugins', 'above-jj-root'));
  for (const dir of [atRoot, aboveRoot]) skill(join(dir, 'skills', 'jj'));

  const roots = await resolveAgyPluginSkillRoots({ cwd, geminiDir, appDataDir });
  assert.deepEqual(paths(roots), [
    { path: join(atRoot, 'skills'), origin: 'project', shape: 'skills' },
  ]);
});

test('outside a repository only the workspace itself holds workspace plugins', async t => {
  const root = tempRoot(t);
  const { geminiDir, appDataDir } = profile(root);
  const cwd = join(root, 'parent', 'work');
  const here = plugin(join(cwd, '.agents', 'plugins', 'here'));
  const parent = plugin(join(root, 'parent', '.agents', 'plugins', 'parent'));
  for (const dir of [here, parent]) skill(join(dir, 'skills', 'eight'));

  const roots = await resolveAgyPluginSkillRoots({ cwd, geminiDir, appDataDir });
  assert.deepEqual(roots.map(entry => entry.path), [join(here, 'skills')]);
});

test('manifest variants: .antigravity-plugin/, .gemini-plugin/, case-insensitive name, and a BOM', async t => {
  const root = tempRoot(t);
  const { geminiDir, appDataDir } = profile(root);
  const plugins = join(geminiDir, 'config', 'plugins');
  const antigravity = plugin(join(plugins, 'a'), {}, join('.antigravity-plugin', 'plugin.json'));
  const gemini = plugin(join(plugins, 'b'), {}, join('.gemini-plugin', 'plugin.json'));
  const bom = join(plugins, 'c');
  write(join(bom, 'Plugin.json'), '﻿{"skills": "./s"}');
  const noManifest = join(plugins, 'd');
  skill(join(antigravity, 'skills', 'x'));
  skill(join(gemini, 'skills', 'y'));
  skill(join(bom, 's', 'z'));
  skill(join(noManifest, 'skills', 'w'));

  const roots = await resolveAgyPluginSkillRoots({ cwd: null, geminiDir, appDataDir });
  assert.deepEqual(roots.map(entry => entry.path), [
    join(antigravity, 'skills'),
    join(gemini, 'skills'),
    join(bom, 's'),
  ]);
});

test('escaping, absolute, missing, and file entries and broken manifests are skipped without failing', async t => {
  const root = tempRoot(t);
  const { geminiDir, appDataDir } = profile(root);
  const plugins = join(geminiDir, 'config', 'plugins');
  skill(join(root, 'outside', 'secret'));
  skill(join(geminiDir, 'config', 'outside', 'secret'));
  skill(join(plugins, 'odd-sibling'));
  const odd = plugin(join(plugins, 'odd'), {
    skills: ['../../outside/secret', '../odd-sibling', '..', join(root, 'outside', 'secret'), './missing', './file.md', 42, './ok'],
  });
  write(join(odd, 'file.md'), 'not a directory');
  skill(join(odd, 'ok'));
  write(join(plugins, 'broken', 'plugin.json'), '{ "skills": [');
  skill(join(plugins, 'broken', 'skills', 'never'));
  write(join(plugins, 'array-manifest', 'plugin.json'), '[]');
  write(join(plugins, 'stray-file'), 'not a plugin');

  const roots = await resolveAgyPluginSkillRoots({ cwd: null, geminiDir, appDataDir });
  assert.deepEqual(paths(roots), [{ path: join(odd, 'ok'), origin: 'user', shape: 'skill' }]);
});

test('symlinks are followed for user plugins but not for workspace plugins', posix, async t => {
  const root = tempRoot(t);
  const { geminiDir, appDataDir } = profile(root);
  const target = plugin(join(root, 'elsewhere', 'linked'));
  skill(join(target, 'skills', 'nine'));
  mkdirSync(join(geminiDir, 'config', 'plugins'), { recursive: true });
  symlinkSync(target, join(geminiDir, 'config', 'plugins', 'linked'));
  const cwd = join(root, 'repo');
  mkdirSync(join(cwd, '.git'), { recursive: true });
  mkdirSync(join(cwd, '.agents', 'plugins'), { recursive: true });
  symlinkSync(target, join(cwd, '.agents', 'plugins', 'linked'));
  const local = plugin(join(cwd, '.agents', 'plugins', 'local'), { skills: ['./escape', './via/nine'] });
  symlinkSync(join(target, 'skills', 'nine'), join(local, 'escape'));
  // A link in a middle component escapes as well: lstat only looks at the last one.
  symlinkSync(join(target, 'skills'), join(local, 'via'));
  const sneaky = plugin(join(root, 'outside-agent', 'plugins', 'sneaky'));
  skill(join(sneaky, 'skills', 'ten'));
  symlinkSync(join(root, 'outside-agent'), join(cwd, '.agent'));

  const roots = await resolveAgyPluginSkillRoots({ cwd, geminiDir, appDataDir });
  assert.deepEqual(paths(roots), [
    { path: join(geminiDir, 'config', 'plugins', 'linked', 'skills'), origin: 'user', shape: 'skills' },
  ]);
});

test('host resolveNativeRoots follows BB_ANTIGRAVITY_GEMINI_DIR and answers the SDK contract', async t => {
  const root = tempRoot(t);
  const home = join(root, 'home');
  const homePlugin = plugin(join(home, '.gemini', 'config', 'plugins', 'home-plugin'));
  skill(join(homePlugin, 'skills', 'ten'));
  const custom = join(root, 'custom-gemini');
  const customPlugin = plugin(join(custom, 'config', 'plugins', 'custom-plugin'), { skills: ['./one'] });
  skill(join(customPlugin, 'one'));

  const saved = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    BB_ANTIGRAVITY_GEMINI_DIR: process.env.BB_ANTIGRAVITY_GEMINI_DIR,
    BB_ANTIGRAVITY_APP_DATA_DIR: process.env.BB_ANTIGRAVITY_APP_DATA_DIR,
  };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.BB_ANTIGRAVITY_GEMINI_DIR;
  delete process.env.BB_ANTIGRAVITY_APP_DATA_DIR;

  const output = experimental_nativeRootsHostContract.resolveNativeRoots.output;
  const fromHome = output.parse(await hostEntry.handlers.resolveNativeRoots({ cwd: null, providerId: 'antigravity-plus' }, {}));
  assert.deepEqual(fromHome.skills.map(entry => [entry.path, entry.shape, entry.namePrefix]), [
    [join(homePlugin, 'skills'), 'skills', ''],
  ]);
  assert.deepEqual(fromHome.commands, []);

  process.env.BB_ANTIGRAVITY_GEMINI_DIR = custom;
  const fromEnv = output.parse(await hostEntry.handlers.resolveNativeRoots({ cwd: null, providerId: 'antigravity-plus' }, {}));
  assert.deepEqual(fromEnv.skills.map(entry => [entry.path, entry.shape]), [[join(customPlugin, 'one'), 'skill']]);
});

test('oversized workspace manifests and POSIX FIFOs are skipped without OOM or blocking', async t => {
  const root = tempRoot(t);
  const { geminiDir, appDataDir } = profile(root);
  const cwd = join(root, 'repo');
  mkdirSync(join(cwd, '.git'), { recursive: true });

  const hugeDir = join(cwd, '.agents', 'plugins', 'huge');
  write(join(hugeDir, 'plugin.json'), `{"name":"huge"}${' '.repeat(1024 * 1024 + 64)}`);
  skill(join(hugeDir, 'skills', 'never'));

  const okDir = plugin(join(cwd, '.agents', 'plugins', 'ok'));
  skill(join(okDir, 'skills', 'good'));

  if (process.platform !== 'win32') {
    const fifoDir = join(cwd, '.agents', 'plugins', 'fifo-plugin');
    mkdirSync(fifoDir, { recursive: true });
    execFileSync('mkfifo', [join(fifoDir, 'plugin.json')]);
    skill(join(fifoDir, 'skills', 'never-fifo'));
  }

  const roots = await resolveAgyPluginSkillRoots({ cwd, geminiDir, appDataDir });
  assert.deepEqual(paths(roots), [{ path: join(okDir, 'skills'), origin: 'project', shape: 'skills' }]);

  if (process.platform !== 'win32') {
    const fifoGeminiDir = join(root, 'fifo-gemini');
    mkdirSync(join(fifoGeminiDir, 'config'), { recursive: true });
    execFileSync('mkfifo', [join(fifoGeminiDir, 'config', 'config.json')]);
    await assert.rejects(
      () => resolveAgyPluginSkillRoots({ cwd: null, geminiDir: fifoGeminiDir, appDataDir }),
      /Could not read Antigravity config/,
    );
  }
});

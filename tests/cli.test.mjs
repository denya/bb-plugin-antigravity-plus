import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { resolveAntigravityCommand, resolveAntigravityLaunchSpec } from '../cli.ts';
import { AGY_ACP_PROXY_EPHEMERAL_DISCOVERY_FLAG, AGY_ACP_PROXY_FLAG } from '../acp-proxy.ts';
import { readAntigravityProviderUsage } from '../usage.ts';

test('Windows installer location works without agy on PATH for launch and usage', { skip: process.platform !== 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-resolution-'));
  const env = { ...process.env, PATH: root, LOCALAPPDATA: root };
  const command = join(root, 'agy', 'bin', 'agy.exe');
  const previous = { PATH: process.env.PATH, LOCALAPPDATA: process.env.LOCALAPPDATA };
  try {
    process.env.PATH = root;
    process.env.LOCALAPPDATA = root;
    assert.equal(resolveAntigravityCommand('agy', { env }), null);
    mkdirSync(join(root, 'agy', 'bin'), { recursive: true });
    writeFileSync(command, 'fixture');
    assert.equal(resolveAntigravityCommand('agy', { env }), command);
    for (const nested of [false, true]) {
      const spec = { command: 'agy', args: ['acp'], env };
      const providerOptions = { acpLaunchSpec: spec };
      const request = { params: nested ? { options: { providerOptions } } : { providerOptions } };
      resolveAntigravityLaunchSpec(request);
      assert.equal(spec.command, command);
      assert.deepEqual(spec.args, ['acp']);
    }
    assert.equal(resolveAntigravityCommand('missing-custom-cli', { env }), null);
    let executed;
    await readAntigravityProviderUsage({ env, execFile: async executable => {
      executed = executable;
      return { stdout: '{}', stderr: '' };
    } });
    assert.equal(executed, command);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('launch resolves agy on the host even with workspace and session PATH decoys', t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-host-path-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dirs = ['host', 'workspace', 'session', 'spec'].map(name => join(root, name));
  const [host, cwd, sessionPath, specPath] = dirs;
  const name = process.platform === 'win32' ? 'agy.exe' : 'agy';
  for (const dir of dirs) {
    mkdirSync(dir);
    writeFileSync(join(dir, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  const previous = process.env.PATH;
  process.env.PATH = [host, previous].filter(Boolean).join(delimiter);
  t.after(() => {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  });
  for (const envVars of [{ PATH: sessionPath }, {}]) {
    const spec = { command: 'agy', cwd, args: ['acp'], env: { PATH: specPath } };
    resolveAntigravityLaunchSpec({ params: { options: { providerOptions: { acpLaunchSpec: spec }, envVars } } });
    assert.equal(spec.command, join(host, name));
  }
});

test('explicit executable paths are preserved', () => {
  const request = { params: { providerOptions: { acpLaunchSpec: { command: process.execPath } } } };
  resolveAntigravityLaunchSpec(request);
  assert.equal(request.params.providerOptions.acpLaunchSpec.command, process.execPath);
});

test('profile directory env vars append --gemini_dir and --app_data_dir to acp launch args', () => {
  for (const nested of [false, true]) {
    const spec = { command: process.execPath, args: ['acp', '--disable-telemetry'], env: {} };
    const envVars = {
      BB_ANTIGRAVITY_GEMINI_DIR: '/var/lib/bb/agy-profiles/acct-1/.gemini',
      BB_ANTIGRAVITY_APP_DATA_DIR: 'antigravity-cli',
    };
    const request = {
      params: nested
        ? { options: { providerOptions: { acpLaunchSpec: spec }, envVars } }
        : { providerOptions: { acpLaunchSpec: spec }, envVars },
    };
    resolveAntigravityLaunchSpec(request);
    assert.deepEqual(spec.args, [
      'acp',
      '--disable-telemetry',
      '--gemini_dir',
      '/var/lib/bb/agy-profiles/acct-1/.gemini',
      '--app_data_dir',
      'antigravity-cli',
    ]);
  }
});

test('empty env overrides neutralize inherited profile directory env vars without duplicating explicit flags', () => {
  const original = process.env.BB_ANTIGRAVITY_GEMINI_DIR;
  process.env.BB_ANTIGRAVITY_GEMINI_DIR = '/inherited/.gemini';
  try {
    const neutralized = { command: process.execPath, args: ['acp'], env: {} };
    resolveAntigravityLaunchSpec({
      params: {
        options: {
          providerOptions: { acpLaunchSpec: neutralized },
          envVars: { BB_ANTIGRAVITY_GEMINI_DIR: '' },
        },
      },
    });
    assert.deepEqual(neutralized.args, ['acp']);

    const explicit = { command: process.execPath, args: ['acp', '--gemini-dir', '/explicit/.gemini'], env: {} };
    resolveAntigravityLaunchSpec({
      params: {
        providerOptions: { acpLaunchSpec: explicit },
        envVars: { BB_ANTIGRAVITY_GEMINI_DIR: '/override/.gemini' },
      },
    });
    assert.deepEqual(explicit.args, ['acp', '--gemini-dir', '/explicit/.gemini']);
  } finally {
    if (original === undefined) delete process.env.BB_ANTIGRAVITY_GEMINI_DIR;
    else process.env.BB_ANTIGRAVITY_GEMINI_DIR = original;
  }
});

test('proxy launch spec sets ELECTRON_RUN_AS_NODE=1 for Electron hosts', () => {
  const spec = { command: 'agy', args: ['acp', '--disable-telemetry'], env: {} };
  resolveAntigravityLaunchSpec(
    { method: 'thread/start', params: { options: { providerOptions: { acpLaunchSpec: spec } } } },
    { hostFile: '/tmp/host.js', stateDir: '/tmp/state' },
  );
  assert.equal(spec.command, process.execPath);
  assert.equal(spec.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(spec.env.BB_AGY_ACP_PROXY_STATE_DIR, '/tmp/state');
});

test('recovers proxy host artifact after BB prunes an older digest directory during plugin upgrade', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-artifact-gc-'));
  try {
    const oldDigest = 'a'.repeat(64);
    const midDigest = 'b'.repeat(64);
    const newDigest = 'c'.repeat(64);
    const deletedHostFile = join(root, oldDigest, 'host.mjs');

    // Simulate two surviving sibling artifacts and one unrelated non-digest directory.
    mkdirSync(join(root, midDigest), { recursive: true });
    mkdirSync(join(root, newDigest), { recursive: true });
    mkdirSync(join(root, 'not-a-digest'), { recursive: true });
    const midFile = join(root, midDigest, 'host.mjs');
    const newFile = join(root, newDigest, 'host.mjs');
    writeFileSync(midFile, '// older');
    writeFileSync(newFile, '// newest');
    writeFileSync(join(root, 'not-a-digest', 'host.mjs'), '// ignored');
    utimesSync(midFile, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    utimesSync(newFile, new Date(1_800_000_000_000), new Date(1_800_000_000_000));

    const spec = { command: 'agy', args: ['acp', '--disable-telemetry'], env: {} };
    resolveAntigravityLaunchSpec(
      { method: 'turn/start', params: { options: { providerOptions: { acpLaunchSpec: spec } } } },
      { hostFile: deletedHostFile, stateDir: '/tmp/state' },
    );
    assert.equal(spec.command, process.execPath);
    assert.equal(spec.args[0], newFile);
    assert.equal(spec.args[1], '--agy-acp-proxy');

    // If all digest artifacts are gone, degrade cleanly to launching agy directly instead of crashing with MODULE_NOT_FOUND.
    rmSync(join(root, midDigest), { recursive: true, force: true });
    rmSync(join(root, newDigest), { recursive: true, force: true });
    const fallbackSpec = { command: 'agy', args: ['acp', '--disable-telemetry'], env: {} };
    resolveAntigravityLaunchSpec(
      { method: 'turn/start', params: { options: { providerOptions: { acpLaunchSpec: fallbackSpec } } } },
      { hostFile: deletedHostFile, stateDir: '/tmp/state' },
    );
    assert.notEqual(fallbackSpec.command, process.execPath);
    assert.equal(fallbackSpec.args[0], 'acp');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function launchProxyArgs(proxy) {
  const spec = { command: 'agy', args: ['acp', '--disable-telemetry'], env: {} };
  resolveAntigravityLaunchSpec(
    { method: 'thread/start', params: { options: { providerOptions: { acpLaunchSpec: spec } } } },
    proxy,
  );
  return spec;
}

test('a launch command captured at session start still runs after BB prunes the plugin artifact on reload', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-stable-host-'));
  try {
    const digest = 'd'.repeat(64);
    const artifactDir = join(root, 'artifacts', digest);
    const hostFile = join(artifactDir, 'host.mjs');
    const hostCacheDir = join(root, 'data', 'acp-proxy', 'host');
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(hostFile, "process.stdout.write('proxy build d');\n");
    const proxy = { hostFile, stateDir: join(root, 'data', 'acp-proxy', 'instructions'), hostCacheDir };

    // BB's ACP bridge keeps this command for the life of the session and respawns from it.
    const captured = launchProxyArgs(proxy);
    assert.equal(captured.command, process.execPath);
    assert.equal(captured.args[1], '--agy-acp-proxy');

    // Plugin reload: BB installs a new digest directory and deletes the old one.
    rmSync(artifactDir, { recursive: true, force: true });
    const newDigest = 'e'.repeat(64);
    mkdirSync(join(root, 'artifacts', newDigest), { recursive: true });
    writeFileSync(join(root, 'artifacts', newDigest, 'host.mjs'), "process.stdout.write('proxy build e');\n");

    assert.equal(existsSync(captured.args[0]), true, `captured proxy path was deleted with the artifact: ${captured.args[0]}`);
    assert.equal(execFileSync(process.execPath, [captured.args[0]], { encoding: 'utf8' }), 'proxy build d');

    // The old bridge worker keeps resolving with its deleted artifact path; it stays on its own build.
    const later = launchProxyArgs(proxy);
    assert.equal(later.args[0], captured.args[0]);
    assert.equal(readFileSync(later.args[0], 'utf8'), "process.stdout.write('proxy build d');\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the stable proxy copy tracks its artifact, replaces symlinks, keeps fresh empty dirs, and prunes old copies', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-stable-host-'));
  try {
    const digest = 'd'.repeat(64);
    const hostFile = join(root, 'artifacts', digest, 'host.mjs');
    const hostCacheDir = join(root, 'data', 'acp-proxy', 'host');
    mkdirSync(join(root, 'artifacts', digest), { recursive: true });
    writeFileSync(hostFile, '// build d');
    const proxy = { hostFile, stateDir: '/tmp/state', hostCacheDir };

    const copy = launchProxyArgs(proxy).args[0];
    assert.equal(copy, join(hostCacheDir, digest, 'host.mjs'));
    assert.equal(readFileSync(copy, 'utf8'), '// build d');
    if (process.platform !== 'win32') assert.equal(statMode(copy), 0o600);

    // A copy that no longer matches its artifact is replaced, never launched.
    writeFileSync(copy, '// altered');
    assert.equal(readFileSync(launchProxyArgs(proxy).args[0], 'utf8'), '// build d');

    // A symlink in place of the cached copy must be replaced with an owned regular file (POSIX).
    if (process.platform !== 'win32') {
      rmSync(copy, { force: true });
      symlinkSync(hostFile, copy);
      assert.equal(lstatSync(copy).isSymbolicLink(), true);
      const replaced = launchProxyArgs(proxy).args[0];
      assert.equal(lstatSync(replaced).isSymbolicLink(), false);
      assert.equal(lstatSync(replaced).isFile(), true);
      assert.equal(statMode(replaced), 0o600);
    }

    // Copies of other builds are kept while recent (including 15-day copies and fresh empty dirs racing installs)
    // and removed once unused for 30 days.
    const recent = join(hostCacheDir, 'a'.repeat(64));
    const old = join(hostCacheDir, 'b'.repeat(64));
    const emptyFresh = join(hostCacheDir, 'c'.repeat(64));
    const unrelated = join(hostCacheDir, 'keep-me');
    for (const dir of [recent, old, unrelated]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'host.mjs'), '// other');
    }
    mkdirSync(emptyFresh, { recursive: true });
    const fifteenDaysAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000);
    const thirtyOneDaysAgo = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    utimesSync(join(recent, 'host.mjs'), fifteenDaysAgo, fifteenDaysAgo);
    utimesSync(join(old, 'host.mjs'), thirtyOneDaysAgo, thirtyOneDaysAgo);
    const nextDigest = 'f'.repeat(64);
    mkdirSync(join(root, 'artifacts', nextDigest), { recursive: true });
    writeFileSync(join(root, 'artifacts', nextDigest, 'host.mjs'), '// build f');
    launchProxyArgs({ ...proxy, hostFile: join(root, 'artifacts', nextDigest, 'host.mjs') });
    assert.deepEqual(
      readdirSync(hostCacheDir).sort(),
      ['a'.repeat(64), 'c'.repeat(64), digest, nextDigest, 'keep-me'].sort(),
    );

    // Unwritable hostCacheDir falls back cleanly to launching the artifact file while staying wrapped.
    if (process.platform !== 'win32') {
      const blockedCache = join(root, 'blocked-cache');
      writeFileSync(blockedCache, 'not a dir');
      const fallback = launchProxyArgs({ hostFile, stateDir: '/tmp/state', hostCacheDir: blockedCache });
      assert.equal(fallback.command, process.execPath);
      assert.equal(fallback.args[0], hostFile);
      assert.equal(fallback.args[1], '--agy-acp-proxy');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function statMode(path) {
  return statSync(path).mode & 0o777;
}

test('resolveAntigravityLaunchSpec passes --ephemeral-discovery only for model/list ACP launches', () => {
  const proxy = { hostFile: '/tmp/host.mjs', stateDir: '/tmp/state' };

  const modelListSpec = { command: 'agy', args: ['acp', '--disable-telemetry'], env: {} };
  resolveAntigravityLaunchSpec(
    { method: 'model/list', params: { providerOptions: { acpLaunchSpec: modelListSpec } } },
    proxy,
  );
  assert.equal(modelListSpec.command, process.execPath);
  assert.deepEqual(modelListSpec.args.slice(0, 3), [
    '/tmp/host.mjs',
    AGY_ACP_PROXY_FLAG,
    AGY_ACP_PROXY_EPHEMERAL_DISCOVERY_FLAG,
  ]);
  assert.equal(modelListSpec.args[4], 'acp');

  for (const method of ['thread/start', 'thread/resume', 'thread/fork', 'turn/start', 'provider/health']) {
    const spec = { command: 'agy', args: ['acp', '--disable-telemetry'], env: {} };
    resolveAntigravityLaunchSpec(
      { method, params: { options: { providerOptions: { acpLaunchSpec: spec } } } },
      proxy,
    );
    assert.equal(
      spec.args.includes(AGY_ACP_PROXY_EPHEMERAL_DISCOVERY_FLAG),
      false,
      `${method} must never enable ephemeral discovery cleanup`,
    );
  }

  const nonAcpSpec = { command: 'agy', args: ['--version'], env: {} };
  resolveAntigravityLaunchSpec(
    { method: 'model/list', params: { providerOptions: { acpLaunchSpec: nonAcpSpec } } },
    proxy,
  );
  assert.equal(
    nonAcpSpec.args.includes(AGY_ACP_PROXY_EPHEMERAL_DISCOVERY_FLAG),
    false,
    'non-ACP model/list launch must not pass --ephemeral-discovery',
  );
});

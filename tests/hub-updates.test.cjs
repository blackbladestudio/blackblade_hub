const test = require('node:test');
const assert = require('node:assert/strict');
const { HubUpdates } = require('../dist/main/services/hub-updates');
const { tracked, reserveRestart, hasHubWork, cancelRestart } = require('../dist/main/services/hub-activity');
const { DEFAULT_UPDATES } = require('../dist/types/config');
const minute = 60000;
const status = { available: true, updateInfo: { version: '3.0.0', sha256: 'verified' } };

function fixture() {
  const prefs = { ...DEFAULT_UPDATES };
  const events = [], runs = [];
  const state = { busy: false, hidden: false, checks: 0, downloads: 0, failed: '', status };
  const env = {
    preferences: () => prefs, active: () => state.busy, hidden: () => state.hidden,
    check: async () => { state.checks++; return state.status; },
    download: async () => { state.downloads++; return 'staged.exe'; },
    notify: event => events.push(event.phase), lastFailed: () => state.failed,
    apply: async (pending, allowed) => {
      assert.ok(allowed());
      assert.equal(pending.file, 'staged.exe');
      runs.push(pending.file);
    },
  };
  return { prefs, events, runs, state, env, updates: new HubUpdates(env) };
}

test('idle and repeated checks only stage files even with the old autoInstall setting', async () => {
  const { updates, state, runs, events, prefs } = fixture();
  assert.equal('autoInstall' in DEFAULT_UPDATES, false);
  prefs.autoInstall = true;
  await updates.tick(0);
  assert.deepEqual(events, ['downloading', 'ready']);
  await updates.tick(119 * minute);
  assert.equal(state.checks, 1);
  state.hidden = true;
  await updates.tick(120 * minute);
  assert.equal(state.checks, 2);
  assert.equal(state.downloads, 1);
  state.busy = true;
  await updates.tick(125 * minute);
  state.busy = false;
  await updates.tick(126 * minute);
  await updates.tick(130 * minute);
  assert.deepEqual(runs, []);
  await updates.tick(131 * minute);
  await updates.tick(1440 * minute);
  assert.equal(state.downloads, 1);
  assert.deepEqual(runs, []);
  await updates.installNow(status);
  assert.equal(state.downloads, 1);
  assert.deepEqual(runs, ['staged.exe']);
});

test('verified progress and current version reach the UI', async () => {
  const { updates, state, env } = fixture();
  const events = [];
  env.notify = event => events.push(event);
  env.download = async (_status, report) => { report(47); return 'staged.exe'; };
  await updates.tick(0);
  state.status = { available: false, currentVersion: '3.0.0' };
  await updates.tick(120 * minute);
  assert.deepEqual(events, [
    { phase: 'downloading', version: '3.0.0', percent: 0 },
    { phase: 'downloading', version: '3.0.0', percent: 47 },
    { phase: 'ready', version: '3.0.0' },
    { phase: 'current', version: '3.0.0' },
  ]);
});

test('a failed verification never reports ready or schedules an install', async () => {
  const { updates, state, events, env, runs } = fixture();
  state.hidden = true;
  env.download = async (_status, report) => { report(99); throw new Error('Bad digest'); };
  await updates.tick(0);
  assert.deepEqual(events, ['downloading', 'downloading', 'error']);
  assert.deepEqual(runs, []);
});

test('disabled settings are respected at each stage, manual install remains available', async () => {
  const { updates, prefs, state, runs } = fixture();
  prefs.autoCheck = false;
  await updates.tick(0);
  assert.equal(state.checks, 0);
  prefs.autoCheck = true;
  prefs.autoDownload = false;
  await updates.tick(minute);
  assert.equal(state.downloads, 0);
  prefs.autoDownload = true;
  updates.preferencesChanged();
  await updates.tick(2 * minute);
  assert.deepEqual(runs, []);
  await updates.installNow(status);
  assert.equal(state.downloads, 1);
  assert.deepEqual(runs, ['staged.exe']);
});

test('retrying network or finishing another task cannot authorize installation', async () => {
  const { updates, state, runs, events } = fixture();
  state.status = { error: 'offline' };
  await updates.tick(0);
  await updates.tick(4 * minute);
  assert.equal(state.checks, 1);
  state.status = status;
  await updates.tick(5 * minute);
  assert.deepEqual(events, ['error', 'downloading', 'ready']);
  state.busy = true;
  await assert.rejects(updates.installNow(status));
  state.busy = false;
  await updates.tick(130 * minute);
  assert.deepEqual(runs, []);
  const later = fixture();
  later.state.failed = 'verified';
  await later.updates.tick(0);
  assert.deepEqual(later.events, ['available']);
  assert.equal(later.state.downloads, 0);
});

test('new work cannot start during handoff, failed work releases its guard', async () => {
  let finish;
  const running = tracked(() => new Promise(resolve => { finish = resolve; }))();
  assert.equal(hasHubWork(), true);
  assert.equal(reserveRestart(), false);
  finish();
  await running;
  assert.equal(reserveRestart(), true);
  await assert.rejects(tracked(async () => {})(), /更新/);
  cancelRestart();
  await assert.rejects(tracked(async () => { throw new Error('failed'); })());
  assert.equal(hasHubWork(), false);
});

test('withdrawing the release discards a staged download', async () => {
  const { updates, state, runs } = fixture();
  await updates.tick(0);
  state.status = { available: false };
  await updates.tick(120 * minute);
  state.status = status;
  await updates.tick(240 * minute);
  assert.equal(state.downloads, 2);
  assert.deepEqual(runs, []);
});

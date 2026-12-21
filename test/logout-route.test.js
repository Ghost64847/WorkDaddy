'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const source = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');
const begin = source.indexOf("  if (req.method === 'POST' && p === '/api/logout')");
const end = source.indexOf('  // /api/batch-claim', begin);
const route = new Function('req', 'p', 'res', 'resolveLogoutAuth', 'quitWorkBuddy', 'relaunchWorkBuddy', 'fs', 'log', 'json', 'authStoragePaths', 'writeLogoutMarker', 'const codeBuddyNative = null;\n' + source.slice(begin, end));
const LEGACY = '/fixture/legacy/workbuddy-desktop.info';
const MIRROR = '/fixture/mirror/auth/workbuddy-desktop.info';
async function run(resolution, exists, quitError, authFiles = [LEGACY, MIRROR]) {
  const actions = [];
  const markers = [];
  const existing = new Set(exists ? authFiles : []);
  const result = await route({ method: 'POST' }, '/api/logout', {}, () => resolution,
    async () => { actions.push('quit'); if (quitError) throw new Error(quitError); },
    async () => { actions.push('relaunch'); },
    {
      existsSync: (file) => existing.has(file),
      unlinkSync: (file) => { actions.push('unlink'); existing.delete(file); },
    },
    () => {}, (_, status, body) => ({ status, body }),
    () => authFiles,
    (file) => { markers.push(file); actions.push('marker'); return true; });
  return { actions, markers, ...result };
}
test('logout retry with no file still restarts the login page without unlinking data', async () => {
  const result = await run({ file: LEGACY, ambiguous: false }, false);
  assert.deepEqual(result.actions, ['quit', 'marker', 'marker', 'relaunch']);
  assert.deepEqual(result.markers, [LEGACY, MIRROR]);
  assert.equal(result.status, 200);
  assert.equal(result.body.relaunched, true);
});
test('logout refuses ambiguity and never deletes auth when stopping the host fails', async () => {
  for (const resolution of [{ file: null }, { file: LEGACY, ambiguous: true }]) {
    const result = await run(resolution, true);
    assert.equal(result.status, 409);
    assert.deepEqual(result.actions, []);
  }
  const denied = await run({ file: LEGACY }, true, 'standard privilege required');
  assert.equal(denied.status, 502);
  assert.deepEqual(denied.actions, ['quit']);
  const success = await run({ file: LEGACY }, true);
  assert.deepEqual(success.actions, ['quit', 'unlink', 'unlink', 'marker', 'marker', 'relaunch']);
  assert.deepEqual(success.markers, [LEGACY, MIRROR]);
});

test('macOS fake logout bounds osascript so pkill fallback still runs', () => {
  assert.match(source, /runCommand\('osascript'[^\n]*timeoutMs:\s*3000/);
});

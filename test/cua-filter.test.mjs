import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import create from '../cua-filter.mjs';

const skip = process.platform !== 'darwin' && 'macOS only', here = dirname(fileURLToPath(import.meta.url));
chmodSync(join(here, 'fake-helper.mjs'), 0o755);

// One session: the filter, and the runtime side with an app that records what reaches it.
async function session({env = {}, meta = {appLock: {held: ['com.example.app'], shared: []}}, always = ['com.example.app'], name = 'com.example.app'} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cua-clipboard-')), logFile = join(dir, 'log'), approvals = join(dir, 'approvals.json');
  writeFileSync(logFile, ''); writeFileSync(approvals, JSON.stringify({approvedBundleIdentifiers: always}));
  process.env.FAKE_LOG = logFile;
  for (const key of ['FAKE_NO_ACCESS', 'FAKE_UNREAD']) if (env[key]) process.env[key] = env[key]; else delete process.env[key];
  const filter = create({env: {CUA_CLIPBOARD_HELPER: join(here, 'fake-helper.mjs'), CUA_APP_APPROVALS: approvals, ...env}});
  const sent = [], nodeRepl = {requestMeta: {}};
  const record = kind => async (...args) => { sent.push([kind, ...args.filter(a => a !== undefined)]); };
  const cua = {computer: {target: 'mac'}, getApp: async () => ({click: record('click'), paste: record('paste'), pressKey: record('pressKey'), typeText: record('typeText')})};
  const context = vm.createContext({cua, nodeRepl, TypeError, Error, Object, JSON, Promise}, {});
  vm.runInContext(filter.banner, context, {importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER});
  const asked = () => readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  return {filter, cua, sent, asked, async run(act, {session: id = 's1', approve} = {}) {
    const call = {tool: 'js', args: {code: ''}, session: id, meta: structuredClone(meta)};
    await filter.beforeCall(call);
    nodeRepl.requestMeta = {'cua-proxy': call.meta};
    if (approve) filter.approved({app: approve});
    let error;
    try { await act(await cua.getApp(name)); } catch (e) { error = e; }
    const result = await filter.afterCall(call, {content: []});
    if (error) throw Object.assign(error, {result});
    return result;
  }};
}

test('text is inserted without a clipboard, after the guards of the app were passed', {skip}, async t => {
  const s = await session(); t.after(() => s.filter.close());
  await s.run(app => app.paste('日本語'));
  assert.deepEqual(s.sent, [['typeText', '']]);
  assert.deepEqual(s.asked().map(r => [r.op, r.text, r.allowed]), [['insert', '日本語', ['com.example.app']]]);
});

test('an app that cannot take text that way gets the paste key, and the clipboard is given back', {skip}, async t => {
  const s = await session(); t.after(() => s.filter.close());
  await s.run(app => app.paste('FALLBACK'));
  assert.deepEqual(s.sent, [['typeText', ''], ['pressKey', 'super+v']]);
  assert.deepEqual(s.asked().map(r => r.op), ['insert', 'put', 'back']);
});

test('formatted text goes through the runtime\'s own paste, one session at a time', {skip}, async t => {
  const s = await session(); t.after(() => s.filter.close());
  await s.run(app => app.paste('<b>x</b>', {format: 'html'}));
  assert.equal(s.sent[0][0], 'paste'); assert.equal(s.sent[0][2].format, 'html');
  assert.deepEqual(s.asked().map(r => r.op), ['lock', 'unlock']);
});

test('copy goes to the session, paste comes from it, and sessions do not see each other\'s', {skip}, async t => {
  const s = await session(); t.after(() => s.filter.close());
  const copied = await s.run(app => app.pressKey('cmd+c'));
  assert.match(copied.content[0].text, /own clipboard \(6 characters\)/);
  await s.run(app => app.pressKey('super+v'));
  assert.deepEqual(s.sent, [['pressKey', 'cmd+c'], ['typeText', '']]);
  assert.equal(s.asked().at(-1).text, 'copied');
  await assert.rejects(s.run(app => app.pressKey('super+v'), {session: 's2'}), /clipboard is empty/);
  let text; await s.run(async () => { text = await s.cua.clipboard.readText(); });
  assert.equal(text, 'copied');
});

test('content with formats is pasted with the key; other keys are left alone', {skip}, async t => {
  const s = await session(); t.after(() => s.filter.close());
  await s.run(async app => { await s.cua.clipboard.writeText('RICH'); await app.pressKey('super+v'); await app.pressKey('super+a'); await app.pressKey('c'); await app.click(3); });
  assert.deepEqual(s.sent.map(x => x[1]), ['super+v', 'super+a', 'c', 3]);
  assert.deepEqual(s.asked().map(r => r.op), ['set', 'get', 'put', 'back']);
});

test('the person\'s clipboard is pasted only when asked for', {skip}, async t => {
  const s = await session(); t.after(() => s.filter.close());
  await s.run(app => app.pressKey('super+v', {personClipboard: true}));
  assert.deepEqual(s.asked().map(r => r.op), ['lock', 'unlock']);
  assert.equal(s.sent[0][1], 'super+v'); assert.equal('personClipboard' in (s.sent[0][2] ?? {}), false);
});

test('text is only allowed into apps that were approved and are held', {skip}, async t => {
  const s = await session({always: ['com.other'], meta: {appLock: {held: ['com.example.app'], shared: []}}}); t.after(() => s.filter.close());
  await s.run(app => app.paste('a'));
  await s.run(app => app.paste('b'), {approve: 'com.example.app'});
  await s.run(app => app.paste('c'));
  assert.deepEqual(s.asked().map(r => r.allowed), [[], ['com.example.app'], []]);
  const safari = await session({always: ['com.apple.Safari'], meta: {appLock: {held: [], shared: []}, safari: {pinned: true, window: 'W'}}}); t.after(() => safari.filter.close());
  await safari.run(app => app.paste('a'));
  assert.deepEqual([safari.asked()[0].allowed, safari.asked()[0].window], [['com.apple.safari'], 'W']);
});

test('an unknown outcome is an error and is not repeated; an unread paste is reported', {skip}, async t => {
  const s = await session(); t.after(() => s.filter.close());
  await assert.rejects(s.run(app => app.paste('UNSURE')), /unknown/);
  assert.deepEqual(s.asked().map(r => r.op), ['insert']);
  const u = await session({env: {FAKE_UNREAD: '1'}}); t.after(() => u.filter.close());
  await assert.rejects(u.run(app => app.paste('FALLBACK')), /did not read/);
});

test('when macOS does not let the clipboard be read, plain pastes use the runtime and copy keys are refused', {skip}, async t => {
  const s = await session({env: {FAKE_NO_ACCESS: '1'}}); t.after(() => s.filter.close());
  await s.run(app => app.paste('FALLBACK'));
  assert.equal(s.sent.at(-1)[0], 'paste');
  await assert.rejects(s.run(app => app.pressKey('super+c')), /nothing was sent/);
  assert.equal(s.sent.filter(x => x[0] === 'pressKey').length, 0);
});

test('a loan left open by the code is ended with the call, and nothing is served between calls', {skip}, async t => {
  const s = await session(); t.after(() => s.filter.close());
  let app;
  await s.run(async a => { app = a; });
  await assert.rejects(app.paste('日本'), /no call is running/);
  const slow = await session(); t.after(() => slow.filter.close());
  const inner = slow.cua.getApp;
  await slow.run(async a => { void a.paste('FALLBACK').catch(() => {}); while (!slow.asked().some(r => r.op === 'put')) await new Promise(r => setTimeout(r, 5)); await new Promise(r => setTimeout(r, 30)); });
  assert.ok(slow.asked().some(r => ['back', 'release'].includes(r.op))); assert.ok(inner);
});

test('it can be switched off, names its socket to the sandbox, and cleans up', {skip}, async () => {
  assert.equal(create({env: {CUA_PROXY_CLIPBOARD: 'off'}}), null);
  const s = await session({env: {NODE_REPL_SANDBOX_ALLOWED_UNIX_SOCKETS: '/x/y'}});
  const [first, socket] = s.filter.env.NODE_REPL_SANDBOX_ALLOWED_UNIX_SOCKETS.split(':');
  assert.equal(first, '/x/y'); await s.run(app => app.click(1)); assert.ok(existsSync(socket));
  await s.filter.close(); assert.ok(!existsSync(dirname(socket)));
});

test('the documentation says what is true here', {skip}, async t => {
  const s = await session(); t.after(() => s.filter.close());
  const call = {tool: 'js', args: {code: ''}, session: 's1', meta: {}};
  await s.filter.beforeCall(call);
  const {content: [{text}]} = await s.filter.afterCall(call, {content: [{type: 'text', text: 'a\n- macOS app `paste` uses the system pasteboard then restores it.\nb'}]});
  assert.match(text, /^a\n- This session has a clipboard of its own.*cua\.clipboard\.readText\(\).*\nb$/);
});

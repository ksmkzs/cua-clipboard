// The real helper on a pasteboard of its own; the person's clipboard is not touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const skip = process.platform !== 'darwin' && 'macOS only', here = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'cua-clipboard-')), name = `cua-clipboard-test-${process.pid}`;
if (!skip) for (const [from, to] of [['../clipboard-helper.swift', 'helper'], ['board.swift', 'board']]) execFileSync('swiftc', ['-o', join(dir, to), join(here, from)]);
const board = (...args) => execFileSync(join(dir, 'board'), [name, ...args], {encoding: 'utf8'}).trim();
function helper(extra = {}) {
  const child = spawn(join(dir, 'helper'), [], {stdio: ['pipe', 'pipe', 'inherit'], env: {...process.env, CUA_CLIPBOARD_BOARD: name, CUA_CLIPBOARD_STATE_DIR: dir, CUA_CLIPBOARD_WAIT_S: '0.3', ...extra}});
  const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  const ask = async request => { child.stdin.write(JSON.stringify(request) + '\n'); return JSON.parse((await lines.next()).value); };
  return {ask, child, end: () => new Promise(resolve => { child.once('exit', resolve); child.stdin.end(); })};
}
test.after(() => { if (!skip) { board('clear'); rmSync(dir, {recursive: true}); } });

test('what an app copies goes to the session and the person\'s clipboard is put back, with every format', {skip}, async () => {
  const h = helper();
  board('rich', 'person');
  assert.equal((await h.ask({op: 'take', session: 'a'})).ok, true);
  board('rich', 'from the app');
  const {result} = await h.ask({op: 'taken', session: 'a'});
  assert.equal(result.copied, true); assert.equal(result.restored, true); assert.equal(result.characters, 12);
  assert.equal(board('read'), 'person'); assert.equal(board('hex'), '1,2,3,0,255'); assert.match(board('types'), /public\.html/);
  assert.equal((await h.ask({op: 'get', session: 'a'})).result.text, 'from the app');
  assert.equal((await h.ask({op: 'get', session: 'a'})).result.textOnly, false);
  assert.equal((await h.ask({op: 'get', session: 'b'})).result.empty, true);
  await h.end();
});

test('a copy key that copies nothing changes nothing', {skip}, async () => {
  const h = helper();
  board('write', 'person');
  await h.ask({op: 'set', session: 'a', text: 'kept'}); await h.ask({op: 'take', session: 'a'});
  assert.deepEqual((await h.ask({op: 'taken', session: 'a', wait: 0.2})).result, {copied: false});
  assert.equal(board('read'), 'person'); assert.equal((await h.ask({op: 'get', session: 'a'})).result.text, 'kept');
  await h.end();
});

test('a paste lends the session\'s content until it is read, then the person\'s clipboard is back', {skip}, async () => {
  const h = helper();
  board('write', 'person');
  await h.ask({op: 'put', session: 'a', text: '日本語😀\n2'});
  // The helper has to answer the read while it waits for it.
  const back = h.ask({op: 'back'});
  await new Promise(r => setTimeout(r, 100));
  const read = await new Promise((resolve, reject) => { const c = spawn(join(dir, 'board'), [name, 'read']); let s = ''; c.stdout.on('data', d => { s += d; }); c.once('exit', () => resolve(s.trim())); c.once('error', reject); });
  assert.equal(read, '日本語😀\n2');
  assert.deepEqual((await back).result, {read: true, restored: true});
  assert.equal(board('read'), 'person');
  await h.end();
});

test('nobody read it: that is reported, and the person\'s clipboard is back', {skip}, async () => {
  const h = helper();
  board('write', 'person');
  await h.ask({op: 'put', session: 'a', text: 'x'});
  assert.deepEqual((await h.ask({op: 'back', wait: 0.2})).result, {read: false, restored: true});
  assert.equal(board('read'), 'person');
  await h.end();
});

test('something the person copies meanwhile is kept', {skip}, async () => {
  const h = helper();
  board('write', 'old');
  await h.ask({op: 'put', session: 'a', text: 'x'});
  board('write', 'new from the person');
  assert.equal((await h.ask({op: 'back', wait: 0.2})).result.restored, false);
  assert.equal(board('read'), 'new from the person');
  await h.end();
});

test('sessions take turns, and a helper that ends gives the clipboard back', {skip}, async () => {
  const a = helper(), b = helper();
  board('write', 'person');
  await a.ask({op: 'put', session: 'a', text: 'a'});
  assert.equal((await b.ask({op: 'put', session: 'b', text: 'b'})).code, 'BUSY');
  await a.end();
  assert.equal(board('read'), 'person');
  assert.equal((await b.ask({op: 'lock'})).ok, true);
  assert.equal((await b.ask({op: 'unlock'})).ok, true);
  assert.equal((await b.ask({op: 'put', session: 'b'})).code, 'EMPTY');
  await b.end();
});

test('text is not inserted into an app that is not on the list', {skip}, async () => {
  const h = helper();
  const {result} = await h.ask({op: 'insert', app: 'com.apple.finder', allowed: [], text: 'x'});
  assert.equal(result.done, false); assert.match(result.why, /not-allowed|permission/);
  await h.end();
});

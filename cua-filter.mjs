// Clipboard filter for cua-proxy: through CUA, every agent session has a clipboard of its own.
// (Drop a link to this file into the proxy's filters.d directory, after the guards.)
//
// macOS has one clipboard for the person and every program, and the paste key of an app always
// uses it. So:
//   paste(text)     is put in at the insertion point through Accessibility, without any clipboard,
//                   where the app allows that (native text, Safari pages);
//   copy, cut keys  let the app copy as usual, move the result to the session's clipboard and put
//                   the person's clipboard back at once;
//   paste key       pastes the session's clipboard, never the person's unless the code says so;
//   everything else that needs the system clipboard (formatted text, apps without Accessibility
//                   text) borrows it for a moment, one session at a time, and gives it back.
// The runtime is sandboxed, so the code inside it asks this process through one Unix socket. Each
// request is checked here: only during a call, and text is only inserted into an app that this
// session was approved for and holds at that moment.
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {createServer} from 'node:net';
import {existsSync, mkdtempSync, readFileSync, realpathSync, rmSync} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const APPROVALS = join(homedir(), 'Library/Group Containers/2DC432GLL2.com.openai.sky.CUAService/Library/Application Support/Software/ComputerUseAppApprovals.json');
const SAFARI = 'com.apple.safari';
// The vendor's sentence about the clipboard in the documentation the model reads, and what is true here.
const VENDOR_LINE = /- macOS app `paste` uses the system pasteboard[^\n]*/g;
const OWN_LINE = '- This session has a clipboard of its own: the copy, cut and paste keys use it, and so do `await cua.clipboard.readText()` and `await cua.clipboard.writeText(text)`. The person\'s clipboard is left as it is; `app.pressKey("super+v", {personClipboard: true})` pastes that one, only when they asked for it.';
const OPS = new Set(['insert', 'set', 'get', 'take', 'taken', 'put', 'back', 'lock', 'unlock']);

export const BANNER = `{
  const c = globalThis.cua;
  if (c && typeof c.getApp === 'function' && c.computer?.target === 'mac' && !c.clipboardGuard) {
    Object.defineProperty(c, 'clipboardGuard', {value: true});
    const ask = async request => {
      const path = globalThis.nodeRepl.requestMeta?.['cua-proxy']?.clipboard?.socket;
      if (!path) throw Object.assign(new Error('cua-proxy: the agent clipboard is not available.'), {code: 'OFF'});
      const {connect} = await import('node:net');
      const answer = await new Promise((resolve, reject) => {
        let text = '';
        const socket = connect(path, () => socket.end(JSON.stringify(request) + '\\n'));
        socket.setEncoding('utf8');
        socket.on('data', part => { text += part; });
        socket.on('end', () => resolve(text));
        socket.on('error', error => reject(Object.assign(new Error('cua-proxy: the agent clipboard did not answer (' + error.code + ').'), {code: 'OFF'})));
      });
      let reply;
      try { reply = JSON.parse(answer); } catch { throw Object.assign(new Error('cua-proxy: the agent clipboard did not answer.'), {code: 'OFF'}); }
      if (!reply.ok) throw Object.assign(new Error('cua-proxy: ' + reply.message + '.'), {code: reply.code});
      return reply.result;
    };
    // While the system clipboard is borrowed; the lock is given back whatever happens.
    const borrowed = async (start, act, end) => {
      await ask(start);
      let failed = true;
      try { await act(); failed = false; } finally { if (failed) await ask({op: 'back', wait: 0}).catch(() => {}); }
      return ask(end);
    };
    const paste = async (app, content, key) => {
      const {read} = await borrowed({op: 'put', ...content}, () => app.pressKey(key), {op: 'back'});
      if (!read) throw new Error('cua-proxy: the paste key was sent, but the app did not read the clipboard. Observe before doing anything else; a text field may not have the focus.');
    };
    const systemPaste = (app, ...args) => borrowed({op: 'lock'}, () => app.paste(...args), {op: 'unlock'});
    const insert = async (app, target, text) => {
      await app.typeText('');       // types nothing, but passes the approval and the guards for this app
      const result = await ask({op: 'insert', app: target, text});
      if (result.uncertain) throw new Error('cua-proxy: whether the text arrived is unknown. Observe before doing anything else; do not repeat it blindly.');
      return result.done;
    };
    const chord = key => {
      const parts = typeof key === 'string' ? key.toLowerCase().split('+').map(s => s.trim()) : [], last = parts.pop();
      const command = parts.some(s => ['super', 'cmd', 'command', 'meta', 'super_l', 'super_r', 'meta_l', 'meta_r'].includes(s));
      return command && ['c', 'x', 'v'].includes(last) ? {last, only: parts.length === 1} : null;
    };
    c.clipboard = Object.freeze({
      readText: async () => { const r = await ask({op: 'get'}); return r.empty ? '' : r.text ?? ''; },
      writeText: async text => { if (typeof text !== 'string') throw new TypeError('clipboard.writeText expects a string'); await ask({op: 'set', text}); },
    });
    const getApp = c.getApp;
    c.getApp = async (target, ...rest) => {
      const app = await getApp.call(c, target, ...rest);
      if (typeof app?.paste !== 'function' || typeof app.pressKey !== 'function' || typeof app.typeText !== 'function') return app;
      return {...app,
        paste: async (text, options, ...more) => {
          const format = options?.format ?? 'text';
          if (typeof text !== 'string' || text === '' || typeof target !== 'string') return app.paste(text, options, ...more);
          try {
            if (format === 'text') {
              if (await insert(app, target, text)) return;
              return await paste(app, {text}, 'super+v');
            }
            await systemPaste(app, text, options, ...more);
          } catch (error) {
            if (error.code === 'NO_ACCESS') { await systemPaste(app, text, options, ...more); return; }
            if (error.code === 'OFF') return app.paste(text, options, ...more);
            throw error;
          }
        },
        pressKey: async (key, options, ...more) => {
          const combo = chord(key);
          if (!combo) return app.pressKey(key, options, ...more);
          const {personClipboard, ...plain} = options ?? {}, press = () => app.pressKey(key, options && plain, ...more);
          try {
            if (combo.last !== 'v') { await borrowed({op: 'take'}, press, {op: 'taken'}); return; }
            if (personClipboard === true) { await borrowed({op: 'lock'}, press, {op: 'unlock', after: 0.7}); return; }
            const own = await ask({op: 'get'});
            if (own.empty) throw new Error('cua-proxy: this session\\'s clipboard is empty, so nothing was pasted. Copy with the copy key, use cua.clipboard.writeText(text), or app.paste(text). Only when the person asked for what they copied themselves: app.pressKey("super+v", {personClipboard: true}).');
            if (combo.only && own.textOnly && typeof target === 'string' && await insert(app, target, own.text)) return;
            await paste(app, {}, key);
          } catch (error) {
            if (error.code === 'NO_ACCESS') throw new Error('cua-proxy: macOS does not let the agent clipboard read the system clipboard, so nothing was sent: the person\\'s clipboard could not be put back. Use app.paste(text) or setValue.');
            if (error.code === 'OFF') return press();
            throw error;
          }
        }};
    };
  }
}
`;

export default function create({env = process.env, log = () => {}} = {}) {
  if (env.CUA_PROXY_CLIPBOARD === 'off' || process.platform !== 'darwin') return null;
  const command = env.CUA_CLIPBOARD_HELPER ?? join(dirname(fileURLToPath(import.meta.url)), 'clipboard-helper');
  if (!existsSync(command)) { log(`clipboard filter is off: ${command} is missing`); return null; }
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cua-clip-'))), socket = join(dir, 's');
  let helper = null, replies = null, queue = Promise.resolve(), current = null;

  async function send(request) {
    if (!helper) {
      const child = helper = spawn(command, [], {stdio: ['pipe', 'pipe', 'inherit']});
      replies = createInterface({input: child.stdout})[Symbol.asyncIterator]();
      const gone = () => { if (helper === child) helper = null; };
      child.once('exit', gone); child.once('error', gone); child.stdin.on('error', () => {});
    }
    const child = helper;
    child.stdin.write(JSON.stringify(request) + '\n');
    let timer;
    const late = new Promise(resolve => { timer = setTimeout(resolve, 25000, null); });
    const reply = await Promise.race([replies.next(), late]);
    clearTimeout(timer);
    if (!reply || reply.done) {
      child.kill();                                    // ending frees the lock
      if (helper === child) helper = null;
      return {ok: false, code: 'HELPER', message: 'the clipboard helper did not answer; whether the last action took place is unknown, observe first'};
    }
    return JSON.parse(reply.value);
  }
  const ask = request => { const answer = queue.then(() => send(request)); queue = answer.catch(() => {}); return answer; };

  // The apps text may be inserted into now: approved by the person (always, or during this call) and held by this session.
  function allowed(call) {
    let always = [];
    try { always = JSON.parse(readFileSync(env.CUA_APP_APPROVALS ?? APPROVALS, 'utf8')).approvedBundleIdentifiers ?? []; } catch { /* none */ }
    const apps = new Set([...always, ...call.approved].map(id => String(id).toLowerCase()));
    const {appLock, safari} = call.meta;
    return [...apps].filter(id => id === SAFARI && safari ? safari.pinned : !appLock || appLock.held.includes(id) || appLock.shared.includes(id));
  }
  async function serve(request) {
    const call = current;
    if (!call || !OPS.has(request?.op)) return {ok: false, code: 'REQUEST', message: 'no call is running'};
    const {op, app, text, wait, after} = request;
    if (op === 'unlock' && after) await new Promise(resolve => setTimeout(resolve, Math.min(Number(after) || 0, 2) * 1000));
    const answer = await ask({op, session: call.session, ...(text === undefined ? {} : {text}), ...(typeof wait === 'number' ? {wait} : {}),
      ...(op === 'insert' ? {app, allowed: allowed(call), window: call.meta.safari?.window} : {})});
    if (['take', 'put', 'lock'].includes(op) && answer.ok) call.borrowing = true;
    if (['taken', 'back', 'unlock'].includes(op)) call.borrowing = false;
    if (op === 'taken' && answer.ok) call.copied = answer.result;
    return answer;
  }
  const server = createServer({allowHalfOpen: true}, connection => {
    let text = '';
    connection.setEncoding('utf8');
    connection.on('error', () => {});
    connection.on('data', part => { text += part; });
    connection.on('end', async () => {
      let answer;
      try { answer = await serve(JSON.parse(text)); } catch (error) { answer = {ok: false, code: 'ERROR', message: error.message}; }
      connection.end(JSON.stringify(answer));
    });
  });
  server.on('error', error => log(`clipboard: ${error.message}`));
  server.listen(socket);
  server.unref();

  return {
    name: 'clipboard',
    banner: BANNER,
    env: {NODE_REPL_SANDBOX_ALLOWED_UNIX_SOCKETS: [env.NODE_REPL_SANDBOX_ALLOWED_UNIX_SOCKETS, socket].filter(Boolean).join(':')},
    beforeCall(call) {
      if (call.tool !== 'js') return;
      call.meta.clipboard = {socket};
      current = {session: call.session, meta: call.meta, approved: new Set(), borrowing: false, copied: null};
    },
    // The person (or the client on their behalf) allowed the runtime to use an app, for the running call.
    approved({app}) { if (app) current?.approved.add(app); },
    async afterCall(call, result) {
      const ended = current;
      current = null;
      if (!ended) return result;
      if (ended.borrowing) await ask({op: 'release'});
      if (Array.isArray(result?.content) && result.content.some(item => typeof item?.text === 'string' && item.text.includes('uses the system pasteboard'))) {
        result = {...result, content: result.content.map(item => typeof item?.text === 'string' ? {...item, text: item.text.replace(VENDOR_LINE, OWN_LINE)} : item)};
      }
      if (!ended.copied || !Array.isArray(result?.content)) return result;
      const {copied, characters, types} = ended.copied;
      const what = characters === null || characters === undefined ? (types ?? []).slice(0, 3).join(', ') : `${characters} characters`;
      return {...result, content: [...result.content, {type: 'text', text: copied
        ? `Copied to this session's own clipboard (${what}); the paste key pastes it and cua.clipboard.readText() returns its text. The person's clipboard is unchanged.`
        : 'The copy key was sent, but the app copied nothing. This session\'s clipboard is unchanged.'}]};
    },
    async close() {
      server.close();
      rmSync(dir, {recursive: true, force: true});
      helper?.stdin.end();
    },
  };
}

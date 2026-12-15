#!/usr/bin/env node
// Answers by the text it is given, and echoes what it was asked to FAKE_LOG.
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
const own = {};
createInterface({input: process.stdin}).on('line', line => {
  const r = JSON.parse(line);
  appendFileSync(process.env.FAKE_LOG, line + '\n');
  const say = (result, error) => process.stdout.write(JSON.stringify(error ? {ok: false, ...error} : {ok: true, result}) + '\n');
  if (process.env.FAKE_NO_ACCESS && ['take', 'put'].includes(r.op)) return say(null, {code: 'NO_ACCESS', message: 'no'});
  if (r.op === 'insert') return say(r.text === 'UNSURE' ? {done: false, uncertain: true} : r.text === 'FALLBACK' ? {done: false, why: 'web'} : {done: true});
  if (r.op === 'set') { own[r.session] = r.text; return say({}); }
  if (r.op === 'get') return say(r.session in own ? {empty: false, text: own[r.session], textOnly: own[r.session] !== 'RICH'} : {empty: true});
  if (r.op === 'taken') { own[r.session] = 'copied'; return say({copied: true, restored: true, characters: 6, types: []}); }
  if (r.op === 'back') return say({read: r.text !== 'x' && !process.env.FAKE_UNREAD, restored: true});
  say({});
}).on('close', () => process.exit(0));

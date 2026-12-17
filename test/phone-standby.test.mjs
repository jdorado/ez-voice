import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import WebSocket from 'ws';
import {servePhone, twilioSignature, validatePhoneConfig, callSettings} from '../src/phone.mjs';
import {PhoneNumber} from '../src/phone-provider.mjs';
import {PhoneCalls} from '../src/phone-calls.mjs';
import {ExternalAdapter} from '../src/phone-providers/external.mjs';

const accountSid = 'AC' + '1'.repeat(32), authToken = '2'.repeat(32), origin = 'https://phone.example.com', line = '+15551230001', remote = '+15551230002';
const extKey = 'ext_' + 'e'.repeat(28), geminiKey = 'AIza' + 'b'.repeat(35), callSid = 'CA' + '5'.repeat(32);
const standby = {provider: 'gemini', model: 'gemini-4-live', apiKey: geminiKey, voice: 'Sulafat', instructions: 'Standby line', label: '25'};
const raw = {accountSid, authToken, origin, lines: [{number: line, provider: 'external', apiKey: extKey, url: 'ws://pipeline:18740/ez', voice: 'v1', instructions: 'Main line', label: '26', standby}]};
const says = (body, status = 200) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), {status});
const wait = async fn => {for (let i = 0; i < 300; i++) {if (fn()) return; await new Promise(r => setTimeout(r, 10));} throw Error('Timed out');};

class Socket extends EventEmitter {
  readyState = WebSocket.OPEN; bufferedAmount = 0; events = [];
  constructor(url) {super(); this.url = url; setImmediate(() => this.emit('open'));}
  send(value) {this.events.push(JSON.parse(value));}
  close() {this.readyState = WebSocket.CLOSED; this.emit('close');}
  terminate() {this.close();}
}
async function listener(t, answer, {outbound = false, change = {}} = {}) {
  const config = validatePhoneConfig({...raw, lines: [{...raw.lines[0], standby: JSON.parse(JSON.stringify({...standby, ...change}))}]}), sockets = [], receipts = [], asked = [], state = {answer};
  const provider = new PhoneNumber(config, async () => new Response(JSON.stringify({sid: callSid, status: 'queued', account_sid: accountSid, from: line, to: remote, direction: 'outbound-api'}), {status: 201}));
  const calls = outbound ? new PhoneCalls(await mkdtemp(join(tmpdir(), 'ez-voice-standby-')), config, provider) : undefined;
  const server = await servePhone(config, {port: 0, host: '127.0.0.1', provider, calls, record: async r => {receipts.push(r);},
    fetch: async (url, options) => {asked.push({url: String(url), options}); return String(url).endsWith('/available') ? state.answer(url, options) : new Response(JSON.stringify({value: 'ek_synthetic', client_secret: {value: 'ek_synthetic'}}));}, socketFactory: url => sockets[sockets.length] = new Socket(url)});
  t.after(async () => {await server.close(); calls?.close();});
  return {server, sockets, receipts, asked, calls, state};
}
async function answer(server, {requestId} = {}) {
  const params = new URLSearchParams({AccountSid: accountSid, To: requestId ? remote : line, From: requestId ? line : remote, CallSid: callSid, ...(requestId && {Direction: 'outbound-api', CallStatus: 'in-progress'})});
  const path = '/incoming' + (requestId ? `?outbound=${requestId}` : '');
  const text = await (await fetch(`http://127.0.0.1:${server.port}${path}`, {method: 'POST', body: params, headers: {'x-twilio-signature': twilioSignature(authToken, origin + path, params)}})).text();
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/media`, {headers: {'x-twilio-signature': twilioSignature(authToken, origin + '/media')}});
  await new Promise((resolve, reject) => {ws.once('open', resolve); ws.once('error', reject);});
  ws.send(JSON.stringify({event: 'start', start: {accountSid, callSid, streamSid: 'MZ' + '4'.repeat(32), customParameters: {ticket: text.match(/value="([a-f0-9]+)"/)?.[1]}, mediaFormat: {encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1}}}));
  return ws;
}

test('a standby is a full set of line settings on a provider that can say it is unavailable, and nothing else', () => {
  const config = validatePhoneConfig(raw);
  assert.equal(config.lines[0].standby.provider, 'gemini'); assert.equal('number' in config.lines[0].standby, false);
  assert.equal(validatePhoneConfig({accountSid, authToken, origin, lines: config.lines}).lines[0].standby.label, '25'); // what is stored validates again
  const bad = change => () => validatePhoneConfig({...raw, lines: [{...raw.lines[0], ...change}]});
  assert.throws(bad({standby: {...standby, number: line}}), /standby must be/);
  assert.throws(bad({standby: {...standby, standby}}), /standby must be/);
  assert.throws(bad({standby: {...standby, apiKey: 'x'}}), /key/);
  assert.throws(bad({label: 'a b'}), /label/);
  assert.throws(() => validatePhoneConfig({...raw, lines: [{...standby, number: line, standby}]}), /standby needs a provider/);
});

test('only a clear yes keeps the line: every other answer is the standby, with its reason', async () => {
  const config = validatePhoneConfig(raw), pick = fetchImpl => callSettings(config, line, fetchImpl);
  const yes = await pick(says({available: true}));
  assert.equal(yes.provider, 'external'); assert.equal(yes.standbyReason, undefined); assert.equal('standby' in yes, false);
  for (const [fetchImpl, reason] of [[says({available: false, reason: 'quota_low'}), 'quota_low'], [says({available: false, reason: 'Free text!'}), 'unavailable'], [says({}), 'unavailable'],
    [says('', 503), 'HTTP_503'], [says('not json'), 'unreachable'], [async () => {throw Error('refused');}, 'unreachable']]) {
    const settings = await pick(fetchImpl);
    assert.deepEqual([settings.provider, settings.instructions, settings.number, settings.accountSid, settings.standbyReason], ['gemini', 'Standby line', line, accountSid, reason]);
  }
  const alive = setInterval(() => {}, 1000); // a running listener; the timeout alone does not keep the process up
  const slow = await ExternalAdapter.available(config.lines[0], {timeoutMs: 30, fetch: (_url, {signal}) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))});
  clearInterval(alive);
  assert.deepEqual(slow, {available: false, reason: 'unreachable'});
});

test('an incoming call opens on the line when it can speak and on the standby when it cannot, and the receipt says which', async t => {
  const {server, sockets, receipts, asked, state} = await listener(t, says({available: false, reason: 'quota_low'}));
  let ws = await answer(server); await wait(() => sockets.length === 1);
  assert.match(sockets[0].url, /generativelanguage/);
  ws.close(); sockets[0].close(); await wait(() => receipts.length === 1);
  assert.deepEqual([receipts[0].provider, receipts[0].label, receipts[0].standby], ['gemini', '25', {reason: 'quota_low'}]);
  assert.equal(asked[0].url, 'http://pipeline:18740/available'); assert.equal(asked[0].options.headers.Authorization, `Bearer ${extKey}`);
  state.answer = says({available: true}); // credit is back: the next call is the line's again
  ws = await answer(server); await wait(() => sockets.length === 2);
  assert.equal(sockets[1].url, 'ws://pipeline:18740/ez');
  ws.close(); sockets[1].close(); await wait(() => receipts.length === 2);
  assert.deepEqual([receipts[1].provider, receipts[1].label, receipts[1].standby], ['external', '26', undefined]);
  assert(!JSON.stringify(receipts).includes(geminiKey) && !JSON.stringify(receipts).includes(extKey));
});

for (const [name, change, opens] of [['gemini', {}, /generativelanguage/], ['elevenlabs (opened while it rings)', {provider: 'elevenlabs', model: undefined, voice: 'v1', apiKey: 'sk_' + 'a'.repeat(24)}, /elevenlabs/]]) {
  test(`a placed call keeps the choice made at the dial: ${name}`, async t => {
    const {server, sockets, receipts, asked, calls, state} = await listener(t, says({available: false, reason: 'quota_low'}), {outbound: true, change});
    await calls.call({to: remote, requestId: 'standby-1', instructions: 'Brief'}, () => false);
    await wait(() => asked.length >= (change.provider ? 2 : 1) && (!change.provider || sockets.length === 1));
    state.answer = says({available: true}); // it comes back while the phone rings
    const ws = await answer(server, {requestId: 'standby-1'});
    await wait(() => sockets.length === 1); await new Promise(r => setTimeout(r, 100));
    assert.equal(sockets.length, 1); assert.match(sockets[0].url, opens);
    assert.equal(asked.filter(a => a.url.endsWith('/available')).length, 1);
    ws.close(); sockets[0].close(); await wait(() => receipts.length === 1);
    assert.deepEqual([receipts[0].label, receipts[0].standby], ['25', {reason: 'quota_low'}]);
  });
}

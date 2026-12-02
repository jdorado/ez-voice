import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createServer} from 'node:http';
import WebSocket from 'ws';
import {PhoneAudio} from '../src/phone-audio.mjs';
import {PhoneAdvice, MAX_NOTES} from '../src/phone-advice.mjs';
import {relayThink} from '../src/phone-think.mjs';
import {installedAdvice} from '../src/phone-plugin-tools.mjs';
import {servePhone, twilioSignature, validatePhoneConfig} from '../src/phone.mjs';
import {PhoneNumber} from '../src/phone-provider.mjs';
import {createAdapter} from '../src/phone-providers/index.mjs';
import {pcmToUlaw} from '../src/phone-providers/g711.mjs';

const keys = {deepgram: 'c'.repeat(40), llmApiKey: 'AIza' + 'b'.repeat(35), ttsApiKey: 'sk_' + 'a'.repeat(24)};
const base = {accountSid: 'AC' + '1'.repeat(32), authToken: '2'.repeat(32), number: '+15551230001', origin: 'https://phone.example.com',
  instructions: 'Synthetic coach test', provider: 'deepgram', apiKey: keys.deepgram, llmApiKey: keys.llmApiKey, ttsApiKey: keys.ttsApiKey};
const advice = (id = 'timing') => ({id, text: `Approved example ${id}.`, source: 'https://example.com/source', source_revision: 'a'.repeat(64), confidence: 0.9});
const binding = {alias: 'advice', invoke: ['evaluate', '-'], deadlineMs: 2000};
const tick = () => new Promise(r => setImmediate(r));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return {promise, resolve}; };
const wait = async fn => { for (let i = 0; i < 200; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 10)); } throw Error('Timed out'); };
const request = text => ({systemInstruction: {parts: [{text: 'Persona.'}]}, contents: [{role: 'model', parts: [{text: 'Hi.'}]}, {role: 'user', parts: [{text}]}]});

class FakeSocket extends EventEmitter {
  readyState = WebSocket.OPEN; bufferedAmount = 0; events = [];
  constructor() {super(); setImmediate(() => this.emit('open'));}
  send(raw) {this.events.push(Buffer.isBuffer(raw) ? raw : JSON.parse(raw));}
  receive(event) {this.emit('message', Buffer.from(JSON.stringify(event)));}
  close() {this.readyState = WebSocket.CLOSED; this.emit('close', 1000);}
  terminate() {this.close();}
}

test('a coached Deepgram line relays its model requests and the latest note rides on each, never its prompt', async () => {
  let socket; const finished = [], requests = [];
  const twilio = {readyState: WebSocket.OPEN, bufferedAmount: 0, send() {}, close() {this.readyState = WebSocket.CLOSED;}};
  const think = {url: 'https://phone.example.com/think/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse', token: 't'.repeat(43)};
  const audio = new PhoneAudio(twilio, {...base, think, streamSid: 'MZ' + '4'.repeat(32), call: {id: 'CA' + '9'.repeat(32)},
    advisor: {deadlineMs: 2000, run: async r => { requests.push(r); return {status: 'available', advice: advice()}; }}}, async s => { finished.push(s); },
    {socketFactory: () => socket = new FakeSocket()});
  try {
    await tick(); socket.receive({type: 'Welcome'});
    const settings = socket.events.find(e => e.type === 'Settings');
    assert.deepEqual(settings.agent.think.endpoint, {url: think.url, headers: {authorization: `Bearer ${think.token}`}});
    assert(!JSON.stringify(settings).includes(keys.llmApiKey)); // the language-model key stays with the relay
    assert.deepEqual(audio.adapter.thinkTarget().headers, {'x-goog-api-key': keys.llmApiKey});
    assert.deepEqual(audio.think(request('Hello?')), request('Hello?')); // no pick yet
    socket.receive({type: 'ConversationText', role: 'user', content: 'Not now, maybe next year.'});
    await tick(); await tick();
    assert.equal(requests[0].text, 'Not now, maybe next year.');
    const sent = audio.think(request('What would you pay?'));
    assert.deepEqual(sent.contents.at(-1).parts[0], {text: 'What would you pay?'});
    assert.match(sent.contents.at(-1).parts[1].text, /^Coach note, a private reference[^]*Approved example timing\./);
    assert.deepEqual(sent.systemInstruction, {parts: [{text: 'Persona.'}]});
    // A request that continues after a tool call carries no note.
    const followUp = {contents: [...request('x').contents, {role: 'model', parts: [{functionCall: {name: 'read_record'}}]}, {role: 'user', parts: [{functionResponse: {name: 'read_record'}}]}]};
    assert.equal(audio.think(followUp), followUp);
    // Nothing went over the speech socket: no prompt update, injected turn or reply request.
    assert(!socket.events.some(e => ['UpdatePrompt', 'InjectUserMessage', 'InjectAgentMessage'].includes(e.type)));
    await audio.close();
    assert.equal(finished[0].advice[0].status, 'sent'); assert.equal(finished[0].advice[0].requests, 1);
    assert(!JSON.stringify(finished[0].advice).includes('Approved example'));
  } finally { await audio.close(); }
});

test('a Deepgram line with a thinking level sets it on every model request, through the relay, with or without a coach note', async () => {
  const twilio = {readyState: WebSocket.OPEN, bufferedAmount: 0, send() {}, close() {this.readyState = WebSocket.CLOSED;}};
  const think = {url: 'https://phone.example.com/think/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse', token: 't'.repeat(43)};
  const audio = new PhoneAudio(twilio, {...base, thinking: 'low', think, streamSid: 'MZ' + '4'.repeat(32), call: {id: 'CA' + '9'.repeat(32)}}, async () => {}, {socketFactory: () => new FakeSocket()});
  try {
    const sent = audio.think({...request('Hello?'), generationConfig: {temperature: 0.3, thinkingConfig: {includeThoughts: false}}});
    assert.deepEqual(sent.generationConfig, {temperature: 0.3, thinkingConfig: {includeThoughts: false, thinkingLevel: 'low'}});
    assert.deepEqual(sent.contents, request('Hello?').contents);
    assert.deepEqual(audio.think(request('Hello?')).generationConfig, {thinkingConfig: {thinkingLevel: 'low'}});
  } finally { await audio.close(); }
  const plain = new PhoneAudio(twilio, {...base, think, streamSid: 'MZ' + '4'.repeat(32), call: {id: 'CA' + '8'.repeat(32)}}, async () => {}, {socketFactory: () => new FakeSocket()});
  try { assert.deepEqual(plain.think(request('Hello?')), request('Hello?')); } finally { await plain.close(); }
});

test('an uncoached Deepgram line with a thinking level still takes the relay, and Google gets the level', async () => {
  const config = validatePhoneConfig({...base, thinking: 'low', ttsSpeed: 0.95});
  const upstream = []; let socket;
  const server = await servePhone(config, {port: 0, host: '127.0.0.1',
    provider: new PhoneNumber(config, async () => new Response(JSON.stringify({sid: 'RE' + '8'.repeat(32)}), {status: 201})),
    socketFactory: () => socket = new FakeSocket(),
    fetch: async (url, options) => { upstream.push({url, body: JSON.parse(options.body)}); return new Response('data: {}\n\n', {headers: {'Content-Type': 'text/event-stream'}}); }});
  try {
    const id = 'CA' + '6'.repeat(32), params = new URLSearchParams({AccountSid: config.accountSid, To: config.number, CallSid: id, From: '+15551230009'});
    const ticket = (await (await fetch(`http://127.0.0.1:${server.port}/incoming`, {method: 'POST', body: params,
      headers: {'x-twilio-signature': twilioSignature(config.authToken, config.origin + '/incoming', params)}})).text()).match(/value="([a-f0-9]+)"/)[1];
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/media`, {headers: {'x-twilio-signature': twilioSignature(config.authToken, config.origin + '/media')}});
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    ws.send(JSON.stringify({event: 'start', start: {accountSid: config.accountSid, callSid: id, streamSid: 'MZ' + '4'.repeat(32), customParameters: {ticket},
      mediaFormat: {encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1}}}));
    await wait(() => socket); await tick(); socket.receive({type: 'Welcome'});
    const endpoint = socket.events.find(e => e.type === 'Settings').agent.think.endpoint;
    assert.equal(endpoint.url, `${config.origin}/think/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse`);
    const answered = await fetch(`http://127.0.0.1:${server.port}/think/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse`,
      {method: 'POST', headers: {authorization: endpoint.headers.authorization}, body: JSON.stringify(request('hi'))});
    assert.equal(answered.status, 200);
    assert.deepEqual(upstream[0].body.generationConfig, {thinkingConfig: {thinkingLevel: 'low'}});
    ws.close(); await wait(() => server.capacity().calls === 0);
  } finally { await server.close(); }
});

test('GPT-Live: the note joins the session once the reply has played, never while either side speaks or work is in flight', async () => {
  let socket; const finished = [], requests = [];
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const twilio = {readyState: WebSocket.OPEN, bufferedAmount: 0, send() {}, close() {this.readyState = WebSocket.CLOSED;}};
  const audio = new PhoneAudio(twilio, {...base, provider: 'openai', apiKey: 'sk-synthetic123456789', llmApiKey: undefined, ttsApiKey: undefined,
    streamSid: 'MZ' + '4'.repeat(32), call: {id: 'CA' + '9'.repeat(32)}, adviceQuietMs: 40, adviceDelegationMs: 200,
    advisor: {deadlineMs: 2000, run: async r => { requests.push(r); return {status: 'available', advice: advice(`pick${requests.length}`)}; }}}, async s => { finished.push(s); },
    {socketFactory: () => socket = new FakeSocket()});
  const notes = () => socket.events.filter(e => e.type === 'session.instructions.append');
  const caller = delta => socket.receive({type: 'session.input_transcript.delta', delta});
  const model = delta => socket.receive({type: 'session.output_transcript.delta', delta});
  const speech = pcmToUlaw(Int16Array.from({length: 3200}, (_, i) => Math.round(8000 * Math.sin(i / 3)))).toString('base64'); // 400 ms
  try {
    await tick();
    caller('I already have '); caller('a broker.'); model('Understood.');
    socket.receive({type: 'session.output_audio.delta', delta: speech}); // the words run ahead of the audio Twilio plays
    await tick(); await tick();
    assert.equal(requests[0].text, 'I already have a broker.');
    await sleep(200); assert.equal(notes().length, 0); // still playing
    await sleep(320); assert.equal(notes().length, 1);
    assert.equal(notes()[0].delegation_id, null); assert.match(notes()[0].event_id, /^adv_[a-f0-9]{24}$/);
    assert.match(notes()[0].content, /^Coach note 1, replacing any earlier coach note[^]*Approved example pick1/);
    socket.receive({type: 'session.instructions.appended', client_event_id: notes()[0].event_id});

    caller('Can you call back later?'); model('Sure,'); caller('Actually wait.'); // the caller cuts in
    await sleep(100); assert.equal(notes().length, 1);
    model('Of course.'); await sleep(100); assert.equal(notes().length, 2); // the reply to the latest words
    assert.match(notes()[1].content, /^Coach note 2[^]*pick3/);

    caller('What is the address?'); model('Let me check.');
    socket.receive({type: 'session.delegation.created', delegation: {id: 'dlg_1', target: 'responses'}});
    await sleep(100); assert.equal(notes().length, 2); // delegated work in flight
    socket.receive({type: 'response.event', delegation_id: 'dlg_1', event: {type: 'response.completed', response: {status: 'completed'}}});
    model('It is on Main Street.'); await sleep(100); assert.equal(notes().length, 3);

    caller('One more thing.'); model('Go on.');
    socket.receive({type: 'session.delegation.created', delegation: {id: 'dlg_stuck', target: 'responses'}}); // never completes
    await sleep(100); assert.equal(notes().length, 3);
    await sleep(250); assert.equal(notes().length, 4); // an event that never arrives holds a note only for adviceDelegationMs

    caller('Okay, bye.'); model('Goodbye.');
    socket.receive({type: 'session.delegation.created', delegation: {id: 'dlg_2', target: 'responses'}});
    socket.receive({type: 'response.event', delegation_id: 'dlg_2', event: {type: 'response.output_item.done', item: {type: 'function_call', call_id: 'call_1', name: 'end_call', arguments: '{}'}}});
    socket.receive({type: 'response.event', delegation_id: 'dlg_2', event: {type: 'response.completed', response: {status: 'completed'}}});
    await sleep(100); assert.equal(notes().length, 4); // never once the call is ending
    const closed = audio.close(); socket.receive({type: 'session.closed'}); await closed;
    assert.equal(finished[0].advice.filter(r => r.status === 'sent').length, 4);
    assert.equal(finished[0].advice.filter(r => r.acknowledged).length, 1);
    assert(!JSON.stringify(finished[0].advice).includes('Approved example'));
  } finally { await audio.close(); }
});

test('session notes stay within the provider limit and the call budget', async () => {
  let n = 0; const s = coach(async () => ({status: 'available', advice: advice(`pick${n++}`)}));
  for (let i = 0; i <= MAX_NOTES; i++) { s.hook.heard(`turn ${i}`, []); await tick(); await tick(); s.hook.push(1800); }
  assert.equal(s.receipts.filter(r => r.status === 'sent').length, MAX_NOTES); assert.equal(s.receipts.at(-1).status, 'no_room');
  const long = coach(async () => ({status: 'available', advice: advice()}));
  long.hook.heard('hello', []); await tick(); await tick();
  assert.equal(long.hook.push(50), undefined); assert.equal(long.receipts[0].status, 'too_long');
});

test('the relay streams the model answer back and the provider never sees the key', async t => {
  let received;
  const upstream = createServer((req, res) => {
    let body = ''; req.on('data', c => body += c); req.on('end', async () => {
      received = {body: JSON.parse(body), key: req.headers['x-goog-api-key']};
      res.writeHead(200, {'Content-Type': 'text/event-stream'}); res.write('data: {"a":1}\n\n'); await tick(); res.end('data: {"b":2}\n\n');
    });
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r)); t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const bridge = {think: body => ({...body, note: true}), adapter: {thinkTarget: () => ({url: `http://127.0.0.1:${upstream.address().port}/model`, headers: {'x-goog-api-key': 'key'}})}};
  const relay = createServer((req, res) => relayThink(req, res, bridge));
  await new Promise(r => relay.listen(0, '127.0.0.1', r)); t.after(() => { relay.closeAllConnections(); relay.close(); });
  const response = await fetch(`http://127.0.0.1:${relay.address().port}/think`, {method: 'POST', body: JSON.stringify({contents: []})});
  assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.equal(await response.text(), 'data: {"a":1}\n\ndata: {"b":2}\n\n');
  assert.deepEqual(received, {body: {contents: [], note: true}, key: 'key'});
  const failing = createServer((req, res) => relayThink(req, res, {...bridge, adapter: {thinkTarget: () => ({url: 'http://127.0.0.1:1/x', headers: {}})}}));
  await new Promise(r => failing.listen(0, '127.0.0.1', r)); t.after(() => { failing.closeAllConnections(); failing.close(); });
  assert.equal((await fetch(`http://127.0.0.1:${failing.address().port}/think`, {method: 'POST', body: '{}'})).status, 502);
});

test('the listener relays only for a live coached call, by its own token', async () => {
  const config = validatePhoneConfig({...base, advice: true, adviceBinding: binding});
  const upstream = []; let socket;
  const server = await servePhone({...config, advisor: {deadlineMs: 2000, run: async () => ({status: 'no_match'})}}, {port: 0, host: '127.0.0.1',
    provider: new PhoneNumber(config, async () => new Response(JSON.stringify({sid: 'RE' + '8'.repeat(32)}), {status: 201})),
    socketFactory: () => socket = new FakeSocket(),
    fetch: async (url, options) => { upstream.push({url, key: options.headers['x-goog-api-key']}); return new Response('data: {}\n\n', {headers: {'Content-Type': 'text/event-stream'}}); }});
  const think = token => fetch(`http://127.0.0.1:${server.port}/think/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse`,
    {method: 'POST', headers: {authorization: `Bearer ${token}`}, body: JSON.stringify(request('hi'))});
  try {
    assert.equal((await think('x'.repeat(43))).status, 403);
    const id = 'CA' + '5'.repeat(32), params = new URLSearchParams({AccountSid: config.accountSid, To: config.number, CallSid: id, From: '+15551230009'});
    const ticket = (await (await fetch(`http://127.0.0.1:${server.port}/incoming`, {method: 'POST', body: params,
      headers: {'x-twilio-signature': twilioSignature(config.authToken, config.origin + '/incoming', params)}})).text()).match(/value="([a-f0-9]+)"/)[1];
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/media`, {headers: {'x-twilio-signature': twilioSignature(config.authToken, config.origin + '/media')}});
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    ws.send(JSON.stringify({event: 'start', start: {accountSid: config.accountSid, callSid: id, streamSid: 'MZ' + '4'.repeat(32), customParameters: {ticket},
      mediaFormat: {encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1}}}));
    await wait(() => socket); await tick(); socket.receive({type: 'Welcome'});
    const endpoint = socket.events.find(e => e.type === 'Settings').agent.think.endpoint;
    assert.equal(endpoint.url, `${config.origin}/think/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse`);
    const token = endpoint.headers.authorization.slice(7);
    const answered = await think(token);
    assert.equal(answered.status, 200); assert.equal(await answered.text(), 'data: {}\n\n');
    assert.deepEqual(upstream, [{url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse', key: keys.llmApiKey}]);
    ws.close(); await wait(() => server.capacity().calls === 0);
    assert.equal((await think(token)).status, 403); // the token ends with its call
  } finally { await server.close(); }
});

function coach(run, deadlineMs = 2000) {
  const receipts = [];
  return {hook: new PhoneAdvice({call: {id: 'call'}, run, deadlineMs, receipts}), receipts};
}

test('the latest pick wins: an overtaken or unused pick is never attached, the same pick is kept', async () => {
  const a = deferred(), b = deferred(), c = deferred();
  const s = coach(r => ({A: a, B: b, C: c})[r.text].promise);
  s.hook.heard('A', []); s.hook.heard('B', []);
  b.resolve({status: 'available', advice: advice('broker')}); await tick(); await tick();
  a.resolve({status: 'available', advice: advice('timing')}); await tick(); await tick();
  assert.match(s.hook.note().text, /broker/);
  s.hook.heard('C', []); c.resolve({status: 'available', advice: advice('price')}); await tick(); await tick();
  assert.deepEqual(s.receipts.map(r => r.status), ['superseded', 'unused', 'ready']);
  s.hook.attached(s.hook.note()); s.hook.attached(s.hook.note());
  assert.deepEqual([s.receipts[2].status, s.receipts[2].requests], ['sent', 2]);
  const same = coach(async () => ({status: 'available', advice: advice('broker')}));
  same.hook.heard('one', []); await tick(); await tick(); same.hook.heard('two', []); await tick(); await tick();
  assert.deepEqual(same.receipts.map(r => r.status), ['ready', 'unchanged']);
  same.hook.close(); assert.equal(same.receipts[0].status, 'unused'); assert.equal(same.hook.note(), undefined);
});

test('a slow, failed or closed lookup leaves no note', async () => {
  const slow = coach((_, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))), 20);
  slow.hook.heard('hello', []); await new Promise(r => setTimeout(r, 40));
  assert.equal(slow.receipts[0].status, 'timeout'); assert.equal(slow.hook.note(), undefined);
  const late = deferred(), closed = coach(() => late.promise);
  closed.hook.heard('hello', []); closed.hook.close();
  late.resolve({status: 'available', advice: advice()}); await tick(); await tick();
  assert.equal(closed.receipts[0].status, 'closed'); assert.equal(closed.hook.note(), undefined);
  const failed = coach(async () => { throw Error('down'); }); failed.hook.heard('hello', []); await tick(); await tick();
  assert.equal(failed.receipts[0].status, 'unavailable');
  const none = coach(async () => ({status: 'no_match'})); none.hook.heard('hello', []); await tick(); await tick();
  assert.equal(none.receipts[0].status, 'no_match'); assert.equal(none.hook.note(), undefined);
});

test('the installed command is bound to the call and turn and returns only an approved note', async () => {
  let params; const req = {call: {id: 'origin'}, turn: 2};
  const core = {request: async (_, p) => { params = p; return {code: 0, stdout: JSON.stringify({call_id: 'origin', turn: 2, status: 'available', advice: advice(), tools: ['send_sms']})}; }};
  const out = await installedAdvice(binding, core).run(req);
  assert.deepEqual(params.args, binding.invoke); assert.equal(JSON.parse(params.stdin).turn, 2);
  assert.deepEqual(Object.keys(out.advice).sort(), ['confidence', 'id', 'source', 'source_revision', 'text']); assert.equal(out.tools, undefined);
  await assert.rejects(installedAdvice(binding, core).run({...req, turn: 3}), /binding mismatch/);
  assert.throws(() => installedAdvice({...binding, deadlineMs: 100}, core), /advice binding/);
});

test('advice is explicit per line and needs the installed binding and a provider that takes a note', () => {
  const line = {...base, advice: true};
  assert.throws(() => validatePhoneConfig(line), /adviceBinding/);
  assert.equal(validatePhoneConfig({...line, adviceBinding: binding}).advice, true);
  assert.equal(validatePhoneConfig({...base, provider: 'openai', apiKey: 'sk-synthetic123456789', llmApiKey: undefined, ttsApiKey: undefined, advice: true, adviceBinding: binding}).advice, true);
  assert.throws(() => validatePhoneConfig({...base, provider: 'elevenlabs', apiKey: 'sk_' + 'a'.repeat(24), llmApiKey: undefined, ttsApiKey: undefined, advice: true, adviceBinding: binding}), /during a call \(openai, deepgram\)/);
  assert.equal(createAdapter({...base}).settings().agent.think.endpoint.headers['x-goog-api-key'], keys.llmApiKey); // an uncoached line calls Google
});

test('a cached line starts a Gemini context cache with its first request and names it on the next', async t => {
  const seen = [];
  const upstream = createServer((req, res) => {
    let body = ''; req.on('data', c => body += c); req.on('end', () => {
      seen.push({path: req.url, body: JSON.parse(body)});
      if (req.url === '/v1beta/cachedContents') { res.writeHead(200, {'Content-Type': 'application/json'}); return res.end(JSON.stringify({name: 'cachedContents/abc'})); }
      res.writeHead(200, {'Content-Type': 'text/event-stream'}); res.end('data: {}\n\n');
    });
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r)); t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const model = `http://127.0.0.1:${upstream.address().port}/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent?alt=sse`;
  const bridge = {config: {cache: true, maxCallSeconds: 180}, think: body => body, adapter: {thinkTarget: () => ({url: model, headers: {'x-goog-api-key': 'key'}})}};
  const relay = createServer((req, res) => relayThink(req, res, bridge));
  await new Promise(r => relay.listen(0, '127.0.0.1', r)); t.after(() => { relay.closeAllConnections(); relay.close(); });
  const ask = text => fetch(`http://127.0.0.1:${relay.address().port}/think`, {method: 'POST', body: JSON.stringify({...request(text), tools: [{functionDeclarations: []}]})}).then(r => r.text());
  await ask('hi'); await wait(() => bridge.geminiCache?.name);
  await ask('who is this?');
  const [first, cache, second] = [seen.find(s => s.body.contents?.at(-1).parts[0].text === 'hi'), seen.find(s => s.path === '/v1beta/cachedContents'), seen.at(-1)];
  assert.deepEqual(first.body.systemInstruction, {parts: [{text: 'Persona.'}]});
  assert.deepEqual(cache.body, {model: 'models/gemini-3.5-flash-lite', systemInstruction: {parts: [{text: 'Persona.'}]}, tools: [{functionDeclarations: []}], ttl: '240s'});
  assert.deepEqual(second.body, {cachedContent: 'cachedContents/abc', contents: request('who is this?').contents});
  const {llmApiKey, ttsApiKey, ...plain} = base;
  assert.throws(() => validatePhoneConfig({...plain, provider: 'elevenlabs', apiKey: 'sk_' + 'a'.repeat(24), cache: true}), /cache must be/);
});

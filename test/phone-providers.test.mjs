import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp, rm, mkdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import WebSocket from 'ws';
import {PhoneAudio} from '../src/phone-audio.mjs';
import {validatePhoneConfig, phoneCommand} from '../src/phone.mjs';
import {PROVIDERS, createAdapter} from '../src/phone-providers/index.mjs';
import {ulawToPcm, pcmToUlaw, pcmFromBytes, pcmBytes, Upsampler, Downsampler, Framer, FRAME} from '../src/phone-providers/g711.mjs';

const base = {accountSid: 'AC' + '1'.repeat(32), authToken: '2'.repeat(32), number: '+15551230001', origin: 'https://phone.example.com', instructions: 'Synthetic audio test'};
const keys = {openai: 'sk-synthetic123456789', elevenlabs: 'sk_' + 'a'.repeat(24), gemini: 'AIza' + 'b'.repeat(35), deepgram: 'c'.repeat(40), external: 'ext_' + 'e'.repeat(28)};
const streamSid = 'MZ' + '4'.repeat(32);
const wait = async fn => {for (let i = 0; i < 100; i++) {if (fn()) return; await new Promise(r => setTimeout(r, 10));} throw Error('Timed out');};

class FakeSocket extends EventEmitter {
  readyState = WebSocket.OPEN; bufferedAmount = 0; events = [];
  constructor(url, options) {super(); this.url = url; this.options = options; setImmediate(() => this.emit('open'));}
  send(raw) {this.events.push(Buffer.isBuffer(raw) ? raw : JSON.parse(raw));}
  receive(event) {this.emit('message', Buffer.from(JSON.stringify(event)));}
  close() {this.readyState = WebSocket.CLOSED; this.emit('close', 1000);}
  terminate() {this.close();}
}
async function call(provider, settings = {}, {fetch, ...options} = {}) {
  const sockets = [], finished = [];
  const twilio = Object.assign(new EventEmitter(), {readyState: WebSocket.OPEN, bufferedAmount: 0, sent: [], send(raw) {this.sent.push(JSON.parse(raw));}, close() {this.readyState = WebSocket.CLOSED;}});
  let ready = 0;
  const audio = new PhoneAudio(twilio, {...base, apiKey: keys[provider], provider, streamSid, ...settings}, async stats => {finished.push(stats);},
    {socketFactory: (url, options) => {const socket = new FakeSocket(url, options); sockets.push(socket); return socket;}, fetch, onReady: () => ready++, ...options});
  return {audio, twilio, sockets, finished, ready: () => ready, socket: () => sockets[0]};
}
const tone = (hz, rate, ms) => Int16Array.from({length: rate * ms / 1000}, (_, i) => Math.round(12000 * Math.sin(2 * Math.PI * hz * i / rate)));
const rms = samples => Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length);
// Caller frames as Twilio sends them: a person talking (about -9 dBFS), and the model's own voice echoed back by a handset (about -41 dBFS).
const loudFrame = () => pcmToUlaw(tone(300, 8000, 20)).toString('base64');
const echoFrame = () => pcmToUlaw(Int16Array.from(tone(300, 8000, 20), x => Math.round(x / 40))).toString('base64');
const talk = (audio, frames, frame = loudFrame()) => { for (let i = 0; i < frames; i++) audio.input(frame); };
const modelSpeaks = (socket, seconds, id = 'resp_1', item = 'item_1') => socket.receive({type: 'response.output_audio.delta', response_id: id, item_id: item, delta: Buffer.alloc(8000 * seconds, 0x55).toString('base64')});

test('G.711 mu-law round-trips within its quantization error', () => {
  const samples = Int16Array.from([-32000, -8000, -1000, -100, -1, 0, 1, 100, 1000, 8000, 32000]);
  const back = ulawToPcm(pcmToUlaw(samples));
  samples.forEach((x, i) => assert(Math.abs(back[i] - x) <= Math.max(64, Math.abs(x) * 0.04), `${x} became ${back[i]}`));
  assert.equal(ulawToPcm(Buffer.from([0xff]))[0], 0);
});

test('resampling keeps speech-band tones and removes what 8 kHz cannot carry', () => {
  const up = new Upsampler().push(tone(1000, 8000, 100));
  assert.equal(up.length, 1600);
  const down = new Downsampler(24000);
  const kept = down.push(tone(1000, 24000, 200)), cut = new Downsampler(24000).push(tone(6000, 24000, 200));
  assert(kept.length >= 1560 && kept.length <= 1600, 'a third of 4800 samples remain');
  assert(Math.abs(rms(kept.slice(20)) / 12000 - Math.SQRT1_2) < 0.05, 'a 1 kHz tone passes');
  assert(rms(cut.slice(20)) / 12000 < 0.05, 'a 6 kHz tone is filtered out, not aliased');
  assert.throws(() => new Downsampler(12345), /Unsupported/);
  assert.equal(new Downsampler(8000).push(tone(500, 8000, 20)).length, 160);
});

test('streaming resampling matches one-shot resampling however the audio is chunked', () => {
  const all = tone(700, 24000, 120), whole = new Downsampler(24000).push(all);
  const parts = new Downsampler(24000), pieces = [];
  for (let i = 0; i < all.length; i += 331) pieces.push(...parts.push(all.slice(i, i + 331)));
  assert.deepEqual(Int16Array.from(pieces), whole);
  const {samples, carry} = pcmFromBytes(Buffer.from([1, 0, 2]));
  assert.deepEqual([...samples], [1]); assert.deepEqual([...carry], [2]);
  assert.deepEqual([...pcmFromBytes(Buffer.from([0]), carry).samples], [2]);
});

test('the framer emits whole 20 ms frames and pads the last one with silence', () => {
  const framer = new Framer();
  assert.equal(framer.push(Buffer.alloc(100, 7)).length, 0);
  assert.equal(framer.push(Buffer.alloc(300, 7)).length, 2 * FRAME);
  const tail = framer.flush(); assert.equal(tail.length, FRAME); assert.equal(tail[79], 7); assert.equal(tail[80], 0xff);
  assert.equal(framer.flush().length, 0);
});

test('provider, model, voice and key shape are validated per provider', () => {
  const ok = provider => validatePhoneConfig({...base, apiKey: keys[provider], provider});
  assert.deepEqual(Object.keys(PROVIDERS), ['openai', 'elevenlabs', 'gemini', 'deepgram', 'external']);
  assert.equal(validatePhoneConfig({...base, apiKey: keys.openai}).provider, 'openai');
  assert.equal(ok('openai').model, 'gpt-live-1'); assert.equal(ok('openai').voice, 'marin');
  assert.equal(ok('elevenlabs').model, 'eleven_realtime_v1_mini'); assert.equal(ok('elevenlabs').voice, 'brian');
  assert.equal(ok('gemini').model, 'gemini-3.8-live'); assert.equal(ok('gemini').voice, 'Kore');
  assert.equal(validatePhoneConfig({...base, apiKey: 'AQ.' + 'Ab8-x_y'.repeat(7), provider: 'gemini'}).provider, 'gemini', 'the newer AQ. key shape is accepted');
  assert.equal(validatePhoneConfig({...base, apiKey: keys.elevenlabs, provider: 'elevenlabs', model: 'eleven_realtime_v1_max', voice: 'vOZtmBu4RanHWgj2KUOY'}).model, 'eleven_realtime_v1_max');
  assert.equal(validatePhoneConfig({...base, apiKey: keys.gemini, provider: 'gemini', model: 'gemini-3.8-live-extended-thinking'}).model, 'gemini-3.8-live-extended-thinking');
  assert.equal(validatePhoneConfig({...base, apiKey: keys.gemini, provider: 'gemini', model: 'gemini-4-live'}).model, 'gemini-4-live');
  for (const [provider, apiKey] of [['openai', keys.gemini], ['elevenlabs', keys.openai], ['gemini', keys.elevenlabs]])
    assert.throws(() => validatePhoneConfig({...base, provider, apiKey}), error => /Supply the .* key/.test(error.message) && !error.message.includes(apiKey));
  assert.equal(validatePhoneConfig({...base, apiKey: keys.elevenlabs, provider: 'elevenlabs', voice: '21m00Tcm4TlvDq8ikWAM'}).voice, '21m00Tcm4TlvDq8ikWAM');
  for (const bad of [{provider: 'grok'}, {provider: 'elevenlabs', model: 'gpt-live-1'}, {provider: 'gemini', voice: 'no spaces'}, {provider: 'gemini', language: 'english'},
    {provider: 'gemini', toolModel: 'gpt-6-sol'}, {provider: 'gemini', thinking: 'high'}, {provider: 'gemini', model: 'gemini-3.8-live-extended-thinking', thinking: 'extreme'}, {provider: 'elevenlabs', toolEffort: 'low'}])
    assert.throws(() => validatePhoneConfig({...base, apiKey: keys[bad.provider] ?? keys.openai, ...bad}), /must be|apply to/);
  assert.equal(validatePhoneConfig({...base, apiKey: keys.openai, toolModel: 'gpt-6-sol'}).toolModel, 'gpt-6-sol');
});

test('doctor reports the configured provider and model', async () => {
  const state = await mkdtemp(join(tmpdir(), 'ez-voice-providers-'));
  try {
    await mkdir(join(state, 'phone'), {recursive: true});
    await writeFile(join(state, 'phone', 'config.json'), JSON.stringify({...base, apiKey: keys.gemini, provider: 'gemini'}));
    const doctor = await phoneCommand(state, ['doctor']);
    assert.equal(doctor.provider, 'gemini'); assert.equal(doctor.model, 'gemini-3.8-live'); assert(!JSON.stringify(doctor).includes(keys.gemini));
    assert.deepEqual((await phoneCommand(await mkdtemp(join(tmpdir(), 'ez-voice-empty-')), ['doctor'])).providers, ['openai', 'elevenlabs', 'gemini', 'deepgram', 'external']);
  } finally {await rm(state, {recursive: true, force: true});}
});

const secret = 'client_secret_synthetic';
const mintOk = () => { const requests = []; return {requests, fetch: async (url, options) => {requests.push({url, options}); return new Response(JSON.stringify({value: secret, expires_at: 1}), {status: 200});}}; };

test('GPT-Live exposes backend hang-up delegation to the voice model only with tools enabled', () => {
  const config = {...base, provider: 'openai', apiKey: keys.openai};
  const session = createAdapter(config).start()[0].session;
  assert(session.instructions.startsWith(base.instructions + '\n\n'));
  assert.match(session.instructions, /Generate <\|SpawnThinking\|> when:/);
  for (const tool of session.delegation.responses.tools) assert(session.instructions.includes(tool.name));
  assert.match(session.instructions, /Do not generate <\|SpawnThinking\|> when:/);
  const disabled = createAdapter({...config, tools: false}).start()[0].session;
  assert.equal(disabled.instructions, base.instructions);
  assert.deepEqual(disabled.delegation, {type: 'client'});
});

// An ElevenLabs inbound call whose session becomes ready: queued caller audio is `frames` loud 20 ms frames, so the startup is audible.
async function eleven(frames) {
  const c = await call('elevenlabs', {model: 'eleven_realtime_v1_max', idleSeconds: 0, greet: true}, {fetch: mintOk().fetch});
  const frame = pcmToUlaw(tone(500, 8000, 20)).toString('base64');
  for (let i = 0; i < frames; i++) c.audio.input(frame);
  await wait(() => c.socket()); c.socket().receive({type: 'session.created'}); c.socket().receive({type: 'session.updated'});
  return {...c, frame, greetings: () => c.socket().events.filter(e => e.type === 'response.create').length};
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('a placed call answered in silence is greeted after the silent-answer wait; a callee who speaks first is answered, not greeted', async () => {
  const placed = async () => {
    const c = await call('elevenlabs', {model: 'eleven_realtime_v1_max', idleSeconds: 0, call: {id: 'CA1', direction: 'out'}}, {fetch: mintOk().fetch, silentAnswerMs: 100});
    await wait(() => c.socket()); c.socket().receive({type: 'session.created'}); c.socket().receive({type: 'session.updated'});
    return {...c, greetings: () => c.socket().events.filter(e => e.type === 'response.create').length};
  };
  const silent = await placed();
  try {
    assert.equal(silent.greetings(), 0, 'a placed call waits for the hello first');
    await wait(() => silent.greetings() === 1);
    assert.equal(silent.audio.stats.silentAnswer, true); assert(silent.audio.stats.greetingMs >= 90, `greeted at ${silent.audio.stats.greetingMs} ms`);
    const opened = silent.socket().events.find(e => e.type === 'conversation.item.create')?.item.content[0].text;
    assert.match(opened, /You placed this call/, 'a placed call is opened, not answered with "How can I help?"');
  } finally { silent.audio.close('test'); silent.socket().close(); await silent.audio.done; }
  const hello = await placed();
  try {
    hello.audio.handle({type: 'speech', who: 'caller', start: true});
    await sleep(200);
    assert.equal(hello.greetings(), 0); assert.equal(hello.audio.stats.silentAnswer, undefined);
  } finally { hello.audio.close('test'); hello.socket().close(); await hello.audio.done; }
  // a callee mid-hello that the provider has not yet called speech is not greeted over: the greeting waits for a quiet moment
  const talking = await placed();
  try {
    const voice = setInterval(() => talking.audio.input(loudFrame()), 20);
    await sleep(250); clearInterval(voice);
    assert.equal(talking.greetings(), 0, 'no greeting while there is sound on the line');
    await wait(() => talking.greetings() === 1);
    assert(talking.audio.stats.greetingMs >= 250, `greeted at ${talking.audio.stats.greetingMs} ms`);
  } finally { talking.audio.close('test'); talking.socket().close(); await talking.audio.done; }
  // a session opened while the phone rang waits from the answer, not from its own start
  const twilio = Object.assign(new EventEmitter(), {readyState: WebSocket.OPEN, bufferedAmount: 0, sent: [], send() {}, close() {}});
  const sockets = [], early = new PhoneAudio(null, {...base, apiKey: keys.elevenlabs, provider: 'elevenlabs', model: 'eleven_realtime_v1_max', idleSeconds: 0, call: {id: 'r1', direction: 'out'}}, async () => {},
    {socketFactory: (url, options) => {const s = new FakeSocket(url, options); sockets.push(s); return s;}, fetch: mintOk().fetch, silentAnswerMs: 100});
  try {
    await wait(() => sockets[0]); sockets[0].receive({type: 'session.created'}); sockets[0].receive({type: 'session.updated'});
    await sleep(200);
    assert.equal(sockets[0].events.filter(e => e.type === 'response.create').length, 0, 'nothing is said while it rings');
    early.adopt(twilio, {streamSid, call: {id: 'CA2', direction: 'out'}, finish: async () => {}});
    await wait(() => sockets[0].events.some(e => e.type === 'response.create'));
  } finally { early.close('test'); sockets[0]?.close(); await early.done; }
});

test('elevenlabs: a quiet start is greeted at once, and line noise that the provider never calls speech is greeted after the 250 ms window', async () => {
  const quiet = await eleven(0);
  assert.equal(quiet.greetings(), 1); assert(quiet.audio.stats.greetingMs < 200, `greeted at ${quiet.audio.stats.greetingMs} ms`);
  quiet.audio.close('test'); quiet.socket().close(); await quiet.audio.done;
  const noisy = await eleven(3);
  const input = setInterval(() => noisy.audio.input(noisy.frame), 20);
  try {
    assert.equal(noisy.greetings(), 0, 'not before the window');
    await wait(() => noisy.greetings() === 1);
    assert(noisy.audio.stats.greetingMs >= 200 && noisy.audio.stats.greetingMs < 800, `greeted at ${noisy.audio.stats.greetingMs} ms, noise still on the line`);
  } finally { clearInterval(input); noisy.audio.close('test'); noisy.socket().close(); await noisy.audio.done; }
});

test('elevenlabs: a caller still talking when the window ends is not greeted over; the greeting waits for them to stop', async () => {
  const {audio, socket, frame, greetings} = await eleven(3);
  socket().receive({type: 'input_audio_buffer.speech_started'});
  const input = setInterval(() => audio.input(frame), 20);
  try {
    await sleep(450);
    assert.equal(greetings(), 0, 'no greeting over an open caller turn');
    socket().receive({type: 'input_audio_buffer.speech_stopped'}); // a speech blip: no words, no reply from the provider
    await sleep(100);
    assert.equal(greetings(), 0, 'one window after they stop, not at once');
    await wait(() => greetings() === 1);
    assert(audio.stats.greetingMs >= 450);
    socket().receive({type: 'input_audio_buffer.speech_stopped'});
    await sleep(350);
    assert.equal(greetings(), 1, 'the greeting is asked for once');
  } finally { clearInterval(input); audio.close('test'); socket().close(); await audio.done; }
});

test('elevenlabs: a caller turn that never closes does not leave the call silent: the greeting is sent 5 s after the flush, a reply in flight never is', async () => {
  const {audio, socket, frame, greetings} = await eleven(3);
  socket().receive({type: 'input_audio_buffer.speech_started'}); // no speech_stopped follows: a speech-like background
  const input = setInterval(() => audio.input(frame), 20);
  try {
    await sleep(4500);
    assert.equal(greetings(), 0, 'nothing before the bound');
    await wait(() => greetings() === 1);
    assert(audio.stats.greetingMs >= 4900 && audio.stats.greetingMs < 6500, `greeted at ${audio.stats.greetingMs} ms`);
  } finally { clearInterval(input); audio.close('test'); socket().close(); await audio.done; }
  const adapter = createAdapter({...base, provider: 'elevenlabs', apiKey: keys.elevenlabs, model: 'eleven_realtime_v1_max'});
  adapter.parse({type: 'input_audio_buffer.speech_started'});
  assert.deepEqual(adapter.greet(), []); assert.equal(adapter.greet({bounded: true}).length, 2, 'the bound overrides an open caller turn');
  const busy = createAdapter({...base, provider: 'elevenlabs', apiKey: keys.elevenlabs, model: 'eleven_realtime_v1_max'});
  busy.parse({type: 'response.created', response: {id: 'resp_1'}});
  assert.deepEqual(busy.greet({bounded: true}), [], 'but never a reply in flight');
});

test('elevenlabs: a caller who was answered by the provider itself is never greeted, whether the reply was in flight or already spoken', async () => {
  const {audio, socket, frame, greetings} = await eleven(3);
  socket().receive({type: 'input_audio_buffer.speech_started'});
  socket().receive({type: 'response.created', response: {id: 'resp_1'}});
  socket().receive({type: 'input_audio_buffer.speech_stopped'});
  const input = setInterval(() => audio.input(frame), 20);
  try {
    await sleep(450);
    assert.equal(greetings(), 0, 'a reply is on its way');
    socket().receive({type: 'response.output_audio.delta', response_id: 'resp_1', delta: frame});
    socket().receive({type: 'response.done', response: {id: 'resp_1'}});
    await sleep(350);
    assert.equal(greetings(), 0, 'and once it has spoken');
    assert.equal(audio.stats.greetingMs, undefined);
  } finally { clearInterval(input); audio.close('test'); socket().close(); await audio.done; }
});

// An outbound ElevenLabs line with skipVoicemail: its first transcribed caller turn is screened, since the provider answers on its own.
const elevenScreen = async (extra = {}) => {
  const c = await call('elevenlabs', {model: 'eleven_realtime_v1_max', idleSeconds: 0, skipVoicemail: true, call: {id: 'CA8', direction: 'out'}, ...extra}, {fetch: mintOk().fetch});
  await wait(() => c.socket()); c.socket().receive({type: 'session.created'}); c.socket().receive({type: 'session.updated'});
  return {...c, said: transcript => c.socket().receive({type: 'conversation.item.input_audio_transcription.completed', transcript})};
};

test('elevenlabs: skipVoicemail closes an outbound call whose first turn is a mailbox greeting; a hello, and later turns, never close it', async () => {
  const mail = await elevenScreen();
  mail.said('Hi, this is Juan. Please leave your message.');
  const receipt = await mail.audio.done;
  assert.equal(receipt.reason, 'voicemail'); assert(receipt.voicemailMs >= 0);
  assert.deepEqual(receipt.transcript.map(x => x.text), ['Hi, this is Juan. Please leave your message.']);
  const hello = await elevenScreen();
  try {
    hello.said('Hello?'); hello.said('Please leave a message after the tone.'); // only the first turn is screened
    await sleep(50);
    assert.equal(hello.audio.usable, true); assert.equal(hello.audio.stats.voicemailMs, undefined);
  } finally { hello.audio.close('test'); hello.socket().close(); await hello.audio.done; }
  const inbound = await elevenScreen({call: {id: 'CA9', direction: 'in'}});
  try {
    inbound.said('Please leave your message.');
    await sleep(50);
    assert.equal(inbound.audio.usable, true);
  } finally { inbound.audio.close('test'); inbound.socket().close(); await inbound.audio.done; }
  assert.equal(validatePhoneConfig({...base, apiKey: keys.elevenlabs, provider: 'elevenlabs', skipVoicemail: true}).skipVoicemail, true);
  assert.equal(validatePhoneConfig({...base, apiKey: keys.gemini, provider: 'gemini', skipVoicemail: true}).skipVoicemail, true);
});

test('elevenlabs: a reply that speaks a tool name loses the rest of its audio but keeps its tool call; a bracketed tag is left alone', async () => {
  const c = await call('elevenlabs', {model: 'eleven_realtime_v1_max', idleSeconds: 0}, {fetch: mintOk().fetch});
  await wait(() => c.socket()); c.socket().receive({type: 'session.created'}); c.socket().receive({type: 'session.updated'});
  const said = (id, delta) => c.socket().receive({type: 'response.output_audio_transcript.delta', response_id: id, delta});
  const media = () => c.twilio.sent.filter(m => m.event === 'media').length;
  try {
    c.socket().receive({type: 'response.created', response: {id: 'resp_1'}});
    said('resp_1', '[calm] Thanks, '); said('resp_1', '[end_'); said('resp_1', 'call] talk soon.');
    modelSpeaks(c.socket(), 0.5, 'resp_1');
    assert.equal(c.audio.stats.mutedToolSpeech, undefined); const before = media(); assert(before > 0);
    c.socket().receive({type: 'response.done', response: {id: 'resp_1'}});
    c.socket().receive({type: 'response.created', response: {id: 'resp_2'}});
    said('resp_2', 'end_'); said('resp_2', 'call() Great, talk soon.');
    assert.deepEqual(c.twilio.sent.at(-1), {event: 'clear', streamSid});
    modelSpeaks(c.socket(), 0.5, 'resp_2');
    assert.equal(media(), before, 'none of the muted reply reaches the phone');
    assert.equal(c.audio.stats.mutedToolSpeech.length, 1);
    c.socket().receive({type: 'response.output_item.done', item: {type: 'function_call', call_id: 'call_1', name: 'end_call', arguments: '{}'}});
    assert.deepEqual(c.audio.stats.tools, ['end_call']);
  } finally { c.audio.close('test'); c.socket().close(); await c.audio.done; }
});

test('press_key: declared only on a keypad line, played as touch tones on the line, and nothing is asked of the model after it', async () => {
  assert(!createAdapter({...base, provider: 'elevenlabs', apiKey: keys.elevenlabs, model: 'eleven_realtime_v1_max'}).configure().session.tools.some(t => t.name === 'press_key'));
  const c = await call('elevenlabs', {model: 'eleven_realtime_v1_max', idleSeconds: 0, keypad: true}, {fetch: mintOk().fetch});
  await wait(() => c.socket()); c.socket().receive({type: 'session.created'}); c.socket().receive({type: 'session.updated'});
  try {
    assert(c.socket().events.find(e => e.type === 'session.update').session.tools.some(t => t.name === 'press_key'));
    const before = c.twilio.sent.length, events = c.socket().events.length;
    c.socket().receive({type: 'response.output_item.done', item: {type: 'function_call', call_id: 'call_k', name: 'press_key', arguments: '{"digits":"1"}'}});
    const tones = c.twilio.sent.slice(before).filter(m => m.event === 'media');
    assert.equal(tones.length, 15, '200 ms of tone and 100 ms of gap in 20 ms frames');
    const pcm = ulawToPcm(Buffer.from(tones[2].media.payload, 'base64'));
    assert(rms(pcm) > 4000, 'a tone, not silence');
    const sent = c.socket().events.slice(events);
    assert.deepEqual(sent.map(e => e.type), ['conversation.item.create']);
    assert.deepEqual(JSON.parse(sent[0].item.output), {status: 'pressed', digits: '1'});
    c.socket().receive({type: 'response.output_item.done', item: {type: 'function_call', call_id: 'call_x', name: 'press_key', arguments: '{"digits":"call me"}'}});
    assert.deepEqual(JSON.parse(c.socket().events.at(-1).item.output), {error: 'invalid_digits'});
    assert.deepEqual(c.audio.stats.keys.map(k => k.digits), ['1']);
  } finally { c.audio.close('test'); c.socket().close(); await c.audio.done; }
  assert.throws(() => validatePhoneConfig({...base, apiKey: keys.elevenlabs, provider: 'elevenlabs', keypad: 'yes'}), /keypad/);
});

test('elevenlabs notes: sent as a user item then a response, never over a reply or a speaking caller; a refusal is retried without a second item', () => {
  const adapter = createAdapter({...base, provider: 'elevenlabs', apiKey: keys.elevenlabs, model: 'eleven_realtime_v1_max'});
  adapter.parse({type: 'response.created', response: {id: 'r0'}});
  assert.deepEqual(adapter.injectNote('The colleague joined.'), [], 'a reply is in flight');
  adapter.parse({type: 'response.done', response: {id: 'r0'}});
  adapter.parse({type: 'input_audio_buffer.speech_started'});
  assert.deepEqual(adapter.injectNote('The colleague joined.'), [], 'the caller is speaking');
  adapter.parse({type: 'input_audio_buffer.speech_stopped'});
  assert.deepEqual(adapter.injectNote('The colleague joined.'), [
    {type: 'conversation.item.create', item: {type: 'message', role: 'user', content: [{type: 'input_text', text: '(The colleague joined.)'}]}}, {type: 'response.create'}]);
  // the provider had begun a reply of its own: refused, a warning, and the next ask is the response alone
  assert.deepEqual(adapter.parse({type: 'error', error: {code: 'conversation_already_has_active_response'}}), [{type: 'warning', code: 'injection_refused'}]);
  adapter.parse({type: 'response.created', response: {id: 'r1'}}); adapter.parse({type: 'response.done', response: {id: 'r1'}});
  assert.deepEqual(adapter.injectNote('The colleague joined.'), [{type: 'response.create'}]);
  assert.deepEqual(adapter.parse({type: 'response.created', response: {id: 'r2'}}), [{type: 'note_heard', text: 'The colleague joined.'}], 'the reply to the note is the provider taking it');
  assert.deepEqual(adapter.parse({type: 'response.created', response: {id: 'r3'}}), [], 'once');
  // the same error for anything else still ends the call
  assert.deepEqual(adapter.parse({type: 'error', error: {code: 'conversation_already_has_active_response'}}), [{type: 'error', code: 'conversation_already_has_active_response'}]);
  // the end of a reply's audio is said once, and never for the reply the caller talked over
  assert.deepEqual(adapter.parse({type: 'response.output_audio.done', response_id: 'r2'}), [{type: 'audio_done'}]);
  assert.deepEqual(adapter.parse({type: 'response.done', response: {id: 'r2'}}), []);
  adapter.parse({type: 'response.created', response: {id: 'r4'}}); adapter.interrupt({item: 'i4', playedMs: 100});
  assert.deepEqual(adapter.parse({type: 'response.done', response: {id: 'r4'}}), []);
  adapter.parse({type: 'response.created', response: {id: 'r5'}});
  assert.deepEqual(adapter.parse({type: 'response.done', response: {id: 'r5'}}), [{type: 'audio_done'}], 'a reply without an audio event ends with its response');
});

test('deepgram keeps a refused injection as a receipt warning and nothing else', () => {
  const adapter = createAdapter({...base, provider: 'deepgram', apiKey: keys.deepgram, llmApiKey: keys.gemini, ttsApiKey: keys.elevenlabs});
  assert.deepEqual(adapter.parse({type: 'InjectionRefused', message: 'agent is speaking'}), [{type: 'warning', code: 'injection_refused'}]);
});

test('elevenlabs mints a client secret, configures the session natively and passes mu-law straight through', async () => {
  const mint = mintOk();
  const {audio, twilio, socket, finished, ready} = await call('elevenlabs', {model: 'eleven_realtime_v1_max', voice: 'vOZtmBu4RanHWgj2KUOY', idleSeconds: 0.4, language: 'es'}, {fetch: mint.fetch});
  audio.input('//8='); // before ready: queued
  await wait(() => socket());
  assert.equal(mint.requests[0].url, 'https://api.elevenlabs.io/v1/convai/realtime/client_secrets');
  assert.equal(mint.requests[0].options.headers['xi-api-key'], keys.elevenlabs);
  assert.equal(socket().url, 'wss://api.elevenlabs.io/v1/convai/realtime');
  assert.deepEqual(socket().options.headers, {Authorization: `Bearer ${secret}`});
  assert(!socket().url.includes(keys.elevenlabs) && !JSON.stringify(socket().options).includes(keys.elevenlabs), 'the account key never reaches the socket');
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(socket().events, [], 'it waits for session.created');
  socket().receive({type: 'session.created', session: {}});
  await wait(() => socket().events.length);
  const update = socket().events[0];
  assert.deepEqual(JSON.parse(mint.requests[0].options.body).session, update.session, 'the credential is bound to the same persona, call context, model, audio and tools before connecting');
  assert.equal(update.type, 'session.update'); assert.equal(update.session.model, 'eleven_realtime_v1_max'); assert.equal(update.session.audio.output.voice, 'vOZtmBu4RanHWgj2KUOY');
  assert.deepEqual([update.session.audio.input.format, update.session.audio.output.format], [{type: 'audio/pcmu'}, {type: 'audio/pcmu'}]);
  assert.deepEqual(update.session.audio.input.transcription, {language: 'es'});
  assert.deepEqual(update.session.audio.input.turn_detection, {type: 'semantic_vad', interrupt_response: false}, 'the bridge, not the provider, cancels a reply');
  assert.deepEqual(update.session.tools.map(t => [t.type, t.name]), [['function', 'end_call']]);
  assert.equal(ready(), 0);
  socket().receive({type: 'conversation.created', conversation: {id: 'conv_1'}}); socket().receive({type: 'session.updated', session: {}});
  await wait(() => ready() === 1);
  assert.deepEqual(socket().events.slice(1), [{type: 'input_audio_buffer.append', audio: '//8='}], 'queued caller audio is flushed as it came');
  socket().receive({type: 'session.updated', session: {}}); assert.equal(ready(), 1);
  socket().receive({type: 'response.output_audio.delta', delta: '//8='});
  assert.deepEqual(twilio.sent.at(-1), {event: 'media', streamSid, media: {payload: '//8='}});
  // the provider hearing the caller start is a who-spoke signal only; the bridge cuts the model off for a person talking over it
  socket().receive({type: 'input_audio_buffer.speech_started', audio_start_ms: 1});
  assert.notDeepEqual(twilio.sent.at(-1), {event: 'clear', streamSid});
  socket().receive({type: 'response.created', response: {id: 'resp_1'}}); modelSpeaks(socket(), 2);
  talk(audio, 15);
  assert.deepEqual(twilio.sent.at(-1), {event: 'clear', streamSid});
  for (let i = 0; i < 300 && !audio.closing; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(audio.stats.reason, 'idle_timeout');
  const stats = await audio.done;
  assert.equal(stats.provider, 'elevenlabs'); assert.equal(stats.model, 'eleven_realtime_v1_max'); assert.equal(stats.providerSessionId, 'conv_1');
  assert.equal(stats.finalized, false); assert.equal(typeof stats.readyMs, 'number'); assert.equal(typeof stats.firstAudioMs, 'number');
  assert.equal(finished.length, 1); assert(!JSON.stringify(stats).includes(keys.elevenlabs));
  assert(!socket().events.some(e => e.type === 'session.close'), 'there is no close handshake');
});

test('elevenlabs runs end_call natively and answers the function call', async () => {
  const {audio, socket} = await call('elevenlabs', {model: 'eleven_realtime_v1_max', idleSeconds: 0, endCallGraceMs: 50, endCallQuietMs: 100, endCallMaxMs: 3000, endCallDrainMs: 100}, {fetch: mintOk().fetch});
  await wait(() => socket()); socket().receive({type: 'session.created'}); socket().receive({type: 'session.updated'});
  const done = (call_id, name) => ({type: 'response.output_item.done', item: {type: 'function_call', call_id, name, arguments: '{}'}});
  socket().receive(done('end_call_1', 'search_library')); socket().receive(done('bad id!', 'end_call')); socket().receive({type: 'response.output_item.done', item: {type: 'message'}});
  assert.equal(audio.endingAt, undefined);
  socket().receive(done('end_call_2', 'end_call'));
  const outputs = socket().events.filter(e => e.type === 'conversation.item.create').map(e => [e.item.call_id, JSON.parse(e.item.output)]);
  assert.deepEqual(outputs, [['end_call_1', {error: 'unknown_tool'}], ['end_call_2', {status: 'ending'}]]);
  assert.equal(socket().events.filter(e => e.type === 'response.create').length, 1, 'only the unknown tool asks the model to continue; end_call is final');
  for (let i = 0; i < 300 && !audio.closing; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(audio.stats.reason, 'end_call'); assert.deepEqual(audio.stats.tools, ['unknown', 'end_call']);
  await audio.done;
});

test('elevenlabs: a person talking over the model stops it, the model is told what was heard, and the rest of that reply never plays', async () => {
  const {audio, twilio, socket} = await call('elevenlabs', {model: 'eleven_realtime_v1_max', idleSeconds: 0}, {fetch: mintOk().fetch});
  await wait(() => socket()); socket().receive({type: 'session.created'}); socket().receive({type: 'session.updated'});
  const media = () => twilio.sent.filter(m => m.event === 'media').length, delta = id => socket().receive({type: 'response.output_audio.delta', response_id: id, item_id: 'item_' + id, delta: '//8='});
  try {
    socket().receive({type: 'response.created', response: {id: 'resp_1'}}); modelSpeaks(socket(), 3, 'resp_1', 'item_resp_1');
    assert.equal(media(), 1);
    talk(audio, 14); assert(!socket().events.some(e => e.type === 'response.cancel'), '280 ms of a person is not yet a barge-in');
    talk(audio, 1);
    assert.deepEqual(twilio.sent.at(-1), {event: 'clear', streamSid});
    const cancel = socket().events.findIndex(e => e.type === 'response.cancel'), truncate = socket().events.find(e => e.type === 'conversation.item.truncate');
    assert(cancel >= 0, 'the reply is cancelled');
    assert.equal(truncate.item_id, 'item_resp_1'); assert(truncate.audio_end_ms >= 0 && truncate.audio_end_ms < 3000, `truncated at ${truncate.audio_end_ms} ms`);
    assert.equal(audio.stats.interruptions.length, 1);
    delta('resp_1'); delta('resp_1'); // the provider streams the cancelled reply until it confirms: none of it may reach Twilio
    assert.equal(media(), 1, 'a cancelled reply plays no more');
    socket().receive({type: 'output_audio_buffer.cleared', response_id: 'resp_1'}); socket().receive({type: 'response.done', response: {id: 'resp_1', status: 'cancelled'}});
    socket().receive({type: 'response.created', response: {id: 'resp_2'}}); delta('resp_2');
    assert.equal(media(), 2, 'the next reply plays');
  } finally { audio.close(); await audio.done; }
});

test('elevenlabs: echo of the model and a click on the line never cut it off', async () => {
  const {audio, twilio, socket} = await call('elevenlabs', {model: 'eleven_realtime_v1_max', idleSeconds: 0}, {fetch: mintOk().fetch});
  await wait(() => socket()); socket().receive({type: 'session.created'}); socket().receive({type: 'session.updated'});
  try {
    socket().receive({type: 'response.created', response: {id: 'resp_1'}}); modelSpeaks(socket(), 5);
    talk(audio, 100, echoFrame()); // two seconds of the model's own voice coming back at -41 dBFS
    socket().receive({type: 'input_audio_buffer.speech_started'}); // the provider takes it for the caller
    talk(audio, 3); talk(audio, 20, echoFrame()); talk(audio, 2); // two clicks, 60 and 40 ms
    assert(!twilio.sent.some(m => m.event === 'clear'), 'nothing cleared'); assert(!socket().events.some(e => e.type === 'response.cancel'), 'nothing cancelled');
    assert.equal(audio.stats.interruptions, undefined); assert.equal(audio.stats.speechOverModel, 1);
    const forwarded = socket().events.filter(e => e.type === 'input_audio_buffer.append').map(e => e.audio);
    assert(!forwarded.includes(echoFrame()), 'the echo never reaches the provider'); assert(forwarded.includes(loudFrame()), 'a loud frame does');
  } finally { audio.close(); await audio.done; }
});

test('elevenlabs: a greeting that meets the provider\'s own reply to an early caller ends nothing, any other error still does', async () => {
  const adapter = createAdapter({...base, provider: 'elevenlabs', apiKey: keys.elevenlabs, model: 'eleven_realtime_v1_max'});
  const collision = {type: 'error', error: {code: 'conversation_already_has_active_response'}};
  assert.equal(adapter.greet().length, 2, 'a quiet start is greeted');
  adapter.parse({type: 'response.created', response: {id: 'resp_1'}});
  assert.deepEqual(adapter.greet(), [], 'no greeting while a reply is already on its way');
  assert.deepEqual(adapter.parse(collision), [{type: 'warning', code: 'greeting_met_active_response'}]);
  assert.deepEqual(adapter.parse({type: 'error', error: {code: 'invalid_request'}}), [{type: 'error', code: 'invalid_request'}]);
  // the same error for a tool result that asked the model to go on is not the greeting's: it still ends the call
  adapter.toolResult('call_1', 'read_history', {ok: true});
  assert.deepEqual(adapter.parse(collision), [{type: 'error', code: 'conversation_already_has_active_response'}]);
  const {audio, socket, finished} = await call('elevenlabs', {model: 'eleven_realtime_v1_max', idleSeconds: 0, greet: true}, {fetch: mintOk().fetch});
  await wait(() => socket()); socket().receive({type: 'session.created'}); socket().receive({type: 'session.updated'});
  await wait(() => socket().events.some(event => event.type === 'response.create')); // the greeting
  socket().receive(collision);
  assert(!audio.closing, 'the call goes on');
  socket().receive({type: 'error', error: {code: 'invalid_request'}});
  await audio.done; assert.equal(finished[0].reason, 'provider_rejected');
  assert.deepEqual(finished[0].providerWarnings, [{code: 'greeting_met_active_response'}]);
});

test('elevenlabs keeps dropping a cancelled reply\'s audio when the provider sends response.done before its last stray audio', async () => {
  const {audio, twilio, socket} = await call('elevenlabs', {model: 'eleven_realtime_v1_max', idleSeconds: 0}, {fetch: mintOk().fetch});
  await wait(() => socket()); socket().receive({type: 'session.created'}); socket().receive({type: 'session.updated'});
  const media = () => twilio.sent.filter(m => m.event === 'media').length, delta = id => socket().receive({type: 'response.output_audio.delta', response_id: id, delta: '//8='});
  try {
    socket().receive({type: 'response.created', response: {id: 'resp_1'}}); modelSpeaks(socket(), 2);
    talk(audio, 15);
    socket().receive({type: 'response.done', response: {id: 'resp_1', status: 'cancelled'}});
    delta('resp_1');
    assert.equal(media(), 1, 'audio after response.done of a cancelled reply plays no more');
  } finally { audio.close(); await audio.done; }
});

test('the receipt says where the start went, how long the provider took to end the caller\'s turn and to reply', async () => {
  const {audio, socket, finished} = await call('elevenlabs', {model: 'eleven_realtime_v1_max', idleSeconds: 0}, {fetch: mintOk().fetch});
  await wait(() => socket()); socket().receive({type: 'session.created'}); socket().receive({type: 'session.updated'});
  const loud = Buffer.from(pcmToUlaw(Int16Array.from({length: 160}, (_, i) => Math.round(12000 * Math.sin(i / 3))))).toString('base64');
  audio.input(loud); await new Promise(r => setTimeout(r, 40)); // the caller's last sound, 40 ms before the provider ends their turn
  socket().receive({type: 'input_audio_buffer.speech_started'}); socket().receive({type: 'input_audio_buffer.speech_stopped'});
  socket().receive({type: 'conversation.item.input_audio_transcription.completed', transcript: 'hello'}); // a transcript is not a turn end
  socket().receive({type: 'conversation.item.input_audio_transcription.completed', transcript: null});
  await new Promise(r => setTimeout(r, 30));
  socket().receive({type: 'response.created', response: {id: 'resp_1'}}); socket().receive({type: 'response.output_audio.delta', response_id: 'resp_1', delta: loud});
  socket().receive({type: 'response.output_audio.delta', response_id: 'resp_1', delta: loud}); // only the first sound after the caller's turn counts
  audio.close(); await audio.done;
  const {startup, replyMs, turnEndMs} = finished[0];
  assert.equal(turnEndMs.length, 1); assert(turnEndMs[0] >= 35 && turnEndMs[0] < 1000, `turn end ${turnEndMs[0]} ms`);
  assert.deepEqual(Object.keys(startup), ['connectionMs', 'openMs', 'firstEventMs', 'readyMs']);
  assert(Object.values(startup).every(ms => Number.isInteger(ms) && ms >= 0));
  assert.equal(replyMs.length, 1); assert(replyMs[0] >= 25 && replyMs[0] < 1000, `provider reply ${replyMs[0]} ms`);
});

test('tools false declares no tools at elevenlabs and gemini, and elevenlabs Mini never gets tools', async () => {
  const eleven = await call('elevenlabs', {model: 'eleven_realtime_v1_max', tools: false}, {fetch: mintOk().fetch});
  await wait(() => eleven.socket()); eleven.socket().receive({type: 'session.created'});
  assert.equal('tools' in eleven.socket().events[0].session, false);
  const mini = await call('elevenlabs', {model: 'eleven_realtime_v1_mini'}, {fetch: mintOk().fetch});
  await wait(() => mini.socket()); mini.socket().receive({type: 'session.created'});
  assert.equal('tools' in mini.socket().events[0].session, false, 'Mini writes the tool name into its speech instead of calling it');
  await mini.audio.close('test_done');
  const gemini = await call('gemini', {tools: false});
  await wait(() => gemini.socket()?.events.length);
  assert.equal('tools' in gemini.socket().events[0].setup, false);
  await eleven.audio.close('test_done'); await gemini.audio.close('test_done');
});

test('a refused client secret ends the call with a code, no socket and no key in the receipt', async () => {
  const {audio, sockets, finished} = await call('elevenlabs', {}, {fetch: async () => new Response('{"detail":"nope"}', {status: 401})});
  const stats = await audio.done;
  assert.equal(sockets.length, 0); assert.equal(stats.reason, 'provider_connection_failed'); assert.equal(stats.providerError, 'HTTP_401');
  assert.equal(finished.length, 1); assert(!JSON.stringify(stats).includes(keys.elevenlabs));
  const broken = await call('elevenlabs', {}, {fetch: async () => {throw Error('network down ' + keys.elevenlabs);}});
  const brokenStats = await broken.audio.done;
  assert.equal(brokenStats.providerError, 'connection_failed'); assert(!JSON.stringify(brokenStats).includes(keys.elevenlabs));
  const empty = await call('elevenlabs', {}, {fetch: async () => new Response('{}', {status: 200})});
  assert.equal((await empty.audio.done).reason, 'provider_connection_failed');
});

test('gemini sets up native tools and sends caller audio as 8 kHz PCM', async () => {
  const {audio, socket, ready} = await call('gemini', {voice: 'Puck', idleSeconds: 0});
  await wait(() => socket()?.events.length);
  const url = new URL(socket().url);
  assert.equal(url.origin + url.pathname, 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent');
  assert.equal(url.searchParams.get('key'), keys.gemini);
  const {setup} = socket().events[0];
  assert.equal(setup.model, 'models/gemini-3.8-live'); assert.deepEqual(setup.generationConfig.responseModalities, ['AUDIO']);
  assert.equal(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Puck');
  assert.equal(setup.systemInstruction.parts[0].text, 'Synthetic audio test');
  assert.deepEqual(setup.realtimeInputConfig, {automaticActivityDetection: {
    startOfSpeechSensitivity: 'START_SENSITIVITY_HIGH',
    endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
    silenceDurationMs: 400,
  }});
  assert.deepEqual(setup.tools, [{functionDeclarations: [{name: 'end_call', description: setup.tools[0].functionDeclarations[0].description, behavior: 'BLOCKING'}]}]);
  assert.deepEqual([setup.inputAudioTranscription, setup.outputAudioTranscription], [{}, {}]);
  audio.input(Buffer.alloc(160, 0xff).toString('base64')); // 20 ms of silence, queued until setupComplete
  socket().receive({setupComplete: {}});
  await wait(() => ready() === 1);
  const sent = socket().events.at(-1).realtimeInput.audio;
  assert.equal(sent.mimeType, 'audio/pcm;rate=8000'); assert.equal(Buffer.from(sent.data, 'base64').length, 320);
  assert.equal(setup.generationConfig.speechConfig.languageCode, 'en-US');
  // a caller's voice the model leaves unanswered is nudged once, after NUDGE_MS with no model audio
  const voice = Buffer.alloc(160, 0x80).toString('base64'); // mu-law 0x80: a loud frame
  for (let i = 0; i < 10; i++) audio.input(voice);
  const tick = setInterval(() => audio.input(Buffer.alloc(160, 0xff).toString('base64')), 20);
  const nudged = () => socket().events.some(e => e.clientContent?.turns?.[0]?.parts?.[0]?.text?.includes('Answer what the caller just said'));
  await new Promise(r => setTimeout(r, 1500)); assert(!nudged());
  await new Promise(r => setTimeout(r, 1300)); clearInterval(tick); assert(nudged());
  await audio.close('test_done');
  // a call-progress tone is not the caller: a far end that plays ringback (2 s on, 4 off) is never nudged as if someone spoke
  const {RING_CYCLE} = await import('../src/phone-providers/ringback.mjs');
  const ring = await call('gemini', {idleSeconds: 0});
  await wait(() => ring.socket()?.events.length); ring.socket().receive({setupComplete: {}}); await wait(() => ring.ready() === 1);
  let at = 0; const ringing = setInterval(() => ring.audio.input(RING_CYCLE[at++ % RING_CYCLE.length]), 20);
  await new Promise(r => setTimeout(r, 5200)); clearInterval(ringing);
  assert(!ring.socket().events.some(e => e.clientContent?.turns?.[0]?.parts?.[0]?.text?.includes('Answer what the caller just said')));
  assert.equal(ring.audio.stats.nudges, undefined);
  await ring.audio.close('test_done');
  // the thinking variant only supports asynchronous tools, so it declares no blocking behavior
  const thinking = await call('gemini', {model: 'gemini-3.8-live-extended-thinking'});
  await wait(() => thinking.socket()?.events.length);
  assert.equal(thinking.socket().events[0].setup.tools[0].functionDeclarations[0].behavior, undefined);
  assert.deepEqual(thinking.socket().events[0].setup.generationConfig.thinkingConfig, {thinkingLevel: 'low'});
  assert.equal('thinkingConfig' in (await call('gemini', {}).then(async c => {await wait(() => c.socket()?.events.length); await c.audio.close('test_done'); return c.socket().events[0].setup.generationConfig;})), false, 'the plain model refuses a thinking level');
  await thinking.audio.close('test_done');
  const high = await call('gemini', {model: 'gemini-3.8-live-extended-thinking', thinking: 'high'});
  await wait(() => high.socket()?.events.length);
  assert.deepEqual(high.socket().events[0].setup.generationConfig.thinkingConfig, {thinkingLevel: 'high'}); await high.audio.close('test_done');
});

test('gemini model audio becomes whole 20 ms mu-law frames, a barge-in clears Twilio, and tools answer by id', async () => {
  const {audio, twilio, socket, ready} = await call('gemini', {idleSeconds: 0, endCallGraceMs: 50, endCallQuietMs: 100, endCallMaxMs: 3000, endCallDrainMs: 100});
  await wait(() => socket()?.events.length); socket().receive({setupComplete: {}}); await wait(() => ready() === 1);
  const chunk = pcm => ({serverContent: {modelTurn: {parts: [{inlineData: {mimeType: 'audio/pcm;rate=24000', data: pcmBytes(pcm).toString('base64')}}]}}});
  for (let i = 0; i < 10; i++) socket().receive(chunk(tone(500, 24000, 20)));
  const media = () => twilio.sent.filter(m => m.event === 'media').map(m => Buffer.from(m.media.payload, 'base64'));
  assert(media().length > 0 && media().every(b => b.length % FRAME === 0), 'whole frames only');
  const before = media().reduce((n, b) => n + b.length, 0);
  assert(before >= 8 * FRAME && before <= 10 * FRAME, `200 ms of speech is about 10 frames (got ${before / FRAME})`);
  socket().receive(chunk(tone(500, 24000, 10))); socket().receive({serverContent: {turnComplete: true}});
  assert.equal(media().at(-1).length, FRAME, 'the turn end flushes the partial frame');
  socket().receive({serverContent: {interrupted: true}});
  assert.deepEqual(twilio.sent.at(-1), {event: 'clear', streamSid});
  socket().receive({serverContent: {inputTranscription: {text: 'hi'}}}); assert.equal(audio.stats.inputTranscriptEvents, 1);
  socket().receive({serverContent: {outputTranscription: {text: 'hello'}}});
  socket().receive({usageMetadata: {totalTokenCount: 42}});
  socket().receive({toolCall: {functionCalls: [{id: 'fc-1', name: 'search_library', args: {}}, {id: 'fc-2', name: 'end_call', args: {}}]}});
  assert.deepEqual(socket().events.filter(e => e.toolResponse).map(e => e.toolResponse.functionResponses[0]),
    [{id: 'fc-1', name: 'search_library', response: {result: {error: 'unknown_tool'}}}], 'end_call is final: it gets no answer to narrate');
  assert(audio.endingAt > 0);
  for (let i = 0; i < 300 && !audio.closing; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(audio.stats.reason, 'end_call');
  const stats = await audio.done;
  assert.deepEqual(stats.usage, {totalTokenCount: 42}); assert.equal(stats.finalized, false); assert.equal(stats.provider, 'gemini');
  assert(!JSON.stringify(stats).includes(keys.gemini));
});

test('gemini: a reply that speaks a tool name loses the rest of its audio but keeps its tool call', async () => {
  const {audio, twilio, socket, ready} = await call('gemini', {idleSeconds: 0});
  await wait(() => socket()?.events.length); socket().receive({setupComplete: {}}); await wait(() => ready() === 1);
  const chunk = () => ({serverContent: {modelTurn: {parts: [{inlineData: {mimeType: 'audio/pcm;rate=24000', data: pcmBytes(tone(500, 24000, 20)).toString('base64')}}]}}});
  const said = text => socket().receive({serverContent: {outputTranscription: {text}}});
  const media = () => twilio.sent.filter(m => m.event === 'media').length;
  try {
    said('Thanks, '); for (let i = 0; i < 5; i++) socket().receive(chunk());
    socket().receive({serverContent: {turnComplete: true}});
    assert.equal(audio.stats.mutedToolSpeech, undefined); const before = media(); assert(before > 0);
    said('end_'); said('call{} That is quite alright,');
    assert.deepEqual(twilio.sent.at(-1), {event: 'clear', streamSid});
    for (let i = 0; i < 5; i++) socket().receive(chunk());
    assert.equal(media(), before, 'none of the muted reply reaches the phone');
    assert.equal(audio.stats.mutedToolSpeech.length, 1);
    socket().receive({serverContent: {turnComplete: true}});
    said('Hello again.'); for (let i = 0; i < 5; i++) socket().receive(chunk());
    assert(media() > before, 'the next reply is heard');
    socket().receive({toolCall: {functionCalls: [{id: 'fc-1', name: 'end_call', args: {}}]}});
    assert.deepEqual(audio.stats.tools, ['end_call']);
  } finally { audio.close('test'); socket().close(); await audio.done; }
});

test('gemini audio at an unsupported rate, a goAway and a provider close code end the call without leaking the key', async () => {
  const strange = await call('gemini', {idleSeconds: 0});
  await wait(() => strange.socket()?.events.length); strange.socket().receive({setupComplete: {}});
  strange.socket().receive({serverContent: {modelTurn: {parts: [{inlineData: {mimeType: 'audio/pcm;rate=12345', data: 'AAAA'}}]}}});
  assert.equal((await strange.audio.done).reason, 'unsupported_provider_audio');
  const away = await call('gemini', {idleSeconds: 0});
  await wait(() => away.socket()?.events.length); away.socket().receive({goAway: {timeLeft: '10s'}});
  assert.equal((await away.audio.done).reason, 'provider_go_away');
  const rejected = await call('gemini', {idleSeconds: 0});
  await wait(() => rejected.socket()?.events.length);
  rejected.socket().emit('close', 1007, Buffer.from('Invalid key ' + keys.gemini));
  const stats = await rejected.audio.done;
  assert.equal(stats.providerError, 'WS_1007'); assert(!JSON.stringify(stats).includes(keys.gemini));
  const failed = await call('gemini', {idleSeconds: 0});
  await wait(() => failed.socket()?.events.length);
  failed.socket().emit('error', Error('connect failed wss://example/?key=' + keys.gemini));
  const failedStats = await failed.audio.done;
  assert.equal(failedStats.reason, 'provider_connection_failed'); assert(!JSON.stringify(failedStats).includes(keys.gemini));
});

test('createAdapter fills the model and voice defaults and rejects an unknown provider', () => {
  const adapter = createAdapter({apiKey: keys.openai}, {});
  assert.equal(adapter.config.model, 'gpt-live-1'); assert.equal(adapter.config.voice, 'marin');
  assert.throws(() => createAdapter({provider: 'grok'}), /provider must be one of/);
});

test('doctor shows whether tools are declared, and elevenlabs sizes its session to the call', async () => {
  const state = await mkdtemp(join(tmpdir(), 'ez-voice-tools-'));
  try {
    await mkdir(join(state, 'phone'), {recursive: true});
    const doctor = async config => {await writeFile(join(state, 'phone', 'config.json'), JSON.stringify({...base, ...config})); return phoneCommand(state, ['doctor']);};
    assert.equal((await doctor({apiKey: keys.elevenlabs, provider: 'elevenlabs'})).tools, false);
    assert.equal((await doctor({apiKey: keys.elevenlabs, provider: 'elevenlabs', model: 'eleven_realtime_v1_max'})).tools, true);
    assert.equal((await doctor({apiKey: keys.elevenlabs, provider: 'elevenlabs', model: 'eleven_realtime_v1_max', tools: false})).tools, false);
    assert.equal((await doctor({apiKey: keys.openai})).tools, true);
  } finally {await rm(state, {recursive: true, force: true});}
  const long = await call('elevenlabs', {maxCallSeconds: 900}, {fetch: mintOk().fetch}), short = await call('elevenlabs', {maxCallSeconds: 30}, {fetch: mintOk().fetch}), huge = await call('elevenlabs', {maxCallSeconds: 3600}, {fetch: mintOk().fetch});
  for (const [c, seconds] of [[long, 915], [short, 60], [huge, 3615]]) {
    await wait(() => c.socket()); c.socket().receive({type: 'session.created'});
    assert.equal(c.socket().events[0].session.max_duration_seconds, seconds); await c.audio.close('test_done');
  }
});

test('a call closed while the client secret is pending never opens a socket', async () => {
  let release; const gate = new Promise(resolve => {release = resolve;});
  const {audio, sockets} = await call('elevenlabs', {}, {fetch: async () => {await gate; return new Response(JSON.stringify({value: secret}), {status: 200});}});
  await audio.close('caller_hangup');
  release(); await new Promise(r => setTimeout(r, 30));
  assert.equal(sockets.length, 0); assert.equal(audio.stats.reason, 'caller_hangup');
});

test('a provider that closes the session by itself leaves a reason, and duplicate end_call answers are harmless', async () => {
  const {audio, socket} = await call('elevenlabs', {model: 'eleven_realtime_v1_max', idleSeconds: 0}, {fetch: mintOk().fetch});
  await wait(() => socket()); socket().receive({type: 'session.created'}); socket().receive({type: 'session.updated'});
  const done = id => ({type: 'response.output_item.done', item: {type: 'function_call', call_id: id, name: 'end_call', arguments: '{}'}});
  socket().receive(done('end_call_a')); socket().receive(done('end_call_b'));
  assert.deepEqual(audio.stats.tools, ['end_call', 'end_call']); assert.equal(audio.endingAt > 0, true);
  socket().emit('close', 1000, Buffer.from(''));
  const stats = await audio.done;
  assert.equal(stats.reason, 'provider_closed'); assert.equal(stats.providerError, undefined); assert.equal(stats.finalized, false);
});

const endCallItem = id => ({type: 'response.output_item.done', item: {type: 'function_call', call_id: id, name: 'end_call', arguments: '{}'}});
const markSent = twilio => twilio.sent.some(m => m.event === 'mark');

test('end_call waits for Twilio to play what was queued: a mark goes out, and only its echo hangs up', async () => {
  const {audio, twilio, socket} = await call('elevenlabs', {model: 'eleven_realtime_v1_max', idleSeconds: 0, endCallGraceMs: 50, endCallQuietMs: 100, endCallMaxMs: 5000, endCallDrainMs: 5000}, {fetch: mintOk().fetch});
  await wait(() => socket()); socket().receive({type: 'session.created'}); socket().receive({type: 'session.updated'});
  socket().receive({type: 'response.output_audio.delta', delta: '//8='}); socket().receive(endCallItem('end_call_a'));
  await wait(() => markSent(twilio));
  assert.deepEqual(twilio.sent.find(m => m.event === 'mark'), {event: 'mark', streamSid, mark: {name: 'end_call'}});
  await new Promise(r => setTimeout(r, 300));
  assert.equal(audio.closing, undefined, 'the call stays up until Twilio has played the audio');
  audio.mark('other'); assert.equal(audio.closing, undefined, 'another mark name does not count');
  audio.mark('end_call');
  assert.equal(audio.stats.reason, 'end_call'); await audio.done;
});

test('a Twilio that never echoes the mark cannot keep the call up past endCallDrainMs, and no mark before end_call hangs up', async () => {
  const {audio, twilio, socket} = await call('elevenlabs', {model: 'eleven_realtime_v1_max', idleSeconds: 0, endCallGraceMs: 50, endCallQuietMs: 100, endCallMaxMs: 5000, endCallDrainMs: 200}, {fetch: mintOk().fetch});
  await wait(() => socket()); socket().receive({type: 'session.created'}); socket().receive({type: 'session.updated'});
  audio.mark('end_call'); assert.equal(audio.closing, undefined, 'a stray mark echo before end_call does nothing');
  socket().receive(endCallItem('end_call_a'));
  for (let i = 0; i < 300 && !audio.closing; i++) await new Promise(r => setTimeout(r, 10));
  assert(markSent(twilio)); assert.equal(audio.stats.reason, 'end_call'); await audio.done;
});

test('where audio only flows while the model speaks, audio arriving after end_call keeps the hang-up waiting', async () => {
  const {audio, twilio, socket} = await call('elevenlabs', {model: 'eleven_realtime_v1_max', idleSeconds: 0, endCallGraceMs: 50, endCallQuietMs: 300, endCallMaxMs: 10000, endCallDrainMs: 5000}, {fetch: mintOk().fetch});
  await wait(() => socket()); socket().receive({type: 'session.created'}); socket().receive({type: 'session.updated'});
  socket().receive(endCallItem('end_call_a'));
  for (let i = 0; i < 12; i++) { socket().receive({type: 'response.output_audio.delta', delta: '//8='}); await new Promise(r => setTimeout(r, 100)); }
  assert.equal(markSent(twilio), false, 'the goodbye was still arriving, so no mark yet');
  await wait(() => markSent(twilio)); audio.mark('end_call'); await audio.done;
  assert.equal(audio.stats.reason, 'end_call');
});

test('the idle hang-up waits for queued speech to finish playing, and a barge-in drops what was queued', async () => {
  const burst = seconds => ({type: 'response.output_audio.delta', delta: Buffer.alloc(8000 * seconds, 0x55).toString('base64')});
  const {audio, socket} = await call('elevenlabs', {model: 'eleven_realtime_v1_max', idleSeconds: 0.4}, {fetch: mintOk().fetch});
  await wait(() => socket()); socket().receive({type: 'session.created'}); socket().receive({type: 'session.updated'});
  socket().receive({type: 'input_audio_buffer.speech_stopped'}); // somebody spoke: the idle rule is armed
  socket().receive(burst(3)); // 3 s of speech arrives at once, as a provider that runs faster than realtime sends it
  await new Promise(r => setTimeout(r, 1500));
  assert.equal(audio.closing, undefined, 'still being played, so not idle (it arrived 1.5 s ago, played for 3 s)');
  for (let i = 0; i < 400 && !audio.closing; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(audio.stats.reason, 'idle_timeout'); await audio.done;
  const barge = await call('elevenlabs', {model: 'eleven_realtime_v1_max', idleSeconds: 0.4}, {fetch: mintOk().fetch});
  await wait(() => barge.socket()); barge.socket().receive({type: 'session.created'}); barge.socket().receive({type: 'session.updated'});
  barge.socket().receive(burst(30)); talk(barge.audio, 15);
  const started = Date.now();
  for (let i = 0; i < 400 && !barge.audio.closing; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(barge.audio.stats.reason, 'idle_timeout'); assert(Date.now() - started < 3000, 'the 30 s that were queued were cleared, not waited for');
  await barge.audio.done;
});

test('an answered call is greeted: once the session is ready each provider asks its model to speak first, and a placed call waits', async () => {
  const readyEvents = {openai: [{type: 'session.started', session: {id: 's1'}}], gemini: [{setupComplete: {}}],
    elevenlabs: [{type: 'session.created', session: {}}, {type: 'session.updated', session: {}}]};
  const greeting = {openai: [{type: 'response.create'}], elevenlabs: [
    {type: 'conversation.item.create', item: {type: 'message', role: 'user', content: [{type: 'input_text', text: '(The call has connected: answer it.)'}]}},
    {type: 'response.create'}],
    gemini: [{clientContent: {turns: [{role: 'user', parts: [{text: '(The call has connected: answer it.)'}]}], turnComplete: true}}]};
  for (const provider of ['openai', 'elevenlabs', 'gemini']) {
    for (const greet of [true, false]) {
      const {audio, socket, ready} = await call(provider, {greet, idleSeconds: 0}, {fetch: mintOk().fetch});
      await wait(() => socket());
      await wait(() => provider === 'elevenlabs' || socket().events.length);
      const before = socket().events.length;
      for (const event of readyEvents[provider]) socket().receive(event);
      await wait(() => ready() === 1);
      const sent = socket().events.slice(before).filter(e => e.type !== 'session.update');
      assert.deepEqual(sent, greet ? greeting[provider] : [], `${provider} greet=${greet}`);
      audio.close('test'); socket().close(); await audio.done;
    }
  }
});

test('the receipt keeps what each side said, as each provider transcribed it, in turns', async () => {
  const said = {
    openai: [{type: 'session.started', session: {id: 's1'}}, {type: 'session.output_transcript.delta', delta: 'Hi, this is '},
      {type: 'session.output_transcript.delta', delta: 'Sharon.'}, {type: 'session.input_transcript.delta', delta: 'Hello, '},
      {type: 'session.input_transcript.delta', delta: 'who is this?'}, {type: 'session.output_transcript.delta', delta: 'Sharon with Quarre.'}],
    elevenlabs: [{type: 'session.created'}, {type: 'session.updated'}, {type: 'response.output_audio_transcript.delta', delta: 'Hi, this is '},
      {type: 'response.output_audio_transcript.delta', delta: 'Sharon.'}, {type: 'conversation.item.input_audio_transcription.completed', transcript: 'Hello,'},
      {type: 'conversation.item.input_audio_transcription.completed', transcript: 'who is this?'}, {type: 'response.output_audio_transcript.delta', delta: 'Sharon with Quarre.'}],
    gemini: [{setupComplete: {}}, {serverContent: {outputTranscription: {text: 'Hi, this is '}}}, {serverContent: {outputTranscription: {text: 'Sharon.'}}},
      {serverContent: {inputTranscription: {text: 'Hello, '}}}, {serverContent: {inputTranscription: {text: 'who is this?'}}},
      {serverContent: {outputTranscription: {text: 'Sharon with Quarre.'}}}],
  };
  for (const [provider, events] of Object.entries(said)) {
    const {audio, socket} = await call(provider, {idleSeconds: 0}, {fetch: mintOk().fetch});
    await wait(() => socket());
    for (const event of events) socket().receive(event);
    audio.close('test'); socket().close();
    const stats = await audio.done;
    assert.deepEqual(stats.transcript.map(({who, text}) => [who, text]),
      [['model', 'Hi, this is Sharon.'], ['caller', 'Hello, who is this?'], ['model', 'Sharon with Quarre.']], provider);
    assert(stats.transcript.every(t => Number.isInteger(t.atMs)), provider);
    assert.equal(stats.transcriptTruncated, undefined, provider);
  }
});

test('a call nobody spoke on keeps no transcript, and a long one stops at the limit and says so', async () => {
  const {Transcript, MAX_TRANSCRIPT} = await import('../src/phone-providers/transcript.mjs');
  assert.deepEqual(new Transcript(Date.now()).receipt(), {});
  const long = new Transcript(Date.now());
  for (let i = 0; i < 30; i++) long.add(i % 2 ? 'caller' : 'model', {text: 'x'.repeat(5000)});
  const kept = long.receipt();
  assert.equal(kept.transcriptTruncated, true);
  assert(kept.transcript.reduce((n, t) => n + t.text.length, 0) <= MAX_TRANSCRIPT);
  long.add('narrator', {text: 'not a side of the call'}); // only the caller and the model are sides
  assert(!long.turns.some(t => t.who === 'narrator'));
});

test('a caller whose words arrive after the model began to answer is placed where they began to speak, and sentences keep a space', async () => {
  const {audio, socket} = await call('elevenlabs', {model: 'eleven_realtime_v1_max', idleSeconds: 0}, {fetch: mintOk().fetch});
  await wait(() => socket());
  const later = ms => new Promise(r => setTimeout(r, ms));
  for (const event of [{type: 'session.created'}, {type: 'session.updated'}]) socket().receive(event);
  socket().receive({type: 'response.output_audio_transcript.delta', delta: 'Hi, this is Sharon.'});
  await later(15);
  socket().receive({type: 'input_audio_buffer.speech_started', audio_start_ms: 1});
  await later(15);
  socket().receive({type: 'response.output_audio_transcript.delta', delta: 'How can I help?'}); // the model talks on
  await later(15);
  socket().receive({type: 'conversation.item.input_audio_transcription.completed', transcript: 'Do you remember me?'});
  socket().receive({type: 'response.output_audio_transcript.delta', delta: 'Yes.'});
  socket().receive({type: 'response.output_audio_transcript.delta', delta: 'We texted on the 28th.'});
  audio.close('test'); socket().close();
  const {transcript} = await audio.done;
  assert.deepEqual(transcript.map(({who, text}) => [who, text]), [
    ['model', 'Hi, this is Sharon.'], ['caller', 'Do you remember me?'], ['model', 'How can I help? Yes. We texted on the 28th.']]);
});

test('a placed call whose far end still rings is neither opened nor answered, and ends as ringback; a person who picks up is heard', async () => {
  // US ringback as a carrier sends it: 2 s on, 4 off, its bursts ending mid-frame (50 samples in), so each burst's last frame is part tone,
  // part silence and no tone test recognizes it (live call, 2026-12-11: every such frame was taken for the caller's voice and nudged)
  const ringPcm = Int16Array.from({length: 48000}, (_, i) => i < 16050 ? Math.round(8000 * (Math.sin(2 * Math.PI * 440 * i / 8000) + Math.sin(2 * Math.PI * 480 * i / 8000))) : 0);
  const ringFrames = Array.from({length: 300}, (_, f) => pcmToUlaw(ringPcm.subarray(f * FRAME, (f + 1) * FRAME)).toString('base64'));
  const vowel = pcmToUlaw(Int16Array.from({length: FRAME}, (_, i) => Math.round(Array.from({length: 20}, (_, h) => 3000 / (h + 1) * Math.sin(2 * Math.PI * 130 * (h + 1) * i / 8000)).reduce((x, y) => x + y)))).toString('base64');
  const placed = async () => {
    const c = await call('gemini', {idleSeconds: 0, call: {id: 'CA1', direction: 'out'}}, {ringbackLimitMs: 5000});
    await wait(() => c.socket()?.events.length); c.socket().receive({setupComplete: {}}); await wait(() => c.ready() === 1);
    return {...c, turns: () => c.socket().events.map(e => e.clientContent?.turns?.[0]?.parts?.[0]?.text).filter(Boolean),
      heard: () => c.socket().events.filter(e => e.realtimeInput?.audio && Buffer.from(e.realtimeInput.audio.data, 'base64').some(b => b)).length};
  };
  const ringing = await placed();
  let at = 0; const tick = setInterval(() => ringing.audio.input(ringFrames[at++ % ringFrames.length]), 20);
  await sleep(5600); clearInterval(tick);
  assert.deepEqual(ringing.turns(), [], 'no opening and no nudge to a ringing line');
  assert.equal(ringing.audio.stats.reason, 'ringback');
  assert(ringing.heard() <= 20, `the ring reached the model as silence (${ringing.heard()} audible chunks)`);
  // the same ring, then a person's voice: it reaches the model as it was, and the call goes on
  const answered = await placed();
  at = 0; const ring = setInterval(() => answered.audio.input(ringFrames[at++]), 20);
  await sleep(2600); clearInterval(ring);
  // a rising "Hello?" whose pitch sits on a ring frequency for a frame or two (lab call, 2026-12-13): still a voice
  const before = answered.heard(), tonal = ringFrames[50];
  for (const frame of [...Array(9).fill(vowel), tonal, vowel, vowel, tonal, tonal, vowel, vowel]) answered.audio.input(frame);
  await wait(() => answered.heard() >= before + 12);
  assert(answered.audio.stats.answeredAfterRingMs > 0); assert.equal(answered.audio.closing ?? false, false);
  await answered.audio.close('test_done');
});

test('a placed call on a Gemini line opens as the callee\'s hello ends, told it placed the call; a long first turn is left to the provider', async () => {
  const vowel = pcmToUlaw(Int16Array.from({length: FRAME}, (_, i) => Math.round(Array.from({length: 20}, (_, h) => 3000 / (h + 1) * Math.sin(2 * Math.PI * 130 * (h + 1) * i / 8000)).reduce((x, y) => x + y)))).toString('base64');
  const quiet = Buffer.alloc(160, 0xff).toString('base64');
  const placed = async () => {
    const c = await call('gemini', {idleSeconds: 0, call: {id: 'CA1', direction: 'out'}});
    await wait(() => c.socket()?.events.length); c.socket().receive({setupComplete: {}}); await wait(() => c.ready() === 1);
    return {...c, turns: () => c.socket().events.map(e => e.clientContent?.turns?.[0]?.parts?.[0]?.text).filter(Boolean)};
  };
  const frames = async (c, frame, n) => { for (let i = 0; i < n; i++) { c.audio.input(frame); await sleep(20); } };
  // "Hello?" (500 ms of voice), then quiet: the opening is asked for within OPENER_QUIET_MS, before any nudge, and only once
  const hello = await placed();
  await frames(hello, vowel, 25); await frames(hello, quiet, 30);
  assert.deepEqual(hello.turns(), ['(You placed this call and the line just answered with what you heard: a person, open the call; a recording or a call gate, handle it as your instructions say.)']);
  assert.equal(hello.audio.stats.helloAnswer, true); assert(hello.audio.stats.greetingMs > 0);
  hello.socket().receive({serverContent: {modelTurn: {parts: [{inlineData: {mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(9600, 0x40).toString('base64')}}]}}});
  await frames(hello, quiet, 50);
  assert.equal(hello.turns().length, 1, 'no second opening and no nudge once the model speaks');
  await hello.audio.close('test_done');
  // a first turn of 2.5 s of voice (a mailbox greeting) is no hello: no opening is asked for
  const long = await placed();
  await frames(long, vowel, 125); await frames(long, quiet, 30);
  assert(!long.turns().some(t => t.includes('line just answered')));
  assert.equal(long.audio.stats.helloAnswer, undefined);
  await long.audio.close('test_done');
  // a reply the model began on its own stands: no opening on top of it
  const own = await placed();
  await frames(own, vowel, 25);
  own.socket().receive({serverContent: {outputTranscription: {text: 'Hi'}}});
  await frames(own, quiet, 30);
  assert.deepEqual(own.turns(), []);
  await own.audio.close('test_done');
});

test('an answered call rings on while the session starts, through streamed silence, and stops at the first words', async () => {
  const {RING_CYCLE, audible, voiceLevel, level} = await import('../src/phone-providers/ringback.mjs');
  const words = RING_CYCLE[0]; // a frame of tone: audible, as speech is
  assert.equal(audible(words), true); assert.equal(audible(RING_CYCLE.at(-1)), false); assert.equal(audible('//8='), false);
  // a tone is loud but no voice; a voiced sound (130 Hz and its harmonics, falling off) of the same loudness is
  assert(level(words) > 2000); assert.equal(voiceLevel(words), 0);
  const tone = (pairs) => pcmToUlaw(Int16Array.from({length: FRAME}, (_, i) => Math.round(pairs.reduce((sum, hz) => sum + 4000 * Math.sin(2 * Math.PI * hz * i / 8000), 0)))).toString('base64');
  for (const pair of [[480, 620], [350, 440], [425]]) assert.equal(voiceLevel(tone(pair)), 0, `${pair} Hz is a tone`);
  const vowel = pcmToUlaw(Int16Array.from({length: FRAME}, (_, i) => Math.round(Array.from({length: 20}, (_, h) => 3000 / (h + 1) * Math.sin(2 * Math.PI * 130 * (h + 1) * i / 8000)).reduce((x, y) => x + y)))).toString('base64');
  assert(voiceLevel(vowel) > 2000, 'a voice is a voice');
  const {audio, twilio, socket} = await call('openai', {greet: true, idleSeconds: 0});
  await wait(() => twilio.sent.length >= 5); // the ring, before the provider is even ready
  assert(twilio.sent.every(m => m.event === 'media' && RING_CYCLE.includes(m.media.payload)));
  socket().receive({type: 'session.started', session: {id: 's1'}});
  socket().receive({type: 'session.output_audio.delta', delta: '//8='}); // GPT-Live streams silence: it rings on
  assert(!twilio.sent.some(m => m.event === 'clear' || m.media?.payload === '//8='));
  const rang = twilio.sent.length;
  socket().receive({type: 'session.output_audio.delta', delta: words});
  const after = twilio.sent.slice(rang);
  assert.deepEqual(after.slice(0, 2).map(m => m.event), ['clear', 'media']); // the queued ring is dropped first
  assert.equal(after[1].media.payload, words);
  await new Promise(r => setTimeout(r, 250));
  assert.equal(twilio.sent.length, rang + 2, 'no ring after the first words');
  audio.close('test'); socket().close();
  const stats = await audio.done;
  assert.equal(typeof stats.ringMs, 'number');
  for (const settings of [{greet: false}, {greet: true, answerTone: 'none'}]) { // a placed call, or a line that opts out
    const quiet = await call('openai', {...settings, idleSeconds: 0});
    await new Promise(r => setTimeout(r, 250));
    assert.deepEqual(quiet.twilio.sent, [], JSON.stringify(settings));
    quiet.audio.close('test'); quiet.socket()?.close(); await quiet.audio.done;
  }
});

test('ringback never drops caller audio before or after ready, and still stops on timeout or close', async () => {
  const twilio = () => Object.assign(new EventEmitter(), {readyState: WebSocket.OPEN, bufferedAmount: 0, sent: [], send(raw) {this.sent.push(JSON.parse(raw));}, close() {this.readyState = WebSocket.CLOSED;}});
  const bridge = (line, settings = {}) => {
    const sockets = [];
    const audio = new PhoneAudio(line, {...base, apiKey: keys.openai, provider: 'openai', streamSid, greet: true, idleSeconds: 0, ...settings}, async () => {},
      {socketFactory: (url, options) => {const s = new FakeSocket(url, options); sockets.push(s); return s;}, ringAfterReadyMs: 60});
    return {audio, socket: () => sockets[0]};
  };
  const quiet = twilio(), {audio, socket} = bridge(quiet);
  await wait(() => socket());
  audio.input('//8='); // before ready: queued, not discarded
  socket().receive({type: 'session.started', session: {id: 's1'}});
  await new Promise(r => setTimeout(r, 30));
  assert.equal(socket().events.filter(e => e.type === 'session.input_audio.append').length, 1);
  audio.input('//8='); // ready but still ringing: also forwarded
  assert.equal(socket().events.filter(e => e.type === 'session.input_audio.append').length, 2);
  await wait(() => audio.stats.ringStop);
  assert.equal(audio.stats.ringStop, 'timeout'); assert(quiet.sent.some(m => m.event === 'clear'));
  audio.input('//8='); // answered now: the caller is heard
  await wait(() => socket().events.some(e => e.type === 'session.input_audio.append'));
  audio.close('test'); socket().close(); await audio.done;
  const closing = twilio(), early = bridge(closing);
  await wait(() => early.socket());
  early.audio.close('caller_hangup'); early.socket().close();
  const stats = await early.audio.done;
  assert.equal(stats.ringStop, 'close'); assert.equal(typeof stats.ringMs, 'number');
});

test('GPT-Live without Responses delegation asks for no greeting (not verified there); with it, one', () => {
  const make = tools => createAdapter({...base, apiKey: keys.openai, provider: 'openai', tools});
  assert.deepEqual(make(false).greet(), []);
  assert.deepEqual(make(true).greet(), [{type: 'response.create'}]);
  assert.match(make(false).parse({type: 'session.delegation.created', delegation: {id: 'd1', target: 'client'}})[0].message.content, /answer from your instructions/);
});

test('once the transcript is full, nothing later is kept, not even a short turn', async () => {
  const {Transcript, MAX_TRANSCRIPT} = await import('../src/phone-providers/transcript.mjs');
  const t = new Transcript(Date.now());
  t.add('model', {delta: 'x'.repeat(MAX_TRANSCRIPT - 5)});
  t.add('caller', {text: 'y'.repeat(20)}); // over the budget: refused, and the transcript is full
  t.add('model', {delta: 'later'}); t.add('caller', {text: 'later'});
  const kept = t.receipt();
  assert.equal(kept.transcriptTruncated, true); assert.equal(kept.transcript.length, 1);
});


test('both speaking providers receive information tools and GPT-Live delegates missing facts', async () => {
  const information = {tools: [{type: 'function', name: 'read_record', description: 'Read current records', parameters: {type: 'object', properties: {ref: {type: 'string'}}}}]};
  const openai = createAdapter({...base, provider: 'openai', apiKey: keys.openai, information}).start()[0].session;
  assert(openai.instructions.includes('read_record')); assert(openai.instructions.includes('facts missing'));
  assert(openai.instructions.includes('a goodbye that is not followed by end_call leaves the line open'));
  assert(openai.delegation.responses.instructions.includes('run end_call when the conversation is over'));
  assert(openai.delegation.responses.tools.some(t => t.name === 'read_record'));
  const eleven = createAdapter({...base, provider: 'elevenlabs', model: 'eleven_realtime_v1_max', apiKey: keys.elevenlabs, information}).configure().session;
  assert(eleven.tools.some(t => t.name === 'read_record'));
});

test('overlapping calls keep their own result and a late old turn is discarded', async () => {
  const pending = [];
  const information = {tools: [{name: 'read_record'}], deadlineMs: 15000, run: (call, turn, name, args, signal) => new Promise(resolve => pending.push({call, turn, args, signal, resolve}))};
  const a = await call('openai', {information, call: {id: 'call-a'}});
  const b = await call('openai', {information, call: {id: 'call-b'}});
  await wait(() => a.socket() && b.socket());
  a.audio.tool({id: 'a1', name: 'read_record', args: {ref: 'current'}});
  b.audio.tool({id: 'b1', name: 'read_record', args: {ref: 'current'}});
  await wait(() => pending.length === 2);
  a.audio.handle({type: 'speech', who: 'caller', start: true, delta: 'Different question now'});
  a.audio.tool({id: 'a2', name: 'read_record', args: {ref: 'new'}});
  await wait(() => pending.length === 3);
  assert(pending[0].signal.aborted);
  pending[1].resolve({value: 'b'}); pending[2].resolve({value: 'new-a'}); pending[0].resolve({value: 'STALE'});
  await wait(() => a.audio.pendingTools.size === 0 && b.audio.pendingTools.size === 0);
  const outputs = c => c.socket().events.filter(e => e.type === 'response.item.create').map(e => [e.item.call_id, JSON.parse(e.item.output)]);
  assert.deepEqual(outputs(a), [['a1', {status: 'cancelled', error: 'caller_turn_changed'}], ['a2', {value: 'new-a'}]]);
  assert.deepEqual(outputs(b), [['b1', {value: 'b'}]]);
  a.audio.tool({id: 'a3', name: 'read_record', args: {}});
  await wait(() => pending.length === 4);
  a.audio.close(); pending[3].resolve({value: 'AFTER CLOSE'});
  await new Promise(r => setTimeout(r, 20));
  assert.equal(outputs(a).length, 2);
  b.audio.close(); a.socket().receive({type: 'session.closed'}); b.socket().receive({type: 'session.closed'});
  await Promise.all([a.audio.done, b.audio.done]);
});

test('a failed information read is explicit and cannot invoke another command', async () => {
  let called = 0;
  const information = {tools: [{name: 'read_record'}], deadlineMs: 15000, run: async () => {called++; throw Error('private failure');}};
  const c = await call('elevenlabs', {model: 'eleven_realtime_v1_max', information}, {fetch: mintOk().fetch});
  await wait(() => c.socket());
  c.audio.tool({id: 'one', name: 'read_record', args: '{}'});
  c.audio.tool({id: 'two', name: 'send_sms', args: '{}'});
  await wait(() => c.audio.pendingTools.size === 0);
  const outputs = c.socket().events.filter(e => e.type === 'conversation.item.create').map(e => JSON.parse(e.item.output));
  assert(outputs.some(o => o.status === 'unavailable')); assert(outputs.some(o => o.error === 'unknown_tool'));
  assert.equal(called, 1); assert(!JSON.stringify(outputs).includes('private failure'));
  await c.audio.close();
});


test('several valid line instructions fit the private configuration input contract', async () => {
  const state = await mkdtemp(join(tmpdir(), 'voice-profile-size-'));
  try {
    const config = {...base, lines: [
      {number: '+15551230001', apiKey: keys.openai, instructions: 'a'.repeat(10000)},
      {number: '+15551230002', apiKey: keys.openai, instructions: 'b'.repeat(10000)}]};
    delete config.number; delete config.instructions;
    async function* stdin() { yield JSON.stringify(config); }
    const result = await phoneCommand(state, ['configure'], {stdin: stdin()});
    assert.equal(result.lines.length, 2);
  } finally { await rm(state, {recursive: true, force: true}); }
});


test('GPT-Live uses delegation identity, not fragment timing, to bind cancellation', () => {
  const adapter = createAdapter({...base, provider: 'openai', apiKey: keys.openai});
  const fragment = adapter.parse({type: 'session.input_transcript.delta', delta: 'continuation', start_ms: 9000, end_ms: 9300})[0];
  assert.equal(fragment.start, undefined);
  assert.deepEqual(adapter.parse({type: 'session.delegation.created', delegation: {id: 'turn-b', target: 'responses'}}), [{type: 'turn', request: 'turn-b'}]);
  assert.deepEqual(adapter.parse({type: 'response.event', delegation_id: 'turn-a', event: {type: 'response.done', response: {status: 'cancelled'}}}), [{type: 'cancelled', request: 'turn-a'}]);
});

test('a bounded pending read is active work, then the ordinary idle timer resumes', async () => {
  let resolve;
  const information = {tools: [{name: 'read_record'}], deadlineMs: 15000, run: () => new Promise(r => {resolve = r;})};
  const c = await call('openai', {idleSeconds: 0.08, information});
  await wait(() => c.socket());
  c.audio.handle({type: 'speech', who: 'caller', start: true, delta: 'Read'});
  c.audio.tool({id: 'pending-idle', name: 'read_record', args: {}});
  await wait(() => resolve);
  await new Promise(r => setTimeout(r, 140));
  assert.equal(c.audio.closing, undefined);
  resolve({status: 'available'});
  await wait(() => c.audio.pendingTools.size === 0);
  assert.equal(c.audio.stats.informationReads[0].status, 'available');
  await wait(() => c.audio.closing);
  c.socket().receive({type: 'session.closed'}); await c.audio.done;
});


test('an old GPT-Live delegation cancellation cannot cancel the current read', async () => {
  let finish;
  const information = {tools: [{name: 'read_record'}], deadlineMs: 15000, run: () => new Promise(r => {finish = r;})};
  const c = await call('openai', {information}); await wait(() => c.socket());
  c.audio.handle({type: 'turn', request: 'current'});
  c.audio.tool({id: 'bound', name: 'read_record', args: {}, request: 'current'});
  await wait(() => finish);
  c.audio.handle({type: 'cancelled', request: 'old'});
  assert.equal(c.audio.pendingTools.size, 1);
  finish({status: 'available'}); await wait(() => c.audio.pendingTools.size === 0);
  c.audio.close(); c.socket().receive({type: 'session.closed'}); await c.audio.done;
});

test('delayed Gemini startup drains preserved audio without overflowing its expanded PCM socket buffer', async () => {
  const {audio, socket} = await call('gemini', {greet: true, idleSeconds: 0});
  await wait(() => socket());
  const s = socket(), send = s.send.bind(s); let peak = 0;
  s.send = raw => { s.bufferedAmount += Buffer.byteLength(raw); peak = Math.max(peak, s.bufferedAmount); send(raw); setImmediate(() => {s.bufferedAmount = 0;}); };
  const frame = Buffer.alloc(160, 0xff).toString('base64');
  for (let i = 0; i < 600; i++) audio.input(frame); // twelve seconds of real Twilio frame sizes
  s.receive({setupComplete: {}});
  audio.input(frame); // arriving during the drain must stay behind the earlier frames
  await wait(() => !audio.flushingInput || audio.closing);
  assert.equal(audio.closing, undefined);
  assert.equal(s.events.filter(e => e.realtimeInput?.audio).length, 601);
  assert(peak < 256000, `peak buffer ${peak}`);
  assert.equal(audio.queuedBytes, 0);
  const greeting = s.events.findIndex(e => e.clientContent);
  assert(greeting > 0);
  assert.equal(s.events.slice(0, greeting).filter(e => e.realtimeInput?.audio).length, 601, 'greeting cannot overtake buffered or newly arrived caller frames');
  audio.close('test'); s.close(); await audio.done;
});


test('a conversation that starts during startup drain does not get a second forced greeting', async () => {
  for (const who of ['caller', 'model']) {
    const {audio, socket} = await call('gemini', {greet: true, idleSeconds: 0});
    await wait(() => socket());
    const s = socket(), frame = Buffer.alloc(160, 0xff).toString('base64');
    for (let i = 0; i < 80; i++) audio.input(frame);
    s.receive({setupComplete: {}});
    assert(audio.flushingInput);
    audio.handle({type: 'speech', who, start: who === 'caller', delta: 'Hello'});
    await wait(() => !audio.flushingInput);
    assert.equal(s.events.filter(e => e.realtimeInput?.audio).length, 80);
    assert.equal(s.events.filter(e => e.clientContent).length, 0);
    audio.close('test'); s.close(); await audio.done;
  }
});


test('audible startup briefly waits for provider speech detection without adding a long greeting delay', async () => {
  for (const detected of [true, false]) {
    const {audio, socket} = await call('gemini', {greet: true, idleSeconds: 0});
    await wait(() => socket());
    audio.input(pcmToUlaw(tone(500, 8000, 20)).toString('base64'));
    const s = socket(); s.receive({setupComplete: {}});
    assert.equal(audio.flushingInput, false);
    assert.equal(s.events.filter(e => e.clientContent).length, 0, 'sending the queue is not speech acknowledgement');
    await new Promise(r => setTimeout(r, 50));
    if (detected) audio.handle({type: 'speech', who: 'caller', start: true, delta: 'Hello'});
    await new Promise(r => setTimeout(r, 300));
    assert.equal(s.events.filter(e => e.clientContent).length, detected ? 0 : 1);
    audio.close('test'); s.close(); await audio.done;
  }
});


test('unrecognized startup sound cannot extend the greeting wait while caller audio keeps flowing', async () => {
  const {audio, socket} = await call('gemini', {greet: true, idleSeconds: 0});
  await wait(() => socket());
  const frame = pcmToUlaw(tone(500, 8000, 20)).toString('base64'), s = socket();
  audio.input(frame); s.receive({setupComplete: {}});
  audio.handle({type: 'speech', who: 'caller', start: true}); // VAD alone, no recognized words
  const input = setInterval(() => audio.input(frame), 20);
  try {
    await wait(() => s.events.some(e => e.clientContent));
    assert.equal(s.events.filter(e => e.clientContent).length, 1);
    assert(s.events.filter(e => e.realtimeInput?.audio).length > 1, 'ongoing caller audio is still forwarded');
    assert(audio.stats.greetingMs < 1000, 'line noise must not add seconds before the greeting request');
  } finally { clearInterval(input); audio.close('test'); s.close(); await audio.done; }
});


test('the receipt distinguishes silent output from first speech and counts backend delegations without tool calls', async () => {
  const {audio, socket} = await call('openai', {idleSeconds: 0});
  await wait(() => socket());
  const s = socket(); s.receive({type: 'session.started', session: {id: 's1'}});
  s.receive({type: 'session.output_audio.delta', delta: Buffer.alloc(160, 0xff).toString('base64')});
  assert.equal(typeof audio.stats.firstAudioMs, 'number');
  assert.equal(audio.stats.firstSpeechMs, undefined);
  s.receive({type: 'session.output_audio.delta', delta: pcmToUlaw(tone(500, 8000, 20)).toString('base64')});
  assert.equal(typeof audio.stats.firstSpeechMs, 'number');
  for (const id of ['one', 'one', 'two']) s.receive({type: 'session.delegation.created', delegation: {id, target: 'responses'}});
  assert.equal(audio.stats.delegations, 2);
  assert.equal(audio.stats.tools, undefined);
  audio.close('test'); s.receive({type: 'session.closed'}); await audio.done;
});

const deepgramKeys = {llmApiKey: keys.gemini, ttsApiKey: keys.elevenlabs};
const dgCall = (id, signature = 'synthetic-signature') => ({type: 'FunctionCallRequest', functions: [
  {id, name: 'read_record', arguments: '{"ref":"current"}', client_side: true, thought_signature: signature},
]});

test('Deepgram requires separate private credentials and admits only the supported stack', async () => {
  const config = {...base, provider: 'deepgram', apiKey: keys.deepgram, ...deepgramKeys};
  const valid = validatePhoneConfig(config);
  assert.equal(valid.model, 'gemini-3.8-flash');
  for (const bad of [{llmApiKey: undefined}, {ttsApiKey: 'bad'}, {language: 'ko'}, {model: 'gemini-3.8-live'},
    {thinking: 'minimal'}, {ttsModel: 'eleven_v3'}, {endpoint: 'https://example.com'}]) assert.throws(() => validatePhoneConfig({...config, ...bad}));
  assert.throws(() => validatePhoneConfig({...base, apiKey: keys.openai, ...deepgramKeys}), /deepgram only/);
  // A thinking level is admitted per model: gemini-3.8-flash has no minimal level.
  assert.equal(validatePhoneConfig({...config, thinking: 'low'}).thinking, 'low');
  assert.throws(() => validatePhoneConfig({...config, thinking: 'minimal'}), /thinking must be low, medium, high for model gemini-3.8-flash/);
  assert.throws(() => validatePhoneConfig({...base, apiKey: keys.openai, thinking: 'low'}), /thinking must be unset/);
  // Gemini 3.5 Flash-Lite is admitted on a Deepgram line and takes no thinking level.
  assert.equal(validatePhoneConfig({...config, model: 'gemini-3.5-flash-lite'}).model, 'gemini-3.5-flash-lite');
  assert.throws(() => validatePhoneConfig({...config, model: 'gemini-3.5-flash-lite', thinking: 'low'}), /thinking must be unset for model gemini-3.5-flash-lite/);
  const directory = await mkdtemp(join(tmpdir(), 'ez-deepgram-config-'));
  try {
    await mkdir(join(directory, 'phone'));
    await writeFile(join(directory, 'phone/config.json'), JSON.stringify(config));
    const output = JSON.stringify(await phoneCommand(directory, ['doctor']));
    for (const secret of [keys.deepgram, ...Object.values(deepgramKeys)]) assert(!output.includes(secret));
    assert(output.includes('gemini-3.8-flash'));
    assert.deepEqual(JSON.parse(output).lines[0].limits, {instructions: 13500, session: 16000}); // doctor shows the line's provider limits
  } finally {await rm(directory, {recursive: true, force: true});}
});

test('Deepgram waits for Welcome and SettingsApplied, sends binary audio and retains native transcripts', async () => {
  const c = await call('deepgram', {...deepgramKeys, greet: true, answerTone: 'none'});
  try {
    c.audio.input('//8=');
    await wait(() => c.socket());
    await new Promise(r => setImmediate(r));
    assert.equal(c.socket().events.length, 0);
    c.socket().receive({type: 'Welcome', request_id: 'dg-session'});
    c.socket().receive({type: 'Welcome'});
    const settings = c.socket().events[0];
    assert.equal(c.socket().events.length, 1);
    assert.equal(settings.agent.listen.provider.model, 'flux-general-en');
    assert.match(settings.agent.think.endpoint.url, /gemini-3\.8-flash:streamGenerateContent/);
    assert.equal(settings.agent.think.endpoint.headers['x-goog-api-key'], keys.gemini);
    assert.equal(settings.agent.speak.provider.model_id, 'eleven_flash_v2_5');
    assert(settings.agent.think.functions.every(f => f.defer_until_eot));
    assert.equal(c.ready(), 0);
    c.socket().receive({type: 'SettingsApplied'});
    c.socket().receive({type: 'SettingsApplied'});
    await wait(() => c.socket().events.some(e => e.type === 'InjectUserMessage'));
    assert.equal(c.ready(), 1);
    assert(c.socket().events.some(e => Buffer.isBuffer(e) && e.toString('base64') === '//8='));
    c.socket().emit('message', Buffer.from([10, 20, 30]), true);
    assert.equal(c.twilio.sent.at(-1).media.payload, 'ChQe');
    c.socket().receive({type: 'UserStartedSpeaking'});
    assert.equal(c.twilio.sent.at(-1).event, 'clear');
    c.socket().receive({type: 'ConversationText', role: 'user', content: 'Can you look it up?'});
    c.socket().receive({type: 'ConversationText', role: 'assistant', content: 'I can check the record.'});
    await c.audio.close();
    assert.equal(c.finished[0].providerSessionId, 'dg-session');
    assert.deepEqual(c.finished[0].transcript.map(t => t.text), ['Can you look it up?', 'I can check the record.']);
    for (const secret of [keys.deepgram, ...Object.values(deepgramKeys)]) assert(!JSON.stringify(c.finished).includes(secret));
  } finally {await c.audio.close();}
});

test('Deepgram overlapping calls isolate Gemini signatures and discard cancelled or late turns', async () => {
  const pending = [];
  const information = {tools: [{name: 'read_record'}], deadlineMs: 15000, run: (call, turn, name, args, signal) => new Promise(resolve => pending.push({call, signal, resolve}))};
  const a = await call('deepgram', {...deepgramKeys, information, call: {id: 'a'}});
  const b = await call('deepgram', {...deepgramKeys, information, call: {id: 'b'}});
  const outputs = c => c.socket().events.filter(e => e.type === 'FunctionCallResponse');
  try {
    a.socket().receive(dgCall('same', 'signature-a')); b.socket().receive(dgCall('same', 'signature-b'));
    await wait(() => pending.length === 2);
    a.socket().receive({type: 'FunctionCallCancelled', functions: [{id: 'same'}]});
    a.socket().receive(dgCall('new', 'signature-new'));
    await wait(() => pending.length === 3);
    a.socket().receive({type: 'FunctionCallCancelled', functions: [{id: 'same'}]});
    assert(pending[0].signal.aborted); assert(!pending[1].signal.aborted); assert(!pending[2].signal.aborted);
    pending[0].resolve({value: 'STALE'}); pending[1].resolve({value: 'b'}); pending[2].resolve({value: 'new-a'});
    await wait(() => outputs(a).length === 1 && outputs(b).length === 1);
    assert.deepEqual(outputs(a).map(e => [e.id, e.thought_signature, JSON.parse(e.content)]), [['new', 'signature-new', {value: 'new-a'}]]);
    assert.deepEqual(outputs(b).map(e => [e.id, e.thought_signature]), [['same', 'signature-b']]);
    a.socket().receive(dgCall('interrupted'));
    await wait(() => pending.length === 4);
    a.socket().receive({type: 'UserStartedSpeaking'});
    pending[3].resolve({value: 'AFTER INTERRUPTION'});
    a.socket().receive(dgCall('closed'));
    await wait(() => pending.length === 5);
    await a.audio.close(); pending[4].resolve({value: 'AFTER CLOSE'});
    await new Promise(r => setImmediate(r));
    assert.equal(outputs(a).length, 1);
  } finally {await Promise.all([a.audio.close(), b.audio.close()]);}
});

test('Deepgram failure stays explicit, unknown tools cannot run, and provider details are not logged', async () => {
  let ran = 0;
  const information = {tools: [{name: 'read_record'}], deadlineMs: 15000, run: async () => {ran++; throw Error('private backend details');}};
  const c = await call('deepgram', {...deepgramKeys, information});
  try {
    c.socket().receive(dgCall('read'));
    c.socket().receive({type: 'FunctionCallRequest', functions: [{id: 'write', name: 'send_sms', arguments: '{}', client_side: true}]});
    await wait(() => c.socket().events.filter(e => e.type === 'FunctionCallResponse').length === 2);
    const output = c.socket().events.filter(e => e.type === 'FunctionCallResponse').map(e => JSON.parse(e.content));
    assert(output.some(o => o.error === 'unknown_tool')); assert(output.some(o => o.status === 'unavailable')); assert.equal(ran, 1);
    c.socket().receive({type: 'Warning', code: 'THINK_REQUEST_FAILED', description: 'HTTP 429 RESOURCE_EXHAUSTED ' + keys.gemini});
    c.socket().receive({type: 'Error', code: 'INVALID_SETTINGS', description: keys.gemini});
    await c.audio.done;
    assert.equal(c.finished[0].providerError, 'INVALID_SETTINGS');
    assert.deepEqual(c.finished[0].providerWarnings[0], {code: 'THINK_REQUEST_FAILED', upstreamStatus: 429, category: 'quota'});
    assert(!JSON.stringify(c.finished).includes(keys.gemini));
    const adapter = createAdapter({...base, provider: 'deepgram', ...deepgramKeys});
    assert.equal(adapter.parse(dgCall('bad', 'x'.repeat(65537)))[0].reason, 'invalid_provider_event');
    assert.equal(adapter.toolResult('end', 'end_call', {status: 'ending'}, {final: true})[0].type, 'FunctionCallResponse');
    assert(!createAdapter({...base, provider: 'deepgram', ...deepgramKeys, tools: false}).settings().agent.think.functions);
  } finally {await c.audio.close();}
});

test('a refused provider WebSocket upgrade reports its HTTP code without credentials or body', async () => {
  const c = await call('deepgram', deepgramKeys);
  let drained = false;
  c.socket().emit('unexpected-response', {}, {statusCode: 403, resume() {drained = true;}, body: keys.deepgram});
  await c.audio.done;
  assert(drained);
  assert.equal(c.finished[0].providerError, 'HTTP_403');
  assert(!JSON.stringify(c.finished).includes(keys.deepgram));
});

test('Gemini JSON in binary WebSocket frames remains JSON, not raw audio', async () => {
  const c = await call('gemini');
  try {
    c.socket().emit('message', Buffer.from(JSON.stringify({setupComplete: {}})), true);
    assert.equal(c.ready(), 1);
    assert(!c.audio.closing);
    c.socket().emit('message', Buffer.from(JSON.stringify({serverContent: {inputTranscription: {text: 'Hello'}}})), true);
    await c.audio.close();
    assert.equal(c.finished[0].transcript[0].text, 'Hello');
    assert.equal(c.finished[0].outputBytes, 0);
  } finally {await c.audio.close();}
});

test('Gemini declarations remove unsupported schema keywords without weakening backend schemas', async () => {
  const {geminiParameters} = await import('../src/phone-providers/gemini-schema.mjs');
  const schema = {type: 'object', additionalProperties: false, properties: {
    additionalProperties: {type: 'string', maxLength: 40},
    section: {anyOf: [{type: 'object', additionalProperties: false, properties: {ref: {type: 'string'}}}, {type: 'null'}]},
  }};
  const translated = geminiParameters(schema);
  assert(!('additionalProperties' in translated));
  assert.deepEqual(translated.properties.additionalProperties, {type: 'string', maxLength: 40});
  assert(!('additionalProperties' in translated.properties.section.anyOf[0]));
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.section.anyOf[0].additionalProperties, false);
  const information = {tools: [{name: 'read_record', parameters: schema}]};
  const declarations = createAdapter({...base, provider: 'deepgram', ...deepgramKeys, information}).settings().agent.think.functions;
  assert.deepEqual(declarations.find(t => t.name === 'read_record').parameters, translated);
});

test('Deepgram answers end_call and an older AudioDone cannot shorten its final response window', async () => {
  const c = await call('deepgram', {...deepgramKeys, idleSeconds: 0, endCallGraceMs: 10, endCallQuietMs: 40, endCallMaxMs: 400});
  try {
    c.socket().receive({type: 'FunctionCallRequest', functions: [{id: 'stop', name: 'end_call', arguments: '{}', client_side: true}]});
    assert(c.socket().events.some(e => e.type === 'FunctionCallResponse' && e.id === 'stop'));
    c.socket().receive({type: 'AgentAudioDone'}); // an older utterance, no response ID
    await new Promise(r => setTimeout(r, 100));
    assert(!markSent(c.twilio));
    c.socket().receive({type: 'ConversationText', role: 'assistant', content: 'Good'});
    c.socket().receive({type: 'ConversationText', role: 'assistant', content: 'bye.'});
    c.socket().emit('message', Buffer.alloc(160, 10), true);
    c.socket().receive({type: 'AgentAudioDone'});
    assert(!markSent(c.twilio));
    await wait(() => markSent(c.twilio)); c.audio.mark('end_call');
    const receipt = await c.audio.done;
    assert.equal(receipt.reason, 'end_call'); assert.equal(receipt.transcript[0].text, 'Goodbye.');
  } finally {await c.audio.close();}
});

test('Deepgram idle timeout arms after its audible greeting even when the caller stays silent', async () => {
  const c = await call('deepgram', {...deepgramKeys, idleSeconds: 0.08});
  c.audio.adapter.greet();
  c.socket().receive({type: 'ConversationText', role: 'user', content: '(The call has connected: answer it.)'});
  c.socket().receive({type: 'ConversationText', role: 'assistant', content: 'Hello.'});
  c.socket().emit('message', Buffer.alloc(160, 10), true);
  const receipt = await c.audio.done;
  assert.equal(receipt.reason, 'idle_timeout');
  assert.equal(receipt.inputTranscriptEvents, 0);
  assert.deepEqual(receipt.transcript.map(t => t.who), ['model']);
});

test('Deepgram transport greeting is not retained as caller speech', () => {
  const adapter = createAdapter({...base, provider: 'deepgram', ...deepgramKeys});
  const [{content}] = adapter.greet();
  assert.deepEqual(adapter.parse({type: 'ConversationText', role: 'user', content}), []);
  assert.equal(adapter.parse({type: 'ConversationText', role: 'user', content: 'Hello'})[0].text, 'Hello');
});

test('first audible GPT-Live output refreshes idle activity after a slow startup', async () => {
  const c = await call('openai', {idleSeconds: 0.06});
  try {
    await new Promise(r => setTimeout(r, 100));
    c.socket().receive({type: 'session.started', session: {id: 'slow-greeting'}});
    c.socket().receive({type: 'session.output_audio.delta', delta: Buffer.alloc(160, 10).toString('base64')});
    await new Promise(r => setTimeout(r, 20));
    assert(!c.audio.closing);
    await wait(() => c.audio.closing); assert.equal(c.audio.stats.reason, 'idle_timeout');
    c.socket().receive({type: 'session.closed'}); await c.audio.done;
  } finally {c.socket().receive({type: 'session.closed'}); await c.audio.close();}
});


test('invalid endpoint receipts preserve only fixed vocabulary hints, never provider text', async () => {
  const c = await call('deepgram', deepgramKeys);
  try {
    await wait(() => c.socket());
    c.socket().receive({type: 'Warning', code: 'INVALID_SETTINGS', description: 'The endpoint URL must start with wss://api.elevenlabs.io/v1/text-to-speech/. secret-value-do-not-log'});
    await c.audio.close();
    assert.deepEqual(c.finished[0].providerWarnings[0].endpointHints, ['wss', 'api.elevenlabs.io', 'text-to-speech', 'url', 'endpoint', 'must', 'start']);
    assert(!JSON.stringify(c.finished).includes('secret-value-do-not-log'));
  } finally {await c.audio.close();}
});

test('deepgram: Flux end of turn is a line setting, passed to the agent as eot_threshold and eot_timeout_ms, and checked', () => {
  const line = {...base, apiKey: keys.deepgram, provider: 'deepgram', ...deepgramKeys};
  const listen = createAdapter({...line, eotThreshold: 0.85, eotTimeoutMs: 3000}).settings().agent.listen.provider;
  assert.deepEqual(listen, {type: 'deepgram', model: 'flux-general-en', version: 'v2', eot_threshold: 0.85, eot_timeout_ms: 3000});
  assert.deepEqual(createAdapter(line).settings().agent.listen.provider, {type: 'deepgram', model: 'flux-general-en', version: 'v2'}, 'unset keeps Deepgram\'s defaults');
  assert.equal(validatePhoneConfig({...line, eotThreshold: 0.85, eotTimeoutMs: 3000}).provider, 'deepgram');
  assert.throws(() => validatePhoneConfig({...line, eotThreshold: 0.3}), /eotThreshold/);
  assert.throws(() => validatePhoneConfig({...line, eotTimeoutMs: 100}), /eotTimeoutMs/);
  assert.throws(() => validatePhoneConfig({...base, apiKey: keys.elevenlabs, provider: 'elevenlabs', eotThreshold: 0.85}), /deepgram only/);
});

test('deepgram: a placed call\'s opener is pre-rendered, played when the callee\'s hello ends, and the hello never reaches the provider', async () => {
  const clip = Buffer.alloc(1600, 0x55), renders = [];
  const fetch = async (url, options) => { renders.push({url, body: JSON.parse(options.body)}); return new Response(clip, {status: 200}); };
  const opener = 'Hi, do you have a second?';
  const c = await call('deepgram', {...deepgramKeys, voice: 'l4Coq6695JDX9xtLqXDE', opener, idleSeconds: 0, call: {id: 'CA1', direction: 'out'}}, {fetch, silentAnswerMs: 5000});
  try {
    assert.deepEqual(createAdapter({...base, provider: 'deepgram', ...deepgramKeys, opener}).settings().agent.context,
      {messages: [{type: 'History', role: 'assistant', content: opener}]}, 'the model starts with the opener already said');
    const media = () => c.twilio.sent.filter(m => m.event === 'media').length;
    for (let i = 0; i < 3; i++) { c.audio.input(loudFrame()); await sleep(20); }       // the pickup's click
    for (let i = 0; i < 25; i++) { c.audio.input('//8='); await sleep(20); }
    assert.equal(media(), 0, 'a click is not a hello');
    for (let i = 0; i < 15; i++) { c.audio.input(loudFrame()); await sleep(20); }      // "Hello?"
    assert.equal(media(), 0, 'nothing plays while the callee speaks');
    for (let i = 0; i < 25; i++) { c.audio.input('//8='); await sleep(20); }          // then quiet
    await wait(() => media() === 10);
    assert.equal(renders[0].url, 'https://api.elevenlabs.io/v1/text-to-speech/l4Coq6695JDX9xtLqXDE?output_format=ulaw_8000');
    assert.equal(renders[0].body.text, opener);
    assert.equal(c.audio.stats.openerOn, 'hello'); assert(c.audio.stats.openerMs > 0);
    const sent = c.socket()?.events.filter(e => Buffer.isBuffer(e)) ?? [];
    assert(sent.every(b => b.every(x => x === 0xff)), 'the provider heard only silence before the opener played');
    assert.equal(c.audio.transcript.receipt().transcript[0].text, opener);
  } finally { c.audio.close(); await c.audio.done; }
});

test('deepgram: a placed call answered in silence gets the pre-rendered opener after the wait', async () => {
  const fetch = async () => new Response(Buffer.alloc(800, 0x55), {status: 200});
  const c = await call('deepgram', {...deepgramKeys, voice: 'v1', opener: 'Hi there, opener silent test.', idleSeconds: 0, call: {id: 'CA2', direction: 'out'}}, {fetch, silentAnswerMs: 150});
  try {
    await wait(() => c.twilio.sent.some(m => m.event === 'media'));
    assert.equal(c.audio.stats.openerOn, 'silence');
  } finally { c.audio.close(); await c.audio.done; }
});

test('deepgram: a human hello ends mailbox screening when the fixed opener plays', async () => {
  const fetch = async () => new Response(Buffer.alloc(800, 0x55), {status: 200});
  const c = await call('deepgram', {...deepgramKeys, opener: 'Hi, is this Morgan?', skipVoicemail: true,
    call: {id: 'CA5', direction: 'out'}}, {fetch});
  const turn = text => ({contents: [{role: 'user', parts: [{text}]}]});
  try {
    assert.equal(c.audio.think(turn('Hello?')), undefined);
    await wait(() => c.twilio.sent.some(m => m.event === 'media'));
    const reply = 'Your call has been forwarded to voicemail before. I can help now.';
    c.socket().receive({type: 'ConversationText', role: 'user', content: reply});
    assert.equal(c.audio.usable, true);
    await sleep(450);
    c.audio.input('//8=');
    const request = turn(reply);
    assert.equal(c.audio.think(request), request);
    assert.equal(c.audio.stats.modelRequests, 1);
  } finally { await c.audio.close(); }
});

test('deepgram: a line without a fixed opener listens for late voicemail before generating a greeting', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const c = await call('deepgram', {...deepgramKeys, skipVoicemail: true, call: {id: 'CA6', direction: 'out'}});
  try {
    c.socket().receive({type: 'SettingsApplied'});
    t.mock.timers.tick(3400);
    assert.equal(c.audio.stats.silentAnswer, undefined);
    c.audio.input(loudFrame());
    t.mock.timers.tick(1600);
    assert.equal(c.audio.stats.silentAnswer, undefined);
    c.socket().receive({type: 'ConversationText', role: 'user', content: 'Please leave a message after the tone.'});
    const receipt = await c.audio.done;
    assert.equal(receipt.reason, 'voicemail');
    assert.equal(receipt.modelRequests, 0);
    assert.equal(receipt.outputBytes, 0);
  } finally { await c.audio.close(); }
});

test('deepgram: a silence-triggered opener still screens the first caller turn', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const fetch = async () => new Response(Buffer.alloc(800, 0x55), {status: 200});
  const c = await call('deepgram', {...deepgramKeys, opener: 'Hi there.', skipVoicemail: true,
    call: {id: 'CA7', direction: 'out'}}, {fetch});
  try {
    t.mock.timers.tick(5000);
    await c.audio.openerClip;
    assert.equal(c.audio.stats.openerOn, 'silence');
    assert(c.twilio.sent.some(m => m.event === 'media'));
    c.socket().receive({type: 'ConversationText', role: 'user', content: 'Hi this is Morgan please leave your message'});
    const receipt = await c.audio.done;
    assert.equal(receipt.reason, 'voicemail');
    assert.equal(receipt.modelRequests, 0);
  } finally { await c.audio.close(); }
});

test('a greeting is a Deepgram line\'s; an opener (a placed call\'s first line) is a Deepgram or ElevenLabs line\'s', () => {
  const line = {...base, apiKey: keys.deepgram, provider: 'deepgram', ...deepgramKeys};
  assert.equal(validatePhoneConfig({...line, greeting: 'Thanks for calling back.', opener: 'Hi, do you have a second?'}).provider, 'deepgram');
  assert.throws(() => validatePhoneConfig({...line, opener: ''}), /opener/);
  const eleven = {...base, apiKey: keys.elevenlabs, provider: 'elevenlabs', model: 'eleven_realtime_v1_max'};
  assert.equal(validatePhoneConfig({...eleven, opener: 'Hola, ¿tiene un segundo?'}).provider, 'elevenlabs');
  assert.throws(() => validatePhoneConfig({...eleven, greeting: 'Hi'}), /deepgram only/);
  assert.throws(() => validatePhoneConfig({...base, apiKey: keys.gemini, provider: 'gemini', opener: 'Hi'}), /deepgram and elevenlabs only/);
});

test('an ambience line plays a quiet office in the pauses and under the voice, and never one at speech level', async () => {
  const {officeBed} = await import('../src/phone-ambience.mjs');
  const bed = officeBed(-46);
  let loudest = 0;
  for (let i = 0; i + 160 <= bed.length; i += 160) loudest = Math.max(loudest, rms(bed.subarray(i, i + 160)));
  assert(20 * Math.log10(loudest / 32768) < -38, 'no 20 ms frame of the bed reaches speech level');
  const c = await call('elevenlabs', {model: 'eleven_realtime_v1_max', idleSeconds: 0, ambienceDb: -46}, {fetch: mintOk().fetch});
  try {
    await sleep(200);
    const media = c.twilio.sent.filter(m => m.event === 'media');
    assert(media.length >= 5, `room tone between lines (${media.length} frames in 200 ms)`);
    assert(!c.audio.conversationStarted, 'room tone is not the persona speaking');
  } finally { c.audio.close(); await c.audio.done; }
  assert.throws(() => validatePhoneConfig({...base, apiKey: keys.elevenlabs, provider: 'elevenlabs', ambienceDb: -10}), /ambienceDb/);
});

test('elevenlabs: a placed call\'s opener plays on the hello, and the session takes it as already said', async () => {
  const fetch = async (url, options) => url.includes('text-to-speech') ? new Response(Buffer.alloc(800, 0x55), {status: 200}) : mintOk().fetch(url, options);
  const opener = 'Hola, ¿tiene un segundo?';
  const c = await call('elevenlabs', {model: 'eleven_realtime_v1_max', voice: 'JZJCDoXvs6Z2i7YDOkDX', opener, idleSeconds: 0, call: {id: 'CA3', direction: 'out'}}, {fetch, silentAnswerMs: 5000});
  try {
    await wait(() => c.socket()); c.socket().receive({type: 'session.created'}); c.socket().receive({type: 'session.updated'});
    assert.deepEqual(c.socket().events.find(e => e.type === 'conversation.item.create')?.item,
      {type: 'message', role: 'assistant', content: [{type: 'output_text', text: opener}]});
    for (let i = 0; i < 15; i++) { c.audio.input(loudFrame()); await sleep(20); }
    for (let i = 0; i < 25; i++) { c.audio.input('//8='); await sleep(20); }
    await wait(() => c.twilio.sent.filter(m => m.event === 'media').length >= 5);
    assert.equal(c.audio.stats.openerOn, 'hello');
    const heard = c.socket().events.filter(e => e.type === 'input_audio_buffer.append').map(e => e.audio);
    assert(!heard.includes(loudFrame()), 'the hello never reached the provider');
  } finally { c.audio.close(); await c.audio.done; }
});

test('an opener never touches a call the line answers', async () => {
  const c = await call('deepgram', {...deepgramKeys, voice: 'v1', opener: 'Hi, do you have a second?', idleSeconds: 0, greet: true, call: {id: 'CA4', direction: 'in'}}, {fetch: async () => { throw Error('no render for an answered call'); }});
  try {
    assert.equal(c.audio.opener, undefined); assert.equal(c.audio.stats.openerFixed, undefined);
    c.audio.input(loudFrame()); assert.equal(c.audio.queued.at(-1) ?? loudFrame(), loudFrame(), 'the caller is heard as is');
  } finally { c.audio.close(); await c.audio.done; }
});

test('deepgram: a v4 line tells Deepgram Flash v2.5, needs the speech relay and targets the Text-to-Dialogue socket', () => {
  const line = {provider: 'deepgram', apiKey: 'd'.repeat(40), llmApiKey: 'AIza' + 'g'.repeat(35), ttsApiKey: 'sk_' + 'e'.repeat(48), voice: 'voice-1', ttsModel: 'eleven_v4_turbo', instructions: 'x'};
  const bare = createAdapter(line);
  assert.throws(() => bare.settings(), /speech relay/);
  const adapter = createAdapter({...line, speech: {url: 'wss://listener/speak/multi-stream-input', token: 't'}});
  assert.equal(adapter.settings().agent.speak.provider.model_id, 'eleven_flash_v2_5');
  const url = new URL(adapter.speechTarget(new URLSearchParams('model_id=eleven_flash_v2_5&inactivity_timeout=20')).url);
  assert.equal(url.pathname, '/v1/text-to-dialogue/multi-stream-input');
  assert.equal(url.searchParams.get('model_id'), 'eleven_v4_turbo');
  assert.equal(url.searchParams.get('inactivity_timeout'), null);
  assert.equal(url.searchParams.get('sync_alignment'), 'true');
  assert.equal(adapter.settings().agent.listen.provider.model, 'flux-general-en');
  const spanish = createAdapter({...line, language: 'es', speech: {url: 'wss://listener/speak/multi-stream-input', token: 't'}}).settings().agent.listen.provider;
  assert.deepEqual([spanish.model, spanish.language_hints], ['flux-general-multi', ['es', 'en']]);
});

test('external provider validates url and bridges start, mu-law audio, speech, tools and close', async () => {
  assert.throws(() => validatePhoneConfig({...base, provider: 'external', apiKey: keys.external}), /url must be a ws/);
  assert.throws(() => validatePhoneConfig({...base, provider: 'external', apiKey: keys.external, url: 'http://v26:18740/ez'}), /url must be a ws/);
  assert.throws(() => validatePhoneConfig({...base, provider: 'external', apiKey: keys.external, url: 'ws://v26:18740/ez?token=x'}), /url must be a ws/);
  assert.throws(() => validatePhoneConfig({...base, provider: 'openai', apiKey: keys.openai, url: 'ws://v26:18740/ez'}), /url applies to provider external only/);
  const ok = validatePhoneConfig({...base, provider: 'external', apiKey: keys.external, url: 'ws://quarre-voice-v26:18740/ez', voice: 'vOZtmBu4RanHWgj2KUOY'});
  assert.equal(ok.provider, 'external'); assert.equal(ok.model, 'external'); assert.equal(ok.url, 'ws://quarre-voice-v26:18740/ez');

  const c = await call('external', {url: 'ws://quarre-voice-v26:18740/ez', voice: 'vOZtmBu4RanHWgj2KUOY', brief: 'Owner: Jane\nStreet: Oak Ave', call: {id: 'CAext1', direction: 'out', line: '+15551230001', remote: '+15550001111'}, idleSeconds: 0});
  await wait(() => c.socket()?.events.length);
  assert.equal(c.socket().url, 'ws://quarre-voice-v26:18740/ez');
  assert.equal(c.socket().options.headers.Authorization, `Bearer ${keys.external}`);
  const start = c.socket().events[0];
  assert.equal(start.type, 'start'); assert.equal(start.voice, 'vOZtmBu4RanHWgj2KUOY'); assert.equal(start.brief, 'Owner: Jane\nStreet: Oak Ave');
  assert.equal(start.call.direction, 'out'); assert(start.tools.some(t => t.name === 'end_call'));

  const frame = Buffer.alloc(160, 0x55).toString('base64');
  c.audio.input(frame);
  c.socket().receive({type: 'ready', id: 'v26-1'});
  await wait(() => c.ready() === 1);
  assert.deepEqual(c.socket().events.find(e => e.type === 'audio'), {type: 'audio', audio: frame});

  c.socket().receive({type: 'audio', audio: frame});
  assert.deepEqual(c.twilio.sent.find(m => m.event === 'media')?.media, {payload: frame});
  c.socket().receive({type: 'speech', who: 'caller', text: 'Yes, speaking', start: true, stop: true});
  c.socket().receive({type: 'speech', who: 'model', text: 'Hi Jane, this is Sharon.'});
  c.socket().receive({type: 'interrupted'});
  assert.deepEqual(c.twilio.sent.at(-1), {event: 'clear', streamSid});

  c.socket().receive({type: 'closed', reason: 'voicemail', usage: {turns: 1}});
  const stats = await c.audio.done;
  assert.equal(stats.finalized, true); assert.equal(stats.reason, 'voicemail'); assert.equal(stats.provider, 'external');
  assert.deepEqual(stats.usage, {turns: 1});
  assert.equal(stats.transcript.length, 2);
  assert(!JSON.stringify(stats).includes(keys.external));
});

test('external provider drops ringback frames, notifies ringing, closes on ringback limit, and passes voice after pickup', async () => {
  const ringPcm = Int16Array.from({length: 48000}, (_, i) => i < 16050 ? Math.round(8000 * (Math.sin(2 * Math.PI * 440 * i / 8000) + Math.sin(2 * Math.PI * 480 * i / 8000))) : 0);
  const ringFrames = Array.from({length: 300}, (_, f) => pcmToUlaw(ringPcm.subarray(f * FRAME, (f + 1) * FRAME)).toString('base64'));
  const vowel = pcmToUlaw(Int16Array.from({length: FRAME}, (_, i) => Math.round(Array.from({length: 20}, (_, h) => 3000 / (h + 1) * Math.sin(2 * Math.PI * 130 * (h + 1) * i / 8000)).reduce((x, y) => x + y)))).toString('base64');
  const placed = async () => {
    const c = await call('external', {url: 'ws://quarre-voice-v26:18740/ez', voice: 'vOZtmBu4RanHWgj2KUOY', call: {id: 'CAextRing', direction: 'out'}, idleSeconds: 0}, {ringbackLimitMs: 1200});
    await wait(() => c.socket()?.events.length);
    c.socket().receive({type: 'ready', id: 'v26-ring'});
    await wait(() => c.ready() === 1);
    return c;
  };
  const ringing = await placed();
  let at = 0; const tick = setInterval(() => ringing.audio.input(ringFrames[at++ % ringFrames.length]), 20);
  await sleep(1500); clearInterval(tick);
  assert.equal(ringing.audio.stats.reason, 'ringback');
  assert.equal(ringing.socket().events.filter(e => e.type === 'ringing').length, 1);
  // Only the initial TONE_FRAMES detection window (<25 frames) reached external; silenced ringback frames were dropped.
  const audioBeforeClose = ringing.socket().events.filter(e => e.type === 'audio').length;
  assert(audioBeforeClose <= 25, `expected silenced ringback dropped, got ${audioBeforeClose} audio frames`);
  ringing.socket().close(); await ringing.audio.done;

  const answered = await placed();
  at = 0; const ring = setInterval(() => answered.audio.input(ringFrames[at++ % ringFrames.length]), 20);
  await sleep(700); clearInterval(ring);
  const before = answered.socket().events.filter(e => e.type === 'audio').length;
  for (let i = 0; i < 10; i++) answered.audio.input(vowel);
  await wait(() => answered.socket().events.filter(e => e.type === 'audio').length >= before + 8);
  assert(answered.audio.stats.answeredAfterRingMs > 0);
  answered.audio.close('test_done'); answered.socket().close(); await answered.audio.done;
});

// The opening of an answered Gemini call: the greeting (`greetingMs` of speech) has been sent, and the caller's frames follow in real time.
async function opening({greetingMs = 200, before, cut = false, ...settings} = {}) {
  const c = await call('gemini', {idleSeconds: 0, greet: true, call: {id: 'CA1', direction: 'in'}, ...settings});
  await wait(() => c.socket()?.events.length); c.socket().receive({setupComplete: {}}); await wait(() => c.ready() === 1);
  const level = x => pcmToUlaw(Int16Array.from(tone(300, 8000, 20), v => Math.round(v * x / 8485))).toString('base64'); // a frame at that RMS
  const server = serverContent => c.socket().receive({serverContent});
  const o = {...c, server, quiet: Buffer.alloc(160, 0xff).toString('base64'), low: level(490), loud: level(3000),
    audio: ms => server({modelTurn: {parts: [{inlineData: {mimeType: 'audio/pcm;rate=24000', data: pcmBytes(tone(300, 24000, ms)).toString('base64')}}]}}),
    done: () => server({turnComplete: true}), says: ms => { o.audio(ms); o.done(); },
    frames: async (frame, ms) => { const until = Date.now() + ms; while (Date.now() < until) { c.audio.input(frame); await sleep(20); } },
    asks: () => c.socket().events.filter(e => e.clientContent?.turns?.[0]?.parts?.[0]?.text?.includes('quiet since you last spoke')).length,
    end: () => c.audio.close('test_done'), phone: c.audio};
  before?.(o); if (cut) o.audio(greetingMs); else o.says(greetingMs); return o;
}
const openings = {
  'a silent caller: asked at 2 s, again 4 s after that line, then left alone': async () => {
    const c = await opening();
    await c.frames(c.quiet, 1900); assert.equal(c.asks(), 0);
    await c.frames(c.quiet, 600); assert.equal(c.asks(), 1);
    c.says(200); await c.frames(c.quiet, 3800); assert.equal(c.asks(), 1);
    await c.frames(c.quiet, 800); assert.equal(c.asks(), 2);
    c.says(200); await c.frames(c.quiet, 7000); assert.equal(c.asks(), 2); assert.equal(c.phone.stats.openingAsks, 2);
    await c.end();
  },
  'words lost under the greeting: asked, though no voice was marked': async () => {
    const c = await opening({greetingMs: 400});
    await c.frames(c.loud, 300); assert.equal(c.phone.voiceAt, undefined);
    await c.frames(c.quiet, 2100); assert.equal(c.asks(), 0);
    await c.frames(c.quiet, 700); assert.equal(c.asks(), 1);
    await c.end();
  },
  'a clear voice after the greeting belongs to the nudge': async () => {
    const c = await opening();
    await c.frames(c.quiet, 1000); await c.frames(c.loud, 200); await c.frames(c.quiet, 3000);
    assert.equal(c.asks(), 0); assert.equal(c.phone.stats.nudges, 1);
    await c.end();
  },
  'a loud voice before the greeting does not turn it off': async () => {
    const c = await opening({before: o => o.phone.input(o.loud)});
    assert(c.phone.voiceAt); await c.frames(c.quiet, 2600); assert.equal(c.asks(), 1);
    await c.end();
  },
  'a long greeting cut off: the quiet counts from the caller, not from when its audio arrived': async () => {
    const c = await opening({greetingMs: 6000});
    await c.frames(c.low, 2500); c.server({interrupted: true}); await c.frames(c.low, 1500); assert.equal(c.asks(), 0);
    await c.frames(c.quiet, 2200); assert.equal(c.asks(), 0);
    c.says(200); await c.frames(c.quiet, 5000); assert.equal(c.asks(), 0); // answered: the opening is over
    await c.end();
  },
  'a greeting only the provider heard cut off: picked up once, and over with the answer': async () => {
    const c = await opening({greetingMs: 6000, cut: true}); // no turnComplete: the interruption is the turn's end
    await c.frames(c.quiet, 1000); c.server({interrupted: true}); await c.frames(c.quiet, 2300); assert.equal(c.asks(), 0);
    await c.frames(c.quiet, 500); assert.equal(c.asks(), 1);
    c.says(200); await c.frames(c.quiet, 5000); assert.equal(c.asks(), 1);
    await c.end();
  },
  'a low voice is never talked over, and its answer is waited for': async () => {
    const c = await opening();
    await c.frames(c.quiet, 1000); await c.frames(c.low, 4500); assert.equal(c.asks(), 0);
    await c.frames(c.quiet, 2300); assert.equal(c.asks(), 0);
    await c.frames(c.quiet, 500); assert.equal(c.asks(), 1);
    await c.end();
  },
  'a caller only the provider heard': async () => {
    const c = await opening();
    await c.frames(c.quiet, 1800); c.server({inputTranscription: {text: 'hi there'}});
    await c.frames(c.quiet, 2200); assert.equal(c.asks(), 0);
    c.says(200); await c.frames(c.quiet, 5000); assert.equal(c.asks(), 0);
    await c.end();
  },
  'an ask with no reply, then a caller who was answered: no second ask': async () => {
    const c = await opening();
    await c.frames(c.quiet, 2300); assert.equal(c.asks(), 1);
    await c.frames(c.low, 600); c.says(200); await c.frames(c.quiet, 5000); assert.equal(c.asks(), 1);
    await c.end();
  },
  'a line that is never quiet is still picked up': async () => {
    const c = await opening();
    await c.frames(c.low, 7000); assert.equal(c.asks(), 0);
    await c.frames(c.low, 1800); assert.equal(c.asks(), 1);
    await c.end();
  },
  'a low voice the provider follows is never talked over, however long': async () => {
    const c = await opening();
    await c.frames(c.quiet, 800);
    for (let i = 0; i < 7; i++) { await c.frames(c.low, 1500); c.server({inputTranscription: {text: 'and '}}); }
    assert.equal(c.asks(), 0);
    await c.frames(c.quiet, 2200); assert.equal(c.asks(), 0);
    await c.frames(c.quiet, 600); assert.equal(c.asks(), 1);
    await c.end();
  },
  'clicks on a quiet line do not hold it': async () => {
    const c = await opening();
    for (let i = 0; i < 3; i++) { await c.frames(c.quiet, 850); c.phone.input(c.low); }
    assert.equal(c.asks(), 1); await c.end();
  },
  'noise that comes and goes holds it for a bounded time': async () => {
    const c = await opening();
    for (let i = 0; i < 4; i++) { await c.frames(c.low, 200); await c.frames(c.quiet, 1500); }
    assert.equal(c.asks(), 0);
    await c.frames(c.low, 200); await c.frames(c.quiet, 1500); assert.equal(c.asks(), 1);
    await c.end();
  },
  'a low answer under the greeting that the model took: over, though this side never heard it': async () => {
    const c = await opening({greetingMs: 1000});
    await c.frames(c.quiet, 400); await c.frames(c.low, 500); await c.frames(c.quiet, 1100);
    c.says(1000); await c.frames(c.quiet, 700); c.server({inputTranscription: {text: 'hi'}});
    await c.frames(c.quiet, 5500); assert.equal(c.asks(), 0);
    await c.end();
  },
  'a short low "yes" that the model took: over': async () => {
    const c = await opening();
    await c.frames(c.quiet, 1200); await c.frames(c.low, 160); await c.frames(c.quiet, 800);
    c.says(500); await c.frames(c.quiet, 700); c.server({inputTranscription: {text: 'yes'}});
    await c.frames(c.quiet, 5500); assert.equal(c.asks(), 0);
    await c.end();
  },
  'words the provider reports after the reply to an ask: no second ask': async () => {
    const c = await opening();
    await c.frames(c.quiet, 2300); assert.equal(c.asks(), 1);
    c.says(300); await c.frames(c.quiet, 500); c.server({inputTranscription: {text: 'yes'}});
    await c.frames(c.quiet, 5500); assert.equal(c.asks(), 1);
    await c.end();
  },
  'a reply on its way is not interrupted': async () => {
    const c = await opening();
    await c.frames(c.quiet, 1000); c.server({outputTranscription: {text: 'Hi'}}); await c.frames(c.quiet, 2500); assert.equal(c.asks(), 0);
    await c.end();
  },
  'a tool call: the quiet starts at its result': async () => {
    const c = await opening();
    await c.frames(c.quiet, 500); c.phone.pendingTools.set('t1', new AbortController()); await c.frames(c.quiet, 2500); assert.equal(c.asks(), 0);
    c.phone.pendingTools.delete('t1'); await c.frames(c.quiet, 1800); assert.equal(c.asks(), 0);
    await c.frames(c.quiet, 500); assert.equal(c.asks(), 1);
    await c.end();
  },
  'a call that is ending is left alone': async () => {
    const c = await opening();
    c.phone.endingAt = Date.now(); await c.frames(c.quiet, 2600); assert.equal(c.asks(), 0);
    c.phone.endingAt = undefined; await c.end();
  },
  'a call we placed is never picked up again this way': async () => {
    const c = await opening({greet: false, call: {id: 'CA1', direction: 'out'}});
    await c.frames(c.quiet, 3000); assert.equal(c.asks(), 0);
    await c.end();
  },
};
test('an answered Gemini call that goes quiet after the greeting is picked up again', {concurrency: true}, async t => {
  await Promise.all(Object.entries(openings).map(([name, run]) => t.test(name, run)));
});

import WebSocket from 'ws';
import {PHONE_TOOLS, TRANSFER_TOOL, KEYPAD_TOOL, MAX_WHISPER} from './phone-tools.mjs';
import {touchTones, KEYPAD} from './phone-keypad.mjs';

// A tool call's arguments arrive as a JSON string (ElevenLabs, GPT-Live) or an object (Gemini).
const parseArgs = value => { try { const args = typeof value === 'string' ? JSON.parse(value) : value; return args && typeof args === 'object' && !Array.isArray(args) ? args : {}; } catch { return {}; } };
import {createAdapter} from './phone-providers/index.mjs';
import {Transcript} from './phone-providers/transcript.mjs';
import {RING_CYCLE, audible, level, voiceLevel, progressTone} from './phone-providers/ringback.mjs';
import {FRAME as FRAME_BYTES} from './phone-providers/g711.mjs'; // mu-law: a byte a sample
import {PhoneAdvice} from './phone-advice.mjs';
import {renderOpener} from './phone-opener.mjs';
import {Ambience} from './phone-ambience.mjs';
import {latestCallerText, mailboxGreeting} from './phone-voicemail.mjs';
import {ListenTap, tapped} from './phone-listen.mjs';

// The greeting should sound within this of the session being ready; past it the line goes quiet rather than ring on.
const RING_AFTER_READY_MS = 5000;
const RING_LEAD_FRAMES = 15; // 300 ms of ring queued ahead at Twilio, so a late timer never leaves a gap
// After an early caller sound has been forwarded, how long the provider has to acknowledge it before the greeting is requested.
const STARTUP_SPEECH_ACK_MS = 250;
// The longest an answered call waits for a greeting that an adapter keeps declining because the caller's speech is still open: a turn
// that never closes (a speech-like background) must not leave the line silent. A reply already in flight is never overridden.
const GREETING_BOUND_MS = 5000;
// A placed call waits for the callee's hello. One answered in silence (a screener, a cautious owner, a silent mailbox) would stay
// silent on both ends until a hang-up: after this long with no caller speech the model speaks first.
const SILENT_ANSWER_MS = 3000;
// A model that answers turns on its own can stay silent after a clear caller turn (Gemini 4 Live: about 1 to 2 percent of turns; lab
// calls to Juan's phone, 2026-12-11, sat 9 s after a "Hello?" and 6.8 s after a "Why?"). On an adapter with `lateTranscripts` (its caller
// transcript arrives seconds after the words, so it cannot say the caller spoke) the caller's voice on the line decides instead: after
// this long with no model audio since the caller's voice stopped, the model is nudged to answer, once per caller turn.
const NUDGE_MS = 2500;
// An answered call can go quiet right after the model's greeting: the caller waits to hear who it is, or spoke over the greeting (their
// voice is then taken for its echo, so no nudge follows, and the provider may drop their words). Of 115 callers who stayed through the
// greeting, 47 then heard 3 s or more of nothing and 28 left in it; one said "I'm calling." over it and got 5 s of silence (Quarre,
// 2026-12-17 to 12-24). After OPENING_QUIET_MS of quiet the model is asked to speak again, OPENING_ASKS times at most, the second after
// twice as long. The quiet starts over with anything the model does (speech still playing, a reply on its way, a tool call), and a sound
// that may be a low voice (OPENING_VOICE_RMS, about -45 dBFS, for OPENING_SOUND_MS) holds the ask for NUDGE_MS after it, so nobody is
// talked over; a line that is never quiet holds it OPENING_NOISE_MS at most. The opening ends with the model's first reply that is not to
// an ask, with its reply to an ask once the caller was heard, or with a clear voice after the greeting, which the nudge answers.
const OPENING_QUIET_MS = 2000, OPENING_ASKS = 2, OPENING_VOICE_RMS = 180, OPENING_SOUND_MS = 100, OPENING_HEARD_MS = 250, OPENING_PAUSE_MS = 800, OPENING_NOISE_MS = 6000;
// A placed call on such a line (no fixed opener: the model writes its first words) opens when the callee's hello ends: told it placed
// the call, the model speaks at once. Left to Gemini 4 Live's own turn detection, a short "Hello?" went unanswered on 18 of 33 placed
// calls until the nudge (a median 3.8 s from the hello to our first word; 10 of the 33 owners hung up within 10 s, most mid-opening), and
// one owner we had called was greeted "Thanks for calling back, how can I help you?" (live calls, 2026-12-11 to 12-16). A first turn
// with more than HELLO_MAX_MS of voice is no hello (a mailbox greeting, a screener): it stays with the provider and the voicemail screen.
const HELLO_MAX_MS = 2000;
// Turn-taking the bridge owns for a provider that leaves it to it (`bridgeTurns`). The model is cut off only by caller sound loud enough to
// be a person talking (RMS about -33 dBFS) for BARGE_MS: a callee's handset echoed the model's own voice back at -39 to -45 dBFS, and a
// click or a breath lasts a frame or two (live calls, 2026-11-16). ECHO_TAIL_MS after the model's last audio its echo can still arrive.
// The end of the caller's turn stays the provider's: closing short turns from here (input_audio_buffer.commit after a quiet gap) was
// tried and dropped, because the provider then sometimes committed the same turn again and the model answered it twice (lab calls,
// 2026-11-17).
const BARGE_RMS = 700, BARGE_MS = 300, ECHO_TAIL_MS = 600;

const TRACED = new Set(['input_audio_buffer.speech_started', 'input_audio_buffer.speech_stopped', 'input_audio_buffer.committed', 'input_audio_buffer.commit',
  'response.created', 'response.done', 'response.cancel', 'response.create', 'response.output_audio.delta', 'output_audio_buffer.cleared',
  'conversation.item.truncate', 'conversation.item.truncated', 'error']);
// A placed call's fixed opener follows the callee's hello or the silence timeout. Lines that screen for voicemail
// use the opening transcript. Other lines listen for OPENER_HELLO_MS at BARGE_RMS followed by OPENER_QUIET_MS
// of quiet to distinguish a hello from pickup noise. The provider hears silence during the opener and its echo.
const OPENER_HELLO_MS = 250, OPENER_QUIET_MS = 400, OPENER_ECHO_MS = 300;
const VOICEMAIL_SILENT_ANSWER_MS = 5000; // the lab's carrier mailbox began its greeting 3.4 s after connecting
const OPENER_MAX_WAIT_MS = 12000;
// A placed call can be answered by the network while the far end still rings: a VoIP number forwarding the call played ringback for
// 77 s after Twilio said it was answered, and the model, greeting into it, talked to nobody (live calls, 2026-12-11). A call-progress
// tone heard in the last TONE_HOLD_MS (a ring cycle is 6 s) means nobody is there yet: the opening waits. A placed call that has heard
// nothing but tones and silence for RINGBACK_LIMIT_MS ends unanswered (reason `ringback`); a person or a mailbox that answers first is
// heard as usual. A tone is TONE_FRAMES frames in a row (400 ms): a voice's harmonics make a single frame look like one, but never for
// more than 15 frames running in 18 recorded conversations, while a ringback burst runs 100 and a busy tone 25. While the line rings,
// the caller's audio reaches the provider only as a voice of ANSWER_FRAMES frames (160 ms, quiet gaps up to VOICE_GAP_FRAMES): each burst
// of that call ended on a frame half tone, half silence that no tone test recognizes and that, taken for a voice, the model was told to
// answer. A tone frame never starts a voice, but inside one it is the voice's pitch on a ring frequency (a rising "Hello?" in the lab,
// 2026-12-13, read voice, tone, voice, tone, tone, voice) unless it runs TONE_FRAMES, the ring again.
const TONE_HOLD_MS = 6500, RINGBACK_LIMIT_MS = 30000, TONE_FRAMES = 20, ANSWER_FRAMES = 8, VOICE_GAP_FRAMES = 5;
// A live transfer (src/phone-transfer.mjs): the immediate answer to transfer_call, and the longest the model's handover sentence may
// take, from the colleague confirming, before the caller is moved to the conference anyway. A note the provider refuses because
// somebody is speaking is sent again every NOTE_RETRY_MS, at most NOTE_TRIES times.
export const TRANSFER_RINGING = 'Ringing your colleague now. Keep the caller company; do not say goodbye.';
const HANDOVER_MAX_MS = 10000, NOTE_RETRY_MS = 500, NOTE_TRIES = 20;
const silenceLike = payload => Buffer.alloc(Buffer.from(payload, 'base64').length, 0xff).toString('base64'); // mu-law silence, same length

// A session opened before the call's media stream exists (outbound, while the phone rings) has no Twilio socket yet: it sends nothing
// until `adopt` hands it one.
const DETACHED = {readyState: WebSocket.CONNECTING, bufferedAmount: 0, send() {}, close() {}};

// Twilio carries raw mono G.711 mu-law at 8 kHz. This is the bridge between that stream and one speech provider: the
// timers, the tool registry, the receipt and the hang-up rules are here, and each provider's wire protocol lives in an
// adapter (src/phone-providers). The model owns the spoken conversation.
export class PhoneAudio {
  constructor(twilio, config, finish, {socketFactory = (url, options) => new WebSocket(url, options), onReady = () => {}, adapter, fetch: fetchImpl, ringAfterReadyMs = RING_AFTER_READY_MS, silentAnswerMs = SILENT_ANSWER_MS, ringbackLimitMs = RINGBACK_LIMIT_MS} = {}) {
    this.listenTap = new ListenTap(); this.twilio = twilio ? tapped(twilio, this.listenTap) : DETACHED; this.finish = finish; this.config = config; this.onReady = onReady; this.socketFactory = socketFactory;
    this.ringAfterReadyMs = ringAfterReadyMs; this.silentAnswerMs = silentAnswerMs; this.ringbackLimitMs = ringbackLimitMs;
    this.adapter = adapter ?? createAdapter(config, fetchImpl && {fetch: fetchImpl});
    this.turn = 0; this.pendingTools = new Map(); this.seenTools = new Set();
    this.createdAt = this.startedAt = Date.now(); this.transcript = new Transcript(this.startedAt);
    this.stats = {provider: this.adapter.constructor.id, model: this.adapter.config.model, ...(this.adapter.config.ttsModel && {ttsModel: this.adapter.config.ttsModel}), inputBytes: 0, outputBytes: 0, inputTranscriptEvents: 0, finalized: false};
    // Deepgram screens before its first model request; a speech-to-speech line answers on its own, so it screens the callee's
    // first transcribed turn and ends the call on a mailbox greeting (its reply, if begun, is dropped with the stream).
    const screen = config.skipVoicemail && config.call?.direction === 'out';
    this.screenVoicemail = screen && this.adapter.constructor.id === 'deepgram';
    this.screenFirstTurn = screen && !this.screenVoicemail;
    if (this.screenVoicemail) this.stats.modelRequests = 0;
    if (config.ttsSpeed !== undefined) this.stats.ttsSpeed = config.ttsSpeed;
    if (config.greeting) this.stats.greetingFixed = true;
    // A quiet office under the voice and in its pauses (`ambienceDb`, phone-ambience.mjs): the queue at Twilio is kept about 60 ms
    // ahead with room tone whenever the persona is silent, and the tone runs on under what it says.
    if (config.ambienceDb !== undefined) { this.ambience = new Ambience(config.ambienceDb); this.ambienceTick = setInterval(() => this.fillAmbience(), 20); }
    if (config.opener && config.call?.direction === 'out') { // a placed call's first line only: an answered call keeps its own greeting
      this.opener = {state: 'waiting', heardMs: 0}; this.stats.openerFixed = true;
      this.openerClip = renderOpener(config, config.opener, fetchImpl); this.openerClip.catch(() => {});
      if (twilio) this.armOpener();
    }
    if (config.advisor) this.advice = new PhoneAdvice({call: config.call, run: config.advisor.run, deadlineMs: config.advisor.deadlineMs, onReady: () => this.pushAdvice(),
      receipts: this.stats.advice = []});
    // Nobody speaking for `idleMs` ends the call (a mailbox that stays open after the message, a dead line). It arms only
    // once the provider has signalled that somebody spoke, so a session without such signals is never cut short by it.
    this.idleMs = (config.idleSeconds ?? 20) * 1000; this.activeAt = Date.now();
    this.done = new Promise(resolve => { this.resolveDone = resolve; });
    // An answered call rings on until the model's first words (`answerTone`, default ringback; `none` is a silent start).
    if (config.greet && (config.answerTone ?? 'ringback') === 'ringback') this.ring();
    this.queued = []; this.queuedBytes = 0;
    this.startTimer = setTimeout(() => this.close('provider_start_timeout'), 15000);
    if (twilio) this.duration = setTimeout(() => this.close('duration_limit'), (config.maxCallSeconds ?? 180) * 1000); // a pre-opened session's call has not begun
    this.idle = setInterval(() => {
      const now = Date.now();
      if (this.endingAt) { // end_call was called: let the model finish any goodbye, then hang up once Twilio has played it
        if (this.drainingAt) { if (now - this.drainingAt > (config.endCallDrainMs ?? 15000)) this.close('end_call'); }
        // A managed final response has no correlated audio-completion ID. An earlier
        // utterance's AudioDone cannot end that wait; use the existing bounded window.
        else if (now - this.endingAt > (config.endCallMaxMs ?? 12000) || (!this.adapter.constructor.expectsFinalResponse && now - this.endingAt > (config.endCallGraceMs ?? 1500) && now - this.activeAt > (config.endCallQuietMs ?? 2000))) this.drain();
      } else if (!this.pendingTools.size && !this.transfer && this.idleMs > 0 && (this.stats.inputTranscriptEvents || this.conversationStarted) && now - Math.max(this.activeAt, this.speakingUntil ?? 0) > this.idleMs) this.close('idle_timeout');
    }, Math.min(1000, this.idleMs > 0 ? this.idleMs / 4 : 1000, (config.endCallQuietMs ?? 2000) / 2));
    // Some providers need a request before the socket (ElevenLabs mints a client secret); the rest connect at once.
    try {
      const connection = this.adapter.connection();
      if (typeof connection?.then === 'function') connection.then(value => { this.startup('connectionMs'); this.attach(value); }, error => {
        this.stats.providerError = Number.isInteger(error?.status) ? `HTTP_${error.status}` : 'connection_failed';
        this.close('provider_connection_failed');
      }); else this.attach(connection);
    } catch { this.close('provider_connection_failed'); }
  }
  attach({url, headers}) {
    if (this.closing || this.completed) return;
    this.provider = this.socketFactory(url, {headers, maxPayload: 1024 * 1024});
    this.provider.on('open', () => { this.startup('openMs'); for (const message of this.adapter.start()) this.send(message); });
    this.provider.on('message', (raw, binary) => {
      this.startup('firstEventMs');
      try {
        this.event(binary && this.adapter.constructor.binaryAudio ? Buffer.from(raw) : JSON.parse(raw.toString()));
      } catch { this.close('invalid_provider_event'); }
    });
    this.provider.on('error', () => this.close('provider_connection_failed'));
    this.provider.on('unexpected-response', (_request, response) => {
      this.stats.providerError = Number.isInteger(response.statusCode) ? `HTTP_${response.statusCode}` : 'upgrade_failed';
      response.resume();
      this.close('provider_connection_failed');
    });
    this.provider.on('close', code => {
      // A provider that ends the session by closing the socket says why in the close code only (never keep its text).
      if (!this.closing && !this.completed) {
        this.stats.reason ??= 'provider_closed';
        if (Number.isInteger(code) && ![1000, 1005].includes(code)) this.stats.providerError ??= `WS_${code}`;
      }
      this.complete();
    });
  }
  // Where the time to a ready session goes, in ms from the call's start: the provider request before its socket (connectionMs),
  // the socket open (openMs), its first message (firstEventMs); readyMs is the session accepting audio.
  startup(phase) { const startup = this.stats.startup ??= {}; startup[phase] ??= Date.now() - this.createdAt; }
  // The call's media stream has arrived for a session opened before it: from here it is the call. `readyMs` counts from now (0 when
  // the session was already ready), `preopenMs` is how long it was open before.
  adopt(twilio, {streamSid, call, finish}) {
    const now = Date.now();
    this.twilio = tapped(twilio, this.listenTap); this.finish = finish; this.config.streamSid = streamSid; this.config.call = call;
    this.stats.preopenMs = now - this.startedAt;
    this.startedAt = this.activeAt = now; this.transcript = new Transcript(now);
    if (this.ready) this.stats.readyMs = 0;
    else { clearTimeout(this.startTimer); this.startTimer = setTimeout(() => this.close('provider_start_timeout'), 15000); } // the call's own start allowance
    clearTimeout(this.duration); this.duration = setTimeout(() => this.close('duration_limit'), (this.config.maxCallSeconds ?? 180) * 1000);
    this.armSilentAnswer();
    if (this.opener) this.armOpener();
  }
  // A placed call, answered and ready, in which nobody has spoken after `silentAnswerMs` is greeted (`silentAnswer` in the receipt).
  armSilentAnswer() {
    if (this.config.greet || this.opener || this.config.call?.direction !== 'out' || !this.ready || this.twilio === DETACHED || this.silentAnswer) return;
    const armedAt = Date.now();
    const quietMs = this.screenVoicemail ? this.voicemailQuietMs : 800;
    const maxWaitMs = this.screenVoicemail ? OPENER_MAX_WAIT_MS : 2 * this.silentAnswerMs;
    const check = () => {
      if (this.stats.inputTranscriptEvents || this.conversationStarted || this.voiceAt !== undefined) return; // the callee spoke: the provider answers them
      if (this.stillRinging()) return void (this.silentAnswer = setTimeout(check, 200));
      // Sound on the line may be a callee mid-hello that the provider has not called speech yet (an owner's "This is Dave" met the
      // greeting at 3 s): wait for a quiet moment, at most another silentAnswerMs, so a noisy line is still greeted.
      if (Date.now() - (this.soundHeardAt ?? -Infinity) < quietMs && Date.now() - armedAt < maxWaitMs) return void (this.silentAnswer = setTimeout(check, 200));
      this.greetSilent = true; this.stats.silentAnswer = true; this.greet();
    };
    this.silentAnswer = setTimeout(check, this.outboundSilenceMs);
  }
  // Called with each caller frame on a `lateTranscripts` line: a person's voice (not the model's echo, not a call-progress tone such as
  // ringback) marks the caller's turn.
  watchCaller(payload) {
    const now = Date.now(), voiced = now >= (this.soundUntil ?? 0) + ECHO_TAIL_MS && voiceLevel(payload) >= BARGE_RMS;
    if (voiced) { this.voiceAt = now; this.nudged = false; }
    this.openOnHello(payload, voiced, now);
    this.watchOpening(payload, now);
    if (this.voiceAt === undefined || this.nudged || now - this.voiceAt < NUDGE_MS || (this.modelSoundAt ?? 0) > this.voiceAt) return;
    if (now < (this.soundUntil ?? 0) || this.pendingTools.size || !this.usable) return;
    this.nudged = true; this.stats.nudges = (this.stats.nudges ?? 0) + 1;
    for (const message of this.adapter.nudge()) this.send(message);
  }
  // The quiet after an answered call's greeting (see OPENING_QUIET_MS). `opening` lives from the greeting's first sound to the opening's end.
  watchOpening(payload, now) {
    const o = this.opening;
    if (!o) return;
    if (this.voiceAt > o.begun) return void (this.opening = null);
    const playing = now < (this.soundUntil ?? 0) + ECHO_TAIL_MS, level = voiceLevel(payload);
    if (level >= (playing ? BARGE_RMS : OPENING_VOICE_RMS)) { // over the model's speech only a loud voice is not its echo
      if (now - o.frameAt > OPENING_PAUSE_MS) o.soundMs = 0;
      o.frameAt = now; o.soundMs += Buffer.from(payload, 'base64').length / 8;
      if (o.soundMs >= OPENING_SOUND_MS) o.soundAt = now;
      if (o.soundMs >= OPENING_HEARD_MS) o.heard = true;
    }
    if (o.speaking || this.adapter.responding || this.pendingTools.size || this.endingAt || !this.usable || now < (this.soundUntil ?? 0)) return void (o.quietFrom = now);
    const over = now - o.quietFrom - OPENING_QUIET_MS * (o.asks + 1);
    if (o.asks >= OPENING_ASKS || over < 0 || (now - o.soundAt < NUDGE_MS && over < OPENING_NOISE_MS)) return;
    o.quietFrom = now; o.asked = true; this.stats.openingAsks = ++o.asks;
    for (const message of this.adapter.nudge({opening: true})) this.send(message);
  }
  // The model's sound: an answered call's greeting begins the opening. A later reply ends it, for the model answered something it heard,
  // whatever this side made out; only a reply to an ask, with the caller still unheard, leaves it open.
  openingSound(now) {
    const o = this.opening;
    if (o === undefined) this.opening = this.config.greet ? {begun: now, quietFrom: now, frameAt: -Infinity, soundAt: -Infinity, soundMs: 0, asks: 0, asked: false, heard: false, speaking: true} : null;
    else if (o && !o.speaking) this.opening = o.asked && !o.heard ? Object.assign(o, {asked: false, speaking: true}) : null;
  }
  // The provider heard the caller (their words, or a reply they cut off), however low their voice on the line: the quiet starts over. Once an ask has been
  // answered aloud, that reply was theirs, and the opening is over.
  openingHeard() {
    const o = this.opening;
    if (o?.asks && !o.asked) this.opening = null;
    else if (o) Object.assign(o, {heard: true, soundAt: Date.now(), quietFrom: Date.now()});
  }
  // A placed call's opening on a line without a fixed opener (see HELLO_MAX_MS): the callee's voice for at least OPENER_HELLO_MS, then
  // OPENER_QUIET_MS of quiet, as the opener lines hear a hello. Asked once, and only while the model has not begun a reply of its own
  // (its late transcript of the hello is no reply: on the 2026-12-15 call it arrived, and the model still waited for the nudge).
  openOnHello(payload, voiced, now) {
    if (this.config.call?.direction !== 'out' || this.config.greet || this.opener || this.greeted || this.hello?.done || !this.usable) return;
    const hello = this.hello ??= {voicedMs: 0};
    if (voiced) { hello.voicedMs += Buffer.from(payload, 'base64').length / 8; hello.lastAt = now; return; }
    if (hello.voicedMs < OPENER_HELLO_MS || now - hello.lastAt < OPENER_QUIET_MS) return;
    hello.done = true;
    if (hello.voicedMs > HELLO_MAX_MS || this.adapter.responding || this.modelSoundAt !== undefined || this.pendingTools.size) return;
    this.greeted = true; Object.assign(this.stats, {helloAnswer: true, greetingMs: now - this.startedAt});
    for (const message of this.adapter.greet({placed: 'hello'})) this.send(message);
  }
  // Whether a placed call's far end is still ringing: a call-progress tone in the last ring cycle. One that rang past RINGBACK_LIMIT_MS
  // with nobody answering is closed here.
  stillRinging() {
    if (Date.now() - (this.toneAt ?? -Infinity) >= TONE_HOLD_MS) return false;
    if (Date.now() - this.startedAt >= this.ringbackLimitMs) this.close('ringback');
    return true;
  }
  get usable() { return !this.closing && !this.completed; }
  get outboundSilenceMs() { return this.screenVoicemail || this.screenFirstTurn ? Math.max(this.silentAnswerMs, VOICEMAIL_SILENT_ANSWER_MS) : this.silentAnswerMs; }
  get voicemailQuietMs() { return (this.config.eotTimeoutMs ?? 1500) + 300; }
  send(message) {
    if (this.provider?.readyState !== WebSocket.OPEN) return false;
    if (this.provider.bufferedAmount > 256000) { this.close('provider_backpressure'); return false; }
    if (!Buffer.isBuffer(message)) this.trace(message, 'out');
    this.provider.send(Buffer.isBuffer(message) ? message : JSON.stringify(message)); return true;
  }
  input(payload) {
    if (this.closing) return;
    if (typeof payload !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload) || payload.length > 16000) return this.close('invalid_audio');
    this.stats.inputBytes += Buffer.from(payload, 'base64').length;
    this.listenTap.caller(payload); // the caller as heard, before any silencing for the provider
    for (const part of this.ringGate(payload)) this.take(part);
  }
  // A call-progress tone is the network, not the caller (see TONE_HOLD_MS): while the far end rings, what the line carries goes on as
  // silence, so no turn is taken for it, until a voice holds ANSWER_FRAMES; that voice, held back meanwhile, then goes on as it was.
  ringGate(payload) {
    const now = Date.now(), frames = Math.ceil(Buffer.from(payload, 'base64').length / FRAME_BYTES), tone = progressTone(payload);
    const wasRinging = now - (this.toneAt ?? -Infinity) < TONE_HOLD_MS;
    if ((this.toneRun = tone ? (this.toneRun ?? 0) + frames : 0) >= TONE_FRAMES) this.toneAt = now;
    const held = this.held ??= [];
    if (now - (this.toneAt ?? -Infinity) >= TONE_HOLD_MS) return [...held.splice(0), payload];
    if (!wasRinging && !this.conversationStarted && this.adapter.ringing) {
      for (const message of this.adapter.ringing()) this.send(message);
    }
    this.stats.ringingMs = (this.stats.ringingMs ?? 0) + 20 * frames;
    if (!this.conversationStarted && this.config.call?.direction === 'out' && now - this.startedAt >= this.ringbackLimitMs) {
      this.close('ringback'); return [];
    }
    if (!tone && audible(payload)) { held.push(payload); this.heldVoice = (this.heldVoice ?? 0) + frames; this.heldGap = 0; }
    else if (held.length && tone && this.toneRun < TONE_FRAMES) held.push(payload);
    else if (held.length && !tone && (this.heldGap += frames) <= VOICE_GAP_FRAMES) held.push(payload);
    else {
      this.heldVoice = 0;
      const suppressed = [...held.splice(0), payload];
      return this.adapter.constructor.dropRingback && !this.conversationStarted ? [] : suppressed.map(silenceLike);
    }
    if (this.heldVoice < ANSWER_FRAMES) return [];
    this.toneAt = undefined; this.heldVoice = 0; this.stats.answeredAfterRingMs = now - this.startedAt;
    return held.splice(0);
  }
  take(payload) {
    if (this.closing) return;
    const sound = audible(payload);
    if (sound) this.soundHeardAt = Date.now();
    if (this.opener && this.opener.state !== 'done' && !(this.screenVoicemail && this.opener.state === 'waiting')) {
      this.listenOpener(voiceLevel(payload) >= BARGE_RMS); payload = silenceLike(payload);
    }
    // Twilio has already answered. Ringback is output only: dropping input here clips an
    // early hello and can turn its remaining syllable into an unrelated caller utterance.
    if (this.ready && !this.flushingInput) {
      if (this.adapter.constructor.lateTranscripts) this.watchCaller(payload);
      if (!this.adapter.constructor.bridgeTurns) this.forward(payload);
      // Echo suppression: while the model's audio plays at the phone and its echo can still come back, only caller sound loud enough
      // to be a person reaches the provider; quieter sound goes as silence. Fed the echo, the provider took the model's own words for the
      // caller's ("Is this Juan?" came back as "Yes. This is Juan.") and answered itself (lab, -20 dB echo).
      else { this.forward(Date.now() - (this.soundUntil ?? 0) < ECHO_TAIL_MS && level(payload) < BARGE_RMS ? silenceLike(payload) : payload); this.listen(payload); }
    }
    else {
      if (sound) this.startupSound = true;
      this.queuedBytes += payload.length;
      // Twilio streams the caller's line nonstop (about 10,700 base64 characters a second): hold what arrives until the provider is
      // ready, as long as the start timeout (15 s) allows; that timeout, not this, ends a call whose provider never comes up.
      if (this.queuedBytes > 200000) return this.close('startup_audio_limit');
      this.queued.push(payload);
    }
  }
  // Caller sound against the bridge's turn rules (see BARGE_RMS): one Twilio frame (20 ms) at a time.
  listen(payload) {
    const now = Date.now(), rms = voiceLevel(payload), modelSounding = now < (this.soundUntil ?? 0);
    if (rms >= BARGE_RMS) { this.loudMs = (this.loudMs ?? 0) + 20; this.quietMs = 0; }
    else if ((this.quietMs = (this.quietMs ?? 0) + 20) >= 200) this.loudMs = 0;
    if (this.loudMs >= BARGE_MS) {
      this.loudMs = 0;
      if (modelSounding) this.bargeIn(now);
    }
  }
  // Stop the model for the caller: the adapter cancels the reply and cuts the model's record of it to what Twilio had played.
  bargeIn(now) {
    const playedMs = this.item ? Math.max(0, Math.min(now - this.item.playFrom, this.item.bytes / 8)) : 0;
    for (const message of this.adapter.interrupt({item: this.item?.id, playedMs})) this.send(message);
    if ((this.stats.interruptions ??= []).length < 32) this.stats.interruptions.push({atMs: now - this.startedAt, playedMs: Math.round(playedMs)});
    this.item = undefined;
    this.handle({type: 'interrupted'});
  }
  armOpener() {
    clearTimeout(this.openerTimer);
    const check = () => {
      // When screening a greeting, give the speech provider time to finish a turn already in progress.
      const now = Date.now();
      if (this.opener.state === 'waiting' && this.stillRinging()) return void (this.openerTimer = setTimeout(check, 200));
      if (this.screenVoicemail && now - this.startedAt < OPENER_MAX_WAIT_MS && now - (this.soundHeardAt ?? -Infinity) < this.voicemailQuietMs) {
        this.openerTimer = setTimeout(check, 200);
      } else this.playOpener('silence');
    };
    this.openerTimer = setTimeout(check, this.outboundSilenceMs);
  }
  // The callee's hello for a line without screening, or the echo window after the opener for either kind of line.
  listenOpener(sound) {
    const o = this.opener, now = Date.now();
    if (o.state === 'waiting') {
      if (sound) { o.heardMs += 20; o.lastSoundAt = now; }
      else if (o.heardMs >= OPENER_HELLO_MS && now - o.lastSoundAt >= OPENER_QUIET_MS) this.playOpener('hello');
    } else if (o.state === 'playing' && now > (this.soundUntil ?? 0) + OPENER_ECHO_MS) o.state = 'done';
  }
  playOpener(why) {
    if (!this.opener || this.opener.state !== 'waiting' || this.closing || this.completed) return;
    this.opener.state = 'rendering'; clearTimeout(this.openerTimer);
    const asked = Date.now(); this.stats.openerOn = why;
    this.openerClip.then(frames => {
      if (this.closing || this.completed) return;
      const now = Date.now(), bytes = frames.reduce((n, f) => n + Buffer.from(f, 'base64').length, 0);
      if (this.twilio.readyState === WebSocket.OPEN) for (const payload of frames) this.twilio.send(JSON.stringify({event: 'media', streamSid: this.config.streamSid, media: {payload: this.ambience ? this.ambience.under(payload) : payload}}));
      this.playedUntil = this.soundUntil = this.speakingUntil = Math.max(this.playedUntil ?? 0, now) + bytes / 8;
      this.conversationStarted = true; this.activeAt = now; this.stats.outputBytes += bytes;
      this.stats.firstSpeechMs ??= now - this.startedAt; this.stats.firstAudioMs ??= now - this.startedAt;
      Object.assign(this.stats, {openerMs: now - this.startedAt, openerWaitMs: now - asked});
      this.transcript.add('model', {text: this.config.opener}); this.config.transfer?.words(this);
      this.opener.state = 'playing';
    }, () => {
      // No clip (the render failed): the provider speaks the same line, which is already the first entry of its history.
      this.stats.openerError = 'render_failed'; this.opener.state = 'done';
      for (const message of this.adapter.injectAgentMessage?.(this.config.opener) ?? []) this.send(message);
    });
  }
  fillAmbience() {
    if (this.twilio.readyState !== WebSocket.OPEN || this.ringing || this.closing || this.completed) return;
    if (this.screenVoicemail && this.stats.firstSpeechMs === undefined) return;
    const now = Date.now();
    for (let n = 0; (this.playedUntil ?? 0) < now + 60 && n < 10; n++) {
      this.twilio.send(JSON.stringify({event: 'media', streamSid: this.config.streamSid, media: {payload: this.ambience.frame()}}));
      this.playedUntil = Math.max(this.playedUntil ?? 0, now) + 20;
    }
  }
  forward(payload) { for (const message of this.adapter.audioIn(payload)) this.send(message); }
  flushInput() {
    this.flushingInput = true;
    const pump = () => {
      if (this.closing || this.completed) return;
      // PCM providers expand G.711 frames. Yield between bounded batches so a delayed
      // startup cannot fill the WebSocket buffer and drop the whole call.
      for (let n = 0; n < 16 && this.queued.length && this.provider.bufferedAmount < 64000; n++) {
        const payload = this.queued.shift(); this.queuedBytes -= payload.length;
        this.forward(payload);
      }
      if (this.queued.length) this.inputFlush = setTimeout(pump, 5);
      else {
        this.flushingInput = false;
        // Earlier caller frames must reach the provider before this transport turn.
        // Preserve and forward an early hello first, then give the provider one short window to acknowledge it. Raw line energy
        // cannot tell speech from noise, so it never extends the wait: the provider owns turn-taking. Once the provider has produced
        // words (the caller's transcript or the model's) or the model has sounded, no greeting is asked for (`conversationStarted`;
        // a bare speech start does not count), and an adapter may decline it (see `greet`). Quiet starts wait nothing.
        if (this.config.greet) this.greetingBound = setTimeout(() => this.greet(true), GREETING_BOUND_MS);
        if (this.startupSound) this.greetingTimer = setTimeout(() => this.greet(), STARTUP_SPEECH_ACK_MS);
        else this.greet();
      }
    };
    pump();
  }
  // Ask the model to speak first, once. An adapter that returns nothing declined for now (ElevenLabs: a reply is already on its way,
  // or the caller's speech is still open): it is asked again one acknowledgment window after each caller stop, and once more
  // GREETING_BOUND_MS after the caller's audio was flushed with `bounded`, which overrides an open caller turn but not a reply.
  greet(bounded = false) {
    if (this.closing || this.completed || !(this.config.greet || this.greetSilent) || this.conversationStarted || this.greeted) return;
    const messages = this.adapter.greet({bounded, placed: Boolean(this.greetSilent)});
    this.greetingPending = !messages.length;
    if (!messages.length) return;
    this.greeted = true; this.stats.greetingMs = Date.now() - this.startedAt;
    for (const message of messages) this.send(message);
  }
  event(event) { this.trace(event, 'in'); for (const item of this.adapter.parse(event)) this.handle(item); }
  // A compact timeline of the turn-taking events on the receipt (`turns`, at most 400): when replies start and end and how, whether
  // their audio was played or dropped, and the cancels and commits the bridge sent. A reply that never reaches the phone shows here.
  trace(message, way) {
    const type = message?.type;
    if (typeof type !== 'string' || !TRACED.has(type)) return;
    const response = message.response?.id ?? message.response_id;
    if (type === 'response.output_audio.delta') { if (this.tracedAudio?.has(response)) return; (this.tracedAudio ??= new Set()).add(response); }
    const turns = this.stats.turns ??= [];
    if (turns.length < 400) turns.push({ms: Date.now() - this.startedAt, way, type, ...(response && {response}), ...(message.response?.status && {status: message.response.status}),
      ...(message.response?.status_details?.reason && {reason: message.response.status_details.reason}), ...(message.audio_end_ms !== undefined && {audioEndMs: message.audio_end_ms}),
      ...(type === 'response.output_audio.delta' && {dropped: this.adapter.cancelled?.has(response) ?? false}), ...(message.error?.code && {code: message.error.code})});
  }
  handle(item) {
    if (item.type === 'closed') {
      this.stats.finalized = true; this.stats.usage = item.usage;
      this.stats.reason ??= item.reason || 'provider_closed';
      this.provider.close(); this.complete(); return;
    }
    if (this.closing) return;
    switch (item.type) {
      case 'send': this.send(item.message); break;
      case 'ready':
        clearTimeout(this.startTimer); this.ready = true; this.stats.providerSessionId = item.id;
        this.stats.ready = true; this.stats.readyMs = Date.now() - this.startedAt; this.startup('readyMs');
        this.flushInput(); this.armSilentAnswer();
        if (this.opener) for (const message of this.adapter.history?.(this.config.opener) ?? []) this.send(message); // Deepgram: in its settings
        if (this.ringing) this.ringCap = setTimeout(() => this.stopRing('timeout'), this.ringAfterReadyMs);
        this.onReady();
        break;
      case 'audio':
        if (typeof item.audio !== 'string' || item.audio.length > 1000000) return this.close('invalid_provider_audio');
        const sound = audible(item.audio), now = Date.now();
        if (sound) {this.conversationStarted = true; this.activeAt = now; this.stats.firstSpeechMs ??= now - this.startedAt;}
        // The provider's share of the reply gap: the caller's turn ending (as the provider says it) to the model's first sound.
        // The Twilio recording adds the network on both sides.
        if (sound) { this.modelSoundAt = now; this.openingSound(now); }
        if (sound && this.callerStoppedAt !== undefined) {
          const replies = this.stats.replyMs ??= [];
          if (replies.length < 64 && now - this.callerStoppedAt < 15000) replies.push(now - this.callerStoppedAt); // a later, unrelated sound is no reply
          this.callerStoppedAt = undefined;
        }
        const bytes = Buffer.from(item.audio, 'base64').length; this.stats.outputBytes += bytes;
        this.stats.firstAudioMs ??= now - this.startedAt;
        if (this.ringing) {
          if (!sound) break; // the silence some providers stream while the line still rings
          this.stopRing('speech');
        }
        // Twilio plays what it is sent in order at realtime speed (8 bytes a millisecond), so audio a provider sends faster than
        // that is still playing after it arrived: `playedUntil` is when Twilio's queue runs out, `soundUntil` when its last speech does.
        if (item.item && item.item !== this.item?.id) this.item = {id: item.item, playFrom: Math.max(this.playedUntil ?? 0, now), bytes: 0};
        if (this.item && item.item === this.item.id) this.item.bytes += bytes;
        this.playedUntil = Math.max(this.playedUntil ?? 0, now) + bytes / 8;
        if (sound) this.soundUntil = this.playedUntil;
        // Where output audio only flows while the model speaks, its arrival is the model speaking (GPT-Live streams silence):
        // the idle hang-up must not fire while it is still being played.
        if (this.adapter.constructor.audioMeansSpeech) { this.activeAt = now; this.speakingUntil = this.playedUntil; }
        if (this.twilio.readyState === WebSocket.OPEN) {
          if (this.twilio.bufferedAmount > 256000) return this.close('twilio_backpressure');
          this.twilio.send(JSON.stringify({event: 'media', streamSid: this.config.streamSid, media: {payload: this.ambience ? this.ambience.under(item.audio) : item.audio}}));
        }
        break;
      case 'speech':
        if (String(item.text ?? item.delta ?? '').trim()) this.conversationStarted = true;
        // Output audio flows nonstop on some providers, silence included, so only these signals say who is speaking.
        if (item.who === 'caller') {
          if (item.start && Date.now() < (this.soundUntil ?? 0)) this.stats.speechOverModel = (this.stats.speechOverModel ?? 0) + 1;
          if (item.start) this.callerStoppedAt = undefined;
          else if (item.stop) {
            this.callerStoppedAt = Date.now();
            if (this.greetingPending) { clearTimeout(this.greetingTimer); this.greetingTimer = setTimeout(() => this.greet(), STARTUP_SPEECH_ACK_MS); }
            // the provider's share before the model can answer: the caller's last audible frame to the provider ending their turn
            if (this.soundHeardAt !== undefined && (this.stats.turnEndMs ??= []).length < 64) this.stats.turnEndMs.push(this.callerStoppedAt - this.soundHeardAt);
          }
          if (item.start) { this.cancelTools(true); this.turn++; }
          this.callerSpeaking = true; this.stats.inputTranscriptEvents++; this.stopRing('caller'); this.openingHeard();
        } else { this.callerSpeaking = false; if (this.handover?.heard && String(item.text ?? item.delta ?? '').trim()) this.handover.spoke = true; this.muteToolSpeech(item); }
        this.activeAt = Date.now();
        if (item.who === 'caller' && (this.endOnMailbox(item.text) || this.endOnFirstTurnMailbox(item.text))) break;
        if (this.advice) this.coach(item);
        this.transcript.add(item.who, item);
        this.config.transfer?.words(this);
        break;
      case 'advice_ack': this.advice?.acknowledged(); break;
      case 'note_heard':
        if (item.text === this.noteAwaiting?.text) { clearTimeout(this.noteAwaiting.timer); this.noteAwaiting = undefined; }
        if (this.handover && item.text === this.handover.text) this.handover.heard = true;
        break;
      case 'audio_done':
        if (this.opening) this.opening.speaking = false;
        // the reply to the handover note has been sent: once Twilio has played it, the caller is moved
        if (this.handover?.spoke && !this.handover.marked) {
          this.handover.marked = true;
          if (this.twilio.readyState === WebSocket.OPEN) this.twilio.send(JSON.stringify({event: 'mark', streamSid: this.config.streamSid, mark: {name: 'transfer'}}));
          else this.handedOver('played');
        }
        break;
      case 'turn':
        if (item.request !== this.request) { this.cancelTools(true); this.turn++; this.request = item.request; this.stats.delegations = (this.stats.delegations ?? 0) + 1; }
        this.delegating = item.request; this.delegatingAt = Date.now();
        break;
      case 'settled': case 'cancelled':
        if (item.request === this.delegating) { this.delegating = null; this.wordsAt = Date.now(); if (this.advice) this.pushAdvice(); }
        if (item.type === 'settled') break;
        if (item.id || item.request) this.cancelTools(false, item.request, item.id);
        break;
      case 'interrupted':
        this.openingHeard(); if (this.opening) this.opening.speaking = false;
        this.cancelTools(true); this.turn++;
        // The caller talked over the model: what Twilio has queued would play after they stopped.
        this.speakingUntil = this.playedUntil = this.soundUntil = 0;
        if (this.twilio.readyState === WebSocket.OPEN) this.twilio.send(JSON.stringify({event: 'clear', streamSid: this.config.streamSid}));
        break;
      case 'latency': {
        const ms = x => typeof x === 'number' && Number.isFinite(x) ? Math.round(x * 1000) : undefined;
        if ((this.stats.replyLatency ??= []).length < 64) this.stats.replyLatency.push({totalMs: ms(item.total), thinkMs: ms(item.think), ttsMs: ms(item.tts)});
        break;
      }
      case 'tool': this.tool(item); break;
      case 'warning':
        if (item.code === 'injection_refused' && this.noteAwaiting) this.retryNote();
        if ((this.stats.providerWarnings ??= []).length < 8) this.stats.providerWarnings.push({code: item.code,
          ...(item.upstreamStatus && {upstreamStatus: item.upstreamStatus}), ...(item.category && {category: item.category}), ...(item.endpointHints && {endpointHints: item.endpointHints})});
        break;
      case 'error':
        this.stats.providerError = item.code;
        this.close('provider_rejected');
        break;
      case 'fatal': this.close(item.reason); break;
    }
  }
  // A finished tool call from the model: run it here and hand its output back so the model can resume.
  tool(item) {
    if (this.config.tools === false || this.closing || this.completed || typeof item.id !== 'string'
        || !/^[A-Za-z0-9_-]{1,200}$/.test(item.id) || typeof item.name !== 'string'
        || this.seenTools.has(item.id) || this.seenTools.size >= 64) return;
    this.seenTools.add(item.id);
    if (item.request && this.request && item.request !== this.request) return;
    const tool = Object.hasOwn(PHONE_TOOLS, item.name) ? PHONE_TOOLS[item.name] : item.name === 'transfer_call' && this.config.transfer ? TRANSFER_TOOL
      : item.name === 'press_key' && this.config.keypad ? KEYPAD_TOOL : null;
    const external = !tool && this.config.information?.tools.some(t => t.name === item.name);
    (this.stats.tools ??= []).length < 64 && this.stats.tools.push(tool || external ? item.name : 'unknown');
    if (!external) {
      let output;
      try { output = tool ? tool.run(this, parseArgs(item.args)) : {error: 'unknown_tool'}; } catch { output = {error: 'tool_failed'}; }
      for (const message of this.adapter.toolResult(item.id, item.name, output, {final: Boolean(tool?.final || tool?.silent)})) this.send(message);
      return;
    }
    // Each asynchronous request belongs to this bridge and this caller turn, never a shared result slot.
    const turn = this.turn, began = Date.now(), abort = new AbortController();
    this.callerSpeaking = false;
    abort.tool = item;
    this.pendingTools.set(item.id, abort);
    const timer = setTimeout(() => abort.abort(), this.config.information.deadlineMs); // the operator's toolBinding deadline
    Promise.resolve().then(() => this.config.information.run(this.config.call, turn, item.name, parseArgs(item.args), abort.signal))
      .catch(() => ({status: 'unavailable', error: 'information_unavailable'}))
      .then(output => {
        if (this.closing || this.completed || turn !== this.turn || !this.pendingTools.has(item.id)) return;
        if (abort.signal.aborted) output = {status: 'unavailable', error: 'information_timeout'};
        this.activeAt = Date.now();
        (this.stats.informationReads ??= []).push({name: item.name, turn, milliseconds: Date.now() - began,
          status: typeof output?.status === 'string' ? output.status.slice(0, 40) : 'returned'});
        for (const message of this.adapter.toolResult(item.id, item.name, output)) this.send(message);
      }).finally(() => { clearTimeout(timer); this.pendingTools.delete(item.id); });
  }
  cancelTools(notify = false, request, callId) {
    for (const [id, abort] of this.pendingTools) {
      if (callId && id !== callId) continue;
      if (request && abort.tool.request !== request) continue;
      abort.abort();
      this.pendingTools.delete(id);
      this.stats.cancelledTools = (this.stats.cancelledTools ?? 0) + 1;
      // Resolve the backend's pending function with cancellation, never its stale contents.
      // Otherwise a Responses backend can wait forever for the discarded function output.
      if (notify && !this.closing && !this.completed) for (const message of this.adapter.toolResult(
        abort.tool.id, abort.tool.name, {status: 'cancelled', error: 'caller_turn_changed'})) this.send(message);
    }

  }
  // The side coach hears each finished caller utterance: whole from a provider that sends it so, otherwise once the
  // model starts to answer it.
  coach(item) {
    this.wordsAt = Date.now();
    if (item.who === 'caller') {
      if (item.text) this.advice.heard(item.text, this.transcript.receipt().transcript ?? []);
      else if (item.delta) this.callerOpen = true;
      return;
    }
    if (this.callerOpen) {
      this.callerOpen = false;
      const said = this.transcript.receipt().transcript ?? [], last = said.at(-1);
      if (last?.who === 'caller') this.advice.heard(last.text, said.slice(0, -1));
    }
    this.pushAdvice();
  }
  // A session-context provider takes a ready note only once the line has been quiet for adviceQuietMs, counted from the
  // last words and from the end of the model's audible audio at Twilio, with the caller's words answered, no delegated
  // work in flight (held at most adviceDelegationMs, so an event that never arrives cannot block notes for good) and the
  // call not ending. In real-provider runs an addition as the caller began garbled their words,
  // and one timed from the model's words alone (they run ahead of its audio) cut replies and goodbyes short.
  pushAdvice() {
    clearTimeout(this.adviceTimer);
    if (!this.adapter.adviceMessages || !this.advice.ready() || this.callerOpen || this.pendingTools.size
        || this.endingAt || this.closing || this.completed) return;
    const now = Date.now(), quiet = Math.max(this.wordsAt ?? 0, this.soundUntil ?? 0) + (this.config.adviceQuietMs ?? 1200) - now;
    const held = this.delegating ? this.delegatingAt + (this.config.adviceDelegationMs ?? 20000) - now : 0;
    if (Math.max(quiet, held) > 0) return void (this.adviceTimer = setTimeout(() => this.pushAdvice(), Math.max(quiet, held)));
    const note = this.advice.push(this.adapter.constructor.maxAdviceNote);
    if (note) for (const message of this.adapter.adviceMessages(note)) this.send(message);
  }
  // A tool's name is never speech. A model that writes one into its reply ("end_call()", live calls 2026-11-27 to 30: "End call." was
  // heard on five) would say it aloud: the rest of that reply's audio is dropped and what Twilio still holds is cleared, while the reply
  // itself goes on, so the tool call it carries still arrives. A bracketed tag ("[end_call]") is not spoken and is left alone.
  muteToolSpeech(item) {
    if (!item.response || !this.adapter.mute || this.mutedReplies?.has(item.response)) return;
    const said = this.replyText ??= new Map(), text = ((said.get(item.response) ?? '') + (item.delta ?? item.text ?? '')).slice(-2000);
    said.set(item.response, text); if (said.size > 8) said.delete(said.keys().next().value);
    const names = ['end_call', 'transfer_call', 'press_key', ...(this.config.information?.tools ?? []).map(t => t.name)];
    if (!new RegExp(`\\b(?:${names.join('|')})\\b`, 'i').test(text.replace(/\[[^\]]*(?:\]|$)/g, ' '))) return;
    (this.mutedReplies ??= new Set()).add(item.response);
    this.adapter.mute(item.response);
    this.speakingUntil = this.playedUntil = this.soundUntil = 0;
    if (this.twilio.readyState === WebSocket.OPEN) this.twilio.send(JSON.stringify({event: 'clear', streamSid: this.config.streamSid}));
    if ((this.stats.mutedToolSpeech ??= []).length < 8) this.stats.mutedToolSpeech.push({atMs: Date.now() - this.startedAt});
  }
  // press_key: the digits go out as touch tones after whatever Twilio is still playing.
  pressKeys({digits} = {}) {
    if (typeof digits !== 'string' || !KEYPAD.test(digits)) return {error: 'invalid_digits'};
    if (this.twilio.readyState !== WebSocket.OPEN) return {error: 'no_line'};
    const frames = touchTones(digits), now = Date.now();
    for (const payload of frames) this.twilio.send(JSON.stringify({event: 'media', streamSid: this.config.streamSid, media: {payload}}));
    this.playedUntil = this.soundUntil = this.speakingUntil = Math.max(this.playedUntil ?? 0, now) + frames.length * 20;
    this.activeAt = now;
    if ((this.stats.keys ??= []).length < 16) this.stats.keys.push({atMs: now - this.startedAt, digits});
    return {status: 'pressed', digits};
  }
  endOnFirstTurnMailbox(text) {
    if (!this.screenFirstTurn || !String(text ?? '').trim()) return false;
    this.screenFirstTurn = false;
    if (!mailboxGreeting(text)) return false;
    this.transcript.add('caller', {text});
    this.stats.voicemailMs = Date.now() - this.startedAt;
    this.close('voicemail');
    return true;
  }
  endOnMailbox(text) {
    if (!this.screenVoicemail || this.stats.modelRequests !== 0 || this.openingTurnAccepted || !mailboxGreeting(text)) return false;
    const last = this.transcript.turns.at(-1);
    if (last?.who !== 'caller' || !last.text.endsWith(text)) this.transcript.add('caller', {text});
    this.stats.voicemailMs = Date.now() - this.startedAt;
    this.close('voicemail');
    return true;
  }
  // Check the transcript in the request as well as on the socket: Deepgram can request a reply before delivering ConversationText.
  // The initial hello on a fixed-opener line needs playback only, so it need not reach the language model either.
  think(body) {
    if (this.screenVoicemail) {
      if (!this.usable) return;
      const text = latestCallerText(body);
      if (this.endOnMailbox(text)) return;
      if (this.opener && this.opener.state !== 'done') {
        if (text?.trim()) this.openingTurnAccepted = true;
        this.playOpener('hello');
        return;
      }
      this.stats.modelRequests++;
    }
    const thinking = this.config.thinking !== undefined && this.adapter.withThinking ? this.adapter.withThinking(body, this.config.thinking) : body;
    const note = this.advice?.note(), out = note ? this.adapter.withAdvice(thinking, note.text) : thinking;
    if (out !== thinking) this.advice.attached(note);
    return out;
  }
  endSoon() { this.endingAt ??= Date.now(); return {status: 'ending'}; }
  // transfer_call: one transfer at a time, handed to the install's transfers (src/phone-transfer.mjs), which report back through
  // note(), handOver() and transferEnded(). The model is answered at once so it keeps talking while the colleague's phone rings.
  transferSoon(args) {
    const whisper = typeof args.whisper === 'string' ? args.whisper.trim() : '';
    if (!whisper || whisper.length > MAX_WHISPER) return {status: 'invalid', error: `whisper must be 1..${MAX_WHISPER} characters`};
    if (this.transfer || this.endingAt) return {status: 'unavailable', error: this.transfer ? 'transfer_in_progress' : 'call_ending'};
    this.transfer = {at: Date.now()};
    Promise.resolve().then(() => this.config.transfer.start(this, whisper)).catch(() => this.transferEnded());
    return {status: 'ringing', note: TRANSFER_RINGING};
  }
  transferEnded(entry) {
    this.transfer = undefined;
    if (entry && (this.stats.transfers ??= []).length < 8) this.stats.transfers.push(entry);
  }
  // A message to the model from the call itself, answered like a caller's turn; a provider that refuses it while somebody speaks
  // gets it again shortly (the provider says only that an injection was refused, so the latest note is the one resent).
  note(text) {
    if (!this.usable || !this.adapter.injectNote) return;
    clearTimeout(this.noteAwaiting?.timer);
    this.noteAwaiting = {text, tries: 1};
    this.sendNote(this.noteAwaiting);
  }
  // A provider that sends nothing (a reply is in flight) has refused it as much as one that says so.
  sendNote(awaiting) {
    const messages = this.adapter.injectNote(awaiting.text);
    for (const message of messages) this.send(message);
    if (!messages.length) this.retryNote();
  }
  retryNote() {
    const awaiting = this.noteAwaiting;
    if (awaiting.timer || awaiting.tries >= NOTE_TRIES) return;
    awaiting.timer = setTimeout(() => {
      if (this.noteAwaiting !== awaiting || !this.usable) return;
      awaiting.timer = undefined; awaiting.tries++;
      this.sendNote(awaiting);
    }, NOTE_RETRY_MS);
  }
  // The colleague confirmed: the model says one handover sentence, and the promise resolves once Twilio has played it (its mark comes
  // back), or after handoverMaxMs at most; false when the call ended first.
  handOver(text) {
    return new Promise(resolve => {
      if (!this.usable) return resolve(false);
      this.handover = {text, resolve, cap: setTimeout(() => this.handedOver('cap'), this.config.handoverMaxMs ?? HANDOVER_MAX_MS)};
      this.note(text);
    });
  }
  handedOver(how) {
    const handover = this.handover; if (!handover) return;
    this.handover = undefined; clearTimeout(handover.cap);
    this.stats.handover = how;
    handover.resolve(this.usable);
  }
  // Audio a provider sent faster than realtime is still queued at Twilio, and closing the stream drops it (a voicemail message
  // was cut after one sentence). A mark queued behind that audio comes back from Twilio once everything before it has played.
  drain() {
    this.drainingAt = Date.now();
    if (this.twilio.readyState === WebSocket.OPEN) this.twilio.send(JSON.stringify({event: 'mark', streamSid: this.config.streamSid, mark: {name: 'end_call'}}));
    else this.close('end_call');
  }
  mark(name) {
    if (name === 'end_call' && this.drainingAt) this.close('end_call');
    if (name === 'transfer' && this.handover?.marked) this.handedOver('played');
  }
  // Paced by elapsed time and kept a little ahead: Twilio plays what it is sent in order, and a clear drops what is queued.
  ring() {
    const began = Date.now(); let sent = 0;
    const tick = () => {
      if (this.twilio.readyState !== WebSocket.OPEN || this.twilio.bufferedAmount > 64000) return;
      for (const due = Math.floor((Date.now() - began) / 20) + RING_LEAD_FRAMES; sent < due; sent++) {
        this.twilio.send(JSON.stringify({event: 'media', streamSid: this.config.streamSid, media: {payload: RING_CYCLE[sent % RING_CYCLE.length]}}));
      }
    };
    this.ringing = setInterval(tick, 100); tick();
  }
  // Why the ring stopped is kept: `speech` (the model's first audible words), `caller` (they spoke first), `timeout`
  // (nothing audible within RING_AFTER_READY_MS of the session being ready) or `close`.
  stopRing(reason) {
    if (!this.ringing) return;
    clearInterval(this.ringing); clearTimeout(this.ringCap); this.ringing = undefined;
    this.stats.ringMs = Date.now() - this.startedAt; this.stats.ringStop = reason;
    if (this.twilio.readyState === WebSocket.OPEN) this.twilio.send(JSON.stringify({event: 'clear', streamSid: this.config.streamSid}));
  }
  close(reason = 'caller_hangup') {
    if (this.closing || this.completed) return this.done;
    this.stopRing('close');
    this.advice?.close(); clearTimeout(this.adviceTimer);
    this.cancelTools();
    this.config.transfer?.words(this, true);
    this.closing = true; this.stats.reason = this.closeReason ?? reason; // closeReason: the call was moved on (a transfer) and its stream ends for that
    clearTimeout(this.noteAwaiting?.timer); this.handedOver('closed');
    clearTimeout(this.inputFlush); clearTimeout(this.greetingTimer); clearTimeout(this.greetingBound); clearTimeout(this.silentAnswer); clearTimeout(this.openerTimer); clearInterval(this.ambienceTick);
    clearTimeout(this.startTimer); clearTimeout(this.duration); clearInterval(this.idle); clearInterval(this.ringing);
    if (this.twilio.readyState === WebSocket.OPEN) this.twilio.close();
    if (this.provider?.readyState === WebSocket.OPEN) {
      const messages = this.adapter.closeMessages();
      // A provider with a close handshake gets time to confirm and report usage; the others end with the socket.
      this.closeTimer = setTimeout(() => { this.provider.terminate(); this.complete(); }, messages.length ? 15000 : 2000);
      if (messages.length) for (const message of messages) this.provider.send(JSON.stringify(message)); else this.provider.close();
    } else { this.provider?.terminate(); this.complete(); }
    return this.done;
  }
  complete() {
    if (this.completed) return this.done;
    this.advice?.close(); clearTimeout(this.adviceTimer);
    this.cancelTools();
    this.config.transfer?.words(this, true); // a provider that closed its own socket never went through close()
    this.completed = true; clearTimeout(this.noteAwaiting?.timer); this.handedOver('closed'); clearTimeout(this.startTimer); clearTimeout(this.duration); clearInterval(this.idle); clearTimeout(this.closeTimer); clearInterval(this.ringing);
    clearTimeout(this.inputFlush); clearTimeout(this.greetingTimer); clearTimeout(this.greetingBound); clearTimeout(this.silentAnswer); clearTimeout(this.openerTimer); clearInterval(this.ambienceTick);
    // A provider with no close handshake may still have reported usage along the way.
    if (this.stats.usage === undefined && this.adapter.usage !== undefined) this.stats.usage = this.adapter.usage;
    if (this.twilio.readyState === WebSocket.OPEN) this.twilio.close();
    Object.assign(this.stats, this.transcript.receipt()); // what was said, kept with the receipt
    Promise.resolve().then(() => this.finish(this.stats)).catch(() => {
      this.stats.receiptError = true;
      console.error('Phone call receipt could not be persisted');
    }).finally(() => this.resolveDone(this.stats));
    return this.done;
  }
}

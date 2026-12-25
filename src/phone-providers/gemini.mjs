import {toolDefinitions} from '../phone-tools.mjs';
import {words} from './transcript.mjs';
import {connected} from './connected.mjs';
import {geminiParameters} from './gemini-schema.mjs';
import {ulawToPcm, pcmToUlaw, pcmBytes, pcmFromBytes, Downsampler, Framer} from './g711.mjs';

// Gemini Live (BidiGenerateContent). It takes 16-bit PCM and answers with 16-bit PCM (24 kHz), never G.711, so the adapter converts
// both ways. The caller goes in at the phone's own 8 kHz, as Google advises for Gemini 4 Live's phone-tuned activity detection (short
// replies, barge-in): upsampled to 16 kHz, a real phone's short "Hello?" and "Who is this?" went unheard (lab calls, 2026-12-11), though
// a synthetic scripted caller was answered faster. The API key travels in the URL (the documented form): it must never reach a log or an error text.
const SOCKET_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

// The line's language as the BCP-47 code Gemini conditions its speech on; a US caller gets US speech.
const LANGUAGE_CODES = {en: 'en-US', es: 'es-US'};

// Gemini rejects JSON Schema keywords it does not know; a tool without parameters declares none.
const declaration = (tool, model) => {
  const {name, description, parameters} = tool;
  const schema = geminiParameters(parameters ?? {});
  // Gemini Live calls tools without waiting unless told to; the 3.8 thinking variant only supports that mode.
  return {name, description, ...(Object.keys(schema.properties ?? {}).length ? {parameters: schema} : {}),
    ...(model.endsWith('-extended-thinking') ? {} : {behavior: 'BLOCKING'})};
};

export class GeminiAdapter {
  static id = 'gemini';
  // Characters a session takes: `instructions` for a line's instruction files joined or a call's brief, `session` for the whole starting
  // text (the instructions with a brief or a caller context). A property of this provider's model, never of a persona.
  // Gemini Live takes a 128K-token context; the old 13,500 / 16,000 cap came from OpenAI GPT-Live and broke live lines when conduct.md grew.
  static limits = {instructions: 100000, session: 120000};
  static label = 'Gemini';
  // gemini-4-live (2026-12-02) runs at its default MINIMAL thinking, the only level that keeps BLOCKING tools and turnComplete.
  static models = ['gemini-3.8-live', 'gemini-3.8-live-extended-thinking', 'gemini-4-live'];
  static defaultModel = 'gemini-3.8-live';
  static defaultVoice = 'Kore';
  // Google issues two key shapes: the classic AIza... and the newer AQ.... (the one Quarre's production key has).
  static keyPattern = /^(AIza[A-Za-z0-9_-]{30,60}|AQ\.[A-Za-z0-9_.-]{30,100})$/;
  static confirmsClose = false;
  static audioMeansSpeech = true;
  // Its caller transcript arrives seconds after the words (5 s on a lab call): the bridge reads the caller's voice instead.
  static lateTranscripts = true;
  static supportsTools() { return true; }

  constructor(config) {
    this.config = config;
    this.framer = new Framer(); this.downsamplers = new Map(); this.carry = Buffer.alloc(0);
    this.reply = 0; // each reply's number: the bridge mutes one by it (see `mute`)
  }

  connection() { return {url: `${SOCKET_URL}?key=${encodeURIComponent(this.config.apiKey)}`, headers: {}}; }
  start() {
    const c = this.config;
    return [{setup: {model: `models/${c.model}`,
      generationConfig: {responseModalities: ['AUDIO'], speechConfig: {languageCode: LANGUAGE_CODES[c.language ?? 'en'] ?? c.language, voiceConfig: {prebuiltVoiceConfig: {voiceName: c.voice}}},
        // The thinking variant refuses a session without a level (close 1007); the plain model refuses one with it.
        ...(c.model.endsWith('-extended-thinking') ? {thinkingConfig: {thinkingLevel: c.thinking ?? 'low'}} : {})},
      systemInstruction: {parts: [{text: c.instructions}]},
      // Default VAD misses short telephony pickups ("Hello?" went unanswered on 4 of 6 live outbound calls until NUDGE_MS fired at 2.5 s).
      realtimeInputConfig: {automaticActivityDetection: {
        startOfSpeechSensitivity: 'START_SENSITIVITY_HIGH',
        endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
        silenceDurationMs: 400,
      }},
      ...(c.tools === false ? {} : {tools: [{functionDeclarations: toolDefinitions(c).map(tool => declaration(tool, c.model))}]}),
      // Transcripts of both sides are what the idle hang-up and the receipt use to tell who is speaking.
      inputAudioTranscription: {}, outputAudioTranscription: {}}}];
  }
  // Gemini answers turns only: the greeting is a turn that says the call connected, so the model speaks first.
  greet({placed = false} = {}) { return [{clientContent: {turns: [{role: 'user', parts: [{text: connected(placed)}]}], turnComplete: true}}]; }
  // Told to speak when the line went silent: after the caller's voice (phone-audio.mjs, NUDGE_MS), or after its greeting (`opening`,
  // OPENING_QUIET_MS), where the caller may have spoken over it.
  nudge({opening = false} = {}) {
    const text = opening ? '(The line has been quiet since you last spoke. If the caller said something, answer it; if not, say one short line so they know someone is here.)' : '(Answer what the caller just said.)';
    return [{clientContent: {turns: [{role: 'user', parts: [{text}]}], turnComplete: true}}];
  }
  // A note to the model from the call itself (a transfer's outcome, the handover sentence): a user turn it answers, kept out of the
  // transcript. Gemini takes a turn sent while it speaks as an interruption, so nothing is sent while a reply is in flight (an empty
  // answer: the bridge asks again shortly). The next reply to begin is the model taking it.
  injectNote(text) {
    if (this.responding) return [];
    this.noteText = text; this.noteSent = true;
    return [{clientContent: {turns: [{role: 'user', parts: [{text: `(${text})`}]}], turnComplete: true}}];
  }
  audioIn(payload) {
    const samples = ulawToPcm(Buffer.from(payload, 'base64'));
    return [{realtimeInput: {audio: {data: pcmBytes(samples).toString('base64'), mimeType: 'audio/pcm;rate=8000'}}}];
  }
  // PCM from the model (the sample rate is in its MIME type) down to 8 kHz mu-law in whole 20 ms frames.
  audioOut(part) {
    const rate = Number(/rate=(\d+)/.exec(part.mimeType ?? '')?.[1] ?? 24000);
    let down = this.downsamplers.get(rate);
    if (!down) { try { down = new Downsampler(rate); } catch { return null; } this.downsamplers.set(rate, down); }
    const {samples, carry} = pcmFromBytes(Buffer.from(part.data, 'base64'), this.carry); this.carry = carry;
    return this.framer.push(pcmToUlaw(down.push(samples)));
  }
  interrupt() { this.framer.reset(); this.carry = Buffer.alloc(0); for (const down of this.downsamplers.values()) down.reset(); }
  parse(message) {
    const items = [];
    if (message.setupComplete) items.push({type: 'ready', id: undefined});
    if (message.usageMetadata) this.usage = message.usageMetadata;
    const content = message.serverContent;
    if (content) {
      if (content.interrupted) { this.interrupt(); this.responding = false; items.push({type: 'interrupted'}); }
      // A reply begins: the first after a note is the model taking it (it comes before the reply's words, which the handover waits for).
      if (!this.responding && (content.modelTurn || content.outputTranscription)) {
        this.responding = true; this.reply += 1;
        if (this.noteSent) { this.noteSent = false; items.push({type: 'note_heard', text: this.noteText}); }
      }
      if (content.inputTranscription) items.push({type: 'speech', who: 'caller', delta: words(content.inputTranscription.text)});
      if (content.outputTranscription) items.push({type: 'speech', who: 'model', response: this.reply, delta: words(content.outputTranscription.text)});
      for (const part of content.modelTurn?.parts ?? []) {
        if (typeof part.inlineData?.data !== 'string' || !String(part.inlineData.mimeType).startsWith('audio/pcm')) continue;
        if (part.inlineData.data.length > 1000000) { items.push({type: 'fatal', reason: 'invalid_provider_audio'}); continue; }
        if (this.muted === this.reply) continue;
        const audio = this.audioOut(part.inlineData);
        if (audio === null) items.push({type: 'fatal', reason: 'unsupported_provider_audio'});
        else if (audio.length) items.push({type: 'audio', audio: audio.toString('base64')});
      }
      // The reply's audio has all been sent (Twilio may still be playing it): a handover reply moves the caller once it has played.
      if (content.turnComplete) {
        for (const down of this.downsamplers.values()) down.reset(); const tail = this.framer.flush(); if (tail.length) items.push({type: 'audio', audio: tail.toString('base64')});
        this.responding = false; items.push({type: 'audio_done'});
      }
    }
    for (const call of message.toolCall?.functionCalls ?? []) items.push({type: 'tool', id: call.id, name: call.name, args: call.args});
    if (message.goAway) items.push({type: 'fatal', reason: 'provider_go_away'});
    return items;
  }
  // Drop the rest of a reply's audio (it spoke a tool's name, see `muteToolSpeech`); its tool call still arrives. Gemini 4 Live said
  // "end_call" aloud on a placed call to a phone menu (CAff8928, 2026-12-15: "Call end." was heard) instead of calling it.
  mute(response) { if (response) this.muted = response; }
  // A final tool (end_call) gets no answer: with one, the model narrates it ("The call has ended") after its goodbye.
  toolResult(id, name, output, {final = false} = {}) {
    return final ? [] : [{toolResponse: {functionResponses: [{id, name, response: {result: output}}]}}];
  }
  // No close handshake: closing the socket ends the session. The last usage the model reported stands in for final usage.
  closeMessages() { return []; }
}

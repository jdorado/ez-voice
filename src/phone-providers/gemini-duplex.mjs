import {toolDefinitions} from '../phone-tools.mjs';
import {words} from './transcript.mjs';
import {connected} from './connected.mjs';
import {geminiParameters} from './gemini-schema.mjs';
import {GeminiAdapter} from './gemini.mjs';
import {ulawToPcm, pcmToUlaw, pcmBytes, pcmFromBytes, Upsampler, Downsampler, Framer} from './g711.mjs';

// Gemini Live Duplex (2026-12-16): one model that listens while it talks, on Google's Live Interactions socket (v1beta), not the
// BidiGenerateContent one of gemini.mjs. Google documents the events' fields but no raw frames; these were read from a real session
// (2026-12-23). Audio runs nonstop both ways, silence included: 16 kHz PCM in (it takes no 8 kHz), 24 kHz PCM out at about real time.
// The model owns turn-taking: there are no turn, voice-activity or interruption events, and a caller who talks over it is answered by
// it going quiet, so nothing is cleared at Twilio. It takes no text once the session has begun: what other providers are told in a turn
// (the call connected, a nudge, a transfer's outcome) can only be said in the instructions, so it has no greet, nudge or injectNote.
const SOCKET_URL = 'wss://generativelanguage.googleapis.com/v1beta/interactions/live';
// Said once for every line, as for GPT-Live (openai.mjs): the model talks while it decides on a tool, and without this it said a goodbye
// and stayed on the line, or told the caller it was "updating your file" with no such tool (lab calls, 2026-12-23).
const TOOL_USE = 'Only a function call does anything; words do not. Hanging up is the end_call function: call it in the same turn as your goodbye, since a goodbye without it leaves the line open. Never tell the caller you are checking, recording or changing something unless you are calling a function that does it.';
const INPUT_MIME = 'audio/pcm;rate=16000', OUTPUT_RATE = 24000;

export class GeminiDuplexAdapter {
  static id = 'gemini-duplex';
  // The model's context is 1M tokens; the sizes gemini.mjs runs with are kept, larger ones are not measured.
  static limits = GeminiAdapter.limits;
  static label = 'Gemini';
  static models = ['gemini-live-duplex-1'];
  static defaultModel = 'gemini-live-duplex-1';
  static defaultVoice = 'Fola';
  static thinkingLevels = {'gemini-live-duplex-1': ['low', 'medium', 'high']};
  static keyPattern = GeminiAdapter.keyPattern;
  static confirmsClose = false;
  static audioMeansSpeech = false; // silence is streamed too
  static supportsTools() { return true; }

  constructor(config) {
    this.config = config;
    this.up = new Upsampler(); this.down = new Downsampler(OUTPUT_RATE); this.framer = new Framer(); this.carry = Buffer.alloc(0);
  }

  connection() { return {url: SOCKET_URL, headers: {'x-goog-api-key': this.config.apiKey}}; }
  start() {
    const c = this.config, placed = c.call?.direction === 'out';
    return [{event_type: 'interaction.create', model: c.model, store: false,
      system_instruction: `${c.instructions}${c.tools === false ? '' : `\n\n${TOOL_USE}`}\n\n${placed ? `When the line answers: ${connected('hello')} If nobody has spoken after about three seconds: ${connected(true)}` : connected(false)}`,
      ...(c.tools === false ? {} : {tools: toolDefinitions(c).map(({name, description, parameters}) => ({type: 'function', name, description, parameters: geminiParameters(parameters ?? {type: 'object', properties: {}})}))}),
      generation_config: {thinking_level: c.thinking ?? 'low', speech_config: [{voice: c.voice, language: c.language === 'es' ? 'es-US' : 'en-US'}], audio_config: {input_stream: INPUT_MIME}}}];
  }
  greet() { return []; }
  audioIn(payload) {
    return [{event_type: 'input.audio.append', data: pcmBytes(this.up.push(ulawToPcm(Buffer.from(payload, 'base64')))).toString('base64')}];
  }
  parse(event) {
    switch (event.event_type) {
      case 'interaction.created': return [{type: 'ready', id: event.interaction_id}];
      case 'output.audio.start': return event.mime_type === `audio/pcm;rate=${OUTPUT_RATE}` ? [] : [{type: 'fatal', reason: 'unsupported_provider_audio'}];
      case 'output.audio.append': {
        if (typeof event.data !== 'string' || event.data.length > 1000000) return [{type: 'fatal', reason: 'invalid_provider_audio'}];
        const {samples, carry} = pcmFromBytes(Buffer.from(event.data, 'base64'), this.carry); this.carry = carry;
        const audio = this.framer.push(pcmToUlaw(this.down.push(samples)));
        return audio.length ? [{type: 'audio', audio: audio.toString('base64')}] : [];
      }
      // Both sides' words as they are said, overlapping when both talk.
      case 'output.transcript.delta':
        return event.transcription_type === 'interim' ? [] : [{type: 'speech', who: event.source === 'user' || this.callerTranscript === event.transcript_id ? 'caller' : 'model', delta: words(event.text)}];
      case 'output.transcript.start': if (event.source === 'user') this.callerTranscript = event.transcript_id; return [];
      case 'function_call': return [{type: 'tool', id: event.call_id, name: event.name, args: event.arguments}];
      case 'interaction.status_update': if (event.usage) this.usage = event.usage; return [];
      case 'interaction.requires_reconnection': return [{type: 'fatal', reason: 'provider_go_away'}];
      case 'error': return [{type: 'error', code: typeof event.error?.code === 'string' ? event.error.code.slice(0, 100) : 'provider_error'}];
      default: return [];
    }
  }
  // end_call gets no answer, so the model does not narrate it. Any other tool does, a key press too: left waiting, the model fills in.
  toolResult(id, name, output) {
    return name === 'end_call' ? [] : [{event_type: 'function_result', call_id: id, name, is_error: false, result: output}];
  }
  // The server closes the socket on this; a socket that only drops keeps the session, and one of the key's few concurrent places, for 60 s.
  closeMessages() { return [{event_type: 'interaction.complete'}]; }
}

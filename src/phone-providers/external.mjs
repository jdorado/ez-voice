import {toolDefinitions} from '../phone-tools.mjs';
import {words} from './transcript.mjs';

// An external speech pipeline behind a WebSocket (such as a Pipecat container on the same host or private network). PhoneAudio
// owns Twilio, recordings, caller context, tools and receipts; the external service owns STT, LLM, TTS, turn-taking and audio
// mixing, exchanging 8 kHz G.711 mu-law frames and normalized turn/tool events over JSON messages.
export class ExternalAdapter {
  static id = 'external';
  static limits = {instructions: 100000, session: 120000};
  static label = 'External';
  static models = ['external'];
  static defaultModel = 'external';
  static defaultVoice = 'default';
  static keyPattern = /^[A-Za-z0-9._-]{16,128}$/;
  static confirmsClose = true;
  // External pipelines may mix continuous room tone/ambience into outbound audio, so speech events — not raw audio energy — say
  // when the model is speaking for idle hang-up.
  static audioMeansSpeech = false;
  // External pipelines run their own hello/silence gate on incoming frames: drop silenced ringback frames while the far end still rings
  // instead of feeding silence that would trip that gate into speaking before anyone answers.
  static dropRingback = true;
  static supportsTools() { return true; }

  constructor(config) { this.config = config; }

  connection() {
    return {url: this.config.url, headers: {Authorization: `Bearer ${this.config.apiKey}`}};
  }

  start() {
    const c = this.config;
    return [{
      type: 'start',
      call: c.call ?? null,
      voice: c.voice,
      model: c.model,
      language: c.language ?? 'en',
      instructions: c.instructions,
      ...(c.brief !== undefined && {brief: c.brief}),
      ...(c.callerContext !== undefined && {callerContext: c.callerContext}),
      ...(c.tools === false ? {} : {tools: toolDefinitions(c)}),
    }];
  }

  greet({bounded, placed} = {}) {
    return [{type: 'greet', bounded: Boolean(bounded), placed: Boolean(placed)}];
  }

  ringing() { return [{type: 'ringing'}]; }

  audioIn(payload) { return [{type: 'audio', audio: payload}]; }

  parse(message) {
    if (!message || typeof message !== 'object') return [];
    switch (message.type) {
      case 'ready':
        return [{type: 'ready', id: typeof message.id === 'string' && message.id.length <= 128 ? message.id : undefined}];
      case 'audio':
        return typeof message.audio === 'string' ? [{type: 'audio', audio: message.audio}] : [];
      case 'speech': {
        if (message.who !== 'caller' && message.who !== 'model') return [];
        const text = words(message.text), delta = words(message.delta);
        const start = Boolean(message.start), stop = Boolean(message.stop);
        if (text === undefined && delta === undefined && !start && !stop) return [];
        return [{type: 'speech', who: message.who, ...(text !== undefined && {text}), ...(delta !== undefined && {delta}), ...(start && {start: true}), ...(stop && {stop: true})}];
      }
      case 'interrupted':
        return [{type: 'interrupted'}];
      case 'tool':
        return typeof message.id === 'string' && typeof message.name === 'string'
          ? [{type: 'tool', id: message.id, name: message.name, args: message.args ?? {}}]
          : [];
      case 'closed':
        return [{type: 'closed', reason: typeof message.reason === 'string' && message.reason.length <= 64 ? message.reason : undefined, usage: message.usage}];
      case 'warning':
        return [{type: 'warning', code: typeof message.code === 'string' && message.code.length <= 64 ? message.code : 'external_warning'}];
      case 'error':
        return [{type: 'error', code: typeof message.code === 'string' && message.code.length <= 64 ? message.code : 'external_error'}];
      default:
        return [];
    }
  }

  toolResult(id, name, output, {final} = {}) {
    return [{type: 'tool_result', id, name, output, final: Boolean(final)}];
  }

  closeMessages() { return [{type: 'close'}]; }
}

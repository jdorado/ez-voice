import {connected} from './connected.mjs';
import {toolDefinitions} from '../phone-tools.mjs';
import {words} from './transcript.mjs';
import {geminiParameters} from './gemini-schema.mjs';

// Deepgram owns the cascaded speech session and turn detection. This adapter only translates
// its wire protocol; the existing bridge still owns admission, installed tools and cancellation.
const SOCKET_URL = 'wss://agent.deepgram.com/v1/agent/converse';
// Upstream descriptions can contain request content and credentials. Retain only
// known categories/statuses, never the description or arbitrary provider fields.
function diagnostic(event) {
  const description = typeof event.description === 'string' ? event.description.slice(0, 16000) : '';
  const status = description.match(/(?:status(?:_code)?[\s"':=]*|HTTP\D{0,5})([45]\d\d)\b/i)?.[1];
  const categories = [
    ['invalid_key', /API_KEY_INVALID|invalid.{0,20}api.?key|api.?key.{0,20}(invalid|expired)/i],
    ['quota', /RESOURCE_EXHAUSTED|quota|rate.?limit/i],
    ['permission', /PERMISSION_DENIED|permission|unauthorized|authentication/i],
    ['model_unavailable', /NOT_FOUND|model.{0,60}(not found|not supported|not available)/i],
    ['invalid_arguments', /INVALID_ARGUMENT|invalid json|unknown name|invalid schema/i],
    ['missing_tts_key', /xi-api-key/i],
    ['invalid_endpoint', /endpoint|hostname|domain|\bURL\b/i],
  ];
  const category = categories.find(([, pattern]) => pattern.test(description))?.[0];
  const endpointHints = event.code === 'INVALID_SETTINGS' ? ['https', 'wss', 'api.elevenlabs.io', 'multi-stream-input', 'text-to-speech', 'hostname', 'domain', 'host', 'path', 'xi-api-key', 'url', 'endpoint', 'not allowed', 'must', 'required', 'unsupported', 'start', 'scheme', 'protocol', 'voice', 'match', 'invalid'].filter(word => description.toLowerCase().includes(word)) : [];
  return {code: typeof event.code === 'string' && /^[A-Z0-9_]{1,100}$/.test(event.code) ? event.code : 'PROVIDER_ERROR',
    ...(status && {upstreamStatus: Number(status)}), ...(category && {category}), ...(endpointHints.length && {endpointHints})};
}

export class DeepgramAdapter {
  static id = 'deepgram';
  // Characters a session takes: `instructions` for a line's instruction files joined or a call's brief, `session` for the whole starting
  // text (the instructions with a brief or a caller context). A property of this provider's model, never of a persona.
  // The managed agent's prompt goes to Google's Gemini through `think`, which takes far more; 16,000 characters at session start was
  // verified and stays until a larger size is measured on the phone path.
  static limits = {instructions: 13500, session: 16000};
  static label = 'Deepgram';
  // gemini-3.5-flash-lite answers in about 0.9 s a request and has no thinking to configure (a `thinking` level is refused for it).
  // gemini-3.6-flash at `low` starts answering in about 1.5 s against 3.8 Flash's 2.6 to 2.8 s and followed a scripted opener as well (6
  // of 6) with the same coherence in Quarre's text bench (2026-11-17).
  static models = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'];
  static defaultModel = 'gemini-3.8-flash';
  // How long the model may think before it answers, which is delay on a phone line: gemini-3.8-flash thinks by default (over a
  // thousand thought tokens a turn, 5 to 17 s to a first token) and has no minimal level, but `low` answers in about 2.5 s with
  // the same triage quality (measured). Google rejects a level a model does not take, so levels are admitted per model.
  static thinkingLevels = {'gemini-3.8-flash': ['low', 'medium', 'high'], 'gemini-3.6-flash': ['low', 'medium', 'high']};
  static defaultVoice = 'JBFqnCBsd6RMkjVDRZzb';
  // eleven_v4_turbo speaks only on ElevenLabs' Text-to-Dialogue socket: Deepgram is told Flash v2.5 and the call's speech relay
  // (src/phone-speech.mjs, Dialogue) translates its TTS frames to that socket, so the line hears v4.
  static ttsModels = ['eleven_flash_v2_5', 'eleven_v4_turbo'];
  static defaultTtsModel = 'eleven_flash_v2_5';
  // Flux Multilingual's languages; a line in another language than English listens with it, hinted to that language and English.
  static languages = ['en', 'es', 'fr', 'de', 'hi', 'ru', 'pt', 'ja', 'it', 'nl'];
  static dialogue(model) { return /^eleven_v[34]/.test(model ?? ''); }
  static keyPattern = /^[A-Za-z0-9_-]{20,200}$/;
  static confirmsClose = false;
  static audioMeansSpeech = true;
  static binaryAudio = true;
  static expectsFinalResponse = true;
  static supportsTools() { return true; }

  constructor(config) { this.config = config; this.signatures = new Map(); this.notes = new Set(); }
  // A line with a side coach sends its model requests through the listener's think relay (src/phone-think.mjs), which
  // adds the latest note to that one request and holds the Google key; other lines call Google directly.
  thinkTarget() {
    return {url: `https://generativelanguage.googleapis.com/v1beta/models/${this.config.model}:streamGenerateContent?alt=sse`,
      headers: {'x-goog-api-key': this.config.llmApiKey}};
  }
  // The note joins the caller's latest words in this request only; a request that continues after a tool call goes as it is.
  withAdvice(body, note) {
    const last = Array.isArray(body?.contents) ? body.contents.at(-1) : undefined;
    if (!note || last?.role !== 'user' || !Array.isArray(last.parts) || !last.parts.length || !last.parts.every(p => typeof p?.text === 'string')) return body;
    return {...body, contents: [...body.contents.slice(0, -1), {...last, parts: [...last.parts, {text: note}]}]};
  }
  // A line with a `thinking` level sets it on every language-model request (the relay, src/phone-think.mjs, applies it).
  withThinking(body, level) {
    return {...body, generationConfig: {...body?.generationConfig, thinkingConfig: {...body?.generationConfig?.thinkingConfig, thinkingLevel: level}}};
  }
  speechTarget(query = new URLSearchParams()) {
    const model = this.config.ttsModel ?? DeepgramAdapter.defaultTtsModel;
    const dialogue = DeepgramAdapter.dialogue(model);
    const url = new URL(dialogue ? `wss://api.elevenlabs.io/v1/text-to-dialogue/multi-stream-input?model_id=${model}&output_format=ulaw_8000`
      : `wss://api.elevenlabs.io/v1/text-to-speech/${this.config.voice}/multi-stream-input?model_id=${model}&output_format=ulaw_8000`);
    // Preserve the managed provider's streaming/normalization choices, never its target, model or credentials.
    const allowed = {
      output_format: value => /^(ulaw_8000|alaw_8000|pcm_(8000|16000|22050|24000|44100|48000))$/.test(value),
      ...(!dialogue && {auto_mode: value => ['true', 'false'].includes(value)}),
      sync_alignment: value => ['true', 'false'].includes(value),
      enable_logging: value => ['true', 'false'].includes(value),
      ...(!dialogue && {enable_ssml_parsing: value => ['true', 'false'].includes(value)}),
      language_code: value => /^[a-z]{2}(-[A-Za-z]{2})?$/.test(value),
      apply_text_normalization: value => ['auto', 'on', 'off'].includes(value),
      ...(!dialogue && {inactivity_timeout: value => /^\d{1,3}$/.test(value) && Number(value) >= 1 && Number(value) <= 180}),
      seed: value => /^\d{1,10}$/.test(value) && Number(value) <= 4294967295,
    };
    for (const [key, value] of query) {
      if (!Object.hasOwn(allowed, key)) continue;
      if (query.getAll(key).length !== 1 || !allowed[key](value)) throw Error('Invalid TTS streaming option');
      url.searchParams.set(key, value);
    }
    if (dialogue) url.searchParams.set('sync_alignment', 'true');
    return {url: url.href, headers: {'xi-api-key': this.config.ttsApiKey}};
  }
  connection() { return {url: SOCKET_URL, headers: {Authorization: `Token ${this.config.apiKey}`}}; }
  start() { return []; } // Welcome precedes Settings; SettingsApplied precedes audio.
  settings() {
    const c = this.config;
    if ((c.ttsSpeed !== undefined || c.pronunciations !== undefined || DeepgramAdapter.dialogue(c.ttsModel)) && !c.speech) throw Error('ttsSpeed, pronunciations and a v4 voice require the call-bound speech relay');
    return {type: 'Settings', audio: {
      input: {encoding: 'mulaw', sample_rate: 8000},
      output: {encoding: 'mulaw', sample_rate: 8000, container: 'none'},
    }, agent: {
      // Flux's end of turn: Deepgram accepts eot_threshold 0.5..1 and eot_timeout_ms on the agent's listen provider (probed 2026-11-17).
      listen: {provider: {type: 'deepgram', version: 'v2', ...(!c.language || c.language === 'en' ? {model: 'flux-general-en'} :
        {model: 'flux-general-multi', language_hints: [c.language, 'en']}), ...(c.eotThreshold !== undefined && {eot_threshold: c.eotThreshold}),
        ...(c.eotTimeoutMs !== undefined && {eot_timeout_ms: c.eotTimeoutMs})}},
      // A placed call's pre-rendered opener (phone-opener.mjs) is played by the bridge; the model starts with it already said.
      ...(c.opener && {context: {messages: [{type: 'History', role: 'assistant', content: c.opener}]}}),
      think: {
        provider: {type: 'google'},
        endpoint: c.think ? {url: c.think.url, headers: {authorization: `Bearer ${c.think.token}`}} : this.thinkTarget(),
        prompt: c.instructions,
        ...(c.tools === false ? {} : {functions: toolDefinitions(c).map(({name, description, parameters}) =>
          ({name, description, parameters: geminiParameters(parameters), defer_until_eot: true}))}),
      },
      speak: {provider: {type: 'eleven_labs', model_id: DeepgramAdapter.dialogue(c.ttsModel) ? DeepgramAdapter.defaultTtsModel : c.ttsModel ?? DeepgramAdapter.defaultTtsModel},
        endpoint: c.speech ? {url: c.speech.url, headers: {'xi-api-key': c.speech.token}} :
          {url: `wss://api.elevenlabs.io/v1/text-to-speech/${c.voice}/multi-stream-input`, headers: {'xi-api-key': c.ttsApiKey}}},
    }};
  }
  // A line with a fixed greeting has Deepgram speak it at once (InjectAgentMessage: no language-model request, so the caller hears it
  // in about half a second, not the 3 to 5 s a model-written one takes); otherwise the model is told the call connected and writes it.
  greet({placed = false} = {}) {
    if (this.config.greeting) return [{type: 'InjectAgentMessage', message: this.config.greeting}];
    this.greetingInjected = connected(placed); return [{type: 'InjectUserMessage', content: this.greetingInjected}];
  }
  injectAgentMessage(message) { return [{type: 'InjectAgentMessage', message}]; }
  // A note to the model from the call itself (a transfer's outcome): a user turn it answers, kept out of the transcript like the greeting turn.
  injectNote(text) { const content = `(${text})`; this.notes.add(content); return [{type: 'InjectUserMessage', content}]; }
  audioIn(payload) { return [Buffer.from(payload, 'base64')]; }
  parse(event) {
    if (Buffer.isBuffer(event)) return event.length ? [{type: 'audio', audio: event.toString('base64')}] : [];
    switch (event.type) {
      case 'Welcome':
        if (this.welcomed) return [];
        this.welcomed = true;
        this.id = typeof event.request_id === 'string' ? event.request_id.slice(0, 100) : undefined;
        return [{type: 'send', message: this.settings()}];
      case 'SettingsApplied':
        if (this.ready) return [];
        this.ready = true; return [{type: 'ready', id: this.id}];
      // Deepgram's own split of each reply's wait, in seconds: think (to the model's first words), tts (to the voice's first audio).
      case 'AgentStartedSpeaking': return [{type: 'latency', total: event.total_latency, think: event.ttt_latency, tts: event.tts_latency}];
      // The agent has sent all of its reply's audio (Twilio may still be playing it); no reply ID, so the bridge correlates it itself.
      case 'AgentAudioDone': return [{type: 'audio_done'}];
      case 'UserStartedSpeaking': return [{type: 'speech', who: 'caller', start: true}, {type: 'interrupted'}];
      case 'ConversationText':
        if (this.greetingInjected && event.role === 'user' && event.content === this.greetingInjected) {this.greetingInjected = false; return [];}
        if (event.role === 'user' && this.notes.delete(event.content)) return [{type: 'note_heard', text: event.content.slice(1, -1)}];
        return ['user', 'assistant'].includes(event.role) && typeof event.content === 'string'
          ? [{type: 'speech', who: event.role === 'user' ? 'caller' : 'model',
            ...(event.role === 'user' ? {text: words(event.content)} : {delta: words(event.content)})}] : [];
      case 'FunctionCallRequest': {
        if (!Array.isArray(event.functions)) return [{type: 'fatal', reason: 'invalid_provider_event'}];
        const items = [];
        for (const call of event.functions) {
          if (call?.client_side !== true) continue;
          if (typeof call.id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(call.id)) continue;
          if (this.signatures.size >= 64) return [{type: 'fatal', reason: 'provider_tool_limit'}];
          if (call.thought_signature !== undefined) {
            if (typeof call.thought_signature !== 'string' || call.thought_signature.length > 65536)
              return [{type: 'fatal', reason: 'invalid_provider_event'}];
            this.signatures.set(call.id, call.thought_signature);
          }
          items.push({type: 'tool', id: call.id, name: call.name, args: call.arguments});
        }
        return items;
      }
      case 'FunctionCallCancelled':
        return (Array.isArray(event.functions) ? event.functions : []).flatMap(call => {
          if (typeof call?.id !== 'string') return [];
          this.signatures.delete(call.id); return [{type: 'cancelled', id: call.id}];
        });
      // Deepgram does not inject a message while somebody is speaking: the greeting asked for then is refused. Receipt only.
      case 'InjectionRefused': return [{type: 'warning', code: 'injection_refused'}];
      case 'Warning': return [{type: 'warning', ...diagnostic(event)}];
      case 'Error': return [{type: 'warning', ...diagnostic(event)}, {type: 'error', code: diagnostic(event).code}];
      default: return [];
    }
  }
  toolResult(id, name, output, {final = false} = {}) {
    const signature = this.signatures.get(id); this.signatures.delete(id);
    // Every admitted client-side function needs a response, including end_call, so
    // the managed agent can produce its final words. Cancelled calls get no response.
    if (output?.status === 'cancelled') return [];
    return [{type: 'FunctionCallResponse', id, name, content: JSON.stringify(output),
      ...(signature ? {thought_signature: signature} : {})}];
  }
  closeMessages() { this.signatures.clear(); return []; }
}

# Changelog

## Unreleased

- New provider `gemini-duplex`: Gemini Live Duplex 1 (`gemini-live-duplex-1`, preview), full duplex speech to speech on Google's Live
  Interactions socket. No live transfer, voicemail screen or side coach on it: it takes no text during a call.
- A provider that streams silence no longer keeps an early burst queued at Twilio for the whole call: silence is dropped while more than
  160 ms waits (Duplex lab calls, 2026-12-23: a steady 2.0 s reply gap on some calls became 1.1 s).
- An outbound request whose creation Twilio never confirmed settles by itself: the service finds the call Twilio created for it (by the
  request's own answer URL in Twilio's log of the call), or records `rejected` once the longest possible call would be over and Twilio has none. It stayed `uncertain`
  for good, took one of `maxCalls` and kept the listener from ever being idle (Quarre, 2026-12-17 to 12-21). Pending calls are read
  again every minute while the service runs, so a lost final callback no longer holds the line either, and a Twilio that is slow or cannot
  be read at start no longer keeps the service from answering. Nothing is ever redialed.
- A line may name `inboundInstructionsFiles`: the files a call it receives starts with, in place of `instructionsFiles`. One set for
  both jobs made a line answer people who rang with its sales opening (Quarre, 2026-12-16). Without it nothing changes.
- The backend's answer to the caller-context question may say `transfer: false`: that call's model gets no `transfer_call`. Told only
  in words that nobody was free, a model offered the transfer anyway.
- A transfer that fails no longer tells the model the colleague "was pulled into another call", which it repeated to callers.
- An `external` line may carry a `standby`: the listener asks the pipeline before each call whether it can speak (`GET /available`) and
  opens the call on the standby's provider when it does not clearly say yes. `label` names a line's settings on the receipt. Seven of
  Quarre's lines answered in silence for hours when their pipeline's speech quota ran out (2026-12-16).

- A placed call on a Gemini line opens as soon as the callee's hello ends (250 ms of voice, 400 ms of quiet): the model is told
  it placed the call and the line just answered, a person to open the call, a recording or a call gate to handle as its
  instructions say (a gate's "Press any key to continue." first drew "Hi, is this Catherine?"). Before, Gemini 4 Live's own turn detection let a short "Hello?" wait for the
  2.5 s nudge on 18 of 33 placed calls (a median 3.8 s from the hello to the first word; 10 owners hung up within 10 s) and once
  greeted an owner it had called with "Thanks for calling back" (Quarre, 2026-12-11 to 12-16). Receipt: `helloAnswer`.

- A connect's claim answer may name `callerId` (E.164): the party is dialed from that number instead of `--from`, so a
  person with their own number (Quarre's Milan) shows it to the owner while the line's schedule still places the connect. Kept
  with the request, so a restart keeps it.

- A live transfer, a pass and `phone connect` ring the person's app, not their phone. The backend's claim (and a poll's `ring` or
  `pass`) names a Twilio Voice SDK identity and the string parameters its ring carries (`{client, parameters}` in place of
  `{number, caller_id}`); the listener rings `client:<identity>` with them as the call's custom parameters, from the call's line,
  and the person's Answer joins: the whisper and "Press 1 to join." are gone (`/transfer/answer` replaces `/transfer/whisper` and
  `/transfer/confirm`). A connect's whisper goes to the backend with its claim, for the ring. Quarre's people missed calls and
  owners' callbacks between a cell that rang and texts that read like missed calls (2026-12-14); their calls are taken in the app.

- A person who picks up after the ring is heard at once. A rising "Hello?" put a frame or two on a ring frequency, which ended the
  voice the ringing line was waiting for, so the hello was dropped and the model greeted 3.6 s later as if the line were silent (lab
  call, 2026-12-13). Inside a voice a tone frame now counts as the voice unless it runs 400 ms; a voice needs 160 ms (was 200) with
  quiet gaps up to 100 ms (was 60). Replayed, that call's hello now reaches the model 10.1 s in, when it was said.

- A placed call whose far end still rings is no longer opened or answered. The tone test alone missed the edge of every ringback
  burst (a frame part tone, part silence), which still set off the silence nudge six times in 36 s when the 77 s call of
  2026-12-11 was replayed. Now 400 ms of tone marks the line as ringing for 6.5 s: the provider hears silence, the opening waits,
  only 200 ms of voice ends it (held back, then sent as it was), and a call still ringing 30 s after its stream began closes with
  reason `ringback`. Replayed, that call sent the model no turn and closed at 30 s; seven real conversations replayed through the
  same line reached the model as before.

- A call-progress tone is no longer taken for the caller's voice. On Gemini lines a far end that played ringback for 77 s had
  every burst nudged as caller speech, and the model invented a conversation, once with an opt-out (live calls, 2026-12-11). A
  frame that puts 0.7 or more of its energy on a tone pair (ringback, busy, dial, 400 + 450, 425 Hz) now counts as silence for the
  silence nudge, the opener's hello and barge-in (`voiceLevel`); on those recordings tones scored 1.0 or more, callers' speech
  0.13 to 0.25 (median). A placed call answered in silence is now opened ("You placed this call ... open the call") rather than
  told to "answer it", which drew "How can I help?" from v25 on calls we made.

- Gemini Live lines now take a live transfer: with a `transferBinding` the model gets `transfer_call`, and the transfer's outcome
  (the colleague joined, missed or cannot join) reaches it as a user turn sent between replies, since one sent while it speaks
  interrupts it. The handover sentence plays before the caller is moved, as on Deepgram and ElevenLabs. Quarre's v25 (Gemini 4 Live)
  had no live desk without it.

- Deepgram: `cache: true` puts the call's fixed prefix (instructions and tools) into a Gemini context cache through the think relay.
  The first request goes whole and starts the cache; later ones name it (on gemini-3.5-flash-lite a 2.7K-token call prompt was 2,707
  of 2,710 tokens cached, first token 0.43 to 0.50 s against 0.45 to 0.69 s). The cache lives maxCallSeconds plus a minute. A side
  coach's note may now be 6,000 characters (was 3,000): Quarre's director notes run about 3,300 and were dropped as `unavailable`. An
  `unavailable` advice receipt now says why: the coach's `reason`, or the invocation's `error`.

- ElevenLabs Realtime: a line with `skipVoicemail` now opens its session while the phone rings like any other (the screen needs no
  relay); live v20 calls started 1.7 s (p90 3.5 s) after the answer, so callees said "Hello?" twice. A reply that speaks a tool name ("end_call()") loses the rest of its audio and Twilio's queue is cleared,
  while its tool call still runs (`mutedToolSpeech` on the receipt). `keypad: true` gives the model `press_key({digits})`, played as
  in-band touch tones, for call gates such as "press any key to continue" (`keys` on the receipt).

- A v4 (Text-to-Dialogue) speech socket no longer ends the call when the model's first words come later than 20 s into it. ElevenLabs
  closes a Dialogue socket that has had no first message in 20 s (1008); the relay now retires an unused socket at 15 s and the first
  reply dials a new one, so a screener's greeting or a callee who talks on does not cost the call (`tts_connection_failed` at about
  21 s, no model speech). The receipt's `tts` adds `redials` (a new socket dialed after one was retired) and, when the upstream ends
  the call, `upstream` (its close code or HTTP status).

- ElevenLabs Realtime lines take live transfer (`transfer_call`; the call's notes reach the model as a user turn, asked again while a
  reply is in flight) and `skipVoicemail` (the callee's first transcribed turn is screened; a mailbox greeting closes the call
  `voicemail`). A session warmed at the dial declares `transfer_call` like any other.

- Live transfer: a person on a joined or taken call can pass it. The backend answers the claim's poll `pass` with another person
  it claimed; they are rung ("call for you, press 1") and on 1 join the same room, no handover and nobody moved. The first person
  stays until they hang up; the owner stays with whoever is left.

- Live transfer (`transferBinding {url, token, deadlineMs}`, Deepgram lines): the model's `transfer_call({whisper})` returns at
  once; the operator's backend claims a person, Twilio rings them ("Quarre call for you. Press 1 to join."; the whisper is the brief on their panel), and only after the 1 and
  the model's handover sentence is the caller redirected into the person's conference (a redirect drops the media stream). The
  call ends `transferred` with `transfer {person, personCallSid, at}` on its receipt and `call-status`. Refused, unanswered and
  declined attempts reach the model as a note; a caller who hangs up while the person rings cancels that call. The backend gets
  claim, joined and one release per claim. `phone connect` rings a person, then dials a party on their 1 (exit 3 when refused).
  One person can hold several owners: a `queued` claim waits with the model while it is polled (`ring`, `take` with the current
  owner on hold, `drop`), a held owner's `back` and the person's `<Dial>` action (`after`) bring them back, and a release's `end`
  lists owner calls to hang up. Each call's words stream to the backend (`words`: the last 40 turns, at most one POST per 1.5 s, a
  final one with `ended: true`) for the person's live panel.

- A placed call's opener can name the callee: an opener file of two lines is a template (`{name}`, then the fallback), filled from the brief's `CONTACT FIRST NAME:` line and rendered at the dial.
- Deepgram lines take the ElevenLabs v4 Turbo voice (`ttsModel: eleven_v4_turbo`). v4 speaks only on ElevenLabs' Text-to-Dialogue
  socket, so Deepgram is told Flash v2.5 and the call's speech relay translates its TTS frames to that socket (the voice registered
  per context, text as `inputs`) and the replies back, character timings included (Deepgram plays nothing without them). v4 takes
  no speed: a v4 line speaks at the voice's own pace. Lab: replies 1.5 to 2.0 s, as on Flash v2.5.

- Deepgram lines in another language than English (`language`: es, fr, de, hi, ru, pt, ja, it, nl) listen with Flux Multilingual
  (`flux-general-multi`), hinted to that language and English, so a Spanish line follows an owner who switches.

- A placed call's first line is its own setting, `openerFile` (or inline `opener`), on Deepgram and ElevenLabs Realtime lines; `greetingFile` stays
  the greeting of a call a Deepgram line answers. ElevenLabs Realtime lines take the pre-rendered opener too: played when the
  callee's hello ends, and added to the session as an assistant message (`output_text`), so the model goes on from it. A session
  pre-opened at the dial carries the opener too.

- `ambienceDb` (any provider, -60..-30 dBFS): a quiet synthetic office (1/f room tone and soft keyboard clicks, no voices, a 20 s
  loop) mixed under the voice and played in its pauses, ported from Quarre's phone bench (its level there: -46). It hides the hard
  onset and offset of synthetic speech and the dead line between replies; no 20 ms frame of it reaches speech level.

- Deepgram receipts keep the provider's split of each reply's wait (`replyLatency`: `totalMs`, `thinkMs` to the model's first words,
  `ttsMs` to the voice's first audio), from `AgentStartedSpeaking`.

- Deepgram lines: a placed call's opener (`openerFile`) is pre-rendered. It is rendered once per voice, model, speed and text in
  the line's ElevenLabs voice, played to Twilio as soon as the callee's hello ends (250 ms of voice at speaking level, then 400 ms of quiet; a pickup click is not a hello) or after
  3 s of silence, and the session starts with it in its history (`agent.context.messages`). The provider hears silence until the
  opener and its echo have passed, so it never answers the hello itself. The model-written greeting took 2 to 3 s after the hello.
  Receipts: `openerOn` (hello or silence), `openerMs`, `openerWaitMs`, `openerError`. A line with inline instructions gives it inline (`opener`).

- Deepgram lines admit `gemini-3.6-flash` (thinking low, medium or high): first words in about 1.5 s against 2.6 to 2.8 s for 3.8
  Flash at low, with the same instruction-following in Quarre's text bench.

- Deepgram lines take Flux's end of turn as settings: `eotThreshold` (0.5..1, the confidence Flux needs to end the caller's turn) and
  `eotTimeoutMs` (500..10000), passed as the agent's `eot_threshold` and `eot_timeout_ms` (accepted by Deepgram, probed 2026-11-17).
  Unset keeps Deepgram's defaults. A higher threshold waits longer, so a caller pausing mid-sentence is not answered over.

- ElevenLabs turn-taking is the bridge's (`bridgeTurns`). Five live calls (2026-11-16) showed the provider's own barge-in cancelling
  replies on non-speech: clicks, breaths and the model's own voice echoed back by the callee's handset (-39 to -45 dBFS), each followed
  by 6 to 14 s of silence and a restarted greeting. Sessions now take `turn_detection: {type: 'semantic_vad', interrupt_response:
  false}`; the bridge cuts the model off only after 300 ms of caller sound at about -33 dBFS or louder (`response.cancel`, then
  `conversation.item.truncate` to what Twilio had played, so the model continues instead of restarting), suppresses echo (while the
  model's audio plays and 600 ms after, quieter caller sound reaches the provider as silence: fed the echo, the model answered its
  own words). The end of the caller's turn stays the provider's: closing short turns from the bridge (`input_audio_buffer.commit`)
  made the provider commit some turns twice and the model answer twice (lab calls), so it was dropped. Lab (`voice_lab.sh cases`, echo at -20 dB plus clicks):
  14 false cut-offs to 0; clean-line reply gaps 0.58 to 1.51 s to 0.43 to 0.79 s. Receipts: `interruptions` ({atMs, playedMs}),
  `speechOverModel` (provider speech starts the bridge did not take for a barge-in), and `turns`: a timeline of
  replies created and done (with status), their first audio (played or dropped), speech starts and stops, cancels, truncates and commits.
- The silent-answer greeting of a placed call waits for a quiet moment (at most another `silentAnswerMs`): it had started over a
  callee's "This is Dave" that the provider had not yet called speech.

- Inbound greeting: an audible startup (a caller who speaks, or line noise, as the call connects) gets one 250 ms window after its
  audio is forwarded, then the greeting is requested; continuing line energy no longer defers it (it was 1.2 s, then re-deferred in
  250 ms steps for up to 5 s while the line stayed above the audible level). Early caller audio is still forwarded first. Once the
  provider has produced words or the model has sounded, no greeting is requested. ElevenLabs also declines it while a reply is in
  flight or the caller's speech is still open, and the bridge asks again 250 ms after each caller stop, and once more 5 s after the
  caller's audio was flushed whatever the caller's turn (a reply in flight is never overridden), so a turn that never closes cannot
  leave the call silent; the collision error stays harmless. Deepgram's `InjectionRefused` (a greeting asked for while somebody speaks) is kept as the receipt warning
  `injection_refused`.
- Receipts: `greetingMs` (the greeting request), `firstSpeechMs` (the first audible chunk; `firstAudioMs` may be silence) and
  `delegations` (GPT-Live backend requests, counted even when one calls no function).
- ElevenLabs: an outbound call opens its speech session when it is dialed instead of when the callee answers. The provider takes
  1.3 to 3.9 s after its socket opens to create a session (median `readyMs` 1.8 s, p90 3.2 s over the box's receipts, against 0.4 s
  on the Deepgram stack before), so a callee's first "Hello?" waited for it. The session now starts with the dial, waits for the
  media stream and is closed when the call ends unanswered, fails, is hung up while it rings, or after 60 s; it is used only
  with the instructions the answer would start with. `readyMs` is then 0 and the receipt's `preopenMs` says how long it was open.
- ElevenLabs: a caller who speaks as the call connects no longer ends the call. The greeting's `response.create` can meet the
  provider's own reply to that caller; the provider's `conversation_already_has_active_response` ended the call as a rejected
  provider (3 of 8 scripted calls), and now ends nothing, and no greeting is requested while a reply is already on its way.
- The receipt keeps where the time goes: `startup` (`connectionMs`, `openMs`, `firstEventMs`, `readyMs`, from the session's creation),
  `streamMs` (Twilio's answer webhook to its media stream), `preopenMs`, and per caller turn `turnEndMs` (the caller's last audible
  frame to the provider ending their turn) and `replyMs` (that to the model's first sound), so a slow start or a slow reply is read
  from the call's own receipt, live ones included.

## 0.1.0-beta.11

GitHub release only (no npm), as beta.10. It rolls up the QA candidates rc.1 to rc.51 (entries below; a skipped number has none) and is the code tree of rc.51; this release
changes only the version. Gate: 206 tests (190 passed, 16 skipped on macOS), required CI, an independent final-diff review, and
a synthetic scripted-call gate of the exact rc.51 tree on two installed instances. No real-call QA of this tree was performed.

- Several lines in one install (`lines`), each with its own provider, voice, key and instructions; an inbound call takes the called
  number's line, an outbound call `phone call --from LINE`; `maxCalls` lets calls run at once. `phone call --instructions -` takes a
  per-call brief. A line's persona may live in files (`instructionsFiles` under `instructionsRoot`), read fresh at the start of every
  call, so a change needs no restart; each receipt records the instruction digest.
- Instruction and session limits belong to the provider (`limitsFor`): `openai`, `gemini` and `deepgram` keep 13,500 / 16,000
  characters; `elevenlabs` takes instructions up to 100,000 and a session up to 120,000. `phone doctor` reports them.
- New Deepgram Voice Agent adapter (Flux, `gemini-3.8-flash`, `gemini-3.5-flash-lite`, ElevenLabs Flash v2.5 speech) with `thinking`,
  `pronunciations`, `ttsSpeed` for managed ElevenLabs speech, `greetingFile` (a fixed greeting spoken at once), and an opt-in side
  coach (also on GPT-Live lines) whose note never joins the standing prompt. `thinking` is refused on `gemini-3.5-flash-lite`. The
  coach is enabled with `advice: true` on a line and the installed `adviceBinding {alias, invoke, deadlineMs}`, which keeps that form.
- An inbound caller's context and the information tools are asked of the operator's backend over HTTP: `contextBinding` and
  `toolBinding` are `{url, token, deadlineMs}` and their old `alias`/`invoke` forms are refused at start with a message naming the new
  one (the side coach's `adviceBinding` is not one of them). The prepared caller contexts and `find_case` of the early candidates are removed and were never released.
- An inbound call is now answered with the line's greeting (beta.10 answered in silence) and rings on until the model's first words
  (`answerTone`: `ringback` by default, `none` for a silent start), and caller audio spoken before the provider is ready is kept. A receipt keeps each side's transcript as the provider heard it, per call
  (`phone receipt --call-sid`); no audio is kept.
- GPT-Live keeps its explicit hang-up delegation and binds reads and cancellation to delegation IDs; Gemini nested tool schemas,
  ElevenLabs client secrets and endpoint options, and Deepgram final responses and tool calls follow each provider's contract.
  Provider failures keep only bounded codes, HTTP statuses and fixed categories, never descriptions, request content or keys.
- Control-socket drain, resume and capacity read for safe listener replacement, an optional signed public path prefix, and per-call
  metadata receipts (rc.1).

## 0.1.0-beta.11.rc.51

- Instruction and session limits belong to the provider (PR #46): each adapter declares `static limits = {instructions, session}` and `limitsFor(provider)` reads it, replacing the global 13,500 and 16,000 character constants that came from GPT-Live. `openai`, `gemini` and `deepgram` keep 13,500 / 16,000; `elevenlabs` takes instructions up to 100,000 and a session up to 120,000 characters (measured on the phone path). `phone doctor` reports each line's limits.
- A Deepgram line admits `gemini-3.5-flash-lite` besides `gemini-3.8-flash` (PR #47). It has no thinking level, so a `thinking` setting is refused for it. The default model is unchanged.

## 0.1.0-beta.11.rc.50

- `greetingFile` on a Deepgram line: a workspace file under `instructionsRoot` (at most 300 characters, read fresh at the start of every inbound call like the instruction files) holding the line's fixed greeting. Deepgram speaks it at once (`InjectAgentMessage`: no language-model request), so a caller hears it in about 0.3 to 0.7 s instead of the 3 to 5 s a model-written greeting takes (a live Sharon call: 5.0 s). Without the file the model writes the greeting as before; an unreadable file refuses the call and records its path, like an instruction file. Outbound calls are not greeted: the callee speaks first. The greeting goes through the TTS relay, so `pronunciations` apply to it. A receipt carries `greetingFixed: true`.

## 0.1.0-beta.11.rc.49

- `thinking` on a Deepgram line (`low`, `medium` or `high` for `gemini-3.8-flash`): every language-model request of the line carries it, through the listener's think relay (a line with `thinking` takes the relay whether or not it has a coach). The 3.8 model thinks by default: measured on the live API it spent over a thousand thought tokens a turn and took 5 to 17 s to a first token (callers waited 4 to 17 s for a reply, and a voicemail message began 10 s after the tone), and it has no minimal level. At `low` a model request takes about 2.5 s (p90 3.5 s) with the same triage quality in a 10-scenario simulated-owner comparison with a judge model (7 of 10 passed against 7 of 10 at the default; `gemini-3.5-flash-lite`, about 1 s a request, passed 3 of 10 and often ended a call without proposing the next step).
- `pronunciations: {word: text}` on a Deepgram line: the TTS relay replaces each listed word (whole word, any case, also split between two frames of one context) in the text it speaks, so the model writes a brand or street name in its ordinary spelling and the voice says it the operator's way. ElevenLabs Flash v2.5 read plain `Quarre` as "Core" in 24 of 24 samples and `Kwahr-ee` right in 24 of 24. Works without `ttsSpeed`; a receipt's `tts.pronunciations` counts the words.
- The context ask carries `max_chars`: the room the call's session has left for the caller context after the line's instructions (400..6000; omitted when there is none). The session shares 16,000 characters with them, so a line with long instructions kept only the first 1,600 characters of a context the backend wrote for 5,500, cut in the middle. A backend that does not know the field refuses it; update the backend first.

## 0.1.0-beta.11.rc.48

- `toolBinding` is `{url, token, deadlineMs}`, like `contextBinding`: the information tools ask the operator's backend over HTTP (`GET url` for the schemas as the listener starts, one `POST` of `{call, turn, name, arguments}` with a bearer token per read), not an installed command through Ez, which starts a container for each one (about 2.5 s on a live host; a speech provider gives up on a turn that waits for a few). A read waits `deadlineMs` (500..15000), was a fixed 15 s. The Ez connection is now only the side coach's.
- An old `toolBinding` with `alias`/`invoke`/`schemas` is refused at start with a message that names the new form.

## 0.1.0-beta.11.rc.47

- The backend's answer is read up to 120,000 bytes and no further (the connection is closed once it is over), so a backend that streams forever cannot exhaust the listener's memory; the body of a non-2xx answer is cancelled too.
- An old `contextBinding` with `alias`/`invoke` is refused at start (any phone command that loads the configuration) with a message that names the new form; replace the binding to upgrade. A `url` that is not a string is refused.
- Docs: Voice keeps no prepared caller contexts (SECURITY.md, `phone --help`); the ask has no retry, follows no redirect, and `http:` sends the token in clear.

## 0.1.0-beta.11.rc.46

- `contextBinding` is `{url, token, deadlineMs}`: an inbound call asks the operator's backend over HTTP (one POST of `{call}` with a bearer token, answering `{call_id, status, context?}`), not an installed command through Ez, which starts a container for every command (more than a second on a live host). The answer's handling is unchanged.
- Remove the prepared caller contexts and `find_case`: `phone context replace` and `phone context status`, the `contexts.sqlite` store and the tool that read it. A table is a copy that goes stale; the live answer is the only context. An existing `contexts.sqlite` is no longer read.

## 0.1.0-beta.11.rc.45

- Raise the instruction budgets to what providers were verified to accept: a line's instruction files (and a per-call brief) may hold 13,500 characters, and a session starts with at most 16,000 characters (was 12,000 and 15,000). A persona, the shared guidance and the call conduct together had outgrown 12,000, which refused every call on that line at its start.

## 0.1.0-beta.11.rc.44

- Add `contextBinding {alias, invoke, deadlineMs}`: an inbound call asks one installed command, as it arrives, what the operator's backend knows of the caller now, and the answer replaces the prepared table's text (`no_match` drops a stale one; a late, failed or invalid answer leaves it). The question is the call's identity, the webhook never waits for it (the stream's start does, up to the deadline), and the receipt records only `callerContextLive` {status, milliseconds}, never the text. A caller who hangs up (by closing or by a stop) while it is pending gets no speech session, a ticket starts one call also while the answer is pending, and the ask is made only for an accepted call. While a start waits, the events behind it are held in order; with no binding every event is handled the moment it arrives. The command's stdout may be up to 40,000 characters (a JSON-escaped non-ASCII context is six bytes a character).

## 0.1.0-beta.11.rc.43

- Preserve validated managed-provider streaming, codec and normalization query options through the fixed ElevenLabs relay, with bounded metadata and negative tests for query overrides.

## 0.1.0-beta.11.rc.42

- Preserve ElevenLabs’ required `multi-stream-input` endpoint suffix in the call-bound relay and keep fixed local TTS failure categories in receipts.

## 0.1.0-beta.11.rc.41

- Carry sanitized endpoint hints through the call receipt warning boundary, with an end-to-end receipt regression.

## 0.1.0-beta.11.rc.40

- Expose only fixed vocabulary hints for invalid provider endpoint settings, never raw descriptions, request content or keys.

## 0.1.0-beta.11.rc.39

- Use ElevenLabs’ required `xi-api-key` header for the call-bound speech relay token, while retaining the real key only at the upstream adapter. Classify rejected endpoint/key settings without logging provider descriptions.

## 0.1.0-beta.11.rc.38

- Count only TTS contexts actually sent upstream, not queued initialization, and bound send failures without retaining payloads.

## 0.1.0-beta.11.rc.37

- Add per-line `ttsSpeed` for managed ElevenLabs phone speech. A call-bound WebSocket relay applies the configured rate to each TTS context without changing shared voice defaults. Doctor and call receipts expose the rate; the readiness probe explicitly does not verify speech speed.

## 0.1.0-beta.11.rc.36

- The side coach also serves GPT-Live lines: the latest note joins the session as application instructions (`session.instructions.append`) in a quiet moment once the model's reply has played at Twilio, never while either side speaks, while delegated work is in flight or once the call is ending; at most eight notes a call.

## 0.1.0-beta.11.rc.35

- Add an opt-in side coach for Deepgram phone lines: each finished caller utterance goes to an operator-bound installed command, and its latest note rides on each of the model's requests, relayed through the listener (which also keeps the Google key from the provider). Nothing waits for it, it never joins the standing prompt, and receipts keep no note text.

## 0.1.0-beta.11.rc.34

- Refresh idle activity when actual provider speech arrives, so a slow startup cannot make the first audible greeting appear already idle.

## 0.1.0-beta.11.rc.33

- Keep uncorrelated earlier audio completion from shortening a managed final response; retain the existing bounded closing window and playback drain.
- Arm idle termination after an audible greeting while excluding injected transport text from caller history.

## 0.1.0-beta.11.rc.32

- Complete Deepgram final tool responses and wait for its final audio before the existing bounded playback drain.
- Preserve streamed transcript word boundaries and exclude the injected transport greeting from caller speech.

## 0.1.0-beta.11.rc.31

- Translate nested Gemini parameter schemas at the provider boundary while retaining domain validation.
- Resolve instruction file descriptors inside the Linux container and keep refused-call receipts in drain/shutdown accounting.

## 0.1.0-beta.11.rc.30

- Retain bounded provider warning codes, upstream HTTP statuses and known failure categories; never retain free-form descriptions or request credentials.

## 0.1.0-beta.11.rc.29

- Revalidate live file identity and the outbound session budget; preserve issued tickets and idempotent request readback.
- Require a compatible ElevenLabs TTS model on Deepgram. v4 Turbo uses a different Text-to-Dialogue protocol and is rejected; the supported speech candidate is Flash v2.5.

## 0.1.0-beta.11.rc.28

- Integrate fresh per-call instruction files with the Deepgram stack. Operators can update a bound persona without restarting the listener; each call records its instruction digest.

## 0.1.0-beta.11.rc.26

- Preserve binary-framed JSON from Gemini Live while decoding Deepgram binary frames as audio.

## 0.1.0-beta.11.rc.25

- Report refused provider WebSocket upgrades by HTTP status, without retaining response bodies or credentials.

## 0.1.0-beta.11.rc.24

- Add a Deepgram Voice Agent adapter for Flux, Gemini 3.8 Flash and ElevenLabs v4 Turbo, with private BYO credentials, binary mu-law audio and the existing installed information tools.
- Bind function cancellation and Gemini thought signatures to each call; discard interrupted or stale reads.

## 0.1.0-beta.11.rc.23

- Preserve the explicit GPT-Live hang-up delegation policy when information tools are installed; read-only business access does not remove call control.

## 0.1.0-beta.11.rc.22

- Bind ElevenLabs client secrets to the complete initial call session (instructions, model, tools and audio), as required by the provider contract. Drain startup audio in bounded batches to preserve delayed PCM-provider connections.
- Preserve caller audio during phone ringback, including speech before provider readiness.
- Trigger ElevenLabs inbound greetings with an explicit call-connected event.

## 0.1.0-beta.11.rc.15

- Bind GPT-Live reads and cancellation to provider delegation IDs; transcript fragments and cancellation from an older response do not cancel the current lookup. Superseded reads resolve as cancelled so the backend cannot wait forever.

- Phone sessions can read through an operator-bound installed plugin on both GPT-Live and ElevenLabs Max, with call/turn binding, cancellation and stale-result rejection. Historical context ends before the new-call greeting.

## 0.1.0-beta.11.rc.11

Fixes from the final-diff review of the per-call brief and multi-line work (rc.3 to rc.10):

- A line runs with the shared fields and its own fields only: the first line's optional fields (tools, language,
  answerTone, thinking, toolModel, toolEffort) no longer leak into the other lines.
- Caller contexts and `find_case` apply only once a set was prepared: an empty or never-replaced store leaves inbound
  calls as they were. The set is the install's, for every line; `at` must be an ISO time with its offset and is kept in UTC.
- The ringback is bounded: it stops on the model's first audible words, 5 seconds after the session is ready, or on close,
  and the receipt says why (`ringStop`). Caller audio is not passed to the model while it rings (a ring echoed back was
  answered as words), and the ring is paced by elapsed time a little ahead of Twilio.
- GPT-Live without Responses delegation (`tools: false`) is not asked for a greeting (not verified there), and its client
  commentary no longer says no private information is connected.
- `find_case` keeps a hyphenated house number whole (88-10) and requires every word of the address's street name, so
  another street at the same house number never matches and Queens Boulevard, Court Street or New York Avenue do; a
  unit, a city or a ZIP in what the caller said only adds words.
- A session never starts with more than 15,000 characters of line instructions plus a brief or caller context: an
  outbound brief that would exceed it is refused before dialing, an inbound context is cut.
- Shutdown and restart try every pending call and report the failures together. Caller contexts on stdin are bounded in
  bytes like the control channel, and a malformed file is refused without echoing its text. The receipt's transcript
  keeps nothing once it is full, and a caller starting to speak ends the model's turn in it.
- Docs, skill and help: several lines, both tools, the ringback, what the volume keeps (transcripts, briefs, contexts) and
  that a caller context is selected by a spoofable caller ID. QA candidate only; not tagged or published.

## 0.1.0-beta.11.rc.10

- An inbound call keeps ringing while the speech session starts: the North American ringback plays from the moment the
  media stream connects until the model's first audible audio (silence some providers stream does not stop it), and the
  queued ring is cleared at Twilio first. The seconds a provider needs to start (ElevenLabs about 3) sound like one more
  ring instead of a silent pickup the caller talks into. A line's `answerTone` (`ringback`, default, or `none`); the
  receipt's `ringMs`. QA candidate only; not tagged or published.

## 0.1.0-beta.11.rc.9

- GPT-Live no longer tells its voice that no private records are connected: the delegation policy came after an inbound
  call's caller context and said so, and the backend answered "no private information" to a lookup, so the line said it
  had nothing on a caller whose context it held. Questions about the caller, their number or an earlier conversation are
  answered from the instructions; the backend says only that no tool does that.
- The receipt's transcript places a caller's words where they began to speak (ElevenLabs sends an utterance once it is
  finished, after the model may have begun to answer), and keeps a space between sentences streamed back to back.
  QA candidate only; not tagged or published.

## 0.1.0-beta.11.rc.8

- A call's receipt keeps what each side said, as the provider transcribed it while the call ran (`transcript`: turns of
  `caller` and `model` with `text` and `atMs`, at most 100,000 characters, `transcriptTruncated` past that), for OpenAI,
  ElevenLabs and Gemini alike. The plugin used these transcripts only to tell who was speaking and dropped the words, so
  a call's words needed a second transcription of the recording. Still no audio is kept. QA candidate only; not tagged or
  published.

## 0.1.0-beta.11.rc.7

- An inbound call is answered: once the provider session is ready the model is asked to speak first, so the caller hears
  the line's greeting instead of silence (ElevenLabs Realtime waited for the caller; an inbound caller then heard a reply
  to their own "hello?" as if the line had placed the call). Outbound calls still wait for the callee. QA candidate only;
  not tagged or published.

## 0.1.0-beta.11.rc.6

- Prepared caller contexts (the call centre's "screen pop"). `phone context replace < contexts.json` replaces, atomically,
  the set of up to 500 `{number, text, claim, find, at?}` the operator prepared; `phone context status` reads its count.
  An inbound call from a number in the set is answered with its `text` added to the line's instructions before the
  greeting (local read, no network call, no model); the receipt records `callerContext`; on a line with contexts every inbound call is told it is incoming with no brief, and whether its number matched. A call from another number can name
  a property to the `find_case` tool (declared on inbound calls only, at most 3 tries a call), which answers with the
  `claim` of each context whose address matches (the house number said first, and the street name or the street's own number). Tool calls now hand their arguments to the
  bridge on every provider. Caller audio that arrives before the provider is ready is held for up to 200,000 characters (about 18 s of the line, past the 15 s start timeout) instead of 64,000 (about 6 s), after which a slow provider start closed the call as `startup_audio_limit`; GPT-Live is told to run `end_call` right after its goodbye. `phone receipt --call-sid CA...` reads the receipt of one call (the plain `phone receipt` is the last call to end, which with several calls at once is any of them). QA candidate only; not tagged or published.

## 0.1.0-beta.11.rc.5

- A line's configured `instructions` take up to 12000 characters (was 4000), the same as a per-call brief, so a line
  can carry a full persona and call conduct for the calls it answers and places. QA candidate only; not tagged or
  published.

## 0.1.0-beta.11.rc.4

- One install serves several numbers (`lines`), each with its own provider, voice, key and instructions; an inbound
  call takes the called number's line, an outbound call `phone call --from LINE`. `maxCalls` (default 1, unchanged
  behavior) lets inbound and outbound calls run at once. The request journal records each call's line; a request ID
  reused with another line is refused. `probe` checks every line. QA candidate only; not tagged or published.

## 0.1.0-beta.11.rc.3

- `phone call --instructions -` takes a per-call brief (1..12000 characters) on stdin. It is saved with the request
  before dialing and added after the configured instructions for that outbound call only (the brief wins where they
  differ); inbound calls keep the configuration alone. ElevenLabs Realtime Max accepted 16000 characters of
  instructions in a live probe. QA candidate only; not tagged or published.

## 0.1.0-beta.11.rc.2

- Declare the backend `end_call` capability and GPT-Live's delegation trigger to the live model, as well as registering
  the function on its Responses backend. Without the live declaration, it could say goodbye but never delegate the
  hang-up; the call then waited for `idle_timeout`. The bridge still waits for the tool and Twilio playback acknowledgement.
  No declaration is added when tools are disabled. QA candidate only; not tagged or published.

## 0.1.0-beta.11.rc.1

- Private control-socket admission drain, resume and capacity read for safe listener replacement.
  Admitted tickets, ringing calls, active audio and receipt finalization remain with their listener.
- Optional signed public path prefix pins media and outbound callbacks across ingress switches.
  A prefixed listener returns 503 for new inbound calls when busy or draining so ingress may try another.
- Retain per-call metadata receipts alongside the compatible latest receipt. The caller retains task
  ownership and the original listener/request ID; no queue or automatic redial is introduced.

## 0.1.0-beta.10

GitHub release only (no npm), as beta.8 and beta.9.

- The idle hang-up (`idleSeconds`) no longer cuts a long message. Where a provider sends speech faster than realtime (ElevenLabs,
  Gemini) the idle timer counted from when the audio arrived, not from when Twilio finished playing it, so a message longer than
  `idleSeconds` could be hung up on while still being played (a live call ended `idle_timeout` while the model was still talking).
  The model now counts as speaking until everything it sent has been played (8 bytes of mu-law a millisecond); a caller talking
  over it drops what was queued. `end_call` is unchanged (it waits for the mark since beta.9). GPT-Live is unchanged.

## 0.1.0-beta.9

GitHub release only (no npm), as beta.8.

- `end_call` no longer cuts off what the model was saying. A live voicemail call on ElevenLabs lost all but the first sentence of
  its message: the provider sends speech faster than realtime, so seconds of it were still queued at Twilio when the bridge closed
  the stream. After the model has been quiet, Voice now sends Twilio a `mark` behind the queued audio and closes when Twilio echoes
  it (at most 15 seconds more). Where output audio only flows while the model speaks (ElevenLabs, Gemini), its arrival counts as
  the model speaking. GPT-Live is unchanged apart from the extra echo wait, which is immediate for its realtime-paced audio.

## 0.1.0-beta.8

GitHub release only (no npm), as beta.7. It rolls up the QA candidates rc.1 to rc.10 below.

- The phone bridge serves more than one speech provider. `provider` (default `openai`), `model`, `voice` and `language` in the
  private phone configuration choose it; each provider's wire protocol is an adapter in `src/phone-providers/` and `PhoneAudio`
  keeps the Twilio bridge, timers, tools and receipt. GPT-Live moves there unchanged. New: **ElevenLabs Realtime**
  (`eleven_realtime_v1_mini`, `eleven_realtime_v1_max`): mu-law passes straight through, a client secret is minted per call, tools
  are native on Max (Mini does not call tools, so none are declared for it), no close handshake. **Gemini Live**
  (`gemini-3.8-live`, `gemini-3.8-live-extended-thinking`): 16 kHz PCM in and 24 kHz PCM out converted in pure JavaScript
  (`g711.mjs`), native blocking tools, the key in the URL never reaches a log, error text or receipt. A barge-in reported by
  ElevenLabs or Gemini clears Twilio's queued audio. The receipt gains `provider`, `model`, `readyMs` and `firstAudioMs`, and
  `/health` and `phone doctor` name the provider. Providers with no close handshake report `finalized: false`; `phone probe`
  proves the session started. Gemini was written from Google's documentation and is not yet verified on a live call.
  After `end_call` ElevenLabs is no longer asked to keep talking (a live call showed a second goodbye three seconds after the first)
  and Gemini gets no tool response (it narrated "the call has ended").
  Gemini accepts both key shapes (`AIza...` and the newer `AQ....`), and its thinking variant takes a `thinking` level.
  Released as `0.1.0-beta.8`.

- The tools backend model defaults to `gpt-6.1-sol` at reasoning effort `low` (`toolModel`, `toolEffort` in the private
  phone configuration). QA candidate `0.1.0-beta.8.rc.9`; not tagged or published.

- The model's first tool: `end_call`. The phone session now starts with Responses delegation (backend model `toolModel`,
  default `gpt-6-luna`; `tools: false` keeps the earlier client delegation) and a small registry (`src/phone-tools.mjs`)
  of tools the plugin runs for the backend. `end_call` lets the model hang up after a goodbye or a voicemail message
  (close reason `end_call`; the receipt lists `tools`). `idleSeconds` remains the backstop. QA candidate
  `0.1.0-beta.8.rc.8`; not tagged or published.

- End a call when nobody has spoken for `idleSeconds` (default 20; 0 turns it off): neither the contact (the provider's
  `session.input_transcript.delta`) nor the model (its `session.output_transcript.delta`; its output audio flows nonstop,
  silence included, so it says nothing) has spoken. It
  arms only once the provider has streamed a transcript, so a session without transcripts is never cut short. This
  ends a voicemail whose mailbox stays open after the message, and a dead line, without the model needing a hang-up tool
  (GPT-Live has none). The receipt gains `inputTranscriptEvents` and the close reason `idle_timeout`.
- The call length is `maxCallSeconds` (30..3600, default 180) in the private phone configuration; the Twilio call limit is
  that plus 15 seconds. QA candidate `0.1.0-beta.8.rc.7`; not tagged or published.

- Ring an outbound call for forty-five seconds: a live call to a phone that rang thirty seconds without reaching its
  voicemail ended `no-answer`. QA candidate `0.1.0-beta.8.rc.5`; not tagged or published.

- Ring an outbound call for thirty seconds instead of twenty, so a call the person does not answer can reach their
  carrier voicemail, where the live model leaves a message under the phone `instructions`. QA candidate
  `0.1.0-beta.8.rc.4`; not tagged or published.

- Record every phone call the direct Twilio bridge admits, inbound and outbound, at
  Twilio: one dual-channel Calls Recordings API request per call when its media stream
  starts. The recording stays in the Twilio account, retrievable by Call SID; the plugin
  stores no audio. The operator is responsible for any recording notice to callers.
- The request never delays or closes the call and is not retried. The private call
  receipt (`phone receipt`, and `call-status` for the same Call SID) gains `recording`
  with `state: started` and the Recording SID, or `state: failed` and an `HTTP_<status>`
  or `ERROR` code. Outbound creation keeps `Record=false`.
- QA candidate `0.1.0-beta.8.rc.3`; not tagged or published. It is `rc.1` re-versioned: `rc.2` (answering-machine
  detection before the answer) was withdrawn because it delays every person who answers. A voicemail is left by the
  live model itself under the phone `instructions`, and the app labels it from the call transcript.

## 0.1.0-beta.7

- Add explicit outbound call, status and hangup commands through the existing
  direct Twilio audio bridge and configured caller ID. No native-agent context
  or new public dialing endpoint is added.
- Persist request IDs before dialing, verify signed answer/status callbacks and
  share one-call capacity with inbound calls. Never automatically redial an
  uncertain attempt; preserve receipts across restarts.
- Handle private control-socket errors without an unhandled frame-reader error.

## 0.1.0-beta.6

- Keep the inbound phone listener available until stopped, rather than expiring
  after thirty minutes or five calls. Retain one call at a time, a three-minute
  per-call limit, signed ingress and private finalization receipts.
- Report unavailable phone health as HTTP 503 after receipt-storage failure.
  Callers still have no native-agent tools or private context.

## 0.1.0-beta.5

- Add an audio-only inbound Twilio Media Streams POC connected directly to
  GPT-Live, with signed ingress, bounded calls and private usage receipts.
- Add explicit preview, voice-route readback and restoration commands. No native
  tools are exposed to phone callers. Live audible acceptance remains required.
- Await provider finalization and receipt storage during phone service shutdown;
  reconcile an unapplied routing attempt from canonical readback.

## 0.1.0-beta.4

- Requires Ez core 0.1.0-beta.50 or newer for the manifest example.
  Older cores refuse the update and retain the installed version.
- Add a representative manifest example for tool discovery.

- Add short-lived browser conversation links for explicitly granted restricted discussions, retaining each task’s context and tool permissions.
- Add five-minute single-use owner-bound HTTPS browser launch links, preview-safe
  manual redemption and owner-epoch revocation checks.
- Keep scoped native delegation by default; explicitly approved private
  followOwner configuration can reuse the core shared-owner conversation.
- No deployment access, credential, identity or network changes are automatic.
- Issue tickets atomically, sweep expired and leftover files without deleting
  unparseable tickets, cap outstanding links under concurrent issue, and refuse
  to hand out a link while the web service is not running (heartbeat check).
- Discussion sessions report the generic `Ez` agent, redeeming a discussion link
  never reads the owner, and expired discussion tickets (with their stored bearer)
  are swept on redeem and bind.

## 0.1.0-beta.3

- Prepare the reviewed GPT-Live native-agent implementation for exact-artifact
  OIDC publication to npm latest. The public beta.2 GitHub artifact is preserved;
  beta.2 was not delivered to npm. No voice behavior or dependency change.
- Derive CLI/help/doctor version reporting from package metadata and check it
  during release validation.
- Human microphone, playback, interruption and device acceptance remain pending.

## 0.1.0-beta.2

- Replace the Realtime API session with the GPT-Live WebRTC contract and fixed
  `gpt-live-1` voice model.
- Use Live client delegation to send tasks through the owning Ez application
  channel and native agent through the shared beta.29 application client instead
  of exposing plugin tools to a second model.
- Seed resumed sessions with bounded retained text, wait for `session.started`,
  and confirm graceful close with `session.closed` before releasing media.
- Require a separately authorized native-agent endpoint and token; provider and
  application credentials remain private container state.

## 0.1.0-beta.1

- Add Dockerized OpenAI Realtime WebRTC sessions with private API-key
  configuration, bounded calls and direct installed Ez plugin/native task tools.
- Preserve the native engine boundary: Voice performs no second reasoning call,
  OCR pipeline, application-specific tool routing or replacement execution queue.
- Retain bounded private conversation text for Resume and New conversation while
  never storing raw audio or replaying old tool calls.
- Serve the bundled client through core's loopback-only web connection, with
  single-use local login or Telegram-signed paired-owner authentication.
- Recheck owner authority, session expiry, Host/Origin and active-tab controls;
  stop pending work and active media on hangup, revocation or connection loss.
- Ship a compact mobile call screen with microphone, mute, End call, New
  conversation, accessible focus/status handling and reduced-motion support.
- Document explicit HTTPS ingress, the optional Telegram Mini App launcher,
  workspace identity binding, install verification and release limits.

Phone/SIP adapters, native CLI-chat inheritance and older-history search are not
included. Real microphone, playback, interruption and device compatibility remain
human acceptance gates and are reported separately from automated checks.

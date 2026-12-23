# Direct phone audio

Experimental audio-only phone channel for direct two-way conversations without
Retell or Vapi. The listener remains available until stopped; it admits `maxCalls` calls at once across its lines (one by
default) and caps each call at three minutes by default (`maxCallSeconds`), in either direction. It has no native-agent
integration.
Audible quality, interruption handling and latency require separate acceptance.

```text
telephone ↔ Twilio number ↔ Twilio Media Streams ↔ Ez Voice ↔ speech provider
                                                       (GPT-Live | ElevenLabs Realtime | Gemini Live | Deepgram Voice Agent)
```

Twilio, GPT-Live and ElevenLabs Realtime use raw G.711 mu-law, mono, 8 kHz. Voice forwards the
base64 audio without STT/TTS services, transcoding, a hosted agent definition or
another voice platform. Gemini Live takes 16-bit PCM at 16 kHz and answers with PCM (24 kHz), never G.711,
so Voice converts both ways in pure JavaScript (no service, no native dependency). The short instructions live in the
private Voice phone configuration (or in files read at the start of every call, see Instructions from files) and go directly to the provider at call startup. Twilio and the provider still
bill their own usage, including call recording and its storage at Twilio.
Removing Retell/Vapi does not make a call free.

## Private configuration and routing

Install the reviewed release through the normal Ez manager. Use an isolated
test registry for development. Keep credentials and runtime state outside the agent workspace.
`ez voice phone configure` takes the following JSON on private stdin:

```json
{
  "provider": "openai",
  "apiKey": "PROVIDER_API_KEY",
  "accountSid": "TWILIO_ACCOUNT_SID",
  "authToken": "TWILIO_ACCOUNT_AUTH_TOKEN",
  "number": "+15551230001",
  "origin": "https://phone.example.com",
  "instructions": "You are a friendly AI on a phone call. Introduce yourself and have a short conversation."
}
```

One install can serve several numbers: give `lines` (1..32 entries, each with its own `number`, `apiKey`, and optional
`provider`, `model`, `voice`, `language`, `instructions` or `instructionsFiles`, `tools`...) instead of those fields at the top level; the
account, auth token, origin and limits are shared. An inbound call takes the line of the number called; an outbound
call takes `--from LINE` (default: the first line). An inbound call is answered: once the provider session is ready the
model is asked to speak first (`response.create` at OpenAI and ElevenLabs, a turn saying the call connected at Gemini),
as a person picking up the phone does; an outbound call waits for the callee to speak. While that session starts (a
provider may take a few seconds) an inbound call keeps ringing: the North American ringback (440 and 480 Hz, two seconds
on, four off) plays until the model's first audible audio, which first clears the queued ring at Twilio, so the start
sounds like the phone still ringing instead of a silent pickup the caller talks into. A line's `answerTone` is
`ringback` (default) or `none`; the receipt records `ringMs`. `maxCalls` (1..8, default 1) is how many calls run at once across
all lines, inbound and outbound together: an outbound call holds its place from creation to its end. The single-line
form keeps working unchanged.

`provider` is optional (default `openai`); `model`, `voice` and `language` are optional too (see Providers). The number must belong to that account and support voice. An account auth token
is needed to validate Twilio signatures; a Twilio API key cannot validate them.
The origin must terminate HTTPS and forward HTTP/WebSocket upgrades to the
loopback publication. No request bodies, authorization headers or audio in logs.
Use an approved dedicated number and a host supervisor to keep the installed
`tools serve` command running. HTTPS ingress and supervision belong to the
deployment owner, not the plugin. Restart the service after changing configuration.

```sh
ez voice phone doctor
ez voice phone probe
ez tools serve 8793:8080 voice phone serve
ez voice phone preview
ez voice phone route
ez voice phone status
# Call the approved number yourself. Speak, listen for a reply, then hang up.
ez voice phone receipt
ez voice phone restore
ez voice phone status
```

`preview` and `status` read the actual number (with several lines, the first line's: route each other number at
Twilio itself, to the same `/incoming`). `route` saves the previous voice
routing before its single provider update and verifies canonical readback.
It changes only voice fields; SMS configuration is not submitted. A receipt left
uncertain after a failure is inspected rather than automatically retried. If
readback shows the original route is intact, `restore` reconciles the receipt
without another provider update.
`restore` refuses to overwrite a voice route changed outside Voice. Restore
the previous route before decommissioning the public endpoint. The listener does
not expire after thirty minutes or stop after five completed calls. Callers past `maxCalls` receive busy; each admitted
call remains limited to `maxCallSeconds`.
`/health` reports local readiness and returns 503 after a receipt-storage failure.
A health response does not prove provider connectivity; `phone probe` does.

## Instructions from files

A line's `instructions` is a string in the private phone configuration, read once when the service starts. To change a
persona without a reconfigure and a restart, keep it in files and give the line `instructionsFiles` (1..8 relative paths)
and `instructionsRoot` (an absolute directory inside the container, for example a read-only folder the host binds there)
instead of `instructions`; setting both is refused, and `instructionsFiles` requires `instructionsRoot`:

```json
{
  "provider": "openai",
  "apiKey": "PROVIDER_API_KEY",
  "accountSid": "TWILIO_ACCOUNT_SID",
  "authToken": "TWILIO_ACCOUNT_AUTH_TOKEN",
  "number": "+15551230001",
  "origin": "https://phone.example.com",
  "instructionsRoot": "/state/agent",
  "instructionsFiles": ["persona/phone.md", "rules/calls.md"]
}
```

`instructionsRoot` may also be set on a line inside `lines`, where it wins over the top-level one (which is the default of
every line that uses files). Configuration checks the shape only; the files need not exist when it is saved.

Answering the phone and placing a call are different jobs. `inboundInstructionsFiles` (the same kind of list, beside
`instructionsFiles`) names the files a call the line receives starts with, in place of `instructionsFiles`; a file both jobs
share is named in both. Without it every call starts with `instructionsFiles`. `phone doctor` reports both lists.

At the start of every call (an inbound call's ticket; an outbound call when it is dialed, to stop a call that could not
start, and again when it is answered) each file is read again as UTF-8 (a leading byte order mark is dropped) and the
files are joined in the order listed with one blank line between them. The result is used exactly where a line's
`instructions` string is: a per-call brief or a caller context is added to it, and the line's provider's session limit
(see Providers, "Instruction and session limits") applies as before. Nothing is cached between calls, so an edited file reaches the next call and a call already in progress
keeps the text it started with. The text goes only to the speech provider, as `instructions` do.

Every file must be a regular file inside the real path of `instructionsRoot` (a link that leaves it is refused), non-empty
after trimming, valid UTF-8 and at most the provider's instruction limit, which is also the limit of all the files joined. A path is
refused at configuration if it is absolute or has a `..`, a `.`, a backslash or an empty segment. The failure is closed: a
file that is missing, unreadable, empty, not a regular file, outside the root, not UTF-8 or too large refuses the call, and
nothing falls back to the default instructions or to an earlier read. An outbound `phone call` fails with an error that names the
file and a reason code (never its text) and does not dial. An inbound call, or an outbound call answered after the file
became unreadable, is refused like a call over capacity (`Reject` busy), holds no place, and the failure is saved as that call's
receipt: `reason` `instructions_unavailable` and `instructionsError` `{path, reason}`.

Each call's receipt records `instructionsSha256`, the SHA-256 (hex) of the line instructions the call started with (for a
line with files, the joined text; the brief and caller context are not part of it), so a reader can tell which revision of
a persona a call used. The text itself is stored nowhere new. `phone doctor` lists, per line that uses files, each file as
`{path, ok: true}` or `{path, ok: false, reason}` (`missing`, `outside_root`, `not_a_file`, `empty`, `not_utf8`,
`too_large`, `unreadable`, `root_unavailable`) with the digest of what a call would start with now, and `phone probe` starts its
provider session with the files' text as a call would, failing with the same error when one is unreadable. Neither
prints the text. They read the files from the process that runs them, so a folder bound into the running service must
be visible to that process too.

## Providers

One provider serves a call, chosen by `provider` in the private configuration. `PhoneAudio` owns the Twilio bridge, timers,
tool registry and receipt; each provider's wire protocol is an adapter in `src/phone-providers/` (its contract is documented
in `index.mjs`). A new managed speech service is one more adapter file and a registry line. `apiKey` is that provider's key,
checked against its key shape. `model` must be one the adapter lists; the default is the first column below.

| `provider` | Default and allowed `model` | Default `voice` | Audio | Tools | Close |
| --- | --- | --- | --- | --- | --- |
| `openai` | `gpt-live-1` | `marin` | mu-law 8 kHz both ways | Responses backend (`toolModel`, `toolEffort`), see Tools | `session.close` / `session.closed`, with final usage |
| `elevenlabs` | `eleven_realtime_v1_mini` or `eleven_realtime_v1_max` | `brian`, or an ElevenLabs voice id | mu-law 8 kHz both ways | native function calls on `eleven_realtime_v1_max` only | socket close; no usage |
| `gemini` | `gemini-3.8-live`, `gemini-3.8-live-extended-thinking` (`thinking` low, medium or high, default low) or `gemini-4-live` (minimal thinking) | `Kore` | PCM 16 kHz in, PCM out (24 kHz), converted | native, `BLOCKING` (not on the thinking variant) | socket close; the last reported usage |
| `gemini-duplex` | `gemini-live-duplex-1` (`thinking` low, medium or high, default low) | `Fola` | PCM 16 kHz in, PCM 24 kHz out, converted, silence included | native, asynchronous | `interaction.complete`, then the server closes; the last reported usage |
| `deepgram` | `gemini-3.8-flash` or `gemini-3.5-flash-lite` (no thinking level) | ElevenLabs Brian voice id | mu-law 8 kHz both ways | native functions, deferred until end of turn | socket close; no usage |

ElevenLabs Realtime is the OpenAI Realtime protocol over WebSocket. Its socket refuses the account key, so each call first mints
a short-lived client secret (`POST /v1/convai/realtime/client_secrets`, needing an ElevenLabs key with ElevenAgents write
access) and connects with that. ElevenLabs documents Realtime as a cascaded stack, not native audio to audio. Its Mini model does
not call tools (it writes the tool name into its speech), so Voice declares none for Mini: use Max where the model must call
`end_call` (`phone doctor` shows `tools` as false then). `language` (default `en`) is the transcription language. The thinking variant needs a level at setup and the plain model refuses one, so `thinking` applies to the variant only (thinking adds delay). Gemini Live carries the key in the WebSocket URL: Voice
never logs it, and no error text or receipt includes it.

`gemini-duplex` is Gemini Live Duplex 1 (preview, `v1beta`) on Google's Live Interactions socket: the model listens while it talks and
owns turn-taking, so there is no voice-activity setting, interruption event or `clear`. It takes no text once a session has begun, so it
has no greeting request, nudge, side coach, live transfer (`transfer_call`) or `skipVoicemail`; how the call began is the end of its
instructions. A provider that streams silence (this one, GPT-Live) has that silence dropped while more than 160 ms waits at Twilio, so
an early burst does not delay every later reply. Its concurrent sessions are few (10 at Google's tier 1). Known gap: it often says a
goodbye without calling `end_call`, and the idle hang-up ends the call.

An outbound ElevenLabs call opens its session when it is dialed, not when the callee answers: ElevenLabs takes 1.3 to 3.9 s to bring up a
configured session (the secret and the socket take about 0.2 s; minting the secret without the configuration and sending it with the
session update only moves the wait), so a session started at the answer is not ready for
the callee's first "Hello?". The session waits for the media stream with no audio and no greeting sent to it (the provider already holds
the instructions and the call's brief, which it received to start the session), is used only if it is still open and was
started with the very instructions the answer would start with (the line's files are read again at the answer), and is closed when
the call ends unanswered, fails or is hung up while it rings, or after 60 s (Twilio rings 45 s). `readyMs` is then 0 and
`preopenMs` says how long the session was open before the answer. Inbound calls and the other providers start at the answer, as
before. The session's own `max_duration_seconds` includes that wait. An unanswered call has used a provider session (start-up credits and
one of the account's concurrent sessions for up to the ring): the cost of a ready session at the answer. Only a line with no `advice`,
`thinking`, `ttsSpeed`, `pronunciations` or `greetingFile` opens one early.

Known limits: `firstAudioMs` is the first audio frame, not a turn latency: GPT-Live streams silence from
the start, so there it is close to `readyMs`. The provider's own session cap applies too (ElevenLabs follows `maxCallSeconds`
up to 7200 s; Gemini audio sessions end after about 15 minutes).

A provider with no close handshake cannot confirm finalization: the receipt shows `finalized: false`, and `phone probe` proves
only that the session started. The receipt names the `provider` and `model`, and records `readyMs`, `greetingMs` (the greeting request, inbound calls), `firstAudioMs` (the first output chunk, which
may be silence) and `firstSpeechMs` (the first audible chunk), all in milliseconds from the start of the bridge, and
`delegations` (GPT-Live backend requests, counted even when a request calls no function, so a slow spoken reply is not
mistaken for a tool-free path). `startup` splits the start from the session's creation: `connectionMs` (the request
before the socket, where there is one), `openMs`, `firstEventMs` (the provider's first message) and `readyMs`; `preopenMs` is how
long a session opened during the ring was open before the answer; `turnEndMs` (per caller turn the provider ended) and `replyMs` (per reply that followed) are the two parts of the
provider's share of the reply gap: the caller's last audible frame to the provider ending their turn (its turn detection waits for
silence, and a noisy line is never silent), and that to the model's first sound (Twilio's recording adds the network); `streamMs` is the time from Twilio's answer webhook to its media stream starting. It also keeps what each side said, as the provider transcribed it while the
call ran (`transcript`: turns of `caller` and `model`, each with its `text` and `atMs`; the caller's words are the
provider's speech-to-text, the model's are its own), at most 100,000 characters a call (`transcriptTruncated` past that):
whoever reads the receipt (`phone receipt --call-sid CA...`) has the call's words without a second transcription. A provider that reports when the caller starts talking over the model
(ElevenLabs voice activity, Gemini `interrupted`) makes Voice send Twilio a `clear` so audio queued at Twilio stops.

### A standby for a pipeline that can be down

An `external` line may carry a `standby`: one more set of line settings (provider, model, voice, key, instructions; no `number`), on
another provider. Before each call the listener asks the pipeline whether it can speak: `GET /available` on the host and port of `url`,
with the line's key as the bearer token, answered within 2.5 s as `{available: true}` or `{available: false, reason: "quota_low"}`. Only a
clear yes keeps the call on the line; any other answer, an error or a timeout opens it on the standby, and the next call asks again, so
the line comes back by itself. A placed call is asked for at the dial and keeps that choice. A call already under way never changes.
The receipt names the `provider` and `model` the call ran on, the settings' own `label` (an optional short name for either) and, on
the standby, `standby: {reason}`.

### Instruction and session limits

The limits belong to the provider's model, not to a persona or to the context a line injects, so each adapter declares its own
(`static limits = {instructions, session}`; `phone doctor` shows each line's). `instructions` bounds a line's instruction files joined
and a call's brief; `session` bounds what a session starts with: the instructions plus a brief or a caller context. Every
provider except ElevenLabs declares the same verified values, 13,500 and 16,000 characters, and they come from OpenAI (`gpt-realtime` caps instructions
plus tools at 16,384 tokens and GPT-Live adds its delegation policy on top): `openai` 13,500 / 16,000, `gemini` 13,500 / 16,000,
`deepgram` 13,500 / 16,000, `elevenlabs` 100,000 / 120,000. ElevenLabs documents no limit for Realtime instructions; scripted calls on
`eleven_realtime_v1_max` at 12K, 20K, 40K, 80K and 150K characters all started and ended normally with no change in reply gap (the
credits per call grow with size; instruction following at size was not measured). Deepgram's managed agent hands the prompt to a Gemini
model that takes far more, so it can be raised once a larger size is measured on the phone path, by changing the one line in the adapter. A persona or guidance file is never
trimmed to fit another provider's limit.

## Call length and idle hang-up

Two optional private configuration fields bound a call: `maxCallSeconds` (30 to 3600, default 180; the Twilio call limit
is that plus 15 seconds) and `idleSeconds` (0 to turn off, otherwise 5 to 300, default 20). A call ends with the close
reason `idle_timeout` when nobody has spoken for `idleSeconds`. Each adapter turns its provider's signals into "the contact
spoke" and "the model spoke" (GPT-Live: `session.input_transcript.delta` and `session.output_transcript.delta`; ElevenLabs: voice
activity, the input transcript and `response.output_audio_transcript.delta`; Gemini: its input and output transcriptions). Output
audio flows nonstop on some providers, silence included, so it says nothing about who is speaking. The rule arms only after the first
contact-speech signal, and the receipt counts them (`inputTranscriptEvents`), so a session that streams none is bounded by
`maxCallSeconds` alone. It ends a voicemail whose mailbox stays open after the message, and a dead line.

## Tools

GPT-Live has no direct function calling; tools run on its backend (Responses delegation). ElevenLabs Max and Gemini call
the tools natively: the adapter declares them in the session and answers each call (a `function_call_output` at ElevenLabs, a
`toolResponse` matched by `id` at Gemini), with no backend model. After `end_call` (a final tool) ElevenLabs is not asked to continue and Gemini gets no tool response (it narrated "the call has
ended" when it did), so the goodbye spoken before the call is the last thing said. With GPT-Live the phone session starts with
`delegation: {type: 'responses'}`, a backend model (`toolModel`, default `gpt-6.1-sol` at reasoning effort `toolEffort`, default `low`), instructions that say the backend
can only end the call, and the tools in `src/phone-tools.mjs`. The live model hands a request to that backend; when the
backend calls a tool (`response.output_item.done` with a `function_call`) the plugin runs it and returns a
`function_call_output`, then `response.create` so the backend resumes. Add a tool by adding an entry to `PHONE_TOOLS`; every provider declares it.
`tools: false` in the private configuration keeps the earlier client delegation, with no tools.

With GPT-Live, the adapter also declares the backend hang-up capability and the documented `<|SpawnThinking|>` trigger
to the live voice model. Registering `end_call` only on the Responses backend is insufficient: the voice model must
delegate before the backend can run it. This declaration is omitted with `tools: false`. The transport executes only
an actual backend function call; it never treats a transcript goodbye as a hang-up command. Acceptance requires
`tools: ["end_call"]` and close reason `end_call`, rather than the idle timer eventually closing a silent line.

`end_call` marks the call as ending; the model may say a goodbye, and once it has been quiet for two seconds (at most
twelve after the call) the plugin sends Twilio a `mark` behind everything already queued and closes the stream when Twilio echoes
it, that is, when the last of the goodbye has been played (at most fifteen seconds more), which ends the call (close reason
`end_call`). Without that wait, a provider that sends speech faster than realtime had a voicemail message cut off after one
sentence: closing the stream drops what Twilio still has queued. Where a provider's output audio only flows while the model
speaks (ElevenLabs, Gemini), its arrival counts as the model speaking, and for the idle hang-up the model keeps speaking until
what it sent has been played (Twilio plays at realtime speed, so a long message that arrived in a burst is not cut by `idleSeconds`;
a caller talking over the model drops what was queued). The receipt lists the
tools called (`tools`). When to end a call is the phone `instructions`' decision; `idleSeconds` stays as the backstop.

## Place a call

Use the installed CLI from the same agent environment while the phone service is running:

```sh
ez voice phone call --to +15551230002 --request-id owner-call-001
ez voice phone call --to +15551230002 --request-id owner-call-002 --instructions - < brief.txt
ez voice phone call --to +15551230002 --request-id owner-call-003 --from +15551230009
ez voice phone call-status --request-id owner-call-001
ez voice phone hangup --request-id owner-call-001
ez voice phone receipt
```

The recipient must be explicitly authorized. Caller ID is the configured Twilio
number; answering connects the recipient to the same audio bridge and phone
instructions. `--instructions -` reads a per-call brief (1..the line's provider's instruction limit, 13,500 characters today) on
stdin; it is saved with the request before dialing and added after the configured
instructions for that call only, under a heading that says the brief wins where
the two differ (the configuration stays the line's identity and conduct; inbound
calls and other requests get the configuration alone). A repeated request ID keeps its original brief. The brief is the
caller's: Voice adds no context, tools or history of its own. No new application,
provider or inbound number route is created. The existing HTTPS `/incoming` endpoint also receives the signed
outbound answer and terminal-status callbacks. Ringing is limited to forty-five
seconds (long enough for a carrier voicemail to pick up) and the call to `maxCallSeconds`. Outbound calls are recorded at Twilio like
inbound calls (see Recording).

Outbound call creation omits Twilio Answering Machine Detection. A Deepgram line
can set `skipVoicemail: true` to check its existing speech transcript for
explicit mailbox wording before the first model request. A match closes the
call silently and records `reason: "voicemail"`, `voicemailMs` and
`modelRequests: 0` in the private receipt. Its fixed opener, if configured,
waits for the opening turn or the silence timeout. An ElevenLabs line (which
answers on its own) checks the callee's first transcribed turn the same way and
closes with `reason: "voicemail"` and `voicemailMs`; a reply already begun is
dropped with the stream, and later turns are never screened. Ambiguous greetings are
handled by the call instructions.

A placed call on a Gemini line (no fixed opener: the model writes its first words) opens when the callee's hello ends: 250 ms
of voice, then 400 ms of quiet, and the model is sent "(You placed this call and the line just answered with what you heard: a person, open the call; a recording or a call gate, handle it as your instructions say.)"
(`helloAnswer` and `greetingMs` in the receipt). A first turn with more than 2 s of voice is no hello and stays with the
provider and the voicemail screen; a reply the model already began stands. Left to Gemini's own turn detection, a short
"Hello?" waited for the nudge on half the placed calls and the model sometimes took a call it placed for a callback.

A placed call can be answered by the network while the far end still rings (a VoIP number that forwards the call). A
call-progress tone (ringback, busy, dial, 400 + 450 or 425 Hz) heard for 400 ms in a row marks the line as ringing for the
next 6.5 s: the caller's audio then reaches the provider as silence, the silent-answer greeting and a fixed opener wait, and
only a voice of 200 ms ends the ringing (held back meanwhile and then sent as it was; the receipt keeps `answeredAfterRingMs`).
A placed call that still rings 30 s after its stream began is closed with `reason: "ringback"`; `ringingMs` is how long the
line rang in the call.

Use one stable request ID per intended call. Repeating it returns the original
attempt and never dials again, including after a service restart. Reusing it with
a different destination fails. Creation is durably recorded before the provider
request; an ambiguous network failure is `uncertain`, with no automatic retry. The service
settles it by reading Twilio, never by dialing: every minute, at start and on `call-status`, it looks for the call from that line to
that recipient whose creation, in Twilio's log of the call, names this request's answer URL. That call becomes the request's; when there is none once the longest possible call would be over
(`maxCallSeconds` and two minutes), the request is `rejected`: no call was created. Until then, do not attempt another call.
The same minute's read ends a call whose final callback was lost. Status reads the
provider when the Call SID is known. Hangup cancels a ringing call or ends an
answered call. Completion at Twilio alone does not prove a person answered;
voicemail may answer too. The private audio receipt must match the Call SID.

The CLI talks to the running phone process through a mode-0600 Unix socket in
the existing private volume. Ringing, answered and inbound calls share the same
`maxCalls` capacity. Stop the phone supervisor before replacing the plugin;
shutdown attempts to finalize audio and terminate every outstanding outbound call (each is tried, and the ones that could
not be settled are reported together).
No service restart or transport loss automatically redials an uncertain attempt.

## Caller context

An operator can give the install the backend that knows its callers (the call centre's "screen pop"):
`contextBinding: {url, token, deadlineMs}` in the private configuration, where `url` is an HTTP(S) endpoint, `token` its bearer
token and `deadlineMs` how long a call waits for the answer (500..10000). As each inbound call is accepted, Voice POSTs
`{"call": {"id", "remote", "line", "direction", "started_at"}}` to it, the identity coming from the call ticket (never a
model's words) and, when the line's instructions leave room for one, `"max_chars"` (400..6000: the characters of context the session
can still hold, since it shares the provider's session limit (16,000 characters today) with those instructions, so a backend answers with the fullest text that fits and not one
cut off in the middle), and takes `{call_id, status, context?}` as JSON: `available` with `context.text` (1..6000 characters, background
for the model, never read out; where it differs from the line's instructions it wins), `no_match` (the backend knows nothing of
this caller) or `unavailable`. Any of them may add `transfer: false`: nobody can take this call now, so its model is told so and
not given `transfer_call` (without it, a line with a `transferBinding` declares the tool and the backend decides when it is called). Voice holds no records of its own and decides nothing about what may be said.

The question goes out in parallel with the answer to Twilio, so the webhook never waits for it; the media stream's start waits
for the answer up to `deadlineMs`, and the audio behind it waits in order. `no_match`, and a late, failed, mismatched or invalid
answer, leave the call with the line's instructions alone. A caller who hangs up while the answer is pending gets no speech
session. Every inbound call is told it is incoming, with or without a binding, and a call with no context is told its number matches nothing on record; the receipt records
`callerContext` and `callerContextLive` {status, milliseconds}, never the text. The call begins, and its ringback and greeting
with it, only once the answer is in or the deadline has passed, so a caller can hear silence for up to `deadlineMs` after
answering: keep the backend fast. The ask is made only for a call that has been accepted (a call refused for unreadable
instructions asks nothing), and a ticket starts one call, also while its answer is pending.

The ask is one POST with no retry. A refused connection, a redirect (never followed, so the token cannot leave the host named in
`url`), a status other than 2xx, an answer over 120,000 bytes (read up to that and no further, so a backend that never stops
sending costs the cap, not memory) or one that is invalid leaves the call with the line's instructions alone. `http:` sends the
token and the caller's number in clear: use `https:` unless the network is private. The token is 16..512 printable ASCII characters.

Caller ID is whatever Twilio reports and can be spoofed: the backend decides what a number may be told. An incoming call's
instructions with its context are cut to the provider's session limit, the context's end first; an outbound brief that would take the call
past that is refused before dialing.

## Live transfer and connect

`transferBinding: {url, token, deadlineMs}` (shared, `deadlineMs` 500..5000; the URL and token rules of `contextBinding`) names
the operator's backend that decides who a caller is handed to. Voice knows only that URL, the Twilio Voice SDK identity and
ring parameters the backend returns, and the whisper; it holds no roster. With it, a `deepgram`, `elevenlabs` (Max, the one that calls tools) or `gemini` line's model gets one more tool (openai does not declare it; it takes no note from the call). On gemini a note is a user turn sent only between replies (one sent while the model speaks would interrupt it), and the reply that follows is the model taking it:

`transfer_call({whisper})`: `whisper` is 1..300 characters, the brief the colleague reads on their screen before joining (the address, what the owner wants and the gist); it goes to the backend, which decides what the person's ring shows.
The model should call it only once the caller agreed to be connected. It returns at once with
`{status: "ringing", note: "Ringing your colleague now. Keep the caller company; do not say goodbye."}`, because a tool call the
model waits on silences it; every outcome reaches the model later as a message it answers. One transfer runs per call at a time.

Each step is one bounded `POST` of JSON to `url` with `Authorization: Bearer <token>`, answered within `deadlineMs`, never retried:

- `{"action": "claim", "call": {"id", "call_sid", "line", "number", "direction"}, "whisper"}`: `line` is our Twilio number,
  `number` the other party, `direction` `outbound`, `inbound` or `connect`; `id` is the `phone call` request ID of a placed call,
  otherwise its Call SID. Answer `{status: "available", claim_id, person, client, parameters}` (`client` the person's Twilio
  Voice SDK identity, 1..121 of letters, digits, `_ . @ -`; `parameters` 1..12 string values, 1..400 characters each (no NUL), keys
  of letters, digits and `_`, 2000 characters at most URL-encoded: what their app's ring shows; `claim_id` 1..200 of letters,
  digits, `_ . : -`), `{status: "queued", claim_id}` (the person is on another call; the caller
  waits) or `{status: "busy" | "off" | "none" | "unavailable"}`. A failure, a timeout or an invalid answer counts as `unavailable`.
- `{"action": "words", "call": {"call_sid", "line", "number"}, "turns": [{"who": "caller" | "model", "text", "atMs"}], "ended": bool}`: the
  call's words for the person's live panel, sent on any call of a line with this binding: at most one POST per 1.5 s while the
  transcript changed (a trailing one carries the last words), one in flight per call, the last 40 turns each time, and one final
  with `ended: true` when the call closes (also when a transfer ends the persona's stream). Answer `{ok: true}`, ignored; a failed
  one is never repeated and never touches the call.
- `{"action": "joined", "claim_id", "person_call_sid", "room"}` once the person answered (`room`: the conference name); answer `{ok: true}`.
- `{"action": "release", "claim_id", "result", "person_call_sid"?, "seconds"?, "person_ended"?}`, once per claim, `result` one of
  `no_answer`, `declined`, `failed`, `abandoned`, `completed` (`seconds`: Twilio's duration of the person's call, on `completed`).
  `person_ended: true` when the person's own leg ended (sent again for a claim whose owner hung up first, so the backend can end the
  person's other claims). Answer `{ok: true, end?: [Call SID]}`: owner calls the listener hangs up.
- `{"action": "poll", "claim_id"}` every 2 s for a queued claim while its caller is on the line, and for a joined or taken claim
  while it is open. Answer `{status: "wait"}`, `{status: "ring", person, client, parameters}` (ring them as for `available`),
  `{status: "take", person, person_call_sid, hold: {room, call_sid} | null}` (hold that owner, hand over, move this caller and the
  person's existing leg into a new room), `{status: "back", person_call_sid, end}` (resume this held owner, bring the person's leg
  into their room, hang up `end`), `{status: "pass", claim_id, person, client, parameters, room}` (the person on this joined or taken
  call brings in another the backend claimed: ring their app and on answer put them into `room`, no handover and
  nobody moved; their claim then polls and releases like a joined one), `{status: "drop"}` (released by the backend; the model
  books a callback) or `{status: "ended"}`.
  While polling a joined or taken claim the listener also reads its owner's call at Twilio; one that ended releases `completed`.
- `{"action": "taken", "claim_id", "room", "person_call_sid"}` after a take, `{"action": "returned", "claim_id"}` after a back
  or an `after` return; answer `{ok: true}`.
- `{"action": "after", "person_call_sid"}` when the person's conference ended under them (their `<Dial>` action, `/transfer/after`):
  answer `{status: "back", claim_id, room, call_sid}` (that held owner is resumed and the person put into `room`) or `{status: "none"}` (their leg ends).

A refused claim: the model is told the colleague cannot join right now (with the status) and to agree a time for a call back.
An available one: Twilio rings `client:<client>?<parameters>` (the parameters reach the app as the call's custom parameters,
`call.customParameters`) from the call's line for 20 s, recording both channels. The app shows who calls before the person
answers, so answering is joining: no whisper is spoken and no key is pressed. The person's callbacks are
`origin + pathPrefix + /transfer/answer|status`, each
signed by Twilio and checked like `/incoming`; so are `/transfer/after` and `/transfer/hold|quiet` (a held owner hears
"One moment please, they will be right back." once, then quiet). The person always joins with `endConferenceOnExit` false. The caller stays on the stream with the model the whole time: Twilio drops a
`<Connect><Stream>` the moment its call is redirected, so the caller moves only after the person answered.

- Answered: the backend gets `joined`, the person waits in a conference of their own, the model is told the colleague is on the
  line and to say one short sentence handing over. Once that reply has played at Twilio (its mark), or 10 s after the answer at most,
  the caller's call is redirected into the conference (its Twilio time limit lifted to 4 hours: no model is on it any more). The
  model's call ends with reason `transferred` and `transfer: {person, personCallSid, at}` on its receipt (`call-status` reports
  `transferred`, terminal, for a placed call); it frees its `maxCalls` place, and `maxCallSeconds` and `idleSeconds` stop
  applying. The receipt's transcript is what was said up to the handover. Either side leaving ends the conference; the person's
  call ending is released `completed` with `seconds`.
- No answer, a decline (the call ends busy), or a failed call (no app registered for the identity): released `no_answer`,
  `declined` or `failed`, and the model is told the colleague did not pick up. A person who answered and hung up before the caller arrived is
  `declined` and the caller is not moved; a failed redirect is `failed`.
- The model's call ends while the person rings (the caller hangs up, `end_call`, the time limit): the person's call is cancelled
  and the claim released `abandoned`.

Receipts keep `transfers` (each attempt's status, person and the person's Call SID), `handover` (`played`, `cap` or `closed`)
and `transferReleaseFailed` when a release went unacknowledged.

`phone connect --to NUMBER --from LINE --request-id ID --whisper - < whisper.txt` (the whisper on stdin, 1..300 characters)
rings a person before dialing a party: it claims with `{id: ID, call_sid: null, line: LINE, number: NUMBER, direction: "connect"}`
and the whisper (the backend puts it on the ring).
A refused claim exits 3 with `{requestId, status, refused: true}` on stdout and keeps nothing, so the same ID may ask again later.
Otherwise the person is rung as above, and on answer the backend gets `joined` and the person's call dials `NUMBER` from `LINE`
(30 s, recorded from answer on both channels). `phone call-status --request-id ID` reports `ringing_person`, `joined`,
`completed` (with `seconds`), `no_answer`, `declined` or `failed`. The request ID is idempotent like `phone call`, one ID names
one call or one connect request, and connect requests outlive a service restart (`transfers.sqlite`). A connect takes no
`maxCalls` place: no speech session is involved.

## Updating a live listener

Two listeners may run on one stable host behind its existing ingress. Optional private
`pathPrefix` (one segment, for example `/voice-a`) pins a listener's media and outbound
callbacks to that listener. The unprefixed `/incoming` remains the public inbound entry;
ingress selects its current listener. Forward the original signed URL unchanged.

`phone drain` atomically refuses new inbound admissions and outbound starts without
closing admitted tickets, ringing calls or audio. `phone capacity` reports `idle` only
after that listener's tickets, audio/receipt work and pending outbound attempt clear.
`phone resume` reopens admission. The barrier is saved privately before acknowledgment,
so a supervisor restart cannot reopen a drained listener. These operations use the private control socket.
Switch new inbound calls to a verified replacement before draining the old listener;
stop it only once idle. An uncertain outbound attempt keeps it non-idle until it is settled (above).
SIGTERM itself still terminates calls: it is not a drain operation.

Keep each listener's private volume across replacement, including its request journal.
Call receipts also live under `phone/receipts/<CallSid>.json`; `phone receipt` retains
the latest-receipt interface. The caller owns the shared task/claim and records the
listener and original request ID before dialing. Recovery inspects that same attempt
through its owning listener before any new action. Separate listener journals alone
do not deduplicate a request sent to both listeners. This plugin creates no task queue.

## Recording

Every call the bridge admits, inbound or outbound, is recorded at Twilio. When the
media stream's start event is accepted, the service makes one Calls Recordings API
request for that Call SID (`RecordingChannels=dual`, `RecordingTrack=both`) with the
configured account SID and auth token. The recording stays in the Twilio account and
is retrievable there by Call SID. This plugin stores no audio. Outbound call
creation still sends `Record=false`; the stream-start request covers both directions
with one code path.

The request is a single attempt that never delays the audio bridge. If Twilio rejects
it or it fails, the call continues unrecorded and nothing is retried. The private
receipt (`phone receipt`, and `call-status` for the matching Call SID) reports the
outcome with codes and SIDs only:

```json
{"recording": {"state": "started", "sid": "RE..."}}
{"recording": {"state": "failed", "code": "HTTP_403"}}
```

`failed` carries `HTTP_<status>` for a Twilio error response and `ERROR` for any other
failure, including a timeout. It means a recording start was not confirmed; after a
timeout a recording may still exist, so check the Twilio account. The receipt is
written when the call ends, after the recording request has settled.

The operator is responsible for any recording notice to callers and for the laws
that apply to recording; the phone `instructions` can state the notice.

## Boundary and evidence

Phone callers are external callers, not authenticated Ez owners. This channel has
no native-agent delegation, owner history, workspace access or external-action
tools. Its tools are `end_call` and, on a deepgram, elevenlabs or gemini line with a `transferBinding`, `transfer_call` (see Tools, Live transfer); a legacy
client delegation (`tools: false`) receives a fixed capability-unavailable result. This plugin stores no audio; Twilio
holds the call recording. What it keeps, all in its private volume (mode 0600, readable by the operator only): each call's
receipt (call and provider IDs, the digest of the line instructions, input/output byte counts, provider error code, final usage, the recording outcome, the
ring and the call's transcript, up to 100,000 characters), kept until the operator removes it; outbound requests with
their briefs (`calls.sqlite`). A caller context is chosen by the caller ID Twilio reports, which a caller can spoof:
anyone presenting a known number may be answered with that number's context, so the backend should supply only what the line
may hear from that number.
These counts prove transport activity, not audible quality or semantic accuracy.
No automatic dialing, redial, replacement provider or model fallback exists.

The signed HTTP webhook creates a short-lived single-use ticket bound to the
Twilio Call SID. The signed media upgrade must present it in its start event,
with the configured account and the expected audio format. Up to `maxCalls` calls run at a
time. The provider must report readiness (GPT-Live `session.started`, ElevenLabs
`session.updated`, Gemini `setupComplete`) before input is forwarded; startup buffering is bounded. With GPT-Live, caller
hangup sends `session.close` and waits for `session.closed` to confirm final usage. Service shutdown also waits for this
finalization and durable receipt storage; a receipt write failure is reported.
A connection failure without that event, and any provider with no close handshake,
is explicitly unconfirmed. Voice does not synchronize Twilio's playback
buffer with the model's full-duplex output beyond clearing it when ElevenLabs or Gemini report a barge-in and waiting for it
to drain before an `end_call` hangup; interruption
quality needs later work and must not be treated as accepted by synthetic transport tests.

Audible acceptance: an authorized person calls the routed number, the model responds
audibly in the same call, a second turn works, hangup stops the provider session,
and provider finalization is verified in its private receipt. Only that
proves the provider bypass end to end. A routing restoration test must also pass
before decommissioning a temporary endpoint. No production readiness or latency claim
is made from unit tests, process health or byte counts.

References: [OpenAI WebSocket audio](https://developers.openai.com/api/docs/guides/voice-websockets?api=live),
[ElevenLabs Realtime](https://elevenlabs.io/docs/eleven-agents/guides/openai-realtime-compatibility),
[Gemini Live API](https://ai.google.dev/api/live),
[Twilio Media Streams](https://www.twilio.com/docs/voice/media-streams/websocket-messages).

Outbound API reference: [Twilio Call resource](https://www.twilio.com/docs/voice/api/call-resource).

## Information tools

An operator can give the install the backend that answers its information tools: `toolBinding: {url, token, deadlineMs}` in
the private configuration, where `url` is an HTTP(S) endpoint, `token` its bearer token and `deadlineMs` how long a read may
take (500..15000). As the listener starts, `GET url` must answer `{tools: [Responses function definitions]}` (up to 12, never
`end_call`), or the listener does not start. Each read is one `POST` of `{call: {id, remote, line, direction, started_at}, turn,
name, arguments}`; its JSON answer must echo `call_id` and `turn`. Call metadata comes from the authenticated Twilio admission
ticket, outside model arguments. The backend owns validation, read permissions and data; Voice never supplies arbitrary CLI or
shell access to the model, follows no redirect and reads an answer up to 120,000 bytes. There is no Ez command in the path: one
starts a container (about 2.5 s on a live host), and a speech provider gives up on a turn that waits for a few.

GPT-Live exposes these tools through Responses delegation and ElevenLabs Max calls them natively.
Each bridge cancels pending work on a superseding request, interruption or close, refuses duplicate
call IDs, and discards late results. A read past `deadlineMs`, or a failed one, is explicitly
unavailable. ElevenLabs supplies speech-start boundaries; GPT-Live supplies delegation IDs,
which bind its backend request generations and scope cancellation. Transcript fragments cannot
reliably identify complete GPT-Live turns. Receipts keep tool names, status, duration and
cancellation counts, not retrieved private bodies.
The caller context the backend returns is labelled as historical evidence before a new greeting.
The bound plugin is trusted operator configuration; its domain read-only enforcement is required
for speech sessions that must not write. No native-agent delegation is granted to phone callers.

Caller audio is queued until provider readiness and forwarded even while local ringback plays.
An audible startup gets a single 250 ms acknowledgment window after its queued audio is forwarded before the greeting is
requested; continuing line noise cannot extend that wait (raw line energy cannot tell speech from noise, and the provider owns
turn-taking). Once the provider has produced words (the caller's transcript or the model's) or the model has sounded, no
greeting is requested; a bare speech start does not count. The ElevenLabs adapter also declines it while a reply is on its way
or the caller's speech (as the provider reports it) is still open, and the bridge asks again one window after each caller stop,
so a caller who is mid-sentence is not talked over and a voice-activity blip with no words still gets the greeting. A caller
turn that never closes (a speech-like background) cannot leave the call silent: 5 s after the caller's audio was flushed the
greeting is sent anyway; a reply already in flight is never overridden. The other adapters send the greeting as asked. Deepgram refuses an injected message while somebody speaks: the receipt then carries the
warning `injection_refused` and nothing else is done.
ElevenLabs receives a call-connected event before its initial response request; an empty
response request alone is not reliable proof of an audible greeting.

### Deepgram cascaded speech

`ttsSpeed` sets ElevenLabs speaking rate for one Deepgram line (`0.7`–`1.2`; `1.0` is normal).
When set, the listener relays that call's TTS WebSocket and applies `voice_settings.speed` on each
context initialization. It never edits the saved ElevenLabs voice or falls back to an untuned rate.
The relay uses a call-bound token and a fixed ElevenLabs endpoint; the ElevenLabs key stays in Voice.
The public origin must forward WebSocket upgrades under `pathPrefix` (the same ingress as media).
An unset speed retains the provider default. `phone doctor` shows the configured rate; a real call's
receipt has `ttsSpeed` and `tts: {speed, contexts}` for contexts sent to synthesis. This records the request, not provider acceptance or audible pace. A call the upstream ended has `tts.upstream` (the close code or HTTP status); `tts.redials` counts new sockets dialed after an unused one was retired (a v4 line, where ElevenLabs closes a socket with no first message in 20 s). `phone probe` verifies
provider readiness only and reports `speedVerified: false`; it does not synthesize speech.

`greetingFile: "agent/personas/sharon-greeting.md"` (deepgram, with `instructionsFiles`) names a workspace file with the line's fixed
inbound greeting (at most 300 characters, read fresh at each call's start like the instructions; unreadable means the call is
refused and the path recorded). Deepgram speaks it at once without a language-model request, so the caller hears it in under a
second instead of waiting 3 to 5 s for the model to write it. The wording stays the operator's, in the workspace, not in Voice.
Outbound calls get none (the callee speaks first), and a line without the file has its model write the greeting.

`pronunciations: {"Quarre": "Kwahr-ee"}` (deepgram) makes the same relay replace each listed word (whole word, any case, also when the
model's text splits it between two frames) in the text it speaks, so the model writes a brand or street name in its ordinary
spelling and the voice says it the operator's way. Only a trailing fragment that could begin a listed word is held, until the
next frame, a flush, a close or the end of the stream. Values are plain text (1..80 characters, no markup); an ElevenLabs
alias dictionary was tried first and rendered the word right about 75% of the time, a respelled text 24 of 24. A line with
`pronunciations` and no `ttsSpeed` leaves the voice settings alone. A receipt's `tts.pronunciations` counts the words; it
records the request, not what was audibly said.


`provider: "deepgram"` uses the managed Voice Agent session with Flux (`flux-general-en`, v2)
turn detection, Google `gemini-3.8-flash` and ElevenLabs `eleven_flash_v2_5`. The model thinks by default, which on a phone line is a 5 to 17 s wait
for a first token; set `thinking: "low"` (about 2.5 s a request). It is English-only
for now. `apiKey` is the Deepgram key; `llmApiKey` is the Google AI Studio key and `ttsApiKey`
is the ElevenLabs key. `voice` is an ElevenLabs voice ID. Supply all three through private
configuration stdin. Deepgram receives the two BYO keys to connect to those providers.
Arbitrary endpoints and alternative stack models are not accepted. The bridge does not
run its own STT/LLM/TTS loop or choose a fallback model.

The adapter waits for Welcome, submits Settings, and waits for SettingsApplied before audio.
The generic call-connected turn requests an inbound greeting; persona wording remains in
the operator's instructions. Every admitted client function, including `end_call`, receives its protocol response; the bridge allows its existing 12-second closing window before Twilio playback drain, because audio-done events do not identify the post-tool response. Native functions use the existing tool registry, with
`defer_until_eot` so speculative turn detection cannot end the call. Gemini thought signatures
return only with their originating function response. Cancelled functions receive no response,
and late results cannot cross calls or turns. A readiness probe alone does not establish
LLM/TTS compatibility, audible output, tool use or conversation quality: exercise a real
provider call through the installed plugin before selecting this stack for live callers.

Provider contracts: [message flow](https://developers.deepgram.com/docs/voice-agent-message-flow),
[BYO LLM](https://developers.deepgram.com/docs/voice-agent-llm-models),
[BYO TTS](https://developers.deepgram.com/docs/voice-agent-tts-models),
[functions](https://developers.deepgram.com/docs/voice-agent-function-call-request).

Deepgram currently accepts `ttsModel: "eleven_flash_v2_5"` (also the default). ElevenLabs v4 Turbo requires its Text-to-Dialogue WebSocket protocol, which this managed provider integration does not speak. It is refused at configuration time rather than producing a silent call. No automatic model substitution occurs.

File-backed instructions require the Linux Docker runtime: containment is verified using the opened descriptor under `/proc/self/fd`, so a parent-directory swap cannot redirect a read outside its root. Native non-Linux file loading is refused. Packed Docker/CI runs the filesystem stories.

The managed final-response window can leave the line open briefly after a goodbye. It is bounded by the existing end-call limit; an unrelated earlier AudioDone cannot close the call before the final response. Audible greeting activity also arms the configured idle timer when the caller remains silent.

## Side coach (advice)

An operator can give a Deepgram or GPT-Live line a side coach: `advice: true` on the line and one shared installed command,
`adviceBinding: {alias, invoke, deadlineMs}`, for example `{"alias": "advice", "invoke": ["evaluate", "-"], "deadlineMs": 4000}`.
It is off by default. Voice holds no classifier, rules or coach key; the installed command owns what a note means.

Each finished caller utterance goes to the command on stdin as `{call, turn, text, history, deadline_at}`, with identity
from the call ticket, never from model arguments. It answers `{call_id, turn, status, advice?}`: status `available`,
`no_match` or `unavailable`; advice `{id, text, source, source_revision, confidence}`, text at most 6,000 characters (a director note runs about 3,300).

A coached line's language-model requests come through the listener: Deepgram's think endpoint is
`origin + pathPrefix + /think/...` with a per-call bearer token, and the listener holds the Google key and streams the
answer back. The latest note joins the caller's latest words in each request until a newer one replaces it; a request
that continues after a tool call goes as it is. Nothing waits for the coach, and a note never joins the standing
prompt: in real-provider runs any `UpdatePrompt` addition, whatever it said and whenever it landed, sent the model
into lookups on every call. A lookup slower than `deadlineMs` (500..5000), one a newer utterance overtook, or one that
repeats the current note adds nothing.

A GPT-Live session has no model request to relay: there the latest note joins the session as trusted application
instructions with `session.instructions.append` (at most 500 tokens), in a quiet moment: 1.2 s after the model's last
words and after its audible audio has played at Twilio, with the caller's words answered, no delegated work in flight
and the call not ending (end_call); a delegation that never reports its end holds a note for 20 s at most. In real-provider runs an addition as the caller began garbled the caller's words,
and one timed from the model's words alone (they run ahead of its audio) cut replies and goodbyes short; thinking context
(`session.thinking.append`) stopped end_call delegation altogether (0 of 6 hang-ups against 4 of 6 without).
Each note says it replaces the earlier ones; a call adds at most eight. Other providers refuse `advice`.

The receipt's `advice` lists each lookup's status, timing, note ID, source revision and how many requests carried it,
never the note's text. Carrying a note is not proof the model used it; check on real calls that the model never
reads one out.

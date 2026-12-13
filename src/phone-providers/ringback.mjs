// The line rings on while the speech session starts: an answered call hears the North American ringback (440 + 480 Hz,
// two seconds on, four off) until the model's first audible words, so the seconds a provider takes to start sound like the
// phone still ringing, not a silent pickup a caller talks into. Mu-law frames of 20 ms, as Twilio Media Streams carry them.
import {pcmToUlaw, ulawToPcm, FRAME} from './g711.mjs';

const RATE = 8000, ON = 100, OFF = 200; // frames of 20 ms: 2 s of tone, 4 s of quiet
const AMPLITUDE = 4000; // each of the two tones, about -18 dBFS together: a ring, not a blast
const AUDIBLE = 400; // RMS of a frame above which provider audio is speech, not the silence some providers stream

const tone = Int16Array.from({length: ON * FRAME}, (_, i) =>
  Math.round(AMPLITUDE * (Math.sin(2 * Math.PI * 440 * i / RATE) + Math.sin(2 * Math.PI * 480 * i / RATE))));
const toneFrames = Array.from({length: ON}, (_, f) => pcmToUlaw(tone.subarray(f * FRAME, (f + 1) * FRAME)).toString('base64'));
const quiet = Buffer.alloc(FRAME, 0xff).toString('base64'); // mu-law silence
export const RING_CYCLE = [...toneFrames, ...Array(OFF).fill(quiet)];

// The loudest 20 ms frame of a chunk of mu-law audio (base64), as RMS.
export function level(base64) {
  const samples = ulawToPcm(Buffer.from(base64, 'base64'));
  let loudest = 0;
  for (let start = 0; start < samples.length; start += FRAME) {
    const frame = samples.subarray(start, start + FRAME);
    let sum = 0;
    for (const s of frame) sum += s * s;
    if (frame.length) loudest = Math.max(loudest, Math.sqrt(sum / frame.length));
  }
  return loudest;
}

// A call-progress tone is not a person: an outbound call whose far end played ringback for 77 s had every 2 s burst taken for the
// caller's voice, and the model, nudged to answer each one, invented a conversation and an opt-out (live calls, 2026-12-11). Such a
// tone puts nearly all of a frame's energy on its two frequencies (ringback 440 + 480 Hz, busy and reorder 480 + 620, dial 350 + 440,
// and the 400 + 450 and 425 Hz tones abroad): on those calls every tone frame had a share of 1.0 or more (Goertzel power of the pair
// against the frame's energy), while real callers' speech had a median of 0.13 to 0.25. A frame at TONE_SHARE or above is a tone.
const TONE_PAIRS = [[350, 440], [440, 480], [480, 620], [400, 450], [425, 425]];
const TONE_SHARE = 0.7;
const goertzel = (frame, hz) => {
  const k = 2 * Math.cos(2 * Math.PI * hz / RATE); let s1 = 0, s2 = 0;
  for (const x of frame) { const s = x + k * s1 - s2; s2 = s1; s1 = s; }
  return s1 * s1 + s2 * s2 - k * s1 * s2;
};
const tonal = (frame, energy) =>
  TONE_PAIRS.some(([a, b]) => 2 * (goertzel(frame, a) + (a === b ? 0 : goertzel(frame, b))) / (frame.length * energy) >= TONE_SHARE);

// The loudest 20 ms frame of a chunk of mu-law audio (base64) that could be a person, as RMS: call-progress tones count as silence.
export function voiceLevel(base64) {
  const samples = ulawToPcm(Buffer.from(base64, 'base64'));
  let loudest = 0;
  for (let start = 0; start < samples.length; start += FRAME) {
    const frame = samples.subarray(start, start + FRAME);
    let energy = 0;
    for (const s of frame) energy += s * s;
    const rms = frame.length ? Math.sqrt(energy / frame.length) : 0;
    if (rms > loudest && !tonal(frame, energy)) loudest = rms;
  }
  return loudest;
}

// Whether a chunk of mu-law audio (base64) is a call-progress tone: some frame of it is audible, and every audible frame is a tone. The
// line is then still ringing (or busy), whatever Twilio said about the call: nobody is there yet.
export function progressTone(base64) {
  const samples = ulawToPcm(Buffer.from(base64, 'base64'));
  let heard = false;
  for (let start = 0; start < samples.length; start += FRAME) {
    const frame = samples.subarray(start, start + FRAME);
    let energy = 0;
    for (const s of frame) energy += s * s;
    if (!frame.length || Math.sqrt(energy / frame.length) <= AUDIBLE) continue;
    if (!tonal(frame, energy)) return false;
    heard = true;
  }
  return heard;
}

// Whether a chunk of mu-law audio (base64) carries speech: any 20 ms frame of it above the silence level.
export function audible(base64) {
  const samples = ulawToPcm(Buffer.from(base64, 'base64'));
  for (let start = 0; start < samples.length; start += FRAME) {
    const frame = samples.subarray(start, start + FRAME);
    let sum = 0;
    for (const s of frame) sum += s * s;
    if (frame.length && Math.sqrt(sum / frame.length) > AUDIBLE) return true;
  }
  return false;
}

import {pcmToUlaw, FRAME} from './phone-providers/g711.mjs';

// Touch tones (DTMF) played into the call as audio: Twilio's media stream takes no digits from us, and a G.711 line carries in-band
// tones to the far end, which is how a call gate ("press any key to continue") or a phone menu hears a key.
const ROWS = [697, 770, 852, 941], COLS = [1209, 1336, 1477, 1633];
const KEYS = ['123A', '456B', '789C', '*0#D'];
const RATE = 8000, TONE_MS = 200, GAP_MS = 100, AMPLITUDE = 7000; // each of the two tones, about -13 dBFS: loud enough, never clipped
export const MAX_DIGITS = 20;
export const KEYPAD = /^[0-9*#]{1,20}$/;

export function touchTones(digits) {
  const samples = [];
  for (const digit of digits) {
    const row = KEYS.findIndex(keys => keys.includes(digit)), [low, high] = [ROWS[row], COLS[KEYS[row].indexOf(digit)]];
    for (let n = 0; n < RATE * TONE_MS / 1000; n++) samples.push(Math.round(AMPLITUDE * (Math.sin(2 * Math.PI * low * n / RATE) + Math.sin(2 * Math.PI * high * n / RATE))));
    for (let n = 0; n < RATE * GAP_MS / 1000; n++) samples.push(0);
  }
  const ulaw = pcmToUlaw(Int16Array.from(samples)), frames = [];
  for (let at = 0; at < ulaw.length; at += FRAME) frames.push(ulaw.subarray(at, at + FRAME).toString('base64'));
  return frames;
}

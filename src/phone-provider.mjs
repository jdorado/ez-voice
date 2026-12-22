export const sid = (value, prefix) => typeof value === 'string' && new RegExp(`^${prefix}[a-fA-F0-9]{32}$`).test(value);
export const phone = value => typeof value === 'string' && /^\+[1-9]\d{6,14}$/.test(value);

const routeFields = number => ({VoiceUrl: number.voice_url || '', VoiceMethod: number.voice_method || 'POST',
  VoiceFallbackUrl: number.voice_fallback_url || '', VoiceFallbackMethod: number.voice_fallback_method || 'POST',
  VoiceApplicationSid: number.voice_application_sid || '', TrunkSid: number.trunk_sid || ''});

export class PhoneNumber {
  constructor(config, fetchImpl = fetch) { this.config = config; this.fetch = fetchImpl; this.root = `https://api.twilio.com/2010-04-01/Accounts/${config.accountSid}`; }
  async request(path, form) {
    const response = await this.fetch(this.root + path, {method: form ? 'POST' : 'GET', redirect: 'error',
      headers: {Authorization: 'Basic ' + Buffer.from(`${this.config.accountSid}:${this.config.authToken}`).toString('base64'),
        ...(form ? {'Content-Type': 'application/x-www-form-urlencoded'} : {})},
      ...(form ? {body: new URLSearchParams(form).toString()} : {}), signal: AbortSignal.timeout(12000)});
    if (!response.ok) { const error = Error(`Twilio phone request failed (HTTP ${response.status}); inspect the receipt before retrying`); error.status = response.status; throw error; }
    const value = await response.text(); if (value.length > 100000) throw Error('Phone response too large');
    return JSON.parse(value);
  }
  async get() {
    const result = await this.request('/IncomingPhoneNumbers.json?' + new URLSearchParams({PhoneNumber: this.config.number, PageSize: '20'}));
    const row = result.incoming_phone_numbers?.find(row => row.phone_number === this.config.number && row.account_sid === this.config.accountSid);
    if (!row || !sid(row.sid, 'PN') || row.capabilities?.voice !== true) throw Error('Configured number is not voice-capable in this Twilio account');
    return {numberSid: row.sid, number: row.phone_number, route: routeFields(row)};
  }
  answerUrl(requestId) { return this.config.origin + (this.config.pathPrefix || '') + '/incoming?' + new URLSearchParams({outbound: requestId}); }
  async createCall(to, requestId, from = this.config.number) {
    const url = this.answerUrl(requestId);
    return this.request('/Calls.json', {To: to, From: from, Url: url, Method: 'POST',
      StatusCallback: url + '&status=1', StatusCallbackMethod: 'POST', Timeout: '45', TimeLimit: String((this.config.maxCallSeconds ?? 180) + 15), Record: 'false'});
  }
  async getCall(callSid) {
    if (!sid(callSid, 'CA')) throw Error('Invalid Call SID');
    return this.request(`/Calls/${callSid}.json`);
  }
  // The call Twilio created for this request, or undefined: among the calls from `from` to `to` created between `since` and `until` (ms),
  // the one whose creation, in Twilio's own log of the call, names the request's answer URL. Two calls of the same line to the same
  // person at the same moment (another request, the other listener, the operator's dialer) are told apart by it and nothing else.
  // Twilio may take 15 minutes after a call's end to have its log: a call without its creation there is unread, and that throws.
  async findCall({to, from, requestId, since, until}) {
    const prefix = `/2010-04-01/Accounts/${this.config.accountSid}`, url = this.answerUrl(requestId);
    let path = '/Calls.json?' + new URLSearchParams({To: to, From: from, PageSize: '20'}), unread; // newest first
    while (path) {
      const page = await this.request(path);
      if (!Array.isArray(page.calls)) throw Error('Twilio call list has no calls');
      const recent = page.calls.filter(call => Date.parse(call.date_created) >= since);
      for (const call of recent) {
        if (Date.parse(call.date_created) > until || call.direction !== 'outbound-api' || !sid(call.sid, 'CA')) continue;
        const log = await this.request(`/Calls/${call.sid}/Events.json?PageSize=20`);
        if (!Array.isArray(log.events)) throw Error('Twilio call has no event log');
        const creation = log.events.find(event => event.request?.method === 'POST' && event.request.url?.endsWith(prefix + '/Calls.json'));
        if (creation?.request.parameters?.url === url) return call;
        if (!creation) unread = call.sid;
      }
      const next = recent.length === page.calls.length && page.next_page_uri;
      if (next && !next.startsWith(prefix + '/Calls.json?')) throw Error('Unexpected Twilio call list page');
      path = next ? next.slice(prefix.length) : null;
    }
    if (unread) throw Error(`Twilio has no log yet of a call that may be this request's (${unread})`);
  }
  async startRecording(callSid) {
    if (!sid(callSid, 'CA')) throw Error('Invalid Call SID');
    const recording = await this.request(`/Calls/${callSid}/Recordings.json`, {RecordingChannels: 'dual', RecordingTrack: 'both'});
    if (!sid(recording?.sid, 'RE')) throw Error('Twilio recording response has no Recording SID');
    return recording;
  }
  async endCall(callSid, status) {
    if (!sid(callSid, 'CA') || !['canceled','completed'].includes(status)) throw Error('Invalid call termination');
    return this.request(`/Calls/${callSid}.json`, {Status: status});
  }
  // A transfer's call to the person (src/phone-transfer.mjs): rings 20 s, recorded on both channels, answered by the whisper URL.
  async createPersonCall({to, from, url, statusCallback}) {
    return this.request('/Calls.json', {To: to, From: from, Url: url, Method: 'POST', StatusCallback: statusCallback, StatusCallbackMethod: 'POST',
      Timeout: '20', Record: 'true', RecordingChannels: 'dual'});
  }
  // New TwiML for a call in progress (a transferred caller into the conference). The call's own time limit is lifted to Twilio's
  // maximum: a placed call was created with maxCallSeconds, which binds a model, not a person.
  async redirectCall(callSid, twiml) {
    if (!sid(callSid, 'CA')) throw Error('Invalid Call SID');
    return this.request(`/Calls/${callSid}.json`, {Twiml: twiml, TimeLimit: '14400'});
  }
  // Holds or resumes one participant of a transfer conference, found by its room name (src/phone-transfer.mjs).
  async holdParticipant(room, callSid, hold, holdUrl) {
    if (!sid(callSid, 'CA') || typeof room !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(room)) throw Error('Invalid conference participant');
    const found = await this.request('/Conferences.json?' + new URLSearchParams({FriendlyName: room, Status: 'in-progress'}));
    const conference = found.conferences?.find(c => c.friendly_name === room && sid(c.sid, 'CF'));
    if (!conference) throw Error('No conference in progress for that room');
    return this.request(`/Conferences/${conference.sid}/Participants/${callSid}.json`, hold ? {Hold: 'true', HoldUrl: holdUrl, HoldMethod: 'POST'} : {Hold: 'false'});
  }
  async set(numberSid, form) {
    if (!sid(numberSid, 'PN')) throw Error('Invalid phone number SID');
    await this.request(`/IncomingPhoneNumbers/${numberSid}.json`, form);
  }
}

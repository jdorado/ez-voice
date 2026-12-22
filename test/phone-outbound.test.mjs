import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import net from 'node:net';
import {mkdtemp,rm,stat,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import WebSocket from 'ws';
import {PhoneCalls,phoneControl,servePhoneControl,callOptions,LAST_CALL} from '../src/phone-calls.mjs';
import {PhoneNumber} from '../src/phone-provider.mjs';
import {servePhone,twilioSignature} from '../src/phone.mjs';
import {mailboxGreeting} from '../src/phone-voicemail.mjs';

const config={apiKey:'sk-synthetic123456789',accountSid:'AC'+'1'.repeat(32),authToken:'2'.repeat(32),number:'+15551230001',origin:'https://phone.example.com',instructions:'Synthetic test'};
const id='outbound-synthetic',to='+15551230002',callSid='CA'+'3'.repeat(32),streamSid='MZ'+'4'.repeat(32),recordingSid='RE'+'8'.repeat(32);
const wait=async fn=>{for(let i=0;i<100;i++){if(fn())return;await new Promise(resolve=>setTimeout(resolve,10));}throw Error('Timed out');};
class AudioProvider extends EventEmitter {
  readyState=WebSocket.OPEN;bufferedAmount=0;events=[];
  constructor(){super();setImmediate(()=>this.emit('open'));}
  send(raw){const event=JSON.parse(raw);this.events.push(event);if(event.type==='session.start')setImmediate(()=>this.emit('message',Buffer.from(JSON.stringify({type:'session.started',session:{id:'live_synthetic'}}))));if(event.type==='session.close')setImmediate(()=>this.emit('message',Buffer.from(JSON.stringify({type:'session.closed',usage:{seconds:1}}))));}
  close(){this.readyState=WebSocket.CLOSED;this.emit('close');}
  terminate(){this.close();}
}
class TwilioProvider {
  creates=0;ends=[];
  value={sid:callSid,account_sid:config.accountSid,from:config.number,to,direction:'outbound-api',status:'queued'};
  async createCall(){this.creates++;return {...this.value};}
  async getCall(){return {...this.value};}
  async endCall(_sid,status){this.ends.push(status);this.value.status=status;return {...this.value};}
}
// Synthetic Twilio REST client: the tests never reach api.twilio.com.
function recorder(){const requests=[];return {requests,provider:new PhoneNumber(config,async(url,options)=>{requests.push({url,options});return new Response(JSON.stringify({sid:recordingSid}),{status:201});})};}
async function fixture(t){
  const directory=await mkdtemp(join(tmpdir(),'voice-outbound-'));
  const provider=new TwilioProvider(),calls=new PhoneCalls(directory,config,provider);
  t.after(async()=>{calls.close();await rm(directory,{recursive:true,force:true});});
  return {directory,provider,calls};
}
function params(status='in-progress'){return new URLSearchParams({AccountSid:config.accountSid,CallSid:callSid,From:config.number,To:to,Direction:'outbound-api',CallStatus:status});}
async function post(port,path,body){return fetch(`http://127.0.0.1:${port}${path}`,{method:'POST',body,headers:{'x-twilio-signature':twilioSignature(config.authToken,config.origin+path,body)}});}

test('private call command dials once, signed answer streams audio, and terminal callback releases the line',async t=>{
  const {directory,provider,calls}=await fixture(t);let audio,receipt,ws;
  const web=await servePhone(config,{port:0,host:'127.0.0.1',calls,provider:recorder().provider,socketFactory:()=>audio=new AudioProvider(),record:async value=>{receipt=value;}});
  const control=await servePhoneControl(directory,frame=>frame.action==='call'?calls.call({requestId:frame.requestId,to:frame.to},web.busy):calls.status(frame.requestId));
  try {
    assert.equal((await stat(join(directory,'phone.sock'))).mode&0o777,0o600);
    assert.equal((await stat(join(directory,'calls.sqlite'))).mode&0o777,0o600);
    const created=await phoneControl(directory,'call',{requestId:id,to});assert.equal(created.created,true);assert.equal(created.callSid,callSid);
    await assert.rejects(()=>phoneControl(directory,'call',{requestId:'second',to}),/busy/);
    assert.equal((await phoneControl(directory,'call',{requestId:id,to})).created,false);assert.equal(provider.creates,1);
    const inbound=new URLSearchParams({AccountSid:config.accountSid,CallSid:'CA'+'5'.repeat(32),To:config.number});
    assert.match(await (await post(web.port,'/incoming',inbound)).text(),/Reject reason="busy"/);
    const path='/incoming?outbound='+id;
    const wrong=params();wrong.set('To','+15551230003');assert.equal((await post(web.port,path,wrong)).status,403);
    const response=await post(web.port,path,params());assert.equal(response.status,200);
    const ticket=(await response.text()).match(/value="([a-f0-9]+)"/)[1];
    provider.value.status='in-progress';
    ws=new WebSocket(`ws://127.0.0.1:${web.port}/media`,{headers:{'x-twilio-signature':twilioSignature(config.authToken,config.origin+'/media')}});
    const output=[];ws.on('message',raw=>output.push(JSON.parse(raw.toString())));
    await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});
    ws.send(JSON.stringify({event:'start',start:{accountSid:config.accountSid,callSid,streamSid,customParameters:{ticket},mediaFormat:{encoding:'audio/x-mulaw',sampleRate:8000,channels:1}}}));
    await wait(()=>audio?.events.some(event=>event.type==='session.start'));
    ws.send(JSON.stringify({event:'media',media:{payload:'//8='}}));await wait(()=>audio.events.some(event=>event.type==='session.input_audio.append'));
    audio.emit('message',Buffer.from(JSON.stringify({type:'session.output_audio.delta',delta:'//8='})));await wait(()=>output.length);
    assert.equal(output[0].media.payload,'//8=');ws.close();await wait(()=>receipt);
    assert.equal(receipt.callSid,callSid);assert.equal(receipt.finalized,true);assert.equal(receipt.inputBytes,2);assert.equal(receipt.outputBytes,2);
    provider.value.status='completed';assert.equal((await post(web.port,path+'&status=1',params('completed'))).status,204);
    assert.equal(calls.pending(),undefined);assert.equal((await phoneControl(directory,'call-status',{requestId:id})).status,'completed');
    assert.equal((await post(web.port,path,params())).status,403);
    assert.equal((await phoneControl(directory,'call',{requestId:id,to})).created,false);assert.equal(provider.creates,1);
  } finally {ws?.terminate();await control.close();await web.close();}
});

test('an outbound answer starts exactly one recording for its Call SID and call-status reports its outcome',async t=>{
  const {directory,provider,calls}=await fixture(t),{requests,provider:twilio}=recorder();let audio,receipt,ws;
  const web=await servePhone(config,{port:0,host:'127.0.0.1',calls,provider:twilio,socketFactory:()=>audio=new AudioProvider(),
    record:async value=>{await writeFile(join(directory,LAST_CALL),JSON.stringify(value));receipt=value;}});
  try {
    await calls.call({requestId:id,to},web.busy);provider.value.status='in-progress';
    const path='/incoming?outbound='+id;
    const ticket=(await (await post(web.port,path,params())).text()).match(/value="([a-f0-9]+)"/)[1];
    ws=new WebSocket(`ws://127.0.0.1:${web.port}/media`,{headers:{'x-twilio-signature':twilioSignature(config.authToken,config.origin+'/media')}});
    await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});
    ws.send(JSON.stringify({event:'start',start:{accountSid:config.accountSid,callSid,streamSid,customParameters:{ticket},mediaFormat:{encoding:'audio/x-mulaw',sampleRate:8000,channels:1}}}));
    await wait(()=>audio?.events.some(event=>event.type==='session.start'));
    assert.equal((await calls.status(id)).recording,undefined);
    ws.close();await wait(()=>receipt);
    assert.equal(requests.length,1);assert.equal(requests[0].url,`https://api.twilio.com/2010-04-01/Accounts/${config.accountSid}/Calls/${callSid}/Recordings.json`);
    assert.equal(requests[0].options.body,'RecordingChannels=dual&RecordingTrack=both');
    assert.deepEqual(receipt.recording,{state:'started',sid:recordingSid});
    assert.deepEqual((await calls.status(id)).recording,{state:'started',sid:recordingSid});
    await writeFile(join(directory,LAST_CALL),JSON.stringify({...receipt,callSid:'CA'+'9'.repeat(32)}));
    assert.equal((await calls.status(id)).recording,undefined);
  } finally {ws?.terminate();await web.close();}
});

test('a per-call brief is added to the configured instructions for that outbound call only',async t=>{
  const {directory,provider,calls}=await fixture(t);let audio,receipt,ws;
  const web=await servePhone(config,{port:0,host:'127.0.0.1',calls,provider:recorder().provider,socketFactory:()=>audio=new AudioProvider(),record:async value=>{receipt=value;}});
  try {
    await assert.rejects(()=>calls.call({requestId:id,to,instructions:' '},web.busy),/1\.\.13500/);
    await assert.rejects(()=>calls.call({requestId:id,to,instructions:'x'.repeat(13501)},web.busy),/1\.\.13500/);
    const created=await calls.call({requestId:id,to,instructions:'Call brief: Sharon calls back about 12 Main Street.'},web.busy);
    assert.equal(created.brief,true);
    const path='/incoming?outbound='+id;
    const ticket=(await (await post(web.port,path,params())).text()).match(/value="([a-f0-9]+)"/)[1];
    ws=new WebSocket(`ws://127.0.0.1:${web.port}/media`,{headers:{'x-twilio-signature':twilioSignature(config.authToken,config.origin+'/media')}});
    await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});
    ws.send(JSON.stringify({event:'start',start:{accountSid:config.accountSid,callSid,streamSid,customParameters:{ticket},mediaFormat:{encoding:'audio/x-mulaw',sampleRate:8000,channels:1}}}));
    await wait(()=>audio?.events.some(event=>event.type==='session.start'));
    const session=audio.events.find(event=>event.type==='session.start').session;
    assert(session.instructions.startsWith(config.instructions+'\n\nBrief for this call'));
    assert(session.instructions.includes('\nCall brief: Sharon calls back about 12 Main Street.'));
    ws.close();await wait(()=>receipt);
    const restarted=new PhoneCalls(directory,config,provider);
    try { assert.equal(restarted.instructions(id),'Call brief: Sharon calls back about 12 Main Street.');assert.equal(restarted.instructions('unknown'),undefined); }
    finally { restarted.close(); }
  } finally {ws?.terminate();await web.close();}
});

test('the call CLI reads a brief only from stdin',()=>{
  assert.deepEqual(callOptions('call',['--to',to,'--request-id',id,'--instructions','-']),{to,requestId:id,instructions:'-'});
  assert.throws(()=>callOptions('call',['--to',to,'--request-id',id,'--instructions','brief.txt']),/--instructions -/);
  assert.throws(()=>callOptions('call-status',['--request-id',id,'--instructions','-']),/Use phone call/);
});

// A request Twilio never confirmed, `seconds` old, as after a timeout or a 5xx.
async function unconfirmed(t,seconds){
  const f=await fixture(t);
  f.provider.createCall=async()=>{f.provider.creates++;throw Error('synthetic timeout');};
  f.provider.lookups=[];f.provider.findCall=async query=>{f.provider.lookups.push(query);return f.provider.found;};
  await assert.rejects(()=>f.calls.call({requestId:id,to},()=>false),/unconfirmed/);
  f.age=old=>f.calls.db.prepare('UPDATE requests SET at=? WHERE id=?').run(new Date(Date.now()-old*1000).toISOString(),id);
  f.age(seconds);
  return f;
}

test('an unconfirmed creation with no call at Twilio frees the line once the longest call would be over, and never redials',async t=>{
  const {calls,provider,age}=await unconfirmed(t,280); // 180 s call: 45 + 180 + 15 + 60 = 300 s
  await calls.recover();
  assert.equal(calls.pendingCount(),1,'a call could still be up');
  age(301);
  const {findCall}=provider;provider.findCall=async()=>{throw Error('synthetic Twilio outage');};
  await assert.rejects(()=>calls.recover(),/outage/);
  assert.equal(calls.pendingCount(),1,'an unread Twilio proves nothing');
  provider.findCall=findCall;
  await calls.recover();
  assert.equal(calls.pendingCount(),0);
  assert.equal((await calls.status(id)).status,'rejected');
  assert.deepEqual([(await calls.call({requestId:id,to},()=>false)).created,provider.creates],[false,1]);
});

test('an unconfirmed creation takes the call Twilio did create and follows it to its end',async t=>{
  const {calls,provider}=await unconfirmed(t,40);
  assert.equal((await calls.status(id)).status,'uncertain');
  provider.value.status='ringing';provider.found={...provider.value};
  const found=await calls.status(id);
  assert.deepEqual([found.callSid,found.status],[callSid,'ringing']);
  assert.deepEqual([provider.lookups[0].to,provider.lookups[0].from,provider.lookups[0].requestId],[to,config.number,id]);
  provider.value.status='completed';await calls.recover();
  assert.deepEqual([calls.pendingCount(),provider.creates],[0,1]);
});

test('a creation still in flight is not looked up, and its callback wins over a lookup under way',async t=>{
  const {calls,provider,age}=await unconfirmed(t,5);
  assert.equal((await calls.status(id)).status,'uncertain');assert.equal(provider.lookups.length,0);
  age(400);
  provider.findCall=async()=>{assert(calls.accept(id,params('completed'),true));};
  const settled=await calls.status(id);
  assert.deepEqual([settled.callSid,settled.status],[callSid,'completed']);
});

test('the service settles pending requests by itself, an unconfirmed creation and a lost final callback alike, and starts through a Twilio outage',async t=>{
  const {calls,provider}=await unconfirmed(t,400);
  calls.db.prepare("INSERT INTO requests(id,recipient,call_sid,status,at,sender) VALUES('lost-callback',?,?,'in-progress',?,?)").run(to,callSid,new Date().toISOString(),config.number);
  provider.value.status='completed';
  const {findCall}=provider;provider.findCall=async()=>{throw Error('synthetic Twilio outage');};
  const errors=t.mock.method(console,'error',()=>{});
  await calls.keepSettled(5);
  assert.equal(errors.mock.callCount(),1);assert.equal(calls.pendingCount(),1,'one unreadable request does not hold the other');
  provider.findCall=findCall;
  await wait(()=>calls.pendingCount()===0);
  assert.equal(provider.creates,1);
});

test('the call of a request is the one whose creation named its answer URL, whatever else rang that person then',async()=>{
  const root=`/2010-04-01/Accounts/${config.accountSid}`,at=Date.parse('2025-12-15T12:00:00Z'),urls=[];
  const call=(n,seconds,direction='outbound-api')=>({sid:'CA'+String(n).repeat(32),direction,date_created:new Date(at+seconds*1000).toUTCString()});
  const own=config.origin+'/incoming?outbound='+id;
  const logs={3:own,4:config.origin+'/incoming?outbound=another',5:config.origin+'/voice-b/incoming?outbound='+id,6:own,7:own};
  const twilio=pages=>new PhoneNumber(config,async(url,options)=>{
    const path=url.replace('https://api.twilio.com'+root,'');urls.push([options.method,path]);
    const n=/^\/Calls\/CA(\d)\d+\/Events/.exec(path)?.[1];
    return new Response(JSON.stringify(n?{events:logs[n]?[{request:{method:'POST',url:'https://api.twilio.com'+root+'/Calls.json',parameters:{url:logs[n]}}}]:[]}:pages[/Page=(\d)/.exec(path)?.[1]??0]));
  });
  const next=n=>({next_page_uri:`${root}/Calls.json?Page=${n}`}),query={to,from:config.number,requestId:id,since:at-30000,until:at+60000};
  const others=[call(6,300),call(4,5),call(5,3),call(7,2,'outbound-dial')]; // a later call, another request's, the other listener's, a dialed leg
  assert.equal((await twilio([{calls:others,...next(1)},{calls:[call(3,1)],...next(2)}]).findCall(query)).sid,callSid);
  assert.deepEqual(urls,[['GET','/Calls.json?To=%2B15551230002&From=%2B15551230001&PageSize=20'],['GET',`/Calls/CA${'4'.repeat(32)}/Events.json?PageSize=20`],
    ['GET',`/Calls/CA${'5'.repeat(32)}/Events.json?PageSize=20`],['GET','/Calls.json?Page=1'],['GET',`/Calls/CA${'3'.repeat(32)}/Events.json?PageSize=20`]]);
  urls.length=0;
  assert.equal(await twilio([{calls:[...others,call(3,-3600)],...next(1)}]).findCall(query),undefined);
  assert.equal(urls.some(([,path])=>path.includes('Page=1')),false,'nothing older than the request is read');
  await assert.rejects(()=>twilio([{calls:[call(8,2),call(4,5)]}]).findCall(query),/no log yet/,'a call Twilio has not logged yet proves nothing');
  assert.equal((await twilio([{calls:[call(8,2),call(3,1)]}]).findCall(query)).sid,callSid);
  await assert.rejects(()=>twilio([{calls:[],next_page_uri:'/elsewhere'}]).findCall(query),/Unexpected/);
});

test('uncertain creation survives restart and cannot redial under the same or another request ID',async t=>{
  const {directory,provider,calls}=await fixture(t);
  provider.createCall=async()=>{provider.creates++;throw Error('synthetic network loss');};
  await assert.rejects(()=>calls.call({requestId:id,to},()=>false),/unconfirmed/);
  const restarted=new PhoneCalls(directory,config,provider);
  try {
    assert.equal((await restarted.call({requestId:id,to},()=>false)).status,'uncertain');
    await assert.rejects(()=>restarted.call({requestId:'another',to},()=>false),/busy/);
    await assert.rejects(()=>restarted.call({requestId:id,to:'+15551230003'},()=>false),/different destination/);
    assert.equal(provider.creates,1);
    await assert.rejects(()=>restarted.hangup(id),/uncertain/);
  } finally {restarted.close();}
});

test('an abandoned inbound ticket expires without blocking later outbound dialing',async t=>{
  const {provider,calls}=await fixture(t);
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const web=await servePhone(config,{port:0,host:'127.0.0.1',calls});
  try {
    const inbound=new URLSearchParams({AccountSid:config.accountSid,CallSid:callSid,To:config.number});
    assert.equal((await post(web.port,'/incoming',inbound)).status,200);
    await assert.rejects(()=>calls.call({requestId:id,to},web.busy),/busy/);
    now+=61000;
    assert.equal((await calls.call({requestId:id,to},web.busy)).created,true);
    assert.equal(provider.creates,1);
  } finally {await web.close();}
});

test('a signed answer before the create response binds the call without regressing its status',async t=>{
  const {provider,calls}=await fixture(t);let release;
  provider.createCall=()=>{provider.creates++;return new Promise(resolve=>{release=resolve;});};
  const pending=calls.call({requestId:id,to},()=>false);
  assert.equal(calls.accept(id,params(),false),true);
  release(provider.value);assert.equal((await pending).status,'in-progress');assert.equal(provider.creates,1);
  provider.value.status='in-progress';const ended=await calls.hangup(id);
  assert.equal(ended.status,'completed');assert.deepEqual(provider.ends,['completed']);
  assert.equal(calls.pending(),undefined);
});

test('ringing calls cancel explicitly; wrong provider identity never becomes a successful receipt',async t=>{
  const {provider,calls}=await fixture(t);
  await calls.call({requestId:id,to},()=>false);provider.value.status='ringing';
  assert.equal((await calls.hangup(id)).status,'canceled');assert.deepEqual(provider.ends,['canceled']);
  provider.value.account_sid='AC'+'9'.repeat(32);
  await assert.rejects(()=>calls.status(id),/identity/);
  assert.throws(()=>callOptions('call',['--to',to,'--request-id',id,'--to',to]),/Use phone call/);
  assert.throws(()=>callOptions('call',['--to',to,'--request-id','../bad']),/stable request ID/);
});

test('running control socket cannot be replaced, and repeated request remains deduplicated after restart',async t=>{
  const {directory,provider,calls}=await fixture(t);
  const control=await servePhoneControl(directory,frame=>calls.call(frame.options,()=>false));
  try {await assert.rejects(()=>servePhoneControl(directory,()=>{}),/already running/);}
  finally {await control.close();}
  await calls.call({requestId:id,to},()=>false);provider.value.status='completed';await calls.status(id);
  const restarted=new PhoneCalls(directory,config,provider);
  try {assert.equal((await restarted.call({requestId:id,to},()=>false)).created,false);assert.equal(provider.creates,1);}
  finally {restarted.close();}
  await assert.rejects(()=>phoneControl(directory,'call',{requestId:'offline',to}),/unavailable/);
});

test('Twilio create request pins caller ID, existing signed endpoint, Record=false (recording starts on the media stream) and bounded duration',async()=>{
  const requests=[];
  const number=new PhoneNumber(config,async(url,options)=>{requests.push({url,options});return new Response(JSON.stringify({sid:callSid}));});
  await number.createCall(to,id);
  const form=new URLSearchParams(requests[0].options.body);
  assert.equal(requests[0].url,`https://api.twilio.com/2010-04-01/Accounts/${config.accountSid}/Calls.json`);
  assert.equal(form.get('To'),to);assert.equal(form.get('From'),config.number);assert.equal(form.get('Url'),config.origin+'/incoming?outbound='+id);
  assert.equal(form.get('StatusCallback'),form.get('Url')+'&status=1');assert.equal(form.get('TimeLimit'),'195');assert.equal(form.get('Timeout'),'45');assert.equal(form.get('Record'),'false');
  assert.equal(form.has('SmsUrl'),false);
  assert.equal(form.has('MachineDetection'),false);
  assert.equal(form.has('AsyncAmd'),false);
});

test('mailbox detection needs an explicit greeting rather than a long or ambiguous answer', () => {
  for (const text of [
    'Your call has been forwarded to an automated voice messaging system.',
    'Hi, this is Morgan. Please leave a message after the beep.',
    'Hi. This is Morgan. Please leave your message.',
    'Hi this is Morgan please leave your message',
    'You have reached the North County Medical Center. Please leave a message.',
    'Hi, this is Dr. Morgan. Please leave a message.',
    'The mailbox is currently full.',
    "We're sorry. The mailbox is full and cannot accept messages.",
    'Por favor, deje su mensaje de voz después del tono.',
  ]) assert.equal(mailboxGreeting(text), true, text);
  for (const text of [
    'Hello, this is Morgan.',
    'Hello? I was expecting someone else to call you back.',
    'Leave a message with my assistant.',
    'Morgan is not here. Could you please leave a message?',
    'Hi. This is Morgan. Could you please leave a message?',
    'Hi this is Morgan could you please leave a message',
    'Hi, this is Morgan. If needed, please leave a message.',
    'This is not a good time to talk. Please leave a message.',
    'Her mailbox is full. I can take a message.',
    'Can you tell me if his voicemail is working?',
  ]) assert.equal(mailboxGreeting(text), false, text);
});

test('a signed outbound mailbox call hangs up from the think relay before model fetch or opener playback', async t => {
  const {provider, calls} = await fixture(t);
  const line = {...config, provider: 'deepgram', model: 'gemini-3.6-flash', instructions: 'Synthetic test',
    llmApiKey: 'synthetic-key-that-is-long-enough', ttsApiKey: 'synthetic-tts-key-that-is-long-enough',
    opener: 'Hi, do you have a second?', skipVoicemail: true, ambienceDb: -60};
  let audio, receipt, ws, settings;
  const modelRequests = [];
  const web = await servePhone(line, {
    port: 0, host: '127.0.0.1', calls, provider: recorder().provider,
    socketFactory: () => {
      audio = new AudioProvider();
      audio.send = raw => { if (!Buffer.isBuffer(raw)) settings = JSON.parse(raw); };
      return audio;
    },
    fetch: async url => {
      if (String(url).includes('generativelanguage.googleapis.com')) modelRequests.push(url);
      return new Response(new Uint8Array(160).fill(0xff));
    },
    record: async value => { receipt = value; },
  });
  try {
    await calls.call({requestId: id, to}, web.busy);
    provider.value.status = 'in-progress';
    const response = await post(web.port, '/incoming?outbound=' + id, params());
    const ticket = (await response.text()).match(/value="([a-f0-9]+)"/)[1];
    ws = new WebSocket(`ws://127.0.0.1:${web.port}/media`, {headers: {'x-twilio-signature': twilioSignature(config.authToken, config.origin + '/media')}});
    const media = [];
    ws.on('message', raw => media.push(JSON.parse(raw)));
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    ws.send(JSON.stringify({event: 'start', start: {accountSid: config.accountSid, callSid, streamSid,
      customParameters: {ticket}, mediaFormat: {encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1}}}));
    await wait(() => audio);
    audio.emit('message', Buffer.from(JSON.stringify({type: 'Welcome'})));
    const endpoint = settings.agent.think.endpoint, url = new URL(endpoint.url);
    await new Promise(resolve => setTimeout(resolve, 40)); // room tone normally sends a frame within 20 ms
    const text = 'Hi. This is Morgan. Please leave your message.';
    const reply = await fetch(`http://127.0.0.1:${web.port}${url.pathname}${url.search}`, {
      method: 'POST', headers: {...endpoint.headers, 'Content-Type': 'application/json'},
      body: JSON.stringify({contents: [{role: 'user', parts: [{text}]}]}),
    });
    assert.equal(reply.status, 200);
    assert.match(await reply.text(), /"finishReason":"STOP"/);
    await wait(() => receipt && ws.readyState === WebSocket.CLOSED);
    assert.equal(receipt.reason, 'voicemail');
    assert.equal(receipt.modelRequests, 0);
    assert.equal(receipt.outputBytes, 0);
    assert.equal(receipt.transcript[0].text, text);
    assert.equal(modelRequests.length, 0);
    assert.equal(media.filter(event => event.event === 'media').length, 0);
  } finally { ws?.terminate(); await web.close(); }
});

test('control shutdown rejects late frames from existing idle clients and waits for admitted work',async t=>{
  const {directory}=await fixture(t);let release;
  const gate=new Promise(resolve=>{release=resolve;}),actions=[];
  const control=await servePhoneControl(directory,async frame=>{actions.push(frame.action);await gate;return {ok:true};});
  const idle=net.connect(join(directory,'phone.sock'));idle.on('error',()=>{});
  await new Promise(resolve=>idle.once('connect',resolve));
  const first=phoneControl(directory,'first',{});await wait(()=>actions.length===1);
  let stopped=false;const closing=control.close().then(()=>{stopped=true;});
  try {
    idle.write(JSON.stringify({action:'late'})+'\n');
    await new Promise(resolve=>setTimeout(resolve,20));
    assert.deepEqual(actions,['first']);assert.equal(stopped,false);
    release();await closing;await first;
    await control.close();assert.equal(stopped,true);
  } finally {release();idle.destroy();await control.close();}
});

test('real phone-number lookup retains inbound preview and restoration fields',async()=>{
  const row={sid:'PN'+'5'.repeat(32),account_sid:config.accountSid,phone_number:config.number,capabilities:{voice:true},voice_url:config.origin+'/incoming',voice_method:'POST',voice_fallback_url:'',voice_fallback_method:'POST',voice_application_sid:'',trunk_sid:''};
  const number=new PhoneNumber(config,async()=>new Response(JSON.stringify({incoming_phone_numbers:[row]})));
  const result=await number.get();
  assert.equal(result.numberSid,row.sid);assert.equal(result.number,config.number);
  assert.deepEqual(result.route,{VoiceUrl:row.voice_url,VoiceMethod:'POST',VoiceFallbackUrl:'',VoiceFallbackMethod:'POST',VoiceApplicationSid:'',TrunkSid:''});
});

test('one install serves several lines: inbound takes the called line, outbound --from its line, calls run in parallel up to maxCalls',async t=>{
  const {validatePhoneConfig}=await import('../src/phone.mjs');
  const second='+15551230009';
  const lines=validatePhoneConfig({accountSid:config.accountSid,authToken:config.authToken,origin:config.origin,maxCalls:2,
    lines:[{apiKey:config.apiKey,number:config.number,instructions:'Line one persona'},{apiKey:config.apiKey,number:second,instructions:'Line two persona'}]});
  assert.equal(lines.number,config.number);assert.deepEqual(lines.lines.map(l=>l.number),[config.number,second]);
  assert.throws(()=>validatePhoneConfig({...lines,lines:[lines.lines[0],{...lines.lines[1],number:config.number}]}),/own number/);
  assert.throws(()=>validatePhoneConfig({...lines,maxCalls:9}),/maxCalls/);
  assert.deepEqual(validatePhoneConfig(validatePhoneConfig(lines)).lines,lines.lines);
  const directory=await mkdtemp(join(tmpdir(),'voice-lines-'));
  const provider=new TwilioProvider();let from;
  provider.createCall=async(_to,_id,line)=>{provider.creates++;from=line;return {...provider.value,from:line};};
  provider.getCall=async()=>({...provider.value,from});
  const calls=new PhoneCalls(directory,lines,provider);const sessions=[];
  t.after(async()=>{calls.close();await rm(directory,{recursive:true,force:true});});
  const web=await servePhone(lines,{port:0,host:'127.0.0.1',calls,provider:recorder().provider,socketFactory:()=>{const s=new AudioProvider();sessions.push(s);return s;},record:async()=>{}});
  const sockets=[];
  try {
    await assert.rejects(()=>calls.call({requestId:id,to,from:'+15551230007'},web.busy),/configured lines/);
    const created=await calls.call({requestId:id,to,from:second},web.busy);
    assert.equal(created.from,second);assert.equal(from,second);
    // an inbound call to the first line while the outbound call to the second is pending: room for both
    const inboundSid='CA'+'6'.repeat(32);
    const inbound=new URLSearchParams({AccountSid:config.accountSid,CallSid:inboundSid,To:config.number});
    const inTicket=(await (await post(web.port,'/incoming',inbound)).text()).match(/value="([a-f0-9]+)"/)[1];
    // a third call has no room
    const third=new URLSearchParams({AccountSid:config.accountSid,CallSid:'CA'+'7'.repeat(32),To:second});
    assert.match(await (await post(web.port,'/incoming',third)).text(),/Reject reason="busy"/);
    const answer=params();answer.set('From',second);
    const outTicket=(await (await post(web.port,'/incoming?outbound='+id,answer)).text()).match(/value="([a-f0-9]+)"/)[1];
    for (const [n,[ticket,sid,stream]] of [[inTicket,inboundSid,'MZ'+'1'.repeat(32)],[outTicket,callSid,streamSid]].entries()) {
      const ws=new WebSocket(`ws://127.0.0.1:${web.port}/media`,{headers:{'x-twilio-signature':twilioSignature(config.authToken,config.origin+'/media')}});sockets.push(ws);
      await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});
      ws.send(JSON.stringify({event:'start',start:{accountSid:config.accountSid,callSid:sid,streamSid:stream,customParameters:{ticket},mediaFormat:{encoding:'audio/x-mulaw',sampleRate:8000,channels:1}}}));
      await wait(()=>sessions[n]?.events.some(event=>event.type==='session.start'));
    }
    const started=sessions.map(s=>s.events.find(e=>e.type==='session.start').session.instructions);
    assert(started[0].startsWith('Line one persona'));assert(started[1].startsWith('Line two persona'));
    assert.equal(web.capacity().calls,2);
  } finally {for(const ws of sockets)ws.terminate();await web.close();}
});

// A fake ElevenLabs Realtime socket: it greets with session.created once open and acknowledges the session update.
class ElevenSocket extends EventEmitter {
  readyState=WebSocket.OPEN;bufferedAmount=0;events=[];
  constructor(url,options){super();this.url=url;this.options=options;setImmediate(()=>{this.emit('open');this.receive({type:'session.created'});});}
  receive(event){this.emit('message',Buffer.from(JSON.stringify(event)));}
  send(raw){const event=JSON.parse(raw);this.events.push(event);if(event.type==='session.update')setImmediate(()=>this.receive({type:'session.updated'}));}
  close(){this.readyState=WebSocket.CLOSED;this.emit('close',1000);}
  terminate(){this.close();}
}
const eleven={...config,provider:'elevenlabs',model:'eleven_realtime_v1_max',voice:'vOZtmBu4RanHWgj2KUOY',apiKey:'sk_'+'a'.repeat(24)};
async function elevenFixture(t,settings={}){
  const directory=await mkdtemp(join(tmpdir(),'voice-preopen-')),provider=new TwilioProvider(),sockets=[],mints=[],records=[];
  const line={...eleven,...settings},calls=new PhoneCalls(directory,line,provider);
  t.after(async()=>{calls.close();await rm(directory,{recursive:true,force:true});});
  const web=await servePhone(line,{port:0,host:'127.0.0.1',calls,provider:recorder().provider,socketFactory:(url,options)=>{const socket=new ElevenSocket(url,options);sockets.push(socket);return socket;},
    fetch:async(url,options)=>{mints.push({url,options});return new Response(JSON.stringify({value:'client_secret_synthetic',expires_at:1}),{status:200});},record:async value=>{records.push(value);}});
  t.after(()=>web.close());
  const answer=async()=>{
    provider.value.status='in-progress';
    const ticket=(await (await post(web.port,'/incoming?outbound='+id,params())).text()).match(/value="([a-f0-9]+)"/)[1];
    const ws=new WebSocket(`ws://127.0.0.1:${web.port}/media`,{headers:{'x-twilio-signature':twilioSignature(config.authToken,config.origin+'/media')}});
    const output=[];ws.on('message',raw=>output.push(JSON.parse(raw.toString())));
    await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});
    ws.send(JSON.stringify({event:'start',start:{accountSid:config.accountSid,callSid,streamSid,customParameters:{ticket},mediaFormat:{encoding:'audio/x-mulaw',sampleRate:8000,channels:1}}}));
    return {ws,output};
  };
  return {line,directory,provider,calls,web,sockets,mints,records,answer};
}

test('an outbound call opens its speech session while the phone rings and the answer takes that very session',async t=>{
  const {provider,calls,web,sockets,mints,records,answer}=await elevenFixture(t);let ws;
  try {
    await calls.call({requestId:id,to,instructions:'Call brief: reconnect about 12 Main Street.'},web.busy);
    await wait(()=>sockets[0]?.events.some(event=>event.type==='session.update'));
    assert.equal(mints.length,1,'the client secret was minted at dial time');
    assert.match(JSON.parse(mints[0].options.body).session.instructions,/Call brief: reconnect about 12 Main Street\./);
    await new Promise(resolve=>setTimeout(resolve,60)); // it rings: nothing has been said or heard
    assert.deepEqual(sockets[0].events.map(event=>event.type),['session.update']);
    const answered=await answer();ws=answered.ws;
    ws.send(JSON.stringify({event:'media',media:{payload:'//8='}}));
    await wait(()=>sockets[0].events.some(event=>event.type==='input_audio_buffer.append'));
    assert.equal(sockets.length,1,'the call used the session opened at dial time, not a second one');assert.equal(mints.length,1);
    sockets[0].receive({type:'response.created',response:{id:'resp_1'}});
    sockets[0].receive({type:'response.output_audio.delta',response_id:'resp_1',delta:'//8='});
    await wait(()=>answered.output.length);
    assert.deepEqual(answered.output[0],{event:'media',streamSid,media:{payload:'//8='}});
    await calls.hangup(id);await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(sockets[0].readyState,WebSocket.OPEN,'a hang-up after the answer does not touch the session of the live call');
    ws.close();await wait(()=>records.length);await new Promise(resolve=>setTimeout(resolve,30));
    assert.equal(records.length,1,'one receipt for one call');
    assert.equal(records[0].readyMs,0,'ready before the callee answered');
    assert(records[0].preopenMs>=60,`open ${records[0].preopenMs} ms before the answer`);
    assert.equal(records[0].callSid,callSid);assert.equal(records[0].inputBytes,2);
    assert.equal(records[0].greetingFixed,undefined);
  } finally {ws?.terminate();}
});

test('a line that screens voicemail still opens its session while the phone rings, and the screen runs on the answered call',async t=>{
  const {calls,web,sockets,mints,records,answer}=await elevenFixture(t,{skipVoicemail:true});let ws;
  try {
    await calls.call({requestId:id,to},web.busy);
    await wait(()=>sockets[0]?.events.some(event=>event.type==='session.update'));
    assert.equal(mints.length,1,'minted at dial time');
    ws=(await answer()).ws;
    ws.send(JSON.stringify({event:'media',media:{payload:'//8='}}));
    await wait(()=>sockets[0].events.some(event=>event.type==='input_audio_buffer.append')); // the answer adopted the session
    sockets[0].receive({type:'conversation.item.input_audio_transcription.completed',transcript:'Please leave a message after the tone.'});
    await wait(()=>records.length);
    assert.equal(sockets.length,1);assert.equal(records[0].reason,'voicemail');assert(records[0].preopenMs>=0);
  } finally {ws?.terminate();}
});

test('an outbound call that nobody answers closes its pre-opened session and writes no receipt',async t=>{
  const {provider,calls,web,sockets,records}=await elevenFixture(t);
  await calls.call({requestId:id,to},web.busy);
  await wait(()=>sockets[0]?.events.length);
  provider.value.status='no-answer';
  assert.equal((await post(web.port,'/incoming?outbound='+id+'&status=1',params('no-answer'))).status,204);
  await wait(()=>sockets[0].readyState===WebSocket.CLOSED);
  assert.deepEqual(records,[]);
  // a call that is hung up while it rings closes it too
  const second=await elevenFixture(t);
  await second.calls.call({requestId:id,to},second.web.busy);
  await wait(()=>second.sockets[0]?.events.length);
  await second.calls.hangup(id);
  await wait(()=>second.sockets[0].readyState===WebSocket.CLOSED);
});

test('a call whose instructions changed while it rang starts a fresh session, and a failed dial closes the early one',async t=>{
  const {line,calls,web,sockets,mints,records,answer}=await elevenFixture(t,{instructions:'Persona v1'});let ws;
  try {
    await calls.call({requestId:id,to},web.busy);
    await wait(()=>sockets[0]?.events.length);
    line.instructions='Persona v2'; // not what the early session was started with
    ws=(await answer()).ws;
    await wait(()=>sockets[1]?.events.length);
    assert.equal(sockets[0].readyState,WebSocket.CLOSED,'the early session was dropped');
    assert.match(JSON.parse(mints[1].options.body).session.instructions,/Persona v2/);
    ws.close();await wait(()=>records.length);
  } finally {ws?.terminate();}
  const failing=await elevenFixture(t);
  failing.provider.createCall=async()=>{throw Error('synthetic Twilio failure');};
  await assert.rejects(()=>failing.calls.call({requestId:'failing',to},failing.web.busy),/unconfirmed/);
  await new Promise(resolve=>setTimeout(resolve,50));
  assert(failing.sockets.every(socket=>socket.readyState===WebSocket.CLOSED),'no session is left open for a call that was never placed');
});

test('a pre-opened session that the provider closed while the phone rang is replaced by a fresh one at the answer',async t=>{
  const {calls,web,sockets,mints,records,answer}=await elevenFixture(t);let ws;
  try {
    await calls.call({requestId:id,to},web.busy);
    await wait(()=>sockets[0]?.events.length);
    sockets[0].close(); // the provider ended the session during the ring
    ws=(await answer()).ws;
    await wait(()=>sockets[1]?.events.length);
    assert.equal(mints.length,2);assert.equal(sockets.length,2);
    ws.send(JSON.stringify({event:'media',media:{payload:'//8='}}));
    await wait(()=>sockets[1].events.some(event=>event.type==='input_audio_buffer.append'));
    ws.close();await wait(()=>records.length);
    assert(records[0].readyMs>=0&&records[0].preopenMs===undefined,'a cold start, as before');
  } finally {ws?.terminate();}
});

test('only a line that can use one opens a session early: not other providers, not an inbound call, not a forged or non-terminal callback, and the service closing ends it',async t=>{
  // another provider: nothing opens at the dial
  const other=await fixture(t);let opened=0;
  const web=await servePhone(config,{port:0,host:'127.0.0.1',calls:other.calls,provider:recorder().provider,socketFactory:()=>{opened++;return new AudioProvider();},record:async()=>{}});
  try {await other.calls.call({requestId:id,to},web.busy);await new Promise(resolve=>setTimeout(resolve,50));assert.equal(opened,0);} finally {await web.close();}
  // an inbound ElevenLabs call mints nothing until its media stream starts
  const inbound=await elevenFixture(t);
  await post(inbound.web.port,'/incoming',new URLSearchParams({AccountSid:config.accountSid,CallSid:'CA'+'5'.repeat(32),To:config.number,From:'+15551230009'}));
  await new Promise(resolve=>setTimeout(resolve,50));
  assert.equal(inbound.mints.length,0);assert.equal(inbound.sockets.length,0);
  // callbacks that are not the call's terminal status leave the early session alone
  const {provider,calls,web:service,sockets}=await elevenFixture(t);
  await calls.call({requestId:id,to},service.busy);
  await wait(()=>sockets[0]?.events.length);
  const path='/incoming?outbound='+id+'&status=1';
  assert.equal((await post(service.port,path,params('in-progress'))).status,403);
  const wrong=params('completed');wrong.set('CallSid','CA'+'6'.repeat(32));assert.equal((await post(service.port,path,wrong)).status,403);
  const forged=await fetch(`http://127.0.0.1:${service.port}${path}`,{method:'POST',body:params('completed'),headers:{'x-twilio-signature':'x'.repeat(28)}});assert.equal(forged.status,403);
  await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(sockets[0].readyState,WebSocket.OPEN,'still waiting for the call');
  // closing the service ends it
  await service.close();
  assert.equal(sockets[0].readyState,WebSocket.CLOSED);
});

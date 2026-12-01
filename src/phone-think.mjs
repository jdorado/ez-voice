// The managed speech provider sends language-model requests to the listener. The call can handle the opening
// turn locally, or pass the request upstream with its thinking level and latest coach note. The key stays here.
import {once} from 'node:events';

export const MAX_THINK_REQUEST = 4 * 1024 * 1024;

async function json(request) {
  const chunks = []; let size = 0;
  for await (const chunk of request) { size += chunk.length; if (size > MAX_THINK_REQUEST) throw Error('Think request too large'); chunks.push(chunk); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// A line with `cache` keeps the call's fixed prefix (instructions and tools) in a Gemini context cache: the first request goes
// whole and starts the cache in the background; once it exists, a request with the same prefix names it instead of resending it.
// The cache outlives the longest call by a minute, then Google drops it.
function cached(body, bridge, target, fetchImpl) {
  const {systemInstruction, tools, toolConfig, ...rest} = body;
  if (!systemInstruction) return body;
  const prefix = {systemInstruction, ...(tools && {tools}), ...(toolConfig && {toolConfig})}, key = JSON.stringify(prefix);
  if (bridge.geminiCache?.key === key) return bridge.geminiCache.name ? {...rest, cachedContent: bridge.geminiCache.name} : body;
  const state = bridge.geminiCache = {key}, url = new URL(target.url), model = /\/models\/([^/:]+)/.exec(url.pathname)?.[1];
  if (!model) return body;
  fetchImpl(`${url.origin}/v1beta/cachedContents`, {method: 'POST', redirect: 'error', headers: {...target.headers, 'Content-Type': 'application/json'},
    body: JSON.stringify({model: `models/${model}`, ...prefix, ttl: `${(bridge.config.maxCallSeconds ?? 180) + 60}s`})})
    .then(r => r.ok ? r.json() : undefined).then(c => { if (typeof c?.name === 'string') state.name = c.name; }, () => {});
  return body;
}

// `bridge` is the call's PhoneAudio: `think(body)` returns the request to send, `adapter.thinkTarget()` where to send it.
export async function relayThink(request, response, bridge, {fetch: fetchImpl = fetch} = {}) {
  const abort = new AbortController();
  response.on('close', () => { if (!response.writableFinished) abort.abort(); });
  let upstream;
  try {
    const body = bridge.think(await json(request));
    if (body === undefined) {
      response.writeHead(200, {'Content-Type': 'text/event-stream'});
      response.end('data: {"candidates":[{"content":{"role":"model","parts":[]},"finishReason":"STOP"}]}\n\n');
      return;
    }
    const target = bridge.adapter.thinkTarget();
    upstream = await fetchImpl(target.url, {method: 'POST', redirect: 'error', signal: abort.signal,
      headers: {...target.headers, 'Content-Type': 'application/json'}, body: JSON.stringify(bridge.config?.cache ? cached(body, bridge, target, fetchImpl) : body)});
  } catch { if (!response.headersSent) { response.writeHead(abort.signal.aborted ? 499 : 502); response.end(); } return; }
  response.writeHead(upstream.status, {'Content-Type': upstream.headers.get('content-type') ?? 'application/json'});
  try {
    if (upstream.body) for await (const chunk of upstream.body) if (!response.write(chunk)) await once(response, 'drain');
    response.end();
  } catch { response.destroy(); }
}

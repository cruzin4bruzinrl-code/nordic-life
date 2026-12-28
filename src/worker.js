// Nordic Life på Cloudflare Workers: spelet som vanliga filer, och en liten server mellan spelet och Gemini.
// Nycklarna ligger bara i hemligheterna GEMINI_API_KEY och ELEVENLABS_API_KEY i Cloudflare. De skickas aldrig till webbläsaren.
import { unity, lyssna } from './unity.js';
const MAX_TECKEN = 24000, MAX_RADER = 30;
const svar = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra } });
const vila = new Map(); // modell -> tid då den får användas igen

const besok = new Map(); // ip -> tider, enkel broms: 20 frågor i minuten
const forMycket = (ip) => { const nu = Date.now(), L = (besok.get(ip) || []).filter((t) => nu - t < 60000); if (besok.size > 5000) besok.clear(); if (L.length >= 20) { besok.set(ip, L); return true; } L.push(nu); besok.set(ip, L); return false; };

async function api(req, env) {
  const url = new URL(req.url), nyckel = env.GEMINI_API_KEY;
  const MODELLER = (env.GEMINI_MODELS || 'gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-3.8-flash').split(',').map((s) => s.trim()).filter(Boolean);
  if (url.pathname.endsWith('/health')) return nyckel ? svar({ ok: true, modeller: MODELLER, live: env.ROSTER !== 'av', eleven: !!env.ELEVENLABS_API_KEY }) : svar({ ok: false, fel: 'GEMINI_API_KEY saknas', eleven: !!env.ELEVENLABS_API_KEY }, env.ELEVENLABS_API_KEY ? 200 : 503);
  if (req.method !== 'POST') return svar({ fel: 'Bara POST' }, 405);
  if (!nyckel) return svar({ fel: 'GEMINI_API_KEY saknas' }, 503);

  // Bara spelet på samma adress får anropa servern.
  let samma = false;
  try { samma = new URL(req.headers.get('origin') || '').host === url.host; } catch {}
  if (!samma) return svar({ fel: 'Fel ursprung' }, 403);

  if (forMycket(req.headers.get('cf-connecting-ip') || '-')) return svar({ fel: 'För många frågor' }, 429, { 'Retry-After': '60' });

  let b;
  try { const t = await req.text(); if (t.length > MAX_TECKEN) return svar({ fel: 'För stort' }, 413); b = JSON.parse(t); } catch { return svar({ fel: 'Trasig JSON' }, 400); }
  const rader = Array.isArray(b?.messages) ? b.messages.slice(-MAX_RADER) : [];
  if (typeof b?.system !== 'string' || !rader.length || rader.some((m) => typeof m?.text !== 'string')) return svar({ fel: 'Fel format' }, 400);

  // Gemini vill börja med en användarrad och ha varannan roll.
  const contents = [];
  for (const m of rader) {
    const role = m.role === 'assistant' || m.role === 'model' ? 'model' : 'user', sist = contents[contents.length - 1];
    if (sist?.role === role) sist.parts[0].text += '\n' + m.text;
    else if (sist || role === 'user') contents.push({ role, parts: [{ text: m.text }] });
  }
  if (!contents.length) return svar({ fel: 'Ingen fråga' }, 400);
  const body = JSON.stringify({ systemInstruction: { parts: [{ text: b.system }] }, contents, generationConfig: { temperature: 1, maxOutputTokens: 1500, responseMimeType: 'application/json' } });

  let sista = 502;
  for (const modell of MODELLER) {
    if ((vila.get(modell) || 0) > Date.now()) { sista = 429; continue; }
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modell)}:generateContent`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': nyckel }, body, signal: AbortSignal.timeout(9000) });
      if (r.status === 429) { vila.set(modell, Date.now() + 60000); sista = 429; continue; }
      if (!r.ok) { sista = 502; console.error('Gemini', modell, r.status); continue; }
      const d = await r.json(), text = (d.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('').trim();
      if (text) return svar({ text, modell });
    } catch (e) { console.error('Gemini', modell, e?.name); }
  }
  return svar({ fel: sista === 429 ? 'Gratisgränsen är nådd' : 'Gemini svarade inte' }, sista, sista === 429 ? { 'Retry-After': '60' } : {});
}

/* ---- Röster: en liten brygga till Gemini Live. Webbläsaren skickar bara repliker som ska läsas upp.
   Servern bestämmer modell, röst och instruktion, så bryggan går inte att använda till något annat. ---- */
const ROST = new Set(['Achernar', 'Achird', 'Algenib', 'Algieba', 'Alnilam', 'Aoede', 'Autonoe', 'Callirrhoe', 'Charon', 'Despina', 'Enceladus', 'Erinome', 'Fenrir', 'Gacrux', 'Iapetus', 'Kore', 'Laomedeia', 'Leda', 'Orus', 'Puck', 'Rasalgethi', 'Sadachbia', 'Sadaltager', 'Schedar', 'Sulafat', 'Umbriel', 'Vindemiatrix', 'Zephyr', 'Zubenelgenubi']);
const SATT = { lugn: 'lugnt och vardagligt', varm: 'varmt och vänligt', barsk: 'barskt och kort', full: 'lite sluddrigt, som en som druckit några öl' };
const samtal = new Map(); // ip -> öppna samtal
async function live(req, env) {
  const url = new URL(req.url), nyckel = env.GEMINI_API_KEY, ip = req.headers.get('cf-connecting-ip') || '-';
  if (!nyckel || env.ROSTER === 'av') return svar({ fel: 'Röster är av' }, 503);
  if (req.headers.get('Upgrade') !== 'websocket') return svar({ fel: 'Bara websocket' }, 426);
  let samma = false; try { samma = new URL(req.headers.get('origin') || '').host === url.host; } catch {} if (!samma) return svar({ fel: 'Fel ursprung' }, 403);
  if (forMycket('live:' + ip) || (samtal.get(ip) || 0) >= 4) return svar({ fel: 'För många samtal' }, 429);
  const rost = ROST.has(url.searchParams.get('rost')) ? url.searchParams.get('rost') : 'Kore', alder = Math.max(16, Math.min(99, parseInt(url.searchParams.get('alder'), 10) || 40)), satt = SATT[url.searchParams.get('satt')] || SATT.lugn;
  const modeller = (env.GEMINI_LIVE_MODELS || 'gemini-3.8-live,gemini-4-live').split(',').map((x) => x.trim()).filter(Boolean), bas = env.GEMINI_WS || 'https://generativelanguage.googleapis.com';
  const par = new WebSocketPair(), [klient, server] = Object.values(par); server.accept(); const till = (o) => { try { server.send(JSON.stringify(o)); } catch {} };
  let g = null, slut = false, tecken = 0; samtal.set(ip, (samtal.get(ip) || 0) + 1);
  const stang = () => { if (slut) return; slut = true; clearTimeout(tid); samtal.set(ip, Math.max(0, (samtal.get(ip) || 1) - 1)); try { g?.close(); } catch {} try { server.close(); } catch {} }, tid = setTimeout(stang, 8 * 60000);
  const instruktion = `Du är röstskådespelare i ett spel som utspelar sig i en liten finsk stad. Du får repliker på talspråksfinska. Läs upp varje replik exakt ord för ord, på finska med infödd finsk satsmelodi, som en person på ${alder} år, ${satt}. Säg inget annat: svara aldrig på repliken, lägg inte till, översätt inte och kommentera inte. Behåll samma röst och samma person hela tiden.`;
  // Prova modellerna i tur och ordning tills en svarar
  const oppna = async (i) => {
    if (slut) return; if (i >= modeller.length) { till({ fel: 502 }); return stang(); }
    let upp; try { upp = await fetch(bas + '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent', { headers: { Upgrade: 'websocket', 'x-goog-api-key': nyckel } }); } catch (e) { console.error('Live', e?.name); }
    if (!upp?.webSocket) { console.error('Live', modeller[i], upp?.status); if (upp?.status === 429) { till({ fel: 429 }); return stang(); } return oppna(i + 1); }
    const s = (g = upp.webSocket); let redo = false; s.accept(); s.binaryType = 'arraybuffer';
    s.addEventListener('message', (e) => { let d; try { d = JSON.parse(typeof e.data === 'string' ? e.data : new TextDecoder().decode(e.data)); } catch { return; } if (d.setupComplete) { redo = true; till({ redo: 1 }); } const c = d.serverContent; if (!c) return; for (const p of c.modelTurn?.parts || []) if (p.inlineData?.data) till({ a: p.inlineData.data }); if (c.turnComplete) till({ slut: 1 }); });
    s.addEventListener('close', (e) => { if (slut) return; console.error('Live', modeller[i], e.code, (e.reason || '').slice(0, 120)); if (/quota|exceed|rate/i.test(e.reason || '')) { till({ fel: 429 }); return stang(); } if (!redo) return oppna(i + 1); till({ fel: 502 }); stang(); });
    s.send(JSON.stringify({ setup: { model: 'models/' + modeller[i], generationConfig: { responseModalities: ['AUDIO'], temperature: 0.6, speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: rost } } } }, systemInstruction: { parts: [{ text: instruktion }] } } }));
  };
  server.addEventListener('message', (e) => { let d; try { d = JSON.parse(e.data); } catch { return; } const t = typeof d?.t === 'string' ? d.t.trim().slice(0, 500) : ''; tecken += t.length; if (!t) return; if (tecken > 12000) return stang(); try { g?.send(JSON.stringify({ realtimeInput: { text: 'Läs upp: ' + t } })); } catch { stang(); } }); server.addEventListener('close', stang); server.addEventListener('error', stang);
  await oppna(0);
  return new Response(null, { status: 101, webSocket: klient });
}

/* ---- ElevenLabs: röster och ljudeffekter. Servern väljer modell, röst och vilka effekter som får göras,
   och sparar varje svar i Cloudflares cache så att samma replik bara kostar en gång. ---- */
const EL = 'https://api.elevenlabs.io';
const EFFEKT = {
  knytnave: ['a single hard bare-knuckle punch landing on a jacket, close, dry, realistic', 0.6], kroppsslag: ['a dull heavy body blow against a thick winter coat, close, realistic', 0.6], fall: ['a person falling heavily into packed snow, clothes rustle, realistic', 1.2],
  tradorr: ['an old wooden apartment door closing, latch click, indoors, realistic', 1.2], plat: ['a heavy steel cell door slamming shut, short echo', 1.8], svisch: ['a fast arm swing through the air with jacket sleeve rustle, short', 0.5],
};
const STIL = { lugn: { stability: 0.55, similarity_boost: 0.75, style: 0.1 }, varm: { stability: 0.45, similarity_boost: 0.75, style: 0.25 }, barsk: { stability: 0.4, similarity_boost: 0.8, style: 0.35 }, full: { stability: 0.28, similarity_boost: 0.7, style: 0.5 } };
let roster = null, rosterT = 0; const dygn = new Map(); // ip -> [dag, tecken]
async function elRoster(nyckel) { // kontots egna röster, uppdelade på kön och ålder
  if (roster && Date.now() - rosterT < 36e5) return roster;
  const r = await fetch(EL + '/v1/voices', { headers: { 'xi-api-key': nyckel }, signal: AbortSignal.timeout(8000) }); if (!r.ok) throw Object.assign(new Error('röster'), { status: r.status });
  const V = ((await r.json()).voices || []).map((v) => ({ id: v.voice_id, k: String(v.labels?.gender || '').toLowerCase(), a: /old/i.test(v.labels?.age || '') ? 2 : /young/i.test(v.labels?.age || '') ? 0 : 1 })).filter((v) => v.id).sort((a, b) => a.a - b.a || (a.id < b.id ? -1 : 1));
  roster = { M: V.filter((v) => v.k === 'male').map((v) => v.id), F: V.filter((v) => v.k === 'female').map((v) => v.id), alla: V.map((v) => v.id) }; rosterT = Date.now(); return roster;
}
async function eleven(req, env, ctx) {
  const url = new URL(req.url), nyckel = env.ELEVENLABS_API_KEY; if (!nyckel) return svar({ fel: 'ELEVENLABS_API_KEY saknas' }, 503);
  let samma = false; try { samma = new URL(req.headers.get('origin') || req.headers.get('referer') || '').host === url.host; } catch {} if (!samma) return svar({ fel: 'Fel ursprung' }, 403);
  const ip = req.headers.get('cf-connecting-ip') || '-', minne = globalThis.caches?.default; let nyck, gor;
  if (url.pathname === '/api/effekt') {
    const id = url.searchParams.get('id'), e = Object.hasOwn(EFFEKT, id) ? EFFEKT[id] : null; if (!e) return svar({ fel: 'Okänt ljud' }, 404); nyck = 'effekt/' + id;
    gor = () => fetch(EL + '/v1/sound-generation', { method: 'POST', headers: { 'xi-api-key': nyckel, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: e[0], duration_seconds: e[1], prompt_influence: 0.6 }), signal: AbortSignal.timeout(25000) });
  } else {
    if (req.method !== 'POST') return svar({ fel: 'Bara POST' }, 405); let b; try { const x = await req.text(); if (x.length > 2000) return svar({ fel: 'För stort' }, 413); b = JSON.parse(x); } catch { return svar({ fel: 'Trasig JSON' }, 400); }
    const t = typeof b?.t === 'string' ? b.t.trim().slice(0, 300) : '', r = /^[MF][1-5]$/.test(b?.r) ? b.r : 'M1', s = Object.hasOwn(STIL, b?.s) ? b.s : 'lugn'; if (!t) return svar({ fel: 'Ingen text' }, 400);
    const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)))].map((x) => x.toString(16).padStart(2, '0')).join(''); nyck = `tal/${r}/${s}/${h}`;
    gor = async () => {
      const dag = Math.floor(Date.now() / 864e5), d = dygn.get(ip), an = d && d[0] === dag ? d[1] : 0; if (an + t.length > (+env.ELEVEN_TECKEN_PER_DYGN || 8000) || forMycket('el:' + ip)) return new Response(null, { status: 429 }); if (dygn.size > 5000) dygn.clear(); dygn.set(ip, [dag, an + t.length]);
      const R = await elRoster(nyckel), L = R[r[0]].length ? R[r[0]] : R.alla; if (!L.length) return new Response(null, { status: 502 }); const i = +r[1] - 1, id = L[Math.min(L.length - 1, Math.round(i * (L.length - 1) / 4))];
      return fetch(`${EL}/v1/text-to-speech/${id}?output_format=mp3_44100_64`, { method: 'POST', headers: { 'xi-api-key': nyckel, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: t, model_id: env.ELEVEN_MODELL || 'eleven_flash_v2_5', language_code: 'fi', voice_settings: STIL[s] }), signal: AbortSignal.timeout(15000) });
    };
  }
  const cacheReq = new Request(`https://${url.host}/__el/${nyck}`); if (minne) { const h = await minne.match(cacheReq); if (h) return h; }
  let r; try { r = await gor(); } catch (e) { console.error('ElevenLabs', e?.name, e?.status || ''); return svar({ fel: 'ElevenLabs svarade inte' }, e?.status === 401 ? 503 : 502); }
  if (!r.ok) { console.error('ElevenLabs', r.status); return svar({ fel: r.status === 401 ? 'Nyckeln fungerar inte eller saknar behörighet' : r.status === 402 || r.status === 429 ? 'Kvoten är slut' : 'ElevenLabs svarade inte' }, r.status === 401 ? 503 : r.status === 402 || r.status === 429 ? 429 : 502); }
  const ut = new Response(await r.arrayBuffer(), { headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'public, max-age=2592000' } }); if (minne) ctx?.waitUntil?.(minne.put(cacheReq, ut.clone())); return ut;
}

export default {
  async fetch(req, env, ctx) {
    const vag = new URL(req.url).pathname;
    if (vag === '/api/health' || vag === '/api/npc') return api(req, env);
    if (vag === '/api/unity/npc') return unity(req, env, ctx);
    if (vag === '/api/unity/lyssna') return lyssna(req, env);
    if (vag === '/api/live') return live(req, env);
    if (vag === '/api/tal' || vag === '/api/effekt') return eleven(req, env, ctx);
    if (vag.startsWith('/api/')) return svar({ fel: 'Finns inte' }, 404);
    return env.ASSETS.fetch(req);
  },
};

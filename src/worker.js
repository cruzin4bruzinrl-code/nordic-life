// Nordic Life på Cloudflare Workers: spelet som vanliga filer, och en liten server mellan spelet och Gemini.
// Nyckeln ligger bara i hemligheten GEMINI_API_KEY i Cloudflare. Den skickas aldrig till webbläsaren.
const MAX_TECKEN = 24000, MAX_RADER = 30;
const svar = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra } });
const vila = new Map(); // modell -> tid då den får användas igen

const besok = new Map(); // ip -> tider, enkel broms: 20 frågor i minuten
const forMycket = (ip) => { const nu = Date.now(), L = (besok.get(ip) || []).filter((t) => nu - t < 60000); if (besok.size > 5000) besok.clear(); if (L.length >= 20) { besok.set(ip, L); return true; } L.push(nu); besok.set(ip, L); return false; };

async function api(req, env) {
  const url = new URL(req.url), nyckel = env.GEMINI_API_KEY;
  const MODELLER = (env.GEMINI_MODELS || 'gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-3.8-flash').split(',').map((s) => s.trim()).filter(Boolean);
  if (url.pathname.endsWith('/health')) return nyckel ? svar({ ok: true, modeller: MODELLER, live: env.ROSTER !== 'av' }) : svar({ ok: false, fel: 'GEMINI_API_KEY saknas' }, 503);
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
  const body = JSON.stringify({ systemInstruction: { parts: [{ text: b.system }] }, contents, generationConfig: { temperature: 1, maxOutputTokens: 700, responseMimeType: 'application/json' } });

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
  if (forMycket('live:' + ip) || (samtal.get(ip) || 0) >= 2) return svar({ fel: 'För många samtal' }, 429);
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

export default {
  async fetch(req, env) {
    const vag = new URL(req.url).pathname;
    if (vag === '/api/health' || vag === '/api/npc') return api(req, env);
    if (vag === '/api/live') return live(req, env);
    if (vag.startsWith('/api/')) return svar({ fel: 'Finns inte' }, 404);
    return env.ASSETS.fetch(req);
  },
};

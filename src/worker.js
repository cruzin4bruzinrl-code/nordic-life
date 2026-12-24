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
  if (url.pathname.endsWith('/health')) return nyckel ? svar({ ok: true, modeller: MODELLER }) : svar({ ok: false, fel: 'GEMINI_API_KEY saknas' }, 503);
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

export default {
  async fetch(req, env) {
    const vag = new URL(req.url).pathname;
    if (vag === '/api/health' || vag === '/api/npc') return api(req, env);
    if (vag.startsWith('/api/')) return svar({ fel: 'Finns inte' }, 404);
    return env.ASSETS.fetch(req);
  },
};

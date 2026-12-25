# Nordic Life – Winter Nights
- `public/` är spelet. `src/worker.js` är servern mellan spelet och Gemini. `wrangler.jsonc` talar om för Cloudflare hur det hör ihop.

## Lägga upp
1. Cloudflare: Workers & Pages > Create application > Continue with GitHub > välj `nordic-life`.
2. Projektnamnet ska vara `nordic-life`. Build command tomt, deploy command `npx wrangler deploy`.
3. Settings > Variables and Secrets: lägg till hemligheten `GEMINI_API_KEY`. Lägg aldrig nyckeln i det här repot.
4. Öppna `/api/health` på sajten. Där ska det stå `"ok":true`.

Låtar av Tikov: Aika ja rakkaus, Kaihoisa valssi, Katkeransuloinen jäähyväinen, Kaunis huone, Myrskyinen meri, Rakkauden näytelmä, Syksyn laulu.

Röster: Supertonic 3 (OpenRAIL-M). Låtar: egna, spelade med FluidR3 GM (MIT). Modeller: MakeHuman och Poly Haven (CC0). Rörelser: mocap.cs.cmu.edu.

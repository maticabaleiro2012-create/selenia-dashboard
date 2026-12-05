// 2026-12-05: con la sesión abierta, Selenia se redirigía a sí misma sin fin (ERR_TOO_MANY_REDIRECTS en el celular de Mati).
// La raíz se pedía a los assets como '/index.html', y Cloudflare contesta a '/index.html' con un 307 a '/': el navegador volvía
// a '/', el Worker volvía a pedir '/index.html', y así. Medido con `wrangler dev` y los mismos [assets] de wrangler.toml:
//   '/' → 200 (sirve index.html)   '/index.html' → 307, Location: /
// Los assets falsos de abajo contestan igual que eso.
//   node --test worker/test/
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

// context.js importa un .json sin `with { type: 'json' }` (wrangler lo acepta, Node no): se lo damos como módulo.
register('data:text/javascript,' + encodeURIComponent(`
  import fs from 'node:fs';
  export async function load(url, ctx, next) {
    if (url.endsWith('.json')) return { format: 'module', source: 'export default ' + fs.readFileSync(new URL(url), 'utf8'), shortCircuit: true };
    return next(url, ctx);
  }`));

const silencio = async (fn) => { const g = { log: console.log, warn: console.warn, info: console.info }; console.log = console.warn = console.info = () => {}; try { return await fn(); } finally { Object.assign(console, g); } };
const worker = (await silencio(() => import('../src/index.js'))).default;

const TOKEN = 'token-de-prueba';
const pedidosAssets = [];
const env = {
  SELENIA_KV: { get: async (k) => (k === 'selenia-session:' + TOKEN ? JSON.stringify({ username: 'prueba', exp: Date.now() + 60000 }) : null) },
  ASSETS: {
    fetch: async (req) => {
      const p = new URL(req.url).pathname;
      pedidosAssets.push(p);
      if (p === '/index.html') return new Response(null, { status: 307, headers: { Location: '/' } });
      if (p === '/') return new Response('<!doctype html><title>Selenia</title>', { status: 200, headers: { 'Content-Type': 'text/html' } });
      return new Response('no está', { status: 404 });
    },
  },
};
const ctx = { waitUntil() {}, passThroughOnException() {} };
const pedir = (ruta, conSesion) => silencio(() => worker.fetch(new Request('https://selenia.prueba' + ruta, { headers: conSesion ? { Cookie: 'selenia_session=' + TOKEN } : {} }), env, ctx));

// Sigue las redirecciones como un navegador, con tope.
async function navegar(ruta, conSesion, tope = 5) {
  let r, saltos = 0;
  for (;;) {
    r = await pedir(ruta, conSesion);
    if (r.status < 300 || r.status >= 400) return { r, saltos };
    if (++saltos > tope) return { r, saltos, bucle: true };
    ruta = new URL(r.headers.get('location'), 'https://selenia.prueba' + ruta).pathname;
  }
}

test('con la sesión abierta, la raíz abre el panel sin redirigir', async () => {
  const { r, saltos, bucle } = await navegar('/', true);
  assert.ok(!bucle, 'la raíz se redirige sin fin');
  assert.equal(saltos, 0);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Selenia/);
});

test('/index.html con sesión llega al panel en un salto, sin bucle', async () => {
  const { r, saltos, bucle } = await navegar('/index.html', true);
  assert.ok(!bucle, '/index.html se redirige sin fin');
  assert.ok(saltos <= 1);
  assert.equal(r.status, 200);
});

test('sin sesión sigue la puerta: pantalla de login (401) y no se piden los assets', async () => {
  const antes = pedidosAssets.length;
  const r = await pedir('/', false);
  assert.equal(r.status, 401);
  assert.match(await r.text(), /Selenia — Acceso/);
  assert.equal(pedidosAssets.length, antes);
});

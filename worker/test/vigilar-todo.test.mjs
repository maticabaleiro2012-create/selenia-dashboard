// 2026-12-05 (Mati: "Que vigile todo"): Selenia vigila cada sistema del mapa de arquitectura, no los 8 de antes escritos a mano.
// La lista viene de GitHub (docs/equipo/mapa-pagina/sistemas.json de onbox-universe) o, si no se puede, de la copia que viaja con
// el Worker. Acá GitHub, los sistemas y el KV son falsos: no sale nada a internet.
//   npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

// watchdog.js importa un .json sin `with { type: 'json' }` (wrangler lo acepta, Node no): se lo damos como módulo.
register('data:text/javascript,' + encodeURIComponent(`
  import fs from 'node:fs';
  export async function load(url, ctx, next) {
    if (url.endsWith('.json')) return { format: 'module', source: 'export default ' + fs.readFileSync(new URL(url), 'utf8'), shortCircuit: true };
    return next(url, ctx);
  }`));
const { sistemasAVigilar, probeWorkers, checkWorkers } = await import('../src/watchdog.js');
const copia = (await import('../src/generated/sistemas.json')).default;

const LISTA = {
  fecha: '2026-12-05', commit: 'abc1234',
  sistemas: [
    { id: 'anda', cf: 'onbox-anda', nombre: 'anda', grupo: 'centro', tipo: 'worker', sonda: true },
    { id: 'roto', cf: 'onbox-roto', nombre: 'roto', grupo: 'centro', tipo: 'worker', sonda: true },
    { id: 'mudo', cf: 'onbox-mudo', nombre: 'mudo', grupo: 'centro', tipo: 'worker', sonda: true },
    { id: 'viejo', cf: 'onbox-viejo', nombre: 'viejo', grupo: 'centro', tipo: 'worker', sonda: true },
    { id: 'viejo-html', cf: 'onbox-viejo-html', nombre: 'viejo-html', grupo: 'centro', tipo: 'worker', sonda: true },
    { id: 'no-encontrado', cf: 'onbox-404', nombre: 'no-encontrado', grupo: 'centro', tipo: 'worker', sonda: true },
    { id: 'web', cf: 'onbox-web', nombre: 'web', grupo: 'pantallas', tipo: 'pages', sonda: true },
    { id: 'interno', cf: 'onbox-interno', nombre: 'interno', grupo: 'fiscal', tipo: 'worker', sonda: false, motivo: 'no tiene URL pública (workers_dev = false)' },
    { id: 'selenia', cf: 'selenia-command-center', nombre: 'selenia', grupo: 'agentes', tipo: 'worker', sonda: true },
    ...Array.from({ length: 8 }, (_, i) => ({ id: 'extra' + i, cf: 'onbox-extra' + i, nombre: 'extra' + i, grupo: 'tiendas', tipo: 'worker', sonda: true })),
  ],
};

// Falso internet: GitHub devuelve LISTA (o el estado que se le pida) y cada sistema contesta según su nombre.
let pedidos, enVuelo, maxEnVuelo, github;
function prepararInternet({ githubStatus = 200 } = {}) {
  pedidos = []; enVuelo = 0; maxEnVuelo = 0; github = 0;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    pedidos.push(u);
    if (u.startsWith('https://api.github.com/')) {
      github++;
      assert.match(String(init.headers && init.headers.Authorization), /^Bearer /);
      return githubStatus === 200 ? new Response(JSON.stringify(LISTA), { status: 200 }) : new Response('{"message":"Not Found"}', { status: githubStatus });
    }
    enVuelo++; maxEnVuelo = Math.max(maxEnVuelo, enVuelo);
    try {
      await new Promise((r) => setTimeout(r, 5));
      if (u.includes('onbox-roto.')) return new Response('falla', { status: 503 });
      if (u.includes('onbox-mudo.')) throw new Error('connect timeout');
      if (u.includes('onbox-viejo.')) return new Response('error code: 1042', { status: 404 });
      if (u.includes('onbox-viejo-html.')) return new Response('<!DOCTYPE html><title>Page not found</title><h1>There is nothing here yet</h1>', { status: 404 });
      if (u.includes('onbox-404.')) return new Response('{"error":"Not found"}', { status: 404 });
      return new Response('ok', { status: 200 });
    } finally { enVuelo--; }
  };
}
function kvFalso() {
  const m = new Map();
  return { m, get: async (k, tipo) => (m.has(k) ? (tipo === 'json' ? JSON.parse(m.get(k)) : m.get(k)) : null), put: async (k, v) => { m.set(k, v); } };
}
const envCon = (extra) => Object.assign({ GITHUB_TOKEN: 'token-de-prueba', SELENIA_KV: kvFalso() }, extra || {});

test('lee la lista del mapa en GitHub, la guarda en el KV y la segunda vez no vuelve a pedirla', async () => {
  prepararInternet();
  const env = envCon();
  const a = await sistemasAVigilar(env);
  assert.equal(a.origen, 'mapa');
  assert.equal(a.sistemas.length, LISTA.sistemas.length);
  assert.equal(a.aviso, null);
  assert.match(pedidos[0], /^https:\/\/api\.github\.com\/repos\/onbox-developers\/onbox-universe\/contents\/docs\/equipo\/mapa-pagina\/sistemas\.json\?ref=master$/);
  const b = await sistemasAVigilar(env);
  assert.equal(b.origen, 'mapa');
  assert.equal(github, 1, 'la segunda vez sale del KV');
});

test('si GitHub no la da, usa la copia que viaja con el Worker y lo avisa en un hallazgo', async () => {
  prepararInternet({ githubStatus: 404 });
  const env = envCon();
  const l = await sistemasAVigilar(env);
  assert.equal(l.origen, 'copia');
  assert.match(l.aviso, /GitHub contestó 404/);
  assert.equal(env.SELENIA_KV.m.size, 0, 'la copia no se guarda como si fuera del mapa');
  const f = await checkWorkers(env);
  const aviso = f.find((x) => x.checkId === 'sistemas_lista');
  assert.ok(aviso && aviso.severity === 'info');
  assert.match(aviso.title, /usa la copia del/);
});

test('sin GITHUB_TOKEN también usa la copia y lo dice', async () => {
  prepararInternet();
  const l = await sistemasAVigilar({ SELENIA_KV: kvFalso() });
  assert.equal(l.origen, 'copia');
  assert.match(l.aviso, /GITHUB_TOKEN/);
  assert.equal(github, 0);
});

test('prueba cada sistema y dice el estado de cada uno', async () => {
  prepararInternet();
  const r = await probeWorkers(envCon());
  const por = Object.fromEntries(r.workers.map((w) => [w.id, w]));
  assert.equal(r.total, LISTA.sistemas.length);
  assert.equal(por.anda.estado, 'ok');
  assert.equal(por.anda.url, 'https://onbox-anda.soporte-a90.workers.dev/');
  assert.equal(por.roto.estado, 'down');
  assert.equal(por.roto.http, 503);
  assert.equal(por.mudo.estado, 'down');
  assert.match(por.mudo.error, /timeout/);
  assert.equal(por.viejo.estado, 'sin publicar', 'error 1042 de Cloudflare: no está publicado, no es una caída');
  assert.equal(por['viejo-html'].estado, 'sin publicar', 'la misma respuesta de Cloudflare en HTML');
  assert.equal(por['no-encontrado'].estado, 'ok', 'un 404 del propio worker es que responde');
  assert.equal(por.web.url, 'https://onbox-web.pages.dev/', 'un sitio de Pages se prueba en pages.dev');
  assert.equal(por.interno.estado, 'sin URL');
  assert.equal(por.selenia.estado, 'ok');
  assert.ok(!pedidos.some((u) => u.includes('onbox-interno') || u.includes('selenia-command-center')), 'ni el que no tiene URL ni la propia Selenia se piden');
  assert.equal(r.caidos, 2);
  assert.equal(r.sin_publicar, 2);
  assert.equal(r.lista.origen, 'mapa');
});

test('a lo sumo 6 pedidos a la vez (el límite de conexiones de un Worker)', async () => {
  prepararInternet();
  await probeWorkers(envCon());
  assert.ok(maxEnVuelo <= 6, 'hubo ' + maxEnVuelo + ' a la vez');
  assert.ok(maxEnVuelo >= 2, 'van en paralelo, no de a uno');
});

test('hallazgos: caídos en crítico, los sin publicar juntos en uno informativo, lo que anda no', async () => {
  prepararInternet();
  const f = await checkWorkers(envCon());
  const ids = f.map((x) => x.checkId).sort();
  assert.deepEqual(ids, ['sistemas_sin_publicar', 'worker_down:mudo', 'worker_down:roto']);
  assert.ok(f.filter((x) => x.checkId.startsWith('worker_down:')).every((x) => x.severity === 'critical'));
  assert.match(f.find((x) => x.checkId === 'worker_down:mudo').title, /NO RESPONDE/);
  assert.match(f.find((x) => x.checkId === 'worker_down:roto').title, /responde 503/);
  assert.equal(f.find((x) => x.checkId === 'sistemas_sin_publicar').severity, 'info');
});

test('la copia que viaja trae los sistemas del mapa, con los 8 que se vigilaban antes', () => {
  const ids = new Set(copia.sistemas.map((s) => s.id));
  assert.ok(copia.sistemas.length >= 30, copia.sistemas.length + ' sistemas');
  for (const id of ['core-v2', 'ops', 'portal', 'pedidos', 'admin', 'delivery-app', 'modules-empaque', 'gastro-backend']) assert.ok(ids.has(id), 'falta ' + id);
  assert.ok(copia.sistemas.every((s) => /^[a-z0-9][a-z0-9-]*$/.test(s.cf)));
});

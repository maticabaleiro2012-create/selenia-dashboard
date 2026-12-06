/**
 * Selenia Watchdog (2026-07-28) — vigilancia activa de TODOS los sistemas OnBox.
 *
 * Corre por cron (cada 30 min, junto al snapshot) o a demanda (POST /watchdog/run).
 * Tres familias de chequeos:
 *   1. SALUD DE WORKERS  — probes HTTP a cada worker del ecosistema (down/500 = crítico).
 *   2. INTEGRIDAD DE DATOS — SQL de solo lectura contra las DOS Neon (paquetes y gastro):
 *      regresiones conocidas (fechas corridas, pedidos sin líneas, stock negativo,
 *      muebles sin unit_key = clobber de core-v2, wa_outbox trabada, conciliación).
 *   3. ANOMALÍAS ESTADÍSTICAS — el volumen de AYER vs el promedio del mismo día de
 *      semana de las 4 semanas previas (desvío > ±45% = aviso). Baseline simple y
 *      explicable antes que "ML" opaco: cada finding dice exactamente qué midió.
 *
 * Los findings viven en D1 (watchdog_finding): se abren cuando un check dispara,
 * se actualizan si persiste y se AUTO-RESUELVEN cuando el check vuelve a pasar.
 * Un check que no puede correr (tabla renombrada, Neon caída) genera su propio
 * finding informativo — el vigilante nunca falla en silencio.
 *
 * Todo SOLO LECTURA sobre los sistemas vigilados. Sin credenciales Neon (vars
 * NEON_PAQUETES_URL / NEON_GASTRO_URL) la familia 2/3 se omite sin romper.
 */

import sistemasCopia from './generated/sistemas.json';

// ── Neon por HTTP (sin dependencias: el endpoint /sql del driver serverless) ──
async function neonSql(connStr, query, params = []) {
  const m = String(connStr || '').match(/@([^/]+)\//);
  if (!m) throw new Error('conn string inválida');
  const r = await fetch(`https://${m[1]}/sql`, {
    method: 'POST',
    headers: { 'Neon-Connection-String': connStr, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, params }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.message || ('neon http ' + r.status));
  return j.rows || [];
}

// Fecha ART (los datos de negocio están anclados a America/Argentina/Buenos_Aires).
function artYmd(offsetDays = 0) {
  const d = new Date(Date.now() - 3 * 3600 * 1000 + offsetDays * 86400 * 1000);
  return d.toISOString().slice(0, 10);
}

// ── 1) Salud de los sistemas ─────────────────────────────────────────────────
// 2026-12-05 (Mati: "Que vigile todo"): hasta hoy eran 8 workers escritos a mano y el ecosistema ya tiene más de 35. La lista
// sale del mapa de arquitectura de onbox-universe (docs/equipo/mapa-pagina/sistemas.json, la escribe `npm run mapa`): Selenia
// la lee de GitHub con su GITHUB_TOKEN y la guarda 6 h en el KV. Si no la puede leer, usa la copia que viaja con el Worker
// (worker/src/generated/sistemas.json, `npm run sistemas:copiar`) y lo dice en un hallazgo: nunca en silencio.
//   tipo 'worker' → https://<cf>.<subdominio>.workers.dev/   tipo 'pages' → https://<cf>.pages.dev/
//   sonda false → no tiene URL pública (lo llaman otros workers por binding): se lista, no se prueba.
// Estados de cada uno: ok · slow (más de 8 s) · down (5xx o no responde) · 'sin publicar' (Cloudflare contesta "error code:
// 1042" o su página "There is nothing here yet": ese nombre no está publicado en workers.dev, como la carpeta vieja del core)
// · 'sin URL' (sonda false).
const SUBDOMINIO_DEFECTO = 'soporte-a90';
const REPO_SISTEMAS_DEFECTO = 'onbox-developers/onbox-universe';
const RUTA_SISTEMAS = 'docs/equipo/mapa-pagina/sistemas.json';
const KV_SISTEMAS = 'sistemas:mapa';
const TTL_SISTEMAS = 6 * 3600;
const TANDA = 6;              // un Worker abre a lo sumo 6 conexiones a la vez: el resto espera y se le vencería el tiempo
const ESPERA_MS = 10000;
const LENTO_MS = 8000;
const PROPIO = 'selenia-command-center';

function listaValida(j) {
  const l = j && Array.isArray(j.sistemas)
    ? j.sistemas.filter((s) => s && typeof s.id === 'string' && typeof s.cf === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(s.cf))
    : [];
  return l.length ? l : null;
}
function conOrigen(j, origen, extra) {
  return Object.assign({ sistemas: listaValida(j) || [], origen, fecha: (j && j.fecha) || null, commit: (j && j.commit) || null, aviso: null }, extra || {});
}

/** La lista de sistemas a vigilar: del mapa (KV o GitHub) o, si no se puede, de la copia que viaja con el Worker. */
export async function sistemasAVigilar(env) {
  const kv = env && env.SELENIA_KV;
  if (kv) {
    try { const c = await kv.get(KV_SISTEMAS, 'json'); if (listaValida(c)) return conOrigen(c, 'mapa', { guardada: true }); } catch (_) { /* sigue a GitHub */ }
  }
  const repo = String((env && env.SISTEMAS_REPO) || REPO_SISTEMAS_DEFECTO).trim();
  const ref = String((env && env.SISTEMAS_REF) || 'master').trim();
  const token = String((env && env.GITHUB_TOKEN) || '').trim();
  let aviso;
  if (!token) aviso = 'Selenia no tiene GITHUB_TOKEN para leer la lista del mapa';
  else {
    try {
      const r = await fetch('https://api.github.com/repos/' + repo + '/contents/' + RUTA_SISTEMAS + '?ref=' + encodeURIComponent(ref), {
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github.raw+json', 'User-Agent': 'selenia-command-center' },
        signal: AbortSignal.timeout(ESPERA_MS),
      });
      if (r.ok) {
        const j = await r.json().catch(() => null);
        if (listaValida(j)) {
          if (kv) { try { await kv.put(KV_SISTEMAS, JSON.stringify(j), { expirationTtl: TTL_SISTEMAS }); } catch (_) { /* la próxima vuelve a leerla */ } }
          return conOrigen(j, 'mapa');
        }
        aviso = 'la lista del mapa vino vacía o mal armada';
      } else {
        try { await r.body?.cancel(); } catch (_) {}
        aviso = 'GitHub contestó ' + r.status + ' al pedir ' + RUTA_SISTEMAS + ' de ' + repo;
      }
    } catch (e) {
      aviso = 'no pude leer la lista del mapa: ' + String((e && e.message) || e).slice(0, 120);
    }
  }
  return conOrigen(sistemasCopia, 'copia', { aviso });
}

function urlDe(s, env) {
  if (s.tipo === 'pages') return 'https://' + s.cf + '.pages.dev/';
  return 'https://' + s.cf + '.' + String((env && env.WORKERS_SUBDOMINIO) || SUBDOMINIO_DEFECTO) + '.workers.dev/';
}

// Corre fn sobre items, de a `n` a la vez, y devuelve los resultados en el mismo orden.
async function enTandas(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}

async function sondear(s, env) {
  const base = { id: s.id, label: s.nombre || s.cf, cf: s.cf, grupo: s.grupo || null, descripcion: s.descripcion || '' };
  if (s.cf === PROPIO) return Object.assign(base, { url: urlDe(s, env), estado: 'ok', http: null, ms: 0, nota: 'es la propia Selenia' });
  if (s.sonda === false) return Object.assign(base, { url: null, estado: 'sin URL', http: null, ms: 0, nota: s.motivo || 'no tiene URL pública' });
  const url = urlDe(s, env);
  const t0 = Date.now();
  try {
    const r = await fetch(url, { method: 'GET', redirect: 'manual', headers: { 'User-Agent': 'selenia-command-center (vigilancia)' }, signal: AbortSignal.timeout(ESPERA_MS) });
    const ms = Date.now() - t0;
    // El cuerpo siempre se lee o se cierra: uno abierto ocupa una de las 6 conexiones.
    let sinPublicar = false;
    // Cloudflare lo dice de dos formas según quién pregunta: en texto ('error code: 1042') o con su página "There is nothing here yet".
    if (r.status === 404) { const txt = await r.text().catch(() => ''); sinPublicar = /error code:\s*1042|There is nothing here yet/i.test(txt.slice(0, 30000)); }
    else { try { await r.body?.cancel(); } catch (_) {} }
    const estado = sinPublicar ? 'sin publicar' : (r.status >= 500 ? 'down' : (ms > LENTO_MS ? 'slow' : 'ok'));
    return Object.assign(base, { url, estado, http: r.status, ms });
  } catch (e) {
    return Object.assign(base, { url, estado: 'down', http: 0, ms: Date.now() - t0, error: String((e && e.message) || e).slice(0, 120) });
  }
}

async function sondearSistemas(env) {
  const lista = await sistemasAVigilar(env);
  const filas = await enTandas(lista.sistemas, TANDA, (s) => sondear(s, env));
  return { lista, filas };
}

/**
 * Estado EN VIVO de cada sistema, uno por uno (no solo los que fallan): checkWorkers() devuelve findings, o sea únicamente
 * lo roto; para el panel hace falta ver también lo que está bien, si no un tablero vacío es indistinguible de un vigilante
 * que no corrió. Lo muestra la tarjeta de Selenia del admin (/api/selenia/watchdog/workers).
 */
export async function probeWorkers(env) {
  const { lista, filas } = await sondearSistemas(env);
  return {
    ok: true,
    ts: new Date().toISOString(),
    workers: filas,
    total: filas.length,
    caidos: filas.filter((f) => f.estado === 'down').length,
    lentos: filas.filter((f) => f.estado === 'slow').length,
    sin_publicar: filas.filter((f) => f.estado === 'sin publicar').length,
    lista: { origen: lista.origen, fecha: lista.fecha, commit: lista.commit, aviso: lista.aviso },
  };
}

export async function checkWorkers(env) {
  const { lista, filas } = await sondearSistemas(env);
  const out = [];
  for (const f of filas) {
    if (f.estado === 'down') {
      const titulo = f.http ? (f.label + ' responde ' + f.http) : (f.label + ' NO RESPONDE');
      out.push({ checkId: 'worker_down:' + f.id, system: 'workers', severity: 'critical', title: titulo, detail: f.url + ' → ' + (f.http ? ('HTTP ' + f.http + ' en ' + f.ms + 'ms') : (f.error || 'sin respuesta')), count: 1 });
    } else if (f.estado === 'slow') {
      out.push({ checkId: 'worker_slow:' + f.id, system: 'workers', severity: 'warn', title: f.label + ' lento (' + f.ms + 'ms)', detail: f.url, count: 1 });
    }
  }
  const sinPublicar = filas.filter((f) => f.estado === 'sin publicar');
  if (sinPublicar.length) {
    out.push({ checkId: 'sistemas_sin_publicar', system: 'workers', severity: 'info',
      title: sinPublicar.length + ' sistema(s) del mapa no están publicados en workers.dev',
      detail: sinPublicar.map((f) => f.label + ' (' + f.cf + ')').join(', ') + '. Cloudflare contesta "error code: 1042". Si es a propósito (una carpeta vieja), no hay nada que hacer; si no, ese worker se borró o le apagaron workers_dev.',
      count: sinPublicar.length });
  }
  if (lista.aviso) {
    out.push({ checkId: 'sistemas_lista', system: 'workers', severity: 'info',
      title: 'Selenia no pudo leer la lista de sistemas del mapa: usa la copia del ' + (lista.fecha || 'deploy'),
      detail: lista.aviso + '. Un sistema nuevo no entra a la vigilancia hasta que se lea la lista o se vuelva a subir Selenia.',
      count: 1 });
  }
  return out;
}

// ── 2) Integridad de datos (SQL solo lectura) ────────────────────────────────
// Cada check: { id, system, severity, title(n), query } — dispara si count > 0.
function paquetesChecks() {
  const hoy = artYmd(0);
  return [
    {
      id: 'fechas_futuras', severity: 'critical',
      title: (n) => n + ' pedido(s) con Fecha de venta en el FUTURO',
      detail: 'Regresión del bug de fechas UTC (27-jul): la fecha de venta debe ser ART. Revisar deploy de core-v2.',
      query: `SELECT count(*)::int n FROM orders WHERE (fields->>'Fecha de venta') IS NOT NULL AND (fields->>'Fecha de venta')::date > '${hoy}'::date AND created_at > now() - interval '7 days'`,
    },
    {
      // 2026-08-07: sin la comisión cargada, la rentabilidad de esa venta es
      // una mentira (se ve la plata que entró pero no lo que ML se llevó).
      // El detalle muestra la cobertura de CADA costo para saber dónde está
      // el agujero: comisión, cuotas, impuestos y bonificaciones.
      id: 'ml_ventas_sin_costos', severity: 'warn',
      title: (n) => n + ' venta(s) de Mercado Libre de 7 días SIN la comisión cargada',
      detail: 'La rentabilidad de esas ventas está inflada: se ve lo que entró pero no lo que ML se llevó.',
      detailFrom: (f) => {
        const tot = Number(f.total) || 0;
        const pct = (x) => tot ? Math.round((Number(x) || 0) * 100 / tot) + '%' : '—';
        return 'Cobertura sobre ' + tot + ' ventas ML de 7 días — comisión ' + pct(f.con_com)
          + ' · cuotas ' + pct(f.con_cuo) + ' · impuestos ' + pct(f.con_imp)
          + ' · bonificaciones ' + pct(f.con_bon)
          + '. Sin comisión la rentabilidad sale inflada.';
      },
      query: `SELECT
                count(*)::int                                   AS total,
                count(*) FILTER (WHERE com IS NULL)::int         AS n,
                count(*) FILTER (WHERE com IS NOT NULL)::int     AS con_com,
                count(*) FILTER (WHERE cuo IS NOT NULL)::int     AS con_cuo,
                count(*) FILTER (WHERE imp IS NOT NULL)::int     AS con_imp,
                count(*) FILTER (WHERE bon IS NOT NULL)::int     AS con_bon
              FROM (
                SELECT nullif(o.fields->>'Comisión de venta','')      AS com,
                       nullif(o.fields->>'Cuotas ML','')              AS cuo,
                       nullif(o.fields->>'Impuestos (total)','')      AS imp,
                       nullif(o.fields->>'Bonificaciones (total)','') AS bon
                  FROM orders o
                 WHERE o.created_at > now() - interval '7 days'
                   AND o.fields->>'Origen/Plataforma' = 'Mercado Libre'
                   AND COALESCE(o.fields->>'Estado','') NOT IN ('Cancelado','Anulado')
                   AND COALESCE(o.fields->>'Monto','0') ~ '^-?[0-9]+([.][0-9]+)?$'
                   AND (o.fields->>'Monto')::numeric > 0
              ) t`,
    },
    {
      // 2026-08-07: este check contaba TAMBIÉN los Flex, y en Flex el paquete
      // no pasa por nuestro depósito: no tenemos ni necesitamos el detalle de
      // productos. Contarlos era ruido que tapaba los casos que sí importan.
      // Los Flex se siguen contando aparte, en el detalle: no se esconde nada.
      id: 'pedidos_sin_lineas', severity: 'warn',
      title: (n) => n + ' pedido(s) NO Flex de las últimas 72h sin líneas de producto',
      detail: 'Pedidos reales (con seller y pedido_id) que facturarían sin detalle. Causa histórica: token vencido / DLQ applyfail.',
      detailFrom: (f) => 'Pedidos reales (con seller y pedido_id) que facturarían sin detalle. Causa histórica: token vencido / DLQ applyfail.'
        + ' — Flex sin líneas en el mismo período: ' + (Number(f.flex) || 0) + ' (esperado: el paquete no pasa por nuestro depósito).',
      query: `SELECT
                count(*) FILTER (WHERE NOT es_flex)::int AS n,
                count(*) FILTER (WHERE es_flex)::int     AS flex
              FROM (
                SELECT upper(COALESCE(o.fields->>'Tipo de envío2', o.fields->>'Tipo de envio', o.tipo_envio, '')) LIKE '%FLEX%'
                    OR upper(COALESCE(o.fields->>'Tipo de envío2', o.fields->>'Tipo de envio', o.tipo_envio, '')) LIKE '%SELF_SERVICE%' AS es_flex
                  FROM orders o
                 WHERE o.created_at > now() - interval '72 hours'
                   AND o.seller_id IS NOT NULL AND o.pedido_id IS NOT NULL
                   AND COALESCE(o.fields->>'Estado','') NOT IN ('Cancelado','Anulado')
                   AND NOT EXISTS (
                        SELECT 1 FROM order_lines l
                         WHERE l.order_external_id IN (o.order_external_id, o.unified_id, o.pedido_id,
                               regexp_replace(COALESCE(o.order_external_id,''), '^(meli|tn|shopify|full):', ''))
                            OR l.ml_order_id = o.pedido_id)
              ) t`,
    },
    {
      id: 'ventas_sin_dueno', severity: 'info',
      title: (n) => n + ' venta(s) SIN DUEÑO ingresadas en 72h (shadow del sync carriers/scanner)',
      detail: 'Filas de tracking sin seller ni pedido — el problema estructural "ventas sin dueño" de la auditoría de stock; crecen solas, medirlas evita sorpresas.',
      query: `SELECT count(*)::int n FROM orders o WHERE o.created_at > now() - interval '72 hours' AND (o.seller_id IS NULL OR o.pedido_id IS NULL)`,
    },
    {
      id: 'stock_negativo', severity: 'warn',
      title: (n) => n + ' lote(s) con stock NEGATIVO',
      detail: 'Lotes por debajo de cero: doble descuento o venta sin ingreso. Ver auditoría de stock.',
      query: `SELECT count(*)::int n FROM inventory_lots WHERE qty_available < 0`,
    },
    {
      id: 'muebles_sin_unitkey', severity: 'critical',
      title: (n) => n + ' posiciones de depósito creadas SIN unit_key en 24h',
      detail: 'Huele a CLOBBER: un deploy viejo de core-v2 sin el código de muebles (pasó 3 veces el 27-jul). Verificar wrangler deployments.',
      query: `SELECT count(*)::int n FROM warehouse_locations WHERE created_at > now() - interval '24 hours' AND unit_key IS NULL AND bay IS NOT NULL AND level IS NOT NULL`,
    },
    {
      id: 'wa_outbox_trabada', severity: 'warn',
      title: (n) => n + ' mensaje(s) de WhatsApp trabados >24h en la cola',
      detail: 'wa_outbox con estado pendiente desde hace más de un día — revisar drainer/secrets Twilio.',
      query: `SELECT count(*)::int n FROM wa_outbox WHERE status IN ('pendiente','pendiente_token','aprobado') AND created_at < now() - interval '24 hours'`,
    },
    {
      // 🔴 2026-08-13 (pedido de Mati: "instrumentá la app de cadetes que
      // lleguen alertas"). Hasta hoy, cuando la app del cadete se caía no
      // quedaba NINGÚN rastro: el chofer avisaba por WhatsApp y de este lado se
      // adivinaba. Ahora la app reporta a `app_errors` y Selenia lo vigila.
      // Umbral 10 en 1h: por debajo de eso suele ser un celular con mala señal
      // o un caso aislado; arriba, algo se rompió para todos.
      id: 'apps_errores_pico', severity: 'critical',
      title: (n) => n + ' error(es) de las apps en la última hora',
      detail: 'Pico de errores reportados por las apps (app_errors). Ver cuál app y qué pantalla: si se concentran en una sola pantalla, ahí está el bug.',
      detailFrom: (f) => 'Última hora: ' + (f.n || 0) + ' errores · apps: ' + (f.apps || '—') + ' · pantallas: ' + (f.pantallas || '—'),
      query: `SELECT count(*)::int n,
                     string_agg(DISTINCT app, ', ') apps,
                     string_agg(DISTINCT NULLIF(pantalla,''), ', ') pantallas
                FROM app_errors
               WHERE ocurrido_at > now() - interval '1 hour'
              HAVING count(*) >= 10`,
    },
    {
      // Un MISMO error repitiéndose es más grave que muchos distintos: significa
      // que hay un camino roto que la gente está pisando una y otra vez.
      id: 'apps_error_repetido', severity: 'warn',
      title: (n) => 'Un mismo error de app se repitió ' + n + ' veces en 24h',
      detail: 'Mismo mensaje una y otra vez = camino roto, no mala suerte. Mirar app_errors agrupado por mensaje.',
      query: `SELECT COALESCE(MAX(c),0)::int n FROM (
                SELECT count(*)::int c FROM app_errors
                 WHERE ocurrido_at > now() - interval '24 hours'
                 GROUP BY app, left(mensaje, 120)
                HAVING count(*) >= 5) t`,
    },
    {
      id: 'volumen_anomalo', severity: 'warn',
      title: (n) => 'Volumen de pedidos de AYER inusual (desvío ' + n + '%)',
      detail: 'Ayer vs promedio del mismo día de semana (4 semanas previas). >±45% = revisar: caída de ingesta o pico real.',
      query: `WITH ayer AS (SELECT count(*)::float n FROM orders WHERE created_at::date = '${artYmd(-1)}'::date),
              base AS (SELECT count(*)::float / 4.0 avg_n FROM orders WHERE created_at::date IN ('${artYmd(-8)}','${artYmd(-15)}','${artYmd(-22)}','${artYmd(-29)}'))
              SELECT CASE WHEN base.avg_n < 5 THEN 0 ELSE (CASE WHEN abs(ayer.n - base.avg_n) / base.avg_n > 0.45 THEN round(100 * (ayer.n - base.avg_n) / base.avg_n)::int ELSE 0 END) END n FROM ayer, base`,
    },
  ];
}

function gastroChecks() {
  return [
    {
      id: 'gastro_incidentes_viejos', severity: 'warn',
      title: (n) => n + ' incidente(s) de cadetes ABIERTOS hace más de 48h',
      detail: 'cadete_incidents sin resolver — el admin tiene el inbox en Cadetes → Problemas.',
      query: `SELECT count(*)::int n FROM cadete_incidents WHERE status = 'open' AND created_at < now() - interval '48 hours'`,
    },
    {
      id: 'gastro_turnos_sin_cadete', severity: 'info',
      title: (n) => n + ' turno(s) de HOY publicados sin cadete asignado',
      detail: 'Turnos de hoy sin ningún cadete en la junction — puede ser normal temprano, crítico cerca del inicio.',
      query: `SELECT count(*)::int n FROM reserva_turnos r WHERE r.fecha_solo::date = current_date AND COALESCE(r.estado,'') NOT IN ('cancelado','cerrado') AND NOT EXISTS (SELECT 1 FROM reserva_turnos_cadetes rc WHERE rc.reserva_id = r.id)`,
    },
    {
      id: 'gastro_conciliacion_roja', severity: 'warn',
      title: (n) => 'La conciliación diaria de finanzas gastro reportó ' + n + ' hallazgo(s)',
      detail: 'Tabla conciliacion_diaria (cargos duplicados, créditos flotantes, semanas sin facturar) — ver botón 🩺 Control en finanzas.',
      query: `SELECT COALESCE((SELECT jsonb_array_length(findings) FROM conciliacion_diaria ORDER BY created_at DESC LIMIT 1), 0)::int n`,
    },
  ];
}

async function runSqlChecks(connStr, checks, system) {
  const out = [];
  for (const c of checks) {
    try {
      const rows = await neonSql(connStr, c.query);
      const fila = (rows && rows[0]) || {};
      const n = Number(fila.n) || 0;
      if (n > 0 || (c.id === 'volumen_anomalo' && n !== 0)) {
        // Un check puede devolver columnas extra para explicar el número: es
        // preferible a un finding que dice "134" y te deja adivinando.
        const detalle = typeof c.detailFrom === 'function' ? c.detailFrom(fila) : c.detail;
        out.push({ checkId: c.id, system, severity: c.severity, title: c.title(n), detail: detalle, count: Math.abs(n) });
      }
    } catch (e) {
      out.push({ checkId: 'check_error:' + c.id, system, severity: 'info', title: 'El check "' + c.id + '" no pudo correr', detail: String(e.message || e).slice(0, 180) + ' — revisar nombre de tabla/columna en watchdog.js', count: 1 });
    }
  }
  return out;
}

// ── Persistencia en D1 ───────────────────────────────────────────────────────
async function ensureWatchdogSchema(db) {
  await db.exec(`CREATE TABLE IF NOT EXISTS watchdog_finding (id INTEGER PRIMARY KEY AUTOINCREMENT, check_id TEXT NOT NULL, system TEXT NOT NULL, severity TEXT NOT NULL, title TEXT NOT NULL, detail TEXT, count INTEGER, status TEXT NOT NULL DEFAULT 'open', first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, resolved_at TEXT)`);
  await db.exec(`CREATE TABLE IF NOT EXISTS watchdog_run (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, findings INTEGER, resolved INTEGER, duration_ms INTEGER, trigger_src TEXT)`);
}

export async function runWatchdog(env, trigger = 'cron') {
  const db = env.SELENIA_DB;
  if (!db) return { ok: false, error: 'sin D1' };
  await ensureWatchdogSchema(db);
  const t0 = Date.now();
  const found = [];
  found.push(...await checkWorkers(env));
  if (env.NEON_PAQUETES_URL) found.push(...await runSqlChecks(env.NEON_PAQUETES_URL, paquetesChecks(), 'paquetes'));
  if (env.NEON_GASTRO_URL) found.push(...await runSqlChecks(env.NEON_GASTRO_URL, gastroChecks(), 'gastronomia'));

  const now = new Date().toISOString();
  const activeIds = new Set(found.map((f) => f.checkId));
  // Upsert de los que dispararon
  for (const f of found) {
    const open = await db.prepare(`SELECT id FROM watchdog_finding WHERE check_id = ? AND status = 'open' LIMIT 1`).bind(f.checkId).first();
    if (open) {
      await db.prepare(`UPDATE watchdog_finding SET last_seen = ?, title = ?, detail = ?, count = ?, severity = ? WHERE id = ?`)
        .bind(now, f.title, f.detail || '', f.count || 1, f.severity, open.id).run();
    } else {
      await db.prepare(`INSERT INTO watchdog_finding (check_id, system, severity, title, detail, count, status, first_seen, last_seen) VALUES (?,?,?,?,?,?, 'open', ?, ?)`)
        .bind(f.checkId, f.system, f.severity, f.title, f.detail || '', f.count || 1, now, now).run();
    }
  }
  // Auto-resolver los abiertos que ya no disparan
  const stillOpen = await db.prepare(`SELECT id, check_id FROM watchdog_finding WHERE status = 'open'`).all();
  let resolved = 0;
  for (const row of (stillOpen.results || [])) {
    if (!activeIds.has(row.check_id)) {
      await db.prepare(`UPDATE watchdog_finding SET status = 'resolved', resolved_at = ? WHERE id = ?`).bind(now, row.id).run();
      resolved++;
    }
  }
  await db.prepare(`INSERT INTO watchdog_run (ts, findings, resolved, duration_ms, trigger_src) VALUES (?,?,?,?,?)`)
    .bind(now, found.length, resolved, Date.now() - t0, trigger).run();
  return { ok: true, findings: found.length, resolved, duration_ms: Date.now() - t0 };
}

export async function getWatchdogFindings(env) {
  const db = env.SELENIA_DB;
  if (!db) return { ok: false, error: 'sin D1' };
  await ensureWatchdogSchema(db);
  const open = await db.prepare(`SELECT * FROM watchdog_finding WHERE status = 'open' ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END, last_seen DESC`).all();
  const recent = await db.prepare(`SELECT * FROM watchdog_finding WHERE status = 'resolved' ORDER BY resolved_at DESC LIMIT 15`).all();
  const lastRun = await db.prepare(`SELECT * FROM watchdog_run ORDER BY id DESC LIMIT 1`).first();
  return { ok: true, open: open.results || [], resolved_recent: recent.results || [], last_run: lastRun || null };
}

export async function getWatchdogSummary(env) {
  const f = await getWatchdogFindings(env);
  if (!f.ok) return f;
  const rank = { critical: 3, warn: 2, info: 1 };
  const systems = { workers: 'ok', paquetes: 'ok', gastronomia: 'ok' };
  const worst = {};
  for (const x of f.open) {
    if ((rank[x.severity] || 0) > (rank[worst[x.system]] || 0)) worst[x.system] = x.severity;
  }
  for (const s of Object.keys(systems)) if (worst[s]) systems[s] = worst[s];
  return { ok: true, systems, open_count: f.open.length, critical: f.open.filter((x) => x.severity === 'critical').length, last_run: f.last_run ? f.last_run.ts : null };
}

/** Resumen compacto de findings abiertos para inyectar al contexto del chat. */
export async function watchdogContextBlock(env) {
  try {
    const f = await getWatchdogFindings(env);
    if (!f.ok) return '';
    if (!f.open.length) return '\n\n[VIGILANTE] Sin hallazgos abiertos ahora mismo (última corrida: ' + (f.last_run ? f.last_run.ts : 'nunca') + ').';
    const lines = f.open.slice(0, 12).map((x) => `- [${x.severity}] (${x.system}) ${x.title}${x.detail ? ' — ' + x.detail : ''}`);
    return '\n\n[VIGILANTE — HALLAZGOS ABIERTOS AHORA]\n' + lines.join('\n');
  } catch (_) { return ''; }
}

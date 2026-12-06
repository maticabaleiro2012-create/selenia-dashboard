// Copia la lista de sistemas del mapa de onbox-universe a worker/src/generated/sistemas.json (2026-12-05).
// Es la copia que usa Selenia cuando no puede leer la lista de GitHub (ver "1) Salud de los sistemas" en worker/src/watchdog.js).
// Correrlo antes de subir Selenia, con un árbol de onbox-universe al día (después de `npm run mapa` allá):
//   npm run sistemas:copiar -- <ruta a onbox-universe>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const raiz = process.argv[2];
if (!raiz) { console.error('Uso: npm run sistemas:copiar -- <ruta a onbox-universe>'); process.exit(1); }
const origen = path.join(raiz, 'docs', 'equipo', 'mapa-pagina', 'sistemas.json');
const destino = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'worker', 'src', 'generated', 'sistemas.json');
const j = JSON.parse(fs.readFileSync(origen, 'utf8'));
const lista = Array.isArray(j.sistemas) ? j.sistemas : [];
if (lista.length < 10 || !lista.every((s) => s && s.id && /^[a-z0-9][a-z0-9-]*$/.test(String(s.cf || '')))) {
  console.error('La lista de ' + origen + ' no parece la del mapa (' + lista.length + ' sistemas): no se copia.');
  process.exit(1);
}
fs.writeFileSync(destino, JSON.stringify(j, null, 1) + '\n');
console.log('Copiados ' + lista.length + ' sistemas (mapa del ' + j.fecha + ', commit ' + j.commit + ') a ' + path.relative(process.cwd(), destino));

// Crawl d'un site enregistré sur le disque (export statique, maquette, aperçu décompressé) : macOS, Linux, Windows.
//
// Le moteur de crawl parle HTTP de bout en bout (codes de statut, en-têtes, robots.txt, sitemaps, hôte interne,
// rendu Chrome). Plutôt que de lui apprendre file://, où une URL n'a ni hôte ni origine, on sert le dossier sur
// 127.0.0.1 le temps du crawl : tous les contrôles s'appliquent tels quels et un fichier absent devient un vrai 404.
//
// Confinement (décision de l'utilisateur, 2026-12-19) : la racine servie est le dossier qui contient la page de
// départ, sous-dossiers compris, et JAMAIS au-dessus. Un lien « ../ » qui sortirait, un %2e%2e ou un lien symbolique
// vers l'extérieur reçoit un 404 : les dossiers voisins (autres exports, documents personnels) restent invisibles,
// quoi que contiennent les pages. Ne pas élargir la racine au dossier parent.
//
// Port : dérivé du chemin de la racine, pour que deux crawls du même dossier aient les mêmes URL (comparaison entre
// crawls, reprise depuis le journal). S'il est pris par un autre programme, le crawl échoue avec un message clair
// au lieu de changer d'URL en cours de route.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const LOCAL_HOST = '127.0.0.1';
const PORT_BASE = 41000;
const PORT_SPAN = 8000;

// status : réponse de l'interface ; code : réponse de la passerelle des agents (400 et non 500 : c'est la saisie qui est en cause).
const fail = (key, message, status = 400) => Object.assign(new Error(message), { status, key, code: 'invalid' });

// Saisie qui désigne un fichier ou un dossier local : file://…, chemin absolu POSIX ou Windows, ~/…, ./… ou ../…
// Tout le reste (example.com, https://…, localhost:4000) reste une adresse web.
export function isLocalInput(input) {
  const s = String(input ?? '').trim();
  return /^file:/i.test(s) || /^(\/|~[/\\]|\.\.?[/\\]|[a-z]:[/\\]|\\\\)/i.test(s);
}

// Formes possibles d'un chemin saisi : tel quel, décodé (%C3%A9 collé sans file://), en Unicode NFC et NFD
// (macOS et les archives venues d'un Mac écrivent « é » décomposé, Linux et Windows le plus souvent composé).
function candidates(p) {
  const out = [p];
  try {
    const d = decodeURIComponent(p);
    if (d !== p) out.push(d);
  } catch {
    /* « % » littéral dans le nom : pris tel quel */
  }
  // Windows : « /C:/Users/… », reste d'une URL file:// dont on a retiré le schéma à la main → « C:/Users/… ».
  if (process.platform === 'win32') for (const x of [...out]) if (/^[/\\][a-z]:[/\\]/i.test(x)) out.push(x.slice(1));
  for (const x of [...out]) out.push(x.normalize('NFC'), x.normalize('NFD'));
  return [...new Set(out)];
}

// Saisie → { root, file, rel } : racine servie (realpath), page de départ, et son chemin relatif à la racine.
// Erreur 400 explicite si rien n'existe à cet endroit.
export function resolveLocalTarget(input) {
  let s = String(input ?? '').trim();
  let p;
  if (/^file:/i.test(s)) {
    try {
      p = fileURLToPath(new URL(s));
    } catch {
      throw fail('toast.localNotFound', `Not a local file URL: ${s}`);
    }
  } else {
    if (/^~[/\\]/.test(s)) s = path.join(os.homedir(), s.slice(2));
    p = s;
  }
  let found = null;
  for (const c of [...new Set(candidates(p).map((x) => path.resolve(x)))]) {
    try {
      found = { path: c, stat: fs.statSync(c) };
      break;
    } catch {
      /* forme suivante */
    }
  }
  if (!found) throw fail('toast.localNotFound', `Local file not found: ${p}`);
  let file = found.path;
  if (found.stat.isDirectory()) {
    const index = ['index.html', 'index.htm'].map((f) => path.join(found.path, f)).find((f) => fs.existsSync(f));
    if (!index) throw fail('toast.localNotFound', `No index.html in ${found.path}: give the HTML file to start from`);
    file = index;
  }
  // Chemin canonique du système (native) : sous Windows, nom long et non « RUNNER~1 » (8.3), pour un port unique par dossier.
  file = fs.realpathSync.native(file);
  const root = path.dirname(file);
  return { root, file, rel: path.relative(root, file) };
}

// Clé du port : le même dossier doit donner le même port quelle que soit la façon de l'écrire. « é » composé ou
// décomposé (macOS accepte les deux), casse ignorée là où le système de fichiers l'ignore par défaut (Windows, macOS).
export function localPortOf(root) {
  let key = root.normalize('NFC');
  if (process.platform === 'win32' || process.platform === 'darwin') key = key.toLowerCase();
  return PORT_BASE + (crypto.createHash('sha1').update(key).digest().readUInt32BE(0) % PORT_SPAN);
}

// Chemin relatif → URL servie, segment par segment (espaces, accents, parenthèses encodés comme un navigateur).
export function localUrlOf(root, rel = '') {
  const parts = rel.split(path.sep).filter(Boolean).map(encodeURIComponent);
  return `http://${LOCAL_HOST}:${localPortOf(root)}/${parts.join('/')}`;
}

const inside = (root, p) => {
  const r = path.relative(root, p);
  return r === '' || (r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r));
};

const TYPES = {
  '.html': 'text/html', '.htm': 'text/html', '.xhtml': 'application/xhtml+xml', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.xml': 'application/xml', '.txt': 'text/plain', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon', '.bmp': 'image/bmp',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf', '.pdf': 'application/pdf', '.mp4': 'video/mp4',
  '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wasm': 'application/wasm', '.webmanifest': 'application/manifest+json',
};

// Pas de charset dans Content-Type : le crawler le lit dans la page (BOM, <meta charset>), comme un navigateur sur file://.
function handler(root) {
  return (req, res) => {
    const end = (status, headers = {}) => {
      res.writeHead(status, { 'cache-control': 'no-store', ...headers });
      res.end();
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') return end(405, { allow: 'GET, HEAD' });
    const pathname = (req.url || '/').split(/[?#]/)[0];
    let rel;
    try {
      rel = decodeURIComponent(pathname);
    } catch {
      return end(400);
    }
    if (rel.includes('\0')) return end(400);
    const target = path.resolve(root, '.' + path.sep + rel.replace(/^[/\\]+/, ''));
    if (!inside(root, target)) return end(404);
    fs.realpath.native(target, (err, real) => {
      // Lien symbolique qui mène hors de la racine : traité comme absent.
      if (err || !inside(root, real)) return end(404);
      fs.stat(real, (e2, st) => {
        if (e2) return end(404);
        let file = real;
        if (st.isDirectory()) {
          // Comme un serveur web : /dossier → /dossier/ (les liens relatifs de l'index se résolvent alors bien).
          if (!pathname.endsWith('/')) return end(301, { location: pathname + '/' });
          file = ['index.html', 'index.htm'].map((f) => path.join(real, f)).find((f) => fs.existsSync(f));
          if (!file) return end(404);
          st = fs.statSync(file);
        }
        if (!st.isFile()) return end(404);
        res.writeHead(200, {
          'content-type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
          'content-length': st.size,
          'last-modified': st.mtime.toUTCString(),
          'cache-control': 'no-store',
        });
        if (req.method === 'HEAD') return res.end();
        fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
      });
    });
  };
}

// Un serveur par racine, partagé entre les crawls du même processus (compteur de références).
const servers = new Map();

export async function acquireLocalServer(root) {
  const shared = servers.get(root);
  if (shared) {
    shared.refs++;
    return shared.port;
  }
  const port = localPortOf(root);
  const server = http.createServer(handler(root));
  server.keepAliveTimeout = 5000;
  await new Promise((resolve, reject) => {
    server.once('error', (e) =>
      reject(e.code === 'EADDRINUSE' ? fail('toast.localPortBusy', `Port ${port} (used to serve ${root}) is busy: close the program that uses it, or the other crawl of this folder`, 409) : e),
    );
    server.listen(port, LOCAL_HOST, resolve);
  });
  servers.set(root, { server, port, refs: 1 });
  return port;
}

export async function releaseLocalServer(root) {
  const s = servers.get(root);
  if (!s || --s.refs > 0) return;
  servers.delete(root);
  s.server.closeAllConnections?.();
  await new Promise((r) => s.server.close(() => r()));
}

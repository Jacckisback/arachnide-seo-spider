// Crawl d'un site enregistré sur le disque (src/local-site.mjs) : chemins encodés ou non, confinement au dossier
// de la page de départ, refus depuis la passerelle des agents.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { Crawler } from '../src/crawler.mjs';
import { isLocalInput, resolveLocalTarget, acquireLocalServer, releaseLocalServer, localUrlOf, localPortOf } from '../src/local-site.mjs';

// <tmp>/Téléchargements/Café du port (2)/Home.html + site/…, et à côté <tmp>/Téléchargements/secret/ qui ne doit
// jamais être lu.
function makeSite() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'arachnide-local-')));
  const dl = path.join(base, 'Téléchargements');
  const root = path.join(dl, 'Café du port (2)');
  const w = (rel, html) => {
    const f = path.join(root, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, html);
  };
  const page = (title, body) => `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;
  w('Home.html', page('Home', '<a href="site/index.html">Site</a> <a href="Menu%20%C3%A9t%C3%A9.html">Menu</a> <a href="../secret/cle.html">Sortie</a> <a href="site/absente.html">Absente</a>'));
  w('Menu été.html', page('Menu été', '<a href="Home.html">Home</a>'));
  w('site/index.html', page('Site', '<a href="équipe/index.html">Équipe</a> <a href="../../../secret/cle.html">Sortie</a> <a href="../Home.html">Home</a>'));
  w('site/équipe/index.html', page('Équipe', '<a href="../../Home.html">Home</a> <a href="../lien/">Lien</a>'));
  fs.mkdirSync(path.join(dl, 'secret'));
  fs.writeFileSync(path.join(dl, 'secret', 'cle.html'), page('SECRET', ''));
  let symlink = false;
  try {
    fs.symlinkSync(path.join(dl, 'secret'), path.join(root, 'site', 'lien'), 'dir');
    symlink = true;
  } catch {
    /* Windows sans droit de créer des liens : le cas est sauté */
  }
  return { base, root, symlink, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

test('saisies locales reconnues, adresses web inchangées', () => {
  for (const x of ['file:///home/a/index.html', '/home/a/index.html', '~/site/index.html', './site', '../site', 'C:\\Users\\a\\index.html', 'c:/a/index.html', '\\\\serveur\\partage\\index.html'])
    assert.equal(isLocalInput(x), true, x);
  for (const x of ['example.com', 'https://example.com/', 'localhost:4000', 'http://127.0.0.1:8080/', 'www.exemple.fr/a'])
    assert.equal(isLocalInput(x), false, x);
});

test('chemin résolu quel que soit l’encodage saisi (file:// encodé, brut, %xx collé, NFD)', (t) => {
  const s = makeSite();
  t.after(s.cleanup);
  const file = path.join(s.root, 'Home.html');
  const encoded = pathToFileURL(file).href; // …/T%C3%A9l%C3%A9chargements/Caf%C3%A9%20du%20port%20(2)/Home.html
  assert.match(encoded, /%C3%A9/);
  for (const input of [encoded, 'file://' + file, file, encoded.replace(/^file:\/\//, ''), file.normalize('NFD')]) {
    const r = resolveLocalTarget(input);
    // macOS peut rendre la forme décomposée (NFD) du nom saisi : même dossier, même port.
    assert.equal(r.root.normalize('NFC'), s.root.normalize('NFC'), input);
    assert.equal(localPortOf(r.root), localPortOf(s.root), input);
    assert.equal(r.rel, 'Home.html', input);
  }
  // Un dossier : son index.html, et le dossier devient la racine.
  assert.deepEqual(resolveLocalTarget(path.join(s.root, 'site')), { root: path.join(s.root, 'site'), file: path.join(s.root, 'site', 'index.html'), rel: 'index.html' });
  // Dossier sans index.html : on demande le fichier de départ au lieu d'en choisir un.
  assert.throws(() => resolveLocalTarget(s.root), { key: 'toast.localNotFound' });
  assert.throws(() => resolveLocalTarget(path.join(s.root, 'absent.html')), { key: 'toast.localNotFound' });
  assert.throws(() => resolveLocalTarget(path.join(s.root, 'site', 'équipe', 'vide-' + Date.now())), { key: 'toast.localNotFound' });
});

test('le serveur ne sert rien au-dessus du dossier : ../, %2e%2e, %2f, lien symbolique', async (t) => {
  const s = makeSite();
  t.after(s.cleanup);
  await acquireLocalServer(s.root);
  t.after(() => releaseLocalServer(s.root));
  const base = localUrlOf(s.root);
  const get = async (p) => {
    const r = await fetch(base + p, { redirect: 'manual' });
    return { status: r.status, body: await r.text() };
  };
  assert.equal((await get('Home.html')).status, 200);
  assert.equal((await get('Menu%20%C3%A9t%C3%A9.html')).status, 200);
  assert.equal((await get('site/')).status, 200);
  assert.equal((await get('site')).status, 301);
  for (const p of ['..%2fsecret/cle.html', '%2e%2e/secret/cle.html', 'site/%2e%2e/%2e%2e/secret/cle.html', '..%5csecret%5ccle.html', 'site/lien/cle.html', 'Home.html%00.txt']) {
    const r = await get(p);
    assert.ok(r.status === 404 || r.status === 400, `${p} → ${r.status}`);
    assert.doesNotMatch(r.body, /SECRET/, p);
  }
  // Requête brute (fetch normalise « .. ») : le chemin arrive tel quel au serveur.
  const raw = await new Promise((resolve, reject) => {
    const u = new URL(base);
    import('node:http').then(({ request }) =>
      request({ host: u.hostname, port: u.port, path: '/../secret/cle.html' }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c)).on('end', () => resolve({ status: res.statusCode, body: b }));
      }).on('error', reject).end(),
    );
  });
  assert.equal(raw.status, 404);
  assert.doesNotMatch(raw.body, /SECRET/);
});

test('crawl d’un dossier local : toutes les pages, rien hors du dossier, liens cassés en 404', async (t) => {
  const s = makeSite();
  t.after(s.cleanup);
  const start = pathToFileURL(path.join(s.root, 'Home.html')).href;
  const c = new Crawler(start, { allowLocalFiles: true, concurrency: 2, checkImages: false });
  const r = await c.start();
  const urls = r.pages.map((p) => decodeURIComponent(new URL(p.url).pathname)).sort();
  assert.ok(urls.includes('/Home.html'));
  assert.ok(urls.includes('/Menu été.html'));
  assert.ok(urls.includes('/site/index.html'));
  assert.ok(urls.includes('/site/équipe/index.html'));
  assert.equal(r.meta.localRoot, s.root);
  // Relance depuis l'interface : le fichier de départ, pas l'adresse 127.0.0.1 fermée en fin de crawl.
  assert.equal(r.meta.localStart, path.join(s.root, 'Home.html'));
  assert.ok(r.pages.every((p) => p.url.startsWith(c.origin + '/')), 'aucune URL hors du serveur local');
  // ../secret/cle.html se résout dans le dossier (/secret/cle.html), qui n'existe pas : 404, contenu jamais lu.
  const sortie = r.pages.find((p) => p.url.endsWith('/secret/cle.html'));
  assert.equal(sortie?.status, 404);
  assert.ok(r.pages.every((p) => p.title !== 'SECRET'));
  assert.equal(r.pages.find((p) => p.url.endsWith('/site/absente.html'))?.status, 404);
  if (s.symlink) assert.ok(r.pages.every((p) => !(p.url.includes('/site/lien/') && p.status === 200)));
  // Même dossier, mêmes URL : deux crawls se comparent.
  assert.equal(new Crawler(path.join(s.root, 'Home.html'), { allowLocalFiles: true }).startUrl, c.startUrl);
});

test('chemin local refusé sans autorisation (passerelle des agents, interface distante)', (t) => {
  const s = makeSite();
  t.after(s.cleanup);
  assert.throws(() => new Crawler(path.join(s.root, 'Home.html')), { status: 403, key: 'toast.localForbidden' });
  assert.throws(() => new Crawler(pathToFileURL(s.root).href, {}), { status: 403, key: 'toast.localForbidden' });
});

// ---- Cas limites et risques ----

test('noms de fichiers piégeux (#, %, +, espace, accents) et liens file:// jamais suivis', async (t) => {
  const s = makeSite();
  t.after(s.cleanup);
  const w = (rel, html) => fs.writeFileSync(path.join(s.root, rel), html);
  w('Home.html', '<!doctype html><title>Home</title><a href="a%23b.html">dièse</a> <a href="100%25.html">pourcent</a> <a href="c+d.html">plus</a> <a href="/site/index.html">racine</a> <a href="file:///etc/passwd">fichier</a> <a href="' + pathToFileURL(path.join(s.root, '..', 'secret', 'cle.html')).href + '">absolu</a>');
  for (const f of ['a#b.html', '100%.html', 'c+d.html']) w(f, `<!doctype html><title>${f}</title>`);
  const r = await new Crawler(path.join(s.root, 'Home.html'), { allowLocalFiles: true }).start();
  const byName = Object.fromEntries(r.pages.map((p) => [decodeURIComponent(new URL(p.url).pathname), p.status]));
  assert.equal(byName['/a#b.html'], 200);
  assert.equal(byName['/100%.html'], 200);
  assert.equal(byName['/c+d.html'], 200);
  // « /… » : racine du dossier crawlé, comme une fois en ligne (et non la racine du disque).
  assert.equal(byName['/site/index.html'], 200);
  assert.ok(r.pages.every((p) => p.url.startsWith('http://127.0.0.1:')), 'aucune URL file:// crawlée');
  assert.ok(r.pages.every((p) => p.title !== 'SECRET'));
});

test('nofollow (meta et rel) : arrêt par défaut, suivi avec followNofollow, directives toujours signalées', async (t) => {
  const s = makeSite();
  t.after(s.cleanup);
  fs.writeFileSync(path.join(s.root, 'Home.html'), '<!doctype html><html><head><meta name="robots" content="noindex, nofollow"><title>Home</title></head><body><a href="site/index.html">Site</a></body></html>');
  fs.writeFileSync(path.join(s.root, 'site', 'index.html'), '<!doctype html><title>Site</title><a rel="nofollow" href="équipe/index.html">Équipe</a>');
  const off = await new Crawler(path.join(s.root, 'Home.html'), { allowLocalFiles: true }).start();
  assert.equal(off.pages.length, 1);
  const on = await new Crawler(path.join(s.root, 'Home.html'), { allowLocalFiles: true, followNofollow: true }).start();
  const paths = on.pages.map((p) => decodeURIComponent(new URL(p.url).pathname));
  assert.ok(paths.includes('/site/index.html') && paths.includes('/site/équipe/index.html'), paths.join());
  assert.ok(on.issues.some((i) => i.id === 'noindex') && on.issues.some((i) => i.id === 'nofollow-page'));
  assert.ok(on.meta.warnings.some((w) => w.key === 'warn.followNofollow'));
});

test('site local : HTTPS, HSTS et compression (hébergement) ne sont pas reprochés au dossier', async (t) => {
  const s = makeSite();
  t.after(s.cleanup);
  fs.appendFileSync(path.join(s.root, 'Home.html'), '<p>' + 'texte '.repeat(3000) + '</p>'); // > 10 Ko, non compressé
  const r = await new Crawler(path.join(s.root, 'Home.html'), { allowLocalFiles: true }).start();
  for (const id of ['no-https', 'no-hsts', 'no-compression']) assert.ok(!r.issues.some((i) => i.id === id), id);
  assert.ok(r.meta.warnings.some((w) => w.key === 'warn.localSite' && w.params.root === s.root));
});

test('serveur partagé entre deux crawls du même dossier, fermé au dernier', async (t) => {
  const s = makeSite();
  t.after(s.cleanup);
  const url = localUrlOf(s.root, 'Home.html');
  await acquireLocalServer(s.root);
  await acquireLocalServer(s.root);
  await releaseLocalServer(s.root);
  assert.equal((await fetch(url)).status, 200);
  await releaseLocalServer(s.root);
  await assert.rejects(fetch(url));
});

test('port déjà pris par un autre programme : erreur claire, pas de changement d’URL', async (t) => {
  const s = makeSite();
  t.after(s.cleanup);
  const net = await import('node:net');
  const squatter = net.createServer();
  await new Promise((r) => squatter.listen(localPortOf(s.root), '127.0.0.1', r));
  t.after(() => squatter.close());
  const c = new Crawler(path.join(s.root, 'Home.html'), { allowLocalFiles: true });
  await assert.rejects(c.start(), { key: 'toast.localPortBusy', status: 409 });
});

test('reprise depuis le journal : le serveur local redémarre ; dossier disparu : erreur claire', async (t) => {
  const s = makeSite();
  t.after(s.cleanup);
  const journal = path.join(s.base, 'journal.ndjson');
  const c = new Crawler(pathToFileURL(path.join(s.root, 'Home.html')).href, { allowLocalFiles: true });
  await c.openJournal(journal);
  await c.closeJournal();
  // Un crawl repris et terminé supprime son journal : copie gardée pour la seconde reprise.
  fs.copyFileSync(journal, journal + '.copie');
  const resumed = await Crawler.resume(journal);
  assert.equal(resumed.startUrl, c.startUrl);
  assert.equal(resumed.opts.localRoot, s.root);
  const r = await resumed.start();
  assert.ok(r.pages.some((p) => p.url.endsWith('/site/index.html') && p.status === 200));
  fs.rmSync(s.root, { recursive: true, force: true });
  await assert.rejects((await Crawler.resume(journal + '.copie')).start(), { key: 'toast.localNotFound' });
});

test('casse et forme Unicode du chemin : même port là où le système de fichiers les ignore', { skip: process.platform === 'linux' && 'Linux distingue la casse' }, (t) => {
  const s = makeSite();
  t.after(s.cleanup);
  const file = path.join(s.root, 'Home.html');
  const a = resolveLocalTarget(file);
  const b = resolveLocalTarget(file.toUpperCase().normalize('NFD'));
  assert.equal(localPortOf(a.root), localPortOf(b.root));
});

test('options venues de l’interface ou d’un agent : allowLocalFiles ne peut pas être injecté', async () => {
  const { toCrawlerOptions } = await import('../src/options.mjs');
  assert.equal(toCrawlerOptions({ allowLocalFiles: true, localRoot: '/' }).allowLocalFiles, undefined);
  assert.equal(toCrawlerOptions({ allowLocalFiles: true, localRoot: '/' }).localRoot, undefined);
  assert.equal(toCrawlerOptions({ followNofollow: true }).followNofollow, true);
});

test('application : chemin local accepté de l’interface locale, refusé en CSRF, depuis une autre origine et par un agent HTTP', { timeout: 120000 }, async (t) => {
  const s = makeSite();
  t.after(s.cleanup);
  const { spawn } = await import('node:child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'arachnide-local-app-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const port = 46000 + Math.floor(Math.random() * 900);
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const child = spawn(process.execPath, ['src/server.mjs'], { cwd: ROOT, env: { ...process.env, PORT: String(port), ARACHNIDE_HOME: home, ARACHNIDE_CRAWLS: path.join(home, 'crawls'), ARACHNIDE_OPEN: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  await new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('app did not start')), 15000);
    child.stdout.on('data', (d) => String(d).includes('http://') && (clearTimeout(to), resolve()));
    child.on('exit', (c) => reject(new Error('app exited ' + c)));
  });
  const B = `http://127.0.0.1:${port}`;
  const start = pathToFileURL(path.join(s.root, 'Home.html')).href;
  const post = async (u, body, headers = {}) => {
    const r = await fetch(B + u, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  // Formulaire d'une page web malveillante (text/plain, sans contrôle préalable CORS), avec tentative d'injection.
  const csrf = await post('/api/crawl', JSON.stringify({ url: start, options: { allowLocalFiles: true } }), { 'content-type': 'text/plain' });
  assert.equal(csrf.status, 403);
  assert.equal(csrf.body.key, 'toast.localForbidden');
  const foreign = await post('/api/crawl', { url: start }, { origin: 'https://evil.example' });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.body.key, 'toast.localForbidden');
  // Agent sur la passerelle HTTP, avec un jeton valide : refusé (400), aucun crawl lancé.
  const token = (await (await fetch(B + '/api/agent/settings')).json()).token;
  const agent = await post('/api/agent/arachnide_start_crawl', { url: start }, { authorization: 'Bearer ' + token });
  assert.equal(agent.status, 400);
  assert.match(agent.body.error, /only be crawled from this computer/);
  assert.equal((await (await fetch(B + '/api/state')).json()).running, false);
  // Interface locale : accepté, crawl terminé avec les pages du dossier.
  const ok = await post('/api/crawl', { url: start, options: { maxPages: 50 } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  let st;
  for (let i = 0; i < 100; i++) {
    st = await (await fetch(B + '/api/state')).json();
    if (!st.running) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(st.running, false);
  assert.ok(st.hasResult);
});

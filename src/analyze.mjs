// Post-traitement : indexabilité, graphe de liens, profondeur, PageRank interne, doublons,
// redirections et liste des problèmes SEO. Les textes sont des clés de traduction (public/i18n).
import { buildSitemapChanges } from './sitemap-diff.mjs';
import { titlePixels, descPixels } from './pixel.mjs';
import { similarity, nearPairs, maxDistFor } from './text.mjs';
import { robotsFlags } from '../public/shared/directives.js';
import { issuePoints, computePillars, issueShare, OUTSIDE_CRAWL } from '../public/shared/pillars.js';
import { imageFormat } from './parse.mjs';
import { applySegments } from '../public/shared/segments.js';
import { csr, uniqueCounts, pageRankCsr, FLAG } from './graph.mjs';
import { linksBlock } from '../public/shared/ndjson.js';
import { addAiBy } from '../public/shared/ai-sources.js';
import { applyPrune } from '../public/shared/prune.js';

export const THRESHOLDS = {
  titleMaxPx: 580,
  titleMaxChars: 60,
  titleMin: 30,
  descMaxPx: 990,
  descMax: 160,
  descMin: 70,
  thinWords: 200,
  slowMs: 1000,
  largeHtmlBytes: 500 * 1024,
  largeImageBytes: 150 * 1024,
  deepLevel: 4,
  urlMaxLength: 115,
  lowTextRatio: 10,
  nearDuplicate: 92,
  maxLinks: 1000,
  lcpMs: 2500,
  cls: 0.1,
};

export const SEVERITIES = ['error', 'warning', 'notice'];
export const SEV_ORDER = { error: 0, warning: 1, notice: 2 };
// /index.html, /home, /accueil… → / : simple alias de l'accueil, pas une page supprimée.
const HOME_ALIAS = /^\/((index|default|home|accueil|inicio|start|startseite)(\.(html?|php|aspx?))?\/?)?$/i;
const UNVERIFIABLE = new Set([0, 401, 403, 429, 999]);
// Score : plafond de points retirés par problème, poids par page touchée, facteur d'impact.
// Paliers largement au-dessus du score brut (≤ ~200 même sur 100 000 pages) : la gravité départage toujours en premier.
export const PRIO_FLOOR = { error: 1000, warning: 500, notice: 0 };
export const SEV_W = { error: 3, warning: 2, notice: 1 };
export const LVL_W = { high: 3, medium: 2, low: 1 };

export const GENERIC_ANCHORS = new Set([
  'cliquez ici', 'ici', 'en savoir plus', 'lire la suite', 'voir plus', 'plus', 'lien', 'cliquer ici', 'suite', 'découvrir',
  'click here', 'here', 'read more', 'learn more', 'more', 'more info', 'this', 'link', 'continue reading', 'see more', 'details',
  'hier', 'mehr', 'weiterlesen', 'mehr erfahren', 'hier klicken', 'weiter',
  'aquí', 'aqui', 'haga clic aquí', 'haz clic aquí', 'leer más', 'más información', 'ver más', 'más',
  'qui', 'clicca qui', 'leggi di più', 'scopri di più', 'continua', 'altro',
  'clique aqui', 'leia mais', 'saiba mais', 'ver mais', 'mais',
]);

// Clé d'indexabilité (traduite par l'interface : idx.<clé>).
function indexability(p) {
  if (p.blockedByRobots || p.robotsBlocked) return 'blocked';
  if (!p.status) return 'noResponse';
  if (p.status >= 300 && p.status < 400) return 'redirect';
  if (p.rateLimited) return 'rateLimited';
  if (p.status >= 400 && p.status < 500) return 'clientError';
  if (p.status >= 500) return 'serverError';
  if (robotsFlags(p.metaRobots, p.xRobotsTag).noindex) return 'noindex';
  if (p.metaRefreshUrl && p.metaRefreshUrl !== p.url) return 'metaRefresh';
  if (p.jsRedirectUrl) return 'jsRedirect';
  if (p.isHtml && p.canonical && p.canonical !== p.url) return 'canonicalised';
  return '';
}

// Détail traduisible d'un élément de problème : { k: clé i18n, p: paramètres }.
const D = (k, p = {}) => ({ k, p });

// PageRank interne (Link Score 0-100), comme le « Link Score » de Screaming Frog.
// Plafond d'un groupe de cannibalisation : au-delà, l'expression relève du gabarit du site.
export const CANNIBAL_MAX = 500;

// Pages d'un groupe (même expression principale `focus`) qui se concurrencent vraiment : au moins un autre mot-clé
// principal en commun avec une page d'une autre racine. Index inversé mot-clé → pages, au lieu d'une double boucle.
export function competingPages(arr, focus, root) {
  const byKw = new Map();
  arr.forEach((p, i) => {
    for (const k of new Set(p.keywords || [])) {
      if (k === focus) continue; // partagé par tout le groupe : compte déjà pour 1
      if (!byKw.has(k)) byKw.set(k, []);
      byKw.get(k).push(i);
    }
  });
  const roots = arr.map((p) => root(p.url));
  return arr.filter((p, i) => {
    for (const k of new Set(p.keywords || [])) {
      if (k === focus) continue;
      for (const j of byKw.get(k) || []) if (j !== i && roots[j] !== roots[i]) return true;
    }
    return false;
  });
}

export function grade(score) {
  return score >= 90 ? 'A' : score >= 75 ? 'B' : score >= 60 ? 'C' : score >= 40 ? 'D' : score >= 20 ? 'E' : 'F';
}

export function analyze(crawler) {
  const T = THRESHOLDS;
  const pages = [...crawler.pages.values()];
  const byUrl = crawler.pages;
  const start = crawler.startUrl;
  const homes = new Set([start, crawler.finalStart]);
  const norm = (u) => crawler.normalize(u) || u;

  for (const p of pages) {
    p.indexabilityReason = indexability(p);
    p.indexable = !p.indexabilityReason;
    p.inlinks = 0;
    p.uniqueInlinks = 0;
    p.contentInlinks = 0;
    p.h1Count = p.h1?.length || 0;
    p.h2Count = p.h2?.length || 0;
    p.titleLength = p.title?.length || 0;
    p.titlePx = p.title ? titlePixels(p.title) : 0;
    p.metaDescriptionLength = p.metaDescription?.length || 0;
    p.metaDescriptionPx = p.metaDescription ? descPixels(p.metaDescription) : 0;
    p.urlLength = p.url.length;
  }

  // Graphe de liens internes, en entiers : chaque page et chaque cible de redirection ou de canonical reçoit un
  // indice dans la table d'URL du crawl. Aucun objet ni Set par lien (src/graph.mjs).
  const { urls, links } = crawler;
  for (const p of pages) urls.id(p.url);
  const roots = (crawler.listUrls || [start]).map((u) => urls.id(u));
  // Les redirections (HTTP ou meta refresh) ne sont pas des clics : arêtes de poids 0 pour la profondeur.
  const hopOf = new Map();
  const canonOf = new Map();
  for (const p of pages) {
    const target = p.redirectUrl || p.metaRefreshUrl || p.jsRedirectUrl;
    if (target) hopOf.set(urls.id(p.url), urls.id(norm(target)));
    if (p.canonical && p.canonical !== p.url && p.indexabilityReason === 'canonicalised') canonOf.set(urls.id(p.url), urls.id(norm(p.canonical)));
  }
  const n = urls.size;
  const { from, to, flags, pos } = links.columns();
  const m = links.n;
  const errSrc = new Uint8Array(n);
  for (const p of pages) if (p.status >= 400) errSrc[urls.get(p.url)] = 1;
  // Un lien compte s'il est interne, ne pointe pas vers sa propre page et ne part pas d'une page en erreur
  // (Google ne suit pas les liens d'une page en erreur).
  const counted = (i) => flags[i] & FLAG.internal && from[i] !== to[i] && !errSrc[from[i]];
  const followed = (i) => counted(i) && !(flags[i] & FLAG.nofollow);
  const inl = new Int32Array(n);
  for (let i = 0; i < m; i++) if (counted(i)) inl[to[i]]++;
  const uniq = uniqueCounts(n, csr(n, [{ src: to, dst: from, m, keep: counted }]));
  const uniqContent = uniqueCounts(n, csr(n, [{ src: to, dst: from, m, keep: (i) => counted(i) && pos[i] === 0 }]));
  for (const p of pages) {
    const u = urls.get(p.url);
    p.inlinks = inl[u];
    p.uniqueInlinks = uniq[u];
    p.contentInlinks = uniqContent[u];
  }
  const extra = { src: [], dst: [] };
  for (const [u, v] of canonOf) extra.src.push(u), extra.dst.push(v);

  // Profondeur réelle (plus court chemin depuis l'accueil, ou depuis chaque URL en mode liste), par niveaux :
  // une redirection garde le niveau de sa source, un lien ajoute un clic.
  const fwd = csr(n, [{ src: from, dst: to, m, keep: followed }, extra], { dedupe: true });
  const dist = new Int32Array(n).fill(-1);
  const pred = new Int32Array(n).fill(-1);
  const viaRedirect = new Uint8Array(n);
  let level = roots;
  for (const r of roots) dist[r] = 0;
  for (let d = 0; level.length; d++) {
    const next = [];
    for (let k = 0; k < level.length; k++) {
      const u = level[k];
      if (dist[u] !== d) continue;
      const h = hopOf.get(u);
      if (h !== undefined && (dist[h] < 0 || dist[h] > d)) {
        dist[h] = d;
        pred[h] = u;
        viaRedirect[h] = 1;
        level.push(h);
      }
      for (let j = fwd.off[u]; j < fwd.off[u + 1]; j++) {
        const v = fwd.adj[j];
        if (dist[v] < 0 || dist[v] > d + 1) {
          dist[v] = d + 1;
          pred[v] = u;
          viaRedirect[v] = 0;
          next.push(v);
        }
      }
    }
    level = next;
  }
  for (const p of pages) {
    const u = urls.get(p.url);
    p.depth = dist[u] < 0 ? null : dist[u];
    if (pred[u] >= 0) {
      p.pathParent = urls.values[pred[u]];
      if (viaRedirect[u]) p.pathViaRedirect = true;
    }
  }

  // PageRank interne sur les pages crawlées (liens suivis, canonicals et redirections entre pages crawlées).
  const crawledId = new Int32Array(n).fill(-1);
  pages.forEach((p, k) => (crawledId[urls.get(p.url)] = k));
  const hops = { src: [], dst: [] };
  for (const [u, v] of hopOf) hops.src.push(u), hops.dst.push(v);
  const prGraph = csr(pages.length, [{ src: from, dst: to, m, keep: followed }, extra, hops], { map: crawledId, dedupe: true });
  const scores = pageRankCsr(pages.length, prGraph);
  pages.forEach((p, k) => (p.linkScore = scores[k]));

  // Chaînes de redirection
  const redirects = [];
  for (const p of pages) {
    if (!p.redirectUrl) continue;
    const chain = [p.url];
    let cur = p;
    let loop = false;
    while (cur && cur.redirectUrl) {
      const next = norm(cur.redirectUrl);
      if (chain.includes(next)) {
        loop = true;
        chain.push(next);
        break;
      }
      chain.push(next);
      cur = byUrl.get(next);
      if (chain.length > 12) break;
    }
    const final = byUrl.get(chain[chain.length - 1]);
    p.redirectHops = chain.length - 1;
    p.finalUrl = chain[chain.length - 1];
    redirects.push({ url: p.url, status: p.status, target: p.redirectUrl, hops: chain.length - 1, chain, loop, finalUrl: p.finalUrl, finalStatus: loop ? null : final?.status ?? crawler.externals?.get(p.finalUrl)?.status ?? null, inlinks: p.inlinks });
  }

  const html200 = pages.filter((p) => p.isHtml && p.status === 200);
  const indexableHtml = html200.filter((p) => p.indexable);
  const isHttps = crawler.origin?.startsWith('https');

  // Familles de pages qui ont le droit de partager titre, description et H1 : versions linguistiques déclarées en
  // hreflang et pages d'une même série paginée (rel next/prev). Google ne les traite pas comme des doublons.
  const family = new Map();
  const root = (u) => {
    while (family.has(u) && family.get(u) !== u) u = family.get(u);
    return u;
  };
  const join = (a, b) => {
    if (!a || !b || !byUrl.has(a) || !byUrl.has(b)) return;
    if (!family.has(a)) family.set(a, a);
    if (!family.has(b)) family.set(b, b);
    family.set(root(a), root(b));
  };
  for (const p of html200) {
    for (const h of p.hreflang || []) join(p.url, norm(h.href));
    if (p.relNext) join(p.url, norm(p.relNext));
    if (p.relPrev) join(p.url, norm(p.relPrev));
  }
  // Mots de contenu : hors menu et pied de page quand la page les balise (<main>, <nav>, <footer>), sinon le corps.
  const contentWords = (p) => (p.hasMain && p.mainWordCount != null ? p.mainWordCount : p.wordCount);
  const dupMap = (key, { byLang = false } = {}) => {
    const m = new Map();
    for (const p of indexableHtml) {
      const v = key(p);
      if (!v) continue;
      // Deux traductions qui gardent le même titre (« MDN Web Docs ») ne se concurrencent pas.
      const k = (byLang ? (p.lang || '').toLowerCase().split('-')[0] + '\u0000' : '') + v.toLowerCase();
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(p);
    }
    const dups = new Map();
    for (const arr of m.values()) {
      if (arr.length < 2) continue;
      const fams = new Set(arr.map((p) => root(p.url)));
      if (fams.size > 1) arr.forEach((p) => dups.set(p.url, arr.length));
    }
    return { m, dups, count: (p) => dups.get(p.url) || 0 };
  };
  const dupTitle = dupMap((p) => p.title, { byLang: true });
  const dupDesc = dupMap((p) => p.metaDescription, { byLang: true });
  const dupH1 = dupMap((p) => p.h1?.[0], { byLang: true });
  const dupContent = dupMap((p) => p.contentHash);
  for (const p of html200) {
    p.duplicateTitle = dupTitle.dups.has(p.url);
    p.duplicateDescription = dupDesc.dups.has(p.url);
    p.duplicateH1 = dupH1.dups.has(p.url);
    p.duplicateContent = dupContent.dups.has(p.url);
  }

  // Quasi-doublons (simhash sur le contenu principal)
  // Toutes les pages sont comparées (recherche exacte par bandes, src/text.mjs), plus de plafond à 5 000 pages.
  const nearDup = [];
  const cand = indexableHtml.filter((p) => p.simhash && !p.duplicateContent);
  const { pairs, overflow } = nearPairs(cand.map((p) => p.simhash), maxDistFor(T.nearDuplicate));
  if (overflow) crawler.warn?.('warn.nearDupBand', { n: overflow });
  for (const [i, j] of pairs) {
    const s = similarity(cand[i].simhash, cand[j].simhash);
    nearDup.push({ a: cand[i].url, b: cand[j].url, similarity: s });
    cand[i].nearDuplicates = (cand[i].nearDuplicates || 0) + 1;
    cand[j].nearDuplicates = (cand[j].nearDuplicates || 0) + 1;
    if (!cand[i].closestMatch || s > cand[i].closestSimilarity) Object.assign(cand[i], { closestMatch: cand[j].url, closestSimilarity: s });
    if (!cand[j].closestMatch || s > cand[j].closestSimilarity) Object.assign(cand[j], { closestMatch: cand[i].url, closestSimilarity: s });
  }

  // Cannibalisation potentielle : même expression principale dans le title de plusieurs pages.
  // Les segments de titre répétés sur 3 pages ou plus (marque, préfixe de rubrique « Getting Started: ») sont ignorés.
  const segOf = (title) => (title || '').toLowerCase().split(/\s[|–—-]\s|:\s/).map((x) => x.trim()).filter(Boolean);
  const segFreq = new Map();
  for (const p of indexableHtml) for (const sg of new Set(segOf(p.title))) segFreq.set(sg, (segFreq.get(sg) || 0) + 1);
  const coreTitle = (p) => segOf(p.title).filter((sg) => segFreq.get(sg) < 3).join(' ');
  const titleTermFreq = new Map();
  for (const p of indexableHtml) {
    const t = coreTitle(p);
    for (const k of new Set(p.keywords || [])) if (t.includes(k)) titleTermFreq.set(k, (titleTermFreq.get(k) || 0) + 1);
  }
  const siteWide = Math.max(3, indexableHtml.length * 0.3); // termes de marque présents partout : ignorés
  const focusGroups = new Map();
  for (const p of indexableHtml) {
    const t = coreTitle(p);
    const slug = decodeURIComponent(new URL(p.url).pathname).toLowerCase().replace(/[-_/]+/g, ' ');
    const h1 = (p.h1?.[0] || '').toLowerCase();
    const focus = (p.keywords || []).find((k) => k.includes(' ') && t.includes(k) && titleTermFreq.get(k) < siteWide);
    p.focusKeyword = focus || (p.keywords || []).find((k) => t.includes(k) && titleTermFreq.get(k) < siteWide) || '';
    // L'expression doit aussi être le sujet affiché (H1, description) ou l'adresse de la page, pas un mot commun de titre.
    if (focus && (h1.includes(focus) || slug.includes(focus) || (p.metaDescription || '').toLowerCase().includes(focus))) {
      if (!focusGroups.has(focus)) focusGroups.set(focus, []);
      focusGroups.get(focus).push(p);
    }
  }
  // Deux pages ne se concurrencent que si leurs sujets se recouvrent : au moins 2 mots-clés principaux communs.
  // Au-delà de CANNIBAL_MAX pages sur la même expression, c'est un gabarit, pas de la cannibalisation : signalé, pas tronqué en silence.
  let templated = 0;
  for (const [k, arr] of focusGroups) {
    if (arr.length > CANNIBAL_MAX) {
      templated++;
      focusGroups.delete(k);
    } else focusGroups.set(k, competingPages(arr, k, root));
  }
  if (templated) crawler.warn?.('warn.cannibalTemplate', { n: templated, max: CANNIBAL_MAX });
  const cannibal = [...focusGroups.entries()].filter(([, arr]) => arr.length > 1);

  // Liens cassés / vers redirections / ancres
  const brokenLinks = [];
  const linksToRedirects = [];
  const nofollowInternal = [];
  const genericAnchors = new Map();
  const emptyAnchors = new Map();
  const unverifiedExternal = [];
  const anchorsOf = crawler.anchors.values;
  const urlsOf = urls.values;
  const { anchor: anchorCol } = links.columns();
  for (let i = 0; i < m; i++) {
    const f = flags[i];
    const fromU = urlsOf[from[i]];
    const toU = urlsOf[to[i]];
    const anchor = anchorsOf[anchorCol[i]];
    if (f & FLAG.internal) {
      const t = byUrl.get(toU);
      if (f & FLAG.nofollow) nofollowInternal.push({ from: fromU, to: toU });
      // Vide = aucun texte du tout ; « ! », « >> » sont des ancres réelles (opérateurs, pagination).
      const a = (anchor || '').toLowerCase().replace(/[.…:!»›→>\s]+$/u, '').trim();
      if (!(anchor || '').trim()) emptyAnchors.set(fromU, (emptyAnchors.get(fromU) || 0) + 1);
      else if (a && !(f & FLAG.code) && GENERIC_ANCHORS.has(a)) {
        if (!genericAnchors.has(fromU)) genericAnchors.set(fromU, new Set());
        genericAnchors.get(fromU).add(anchor);
      }
      if (!t || t.blockedByRobots || t.rateLimited) continue;
      if (!t.status || t.status >= 400) brokenLinks.push({ from: fromU, to: toU, anchor, status: t.status, statusText: t.statusText || t.error });
      else if (t.status >= 300) linksToRedirects.push({ from: fromU, to: toU, anchor, status: t.status, target: t.redirectUrl });
    } else {
      const ex = crawler.externals.get(toU);
      if (ex && ex.status !== null && (ex.status === 0 || ex.status >= 400)) {
        // Anti-bot, limite de débit ou délai dépassé : le lien n'a pas pu être vérifié, il n'est pas forcément cassé.
        const item = { from: fromU, to: toU, anchor, status: ex.status, statusText: ex.statusText, external: true };
        if (UNVERIFIABLE.has(ex.status)) unverifiedExternal.push(item);
        else brokenLinks.push(item);
      }
    }
  }

  // Hreflang
  const hreflangMissingReturn = [];
  const hreflangBadTarget = [];
  const hreflangNonIndexable = [];
  for (const p of html200.filter((x) => x.indexable)) {
    for (const h of p.hreflang || []) {
      const n = norm(h.href);
      if (n === p.url) continue;
      const t = byUrl.get(n);
      if (!t || t.blockedByRobots || t.rateLimited) continue;
      // Cible en erreur, redirigée ou non indexable : Google ignore l'annotation pour cette langue.
      if (t.status !== 200 || !t.isHtml) {
        hreflangBadTarget.push({ url: p.url, detail: `${h.lang} → ${n} (${t.status || t.error || '—'}${t.redirectUrl ? ' → ' + t.redirectUrl : ''})` });
        continue;
      }
      if (!t.indexable) {
        hreflangNonIndexable.push({ url: p.url, detail: `${h.lang} → ${n} (${t.indexabilityReason}${t.canonical && t.indexabilityReason === 'canonicalised' ? ' → ' + t.canonical : ''})` });
        continue;
      }
      if (!(t.hreflang || []).some((x) => norm(x.href) === p.url)) hreflangMissingReturn.push({ url: p.url, detail: `${h.lang} → ${n}` });
    }
  }

  // ---------- Problèmes ----------
  // Données Google rattachées aux pages : Search Console (clics, impressions…) et PageSpeed Insights.
  const gscKey = (u) => {
    try {
      const x = new URL(u);
      return x.hostname.replace(/^www\./, '').toLowerCase() + (x.pathname.replace(/\/+$/, '') || '/') + x.search;
    } catch {
      return u;
    }
  };
  const gscOnly = [];
  let gscMeta = null;
  if (crawler.gsc) {
    const byKey = new Map(pages.map((p) => [gscKey(p.url), p]));
    const host = new URL(crawler.finalStart || crawler.startUrl).hostname.replace(/^www\./, '');
    let clicks = 0;
    let impressions = 0;
    for (const r of crawler.gsc.rows) {
      clicks += r.clicks || 0;
      impressions += r.impressions || 0;
      const p = byKey.get(gscKey(r.url));
      const data = { clicks: r.clicks ?? 0, impressions: r.impressions ?? 0, ctr: r.ctr ?? (r.impressions ? r.clicks / r.impressions : 0), position: r.position != null ? Math.round(r.position * 10) / 10 : null };
      if (p) {
        // Plusieurs variantes d'une même URL (slash final…) : on additionne.
        if (p.gsc) {
          p.gsc.clicks += data.clicks;
          p.gsc.impressions += data.impressions;
          p.gsc.ctr = p.gsc.impressions ? p.gsc.clicks / p.gsc.impressions : 0;
        } else p.gsc = data;
      } else {
        try {
          if (new URL(r.url).hostname.replace(/^www\./, '') === host) gscOnly.push({ url: r.url, ...data });
        } catch {
          // URL invalide dans l'export : ignorée
        }
      }
    }
    for (const p of pages) if (p.isHtml && p.status === 200 && !p.gsc) p.gsc = { clicks: 0, impressions: 0, ctr: 0, position: null };
    gscMeta = { source: crawler.gsc.source, property: crawler.gsc.property, start: crawler.gsc.start, end: crawler.gsc.end, rows: crawler.gsc.rows.length, clicks, impressions, matched: crawler.gsc.rows.length - gscOnly.length };
  }
  // Google Analytics 4 : sessions par page. Les lignes GA4 portent un hôte et un chemin (sans paramètres) : on cherche
  // d'abord l'URL exacte, puis la même URL sans paramètres. Une page vue dans GA4 mais absente du crawl est orpheline.
  const ga4Only = [];
  let ga4Meta = null;
  if (crawler.ga4) {
    const site = new URL(crawler.finalStart || crawler.startUrl);
    const host = site.hostname.replace(/^www\./, '').toLowerCase();
    const byKey = new Map();
    const byBare = new Map();
    for (const p of pages) {
      const k = gscKey(p.url);
      if (!byKey.has(k)) byKey.set(k, p);
      const bare = k.replace(/\?.*$/, '');
      if (!byBare.has(bare) || (p.isHtml && p.status === 200 && !(byBare.get(bare).isHtml && byBare.get(bare).status === 200))) byBare.set(bare, p);
    }
    const merged = new Map();
    const withAi = !!crawler.ga4.ai; // la source de la session est connue : visites venues des assistants IA
    const aiTotals = {};
    let aiSessions = 0;
    let sessions = 0;
    let rowsOnSite = 0;
    for (const r of crawler.ga4.rows) {
      const h = (r.host || site.hostname).replace(/^www\./, '').toLowerCase();
      if (h !== host || !r.path || !r.path.startsWith('/')) continue; // autre domaine (sous-domaine, appli, (not set))
      rowsOnSite++;
      sessions += r.sessions || 0;
      let url;
      try {
        url = new URL(r.path, site.origin).href;
      } catch {
        continue;
      }
      const k = gscKey(url);
      const p = byKey.get(k) || byBare.get(k.replace(/\?.*$/, ''));
      const key = p ? p.url : k;
      const cur = merged.get(key) || { url: p ? p.url : url, page: p, sessions: 0, views: 0, users: 0, engaged: 0 };
      // Plusieurs lignes pour une même page (slash final, paramètres) : on additionne.
      cur.sessions += r.sessions || 0;
      cur.views += r.views || 0;
      cur.users += r.users || 0;
      cur.engaged += r.engaged || 0;
      if (withAi && r.ai) {
        cur.ai = (cur.ai || 0) + r.ai;
        cur.aiBy = addAiBy(cur.aiBy || {}, r.aiBy);
        aiSessions += r.ai;
        addAiBy(aiTotals, r.aiBy);
      }
      merged.set(key, cur);
    }
    let aiPages = 0;
    for (const m of merged.values()) {
      const data = { sessions: m.sessions, views: m.views, users: m.users, engaged: m.engaged };
      if (withAi) {
        data.ai = m.ai || 0;
        if (m.ai) {
          data.aiBy = m.aiBy;
          aiPages++;
        }
      }
      if (m.page) m.page.ga4 = data;
      else ga4Only.push({ url: m.url, ...data });
    }
    for (const p of pages) if (p.isHtml && p.status === 200 && !p.ga4) p.ga4 = { sessions: 0, views: 0, users: 0, engaged: 0, ...(withAi ? { ai: 0 } : {}) };
    ga4Only.sort((a, b) => b.sessions - a.sessions || b.views - a.views);
    ga4Meta = { source: crawler.ga4.source, property: crawler.ga4.property, start: crawler.ga4.start, end: crawler.ga4.end, rows: rowsOnSite, sessions, matched: merged.size - ga4Only.length, orphans: ga4Only.length };
    // Visites venues des assistants IA : total, nombre de pages et répartition par assistant (du plus au moins fréquent).
    if (withAi) ga4Meta.ai = { sessions: aiSessions, pages: aiPages, by: Object.fromEntries(Object.entries(aiTotals).sort((a, b) => b[1] - a[1])) };
  }
  let psiMeta = null;
  if (crawler.psi?.size) {
    for (const [u, r] of crawler.psi) {
      const p = byUrl.get(u);
      if (p) p.psi = { score: r.score, field: r.field, lab: r.lab };
    }
    psiMeta = { tested: crawler.psi.size, strategy: crawler.opts.psiStrategy, origin: [...crawler.psi.values()].find((r) => r.origin)?.origin || null };
  }
  gscOnly.sort((a, b) => b.impressions - a.impressions);

  const issues = [];
  // impact : importance SEO ; effort : difficulté de correction (pour le plan d'action)
  // Site local (src/local-site.mjs) : HTTPS, HSTS et compression dépendent de l'hébergement, pas des fichiers ; le
  // serveur de 127.0.0.1 n'en a pas et les signaler accuserait le site d'un défaut qu'il n'a peut-être pas en ligne.
  const notForLocal = crawler.opts.localRoot ? new Set(['no-https', 'no-hsts', 'no-compression']) : null;
  const add = (id, severity, category, impact, effort, items, params = {}) => {
    if (notForLocal?.has(id)) return;
    if (items.length) issues.push({ id, severity, category, impact, effort, params, count: items.length, items });
  };
  // Liens : une ligne par paire page → cible, même si le lien apparaît plusieurs fois avec des ancres différentes
  // (« Support », « Obtenir du support ») ; les ancres sont listées dans le détail.
  const byPair = (links, detail) => {
    const m = new Map();
    for (const l of links) {
      const k = l.from + '\u0000' + l.to;
      if (!m.has(k)) m.set(k, { ...l, anchors: new Set() });
      if (l.anchor) m.get(k).anchors.add(l.anchor);
    }
    return [...m.values()].map((l) => ({ url: l.from, detail: detail(l) + (l.anchors.size ? ` · « ${[...l.anchors].slice(0, 5).join(' », « ')} »` : '') }));
  };
  const u = (arr, detail = () => '') => arr.map((p) => ({ url: p.url, detail: detail(p) }));
  const robotsHas = (p, s) => robotsFlags(p.metaRobots, p.xRobotsTag)[s];
  const imgs = [...crawler.images.values()];
  const imgRole = (i) => (i.role === 'src' ? '' : ` [${i.role === 'source' ? '<picture>' : 'srcset'}${i.descriptor ? ' ' + i.descriptor : ''}]`);

  // Codes réponse & liens
  add('4xx', 'error', 'codes', 'high', 'low', u(pages.filter((p) => p.status >= 400 && p.status < 500 && !p.rateLimited), (p) => D('d.statusInlinks', { status: p.status, n: p.uniqueInlinks })));
  add('5xx', 'error', 'codes', 'high', 'medium', u(pages.filter((p) => p.status >= 500 && !p.rateLimited), (p) => String(p.status)));
  add('no-response', 'error', 'codes', 'high', 'medium', u(pages.filter((p) => !p.status && !p.blockedByRobots), (p) => p.error));
  add('rate-limited', 'notice', 'codes', 'medium', 'low', u(pages.filter((p) => p.rateLimited), (p) => String(p.status)));
  add('broken-internal', 'error', 'links', 'high', 'low', byPair(brokenLinks.filter((l) => !l.external), (l) => `→ ${l.to} (${l.status || l.statusText})`));
  add('broken-external', 'warning', 'links', 'medium', 'low', byPair(brokenLinks.filter((l) => l.external), (l) => `→ ${l.to} (${l.status || l.statusText})`));
  add('external-unverified', 'notice', 'links', 'low', 'low', byPair(unverifiedExternal, (l) => `→ ${l.to} (${l.status || l.statusText})`));
  add('redirect-loop', 'error', 'redirects', 'high', 'low', redirects.filter((r) => r.loop).map((r) => ({ url: r.url, detail: r.chain.join(' → ') })));
  // Une chaîne n'est signalée qu'une fois, depuis son début : les étapes intermédiaires sans lien entrant ni sitemap
  // n'existent que comme maillons de la chaîne.
  const midHops = new Set(redirects.flatMap((r) => r.chain.slice(1, -1)));
  const chainStart = (r) => !midHops.has(r.url) || byUrl.get(r.url)?.inSitemap || (byUrl.get(r.url)?.via && byUrl.get(r.url).via !== 'redirect');
  add('redirect-chain', 'warning', 'redirects', 'medium', 'low', redirects.filter((r) => r.hops > 1 && !r.loop && chainStart(r)).map((r) => ({ url: r.url, detail: r.chain.join(' → ') })));
  add('redirect-to-home', 'warning', 'redirects', 'medium', 'medium', redirects.filter((r) => !r.loop && homes.has(r.finalUrl) && !homes.has(r.url) && !HOME_ALIAS.test(new URL(r.url).pathname)).map((r) => ({ url: r.url, detail: `${r.status} → ${r.finalUrl}` })));
  add('links-to-redirect', 'warning', 'links', 'medium', 'medium', byPair(linksToRedirects, (l) => `→ ${l.to} (${l.status} → ${l.target})`));
  // Google traite un 302 comme un 301 pour le PageRank ; il reste légitime pour une redirection de langue ou de pays.
  add('redirect-302', 'notice', 'redirects', 'low', 'low', u(pages.filter((p) => p.status === 302 || p.status === 307), (p) => `${p.status} → ${p.redirectUrl}`));
  add('js-redirect', 'warning', 'redirects', 'medium', 'low', u(html200.filter((p) => p.jsRedirectUrl), (p) => `→ ${p.jsRedirectUrl}`));
  add('meta-refresh', 'warning', 'redirects', 'medium', 'low', u(html200.filter((p) => p.metaRefresh), (p) => p.metaRefresh));
  add('redirect-3xx', 'notice', 'redirects', 'low', 'low', u(pages.filter((p) => p.status >= 300 && p.status < 400), (p) => `${p.status} → ${p.redirectUrl}`));

  // Sécurité
  add('http-urls', 'warning', 'security', 'medium', 'medium', isHttps ? u(pages.filter((p) => p.url.startsWith('http:'))) : []);
  add('mixed-content', 'warning', 'security', 'medium', 'low', u(html200.filter((p) => p.mixedContent > 0), (p) => D('d.resources', { n: p.mixedContent })));
  add('no-hsts', 'notice', 'security', 'low', 'low', isHttps ? u(html200.filter((p) => p.url.startsWith('https:') && p.headers && !p.headers.hsts)) : []);
  add('no-https', 'error', 'security', 'high', 'medium', !isHttps && html200.length ? [{ url: crawler.origin, detail: 'http://' }] : []);

  // Titres
  add('title-missing', 'error', 'titles', 'high', 'low', u(html200.filter((p) => !p.title)));
  add('title-duplicate', 'warning', 'titles', 'high', 'medium', u(html200.filter((p) => p.duplicateTitle), (p) => `${p.title} (×${dupTitle.count(p)})`));
  add('title-long', 'warning', 'titles', 'medium', 'low', u(indexableHtml.filter((p) => p.titlePx > T.titleMaxPx), (p) => D('d.pxChars', { px: p.titlePx, n: p.titleLength, text: p.title })), { max: T.titleMaxPx });
  add('title-short', 'warning', 'titles', 'medium', 'low', u(indexableHtml.filter((p) => p.title && p.titleLength < T.titleMin), (p) => D('d.chars', { n: p.titleLength, text: p.title })), { min: T.titleMin });
  add('title-multiple', 'warning', 'titles', 'low', 'low', u(html200.filter((p) => p.titleCount > 1), (p) => `×${p.titleCount}`));
  add('title-eq-h1', 'notice', 'titles', 'low', 'low', u(indexableHtml.filter((p) => p.title && p.h1?.[0] && p.title.trim().toLowerCase() === p.h1[0].trim().toLowerCase())));

  // Meta descriptions
  add('desc-missing', 'warning', 'meta', 'medium', 'low', u(html200.filter((p) => p.indexable && !p.metaDescription)));
  add('desc-duplicate', 'warning', 'meta', 'medium', 'medium', u(html200.filter((p) => p.duplicateDescription), (p) => `×${dupDesc.count(p)} · ${p.metaDescription.slice(0, 80)}`));
  add('desc-long', 'notice', 'meta', 'low', 'low', u(indexableHtml.filter((p) => p.metaDescriptionPx > T.descMaxPx), (p) => D('d.pxChars', { px: p.metaDescriptionPx, n: p.metaDescriptionLength, text: '' })), { max: T.descMaxPx });
  add('desc-short', 'notice', 'meta', 'low', 'low', u(indexableHtml.filter((p) => p.metaDescription && p.metaDescriptionLength < T.descMin), (p) => D('d.chars', { n: p.metaDescriptionLength, text: '' })), { min: T.descMin });
  add('desc-multiple', 'warning', 'meta', 'low', 'low', u(html200.filter((p) => p.metaDescriptionCount > 1)));

  // Titres Hn
  add('h1-missing', 'warning', 'headings', 'medium', 'low', u(html200.filter((p) => p.indexable && !p.h1Count)));
  add('h1-multiple', 'notice', 'headings', 'low', 'low', u(indexableHtml.filter((p) => p.h1Count > 1), (p) => p.h1.join(' | ')));
  add('h1-duplicate', 'warning', 'headings', 'medium', 'medium', u(html200.filter((p) => p.duplicateH1), (p) => p.h1[0]));
  add('h2-missing', 'notice', 'headings', 'low', 'low', u(indexableHtml.filter((p) => !p.h2Count)));
  add('heading-skip', 'notice', 'headings', 'low', 'low', u(indexableHtml.filter((p) => p.headingSkips?.length), (p) => [...new Set(p.headingSkips)].join(', ')));

  // Contenu
  // Soft 404 : la page répond 200 mais annonce qu'elle n'existe pas (titre ou H1), comme Google la classe.
  const SOFT_404 = /\b(404|page not found|not found|page introuvable|page non trouvée|página no encontrada|no se ha encontrado|seite nicht gefunden|nicht gefunden|pagina non trovata|página não encontrada|page doesn.t exist|no longer available)\b/i;
  add('soft-404', 'warning', 'codes', 'high', 'low', u(html200.filter((p) => !homes.has(p.url) && (SOFT_404.test(p.title || '') || SOFT_404.test(p.h1?.[0] || ''))), (p) => p.title || p.h1?.[0]));
  add('thin-content', 'warning', 'content', 'high', 'high', u(indexableHtml.filter((p) => contentWords(p) < T.thinWords), (p) => D('d.words', { n: contentWords(p) })), { min: T.thinWords });
  add('duplicate-content', 'error', 'content', 'high', 'medium', u(html200.filter((p) => p.duplicateContent), (p) => `×${dupContent.count(p)}`));
  add('near-duplicate', 'warning', 'content', 'high', 'high', u(indexableHtml.filter((p) => p.nearDuplicates), (p) => `≈${p.closestSimilarity} % · ${p.closestMatch}`), { min: T.nearDuplicate });
  add('cannibalization', 'notice', 'content', 'medium', 'medium', cannibal.flatMap(([k, arr]) => arr.map((p) => ({ url: p.url, detail: `« ${k} » ×${arr.length}` }))));
  add('low-text-ratio', 'notice', 'content', 'low', 'medium', u(indexableHtml.filter((p) => p.textRatio < T.lowTextRatio), (p) => `${p.textRatio} %`), { min: T.lowTextRatio });

  // Images
  add('img-alt-missing', 'warning', 'images', 'medium', 'low', u(indexableHtml.filter((p) => p.imagesMissingAlt > 0), (p) => `${p.imagesMissingAlt}/${p.imagesCount}`));
  add('img-alt-empty', 'notice', 'images', 'low', 'low', u(indexableHtml.filter((p) => p.imagesEmptyAlt > 0), (p) => `${p.imagesEmptyAlt}/${p.imagesCount}`));
  add('img-broken', 'error', 'images', 'medium', 'low', imgs.filter((i) => i.status !== null && i.status >= 400 && !UNVERIFIABLE.has(i.status)).map((i) => ({ url: i.firstPage, detail: `${i.src}${imgRole(i)} (${i.status})` })));
  add('img-large', 'warning', 'images', 'medium', 'low', imgs.filter((i) => i.size > T.largeImageBytes).map((i) => ({ url: i.src, detail: `${Math.round(i.size / 1024)} KB · ${i.pages} p.${imgRole(i)}` })), { max: Math.round(T.largeImageBytes / 1024) });
  add('img-dimensions', 'notice', 'images', 'low', 'low', u(indexableHtml.filter((p) => p.imagesNoDimensions > 0), (p) => `${p.imagesNoDimensions}/${p.imagesCount}`));
  add('img-not-responsive', 'notice', 'images', 'medium', 'medium', imgs.filter((i) => i.role === 'src' && !i.responsive && i.size > T.largeImageBytes && !/svg/.test(i.contentType + imageFormat(i.src))).map((i) => ({ url: i.src, detail: `${Math.round(i.size / 1024)} KB · ${i.pages} p.` })), { max: Math.round(T.largeImageBytes / 1024) });
  add('img-legacy-format', 'notice', 'images', 'medium', 'medium', u(indexableHtml.filter((p) => p.imagesLegacyOnly > 0), (p) => `${p.imagesLegacyOnly}/${p.imagesCount}`));
  add('img-srcset-no-sizes', 'notice', 'images', 'low', 'low', u(indexableHtml.filter((p) => p.imagesNoSizes > 0), (p) => `${p.imagesNoSizes}/${p.imagesCount}`));

  // Directives
  add('noindex', 'notice', 'directives', 'medium', 'low', u(html200.filter((p) => robotsHas(p, 'noindex')), (p) => p.metaRobots || p.xRobotsTag));
  add('noindex-canonical-conflict', 'warning', 'directives', 'high', 'low', u(html200.filter((p) => robotsHas(p, 'noindex') && p.canonical && p.canonical !== p.url), (p) => `→ ${p.canonical}`));
  add('robots-blocked-noindex', 'warning', 'directives', 'high', 'low', u(html200.filter((p) => p.robotsBlocked && robotsHas(p, 'noindex')), (p) => p.metaRobots || p.xRobotsTag));
  add('nofollow-page', 'notice', 'directives', 'low', 'low', u(html200.filter((p) => robotsHas(p, 'nofollow'))));
  add('blocked-robots', 'notice', 'directives', 'medium', 'low', u(pages.filter((p) => p.blockedByRobots || p.robotsBlocked)));

  // Liens & ancres
  add('nofollow-internal', 'notice', 'links', 'low', 'low', byPair(nofollowInternal, (l) => `→ ${l.to}`));
  add('generic-anchors', 'notice', 'links', 'low', 'low', [...genericAnchors].map(([url, set]) => ({ url, detail: [...set].map((a) => `« ${a} »`).join(', ') })));
  add('empty-anchors', 'warning', 'links', 'medium', 'low', [...emptyAnchors].map(([url, n]) => ({ url, detail: D('d.links', { n }) })));
  add('too-many-links', 'notice', 'links', 'low', 'medium', u(indexableHtml.filter((p) => p.internalOutlinks + p.externalOutlinks > T.maxLinks), (p) => D('d.links', { n: p.internalOutlinks + p.externalOutlinks })), { max: T.maxLinks });

  // Canonicals
  add('canonical-missing', 'notice', 'canonicals', 'low', 'low', u(indexableHtml.filter((p) => !p.canonical)));
  add('canonicalised', 'notice', 'canonicals', 'low', 'low', u(html200.filter((p) => p.canonical && p.canonical !== p.url), (p) => `→ ${p.canonical}`));
  add('canonical-non200', 'error', 'canonicals', 'high', 'low', u(html200.filter((p) => {
    if (!p.canonical || p.canonical === p.url) return false;
    const t = byUrl.get(norm(p.canonical));
    return t && (t.status !== 200 || !t.indexable);
  }), (p) => { const t = byUrl.get(norm(p.canonical)); return `→ ${p.canonical} (${t.status || '—'})`; }));
  // Plusieurs canonicals qui pointent vers des URL différentes : Google les ignore toutes. Identiques : sans effet.
  add('canonical-multiple', 'warning', 'canonicals', 'medium', 'low', u(html200.filter((p) => p.canonicalCount > 1 && p.canonicalConflict !== false), (p) => `×${p.canonicalCount}`));
  add('canonical-duplicate-tag', 'notice', 'canonicals', 'low', 'low', u(html200.filter((p) => p.canonicalCount > 1 && p.canonicalConflict === false), (p) => `×${p.canonicalCount}`));
  add('canonical-outside-head', 'warning', 'canonicals', 'medium', 'low', u(html200.filter((p) => p.canonicalOutsideHead > 0)));

  // Sitemap
  const hasSitemap = crawler.sitemapUrls.size > 0;
  const spider = crawler.opts.mode !== 'list';
  // Un index trouvé mais sans URL lisible n'est pas « absent » : le détail dit ce qui a été lu.
  const smFiles = crawler.sitemapFiles || [];
  const noSitemapDetail = smFiles.length ? D('d.sitemapEmpty', { n: smFiles.length }) : '404';
  add('no-sitemap', 'warning', 'sitemap', 'medium', 'low', hasSitemap || !crawler.opts.useSitemaps || !spider ? [] : [{ url: smFiles[0]?.url || crawler.origin + '/sitemap.xml', detail: noSitemapDetail }]);
  add('sitemap-host-mismatch', 'warning', 'sitemap', 'high', 'low', crawler.sitemapHostMismatch ? [{ url: crawler.sitemapMismatchExample, detail: D('d.sitemapHost', { n: crawler.sitemapHostMismatch, origin: crawler.origin }) }] : []);
  add('orphan', 'warning', 'sitemap', 'high', 'medium', u(pages.filter((p) => p.inSitemap && p.uniqueInlinks === 0 && !homes.has(p.url))));
  // Search Console : pages vues par Google mais absentes du crawl, pages sans visibilité, CTR faible.
  const EXPECTED_CTR = [0.28, 0.15, 0.11, 0.08, 0.07, 0.05, 0.04, 0.035, 0.03, 0.025];
  add('gsc-orphan', 'warning', 'sitemap', 'high', 'medium', gscOnly.filter((r) => r.impressions > 0).map((r) => ({ url: r.url, detail: D('d.gsc', { clicks: r.clicks, impressions: r.impressions }) })));
  add('gsc-no-impressions', 'notice', 'content', 'medium', 'high', crawler.gsc ? u(indexableHtml.filter((p) => p.gsc && !p.gsc.impressions)) : []);
  add('gsc-low-ctr', 'warning', 'titles', 'high', 'low', u(indexableHtml.filter((p) => p.gsc?.impressions >= 100 && p.gsc.position && p.gsc.position <= 10 && p.gsc.ctr < EXPECTED_CTR[Math.max(0, Math.round(p.gsc.position) - 1)] / 2), (p) => `CTR ${(p.gsc.ctr * 100).toFixed(1)} % · pos. ${p.gsc.position} · ${p.gsc.impressions} impr.`));
  // Google Analytics 4 : trafic réel (toutes sources) croisé avec le crawl.
  // Orphelines avec trafic : vues dans GA4 mais introuvables en suivant les liens (absentes du crawl, ou crawlées
  // seulement via le sitemap / Search Console, sans aucun lien interne).
  const ga4Linkless = html200.filter((p) => p.ga4?.sessions > 0 && !p.uniqueInlinks && p.url !== start && p.url !== crawler.finalStart);
  add('ga4-orphan', 'warning', 'sitemap', 'high', 'medium', [...ga4Only.filter((r) => r.sessions > 0), ...ga4Linkless.map((p) => ({ url: p.url, ...p.ga4 }))].sort((a, b) => b.sessions - a.sessions).map((r) => ({ url: r.url, detail: D('d.ga4', { sessions: r.sessions, views: r.views }) })));
  add('ga4-error-traffic', 'error', 'codes', 'high', 'low', u(pages.filter((p) => p.status >= 400 && p.ga4?.sessions > 0), (p) => D('d.ga4Status', { status: p.status, sessions: p.ga4.sessions })));
  add('ga4-non-indexable-traffic', 'warning', 'directives', 'medium', 'low', u(html200.filter((p) => !p.indexable && p.ga4?.sessions > 0), (p) => D('d.ga4', { sessions: p.ga4.sessions, views: p.ga4.views })));
  add('ga4-no-sessions', 'notice', 'content', 'medium', 'high', crawler.ga4 ? u(indexableHtml.filter((p) => p.ga4 && !p.ga4.sessions && p.url !== start && p.url !== crawler.finalStart)) : []);
  add('gsc-non-indexable-traffic', 'warning', 'directives', 'high', 'low', u(html200.filter((p) => !p.indexable && p.gsc?.clicks > 0), (p) => D('d.gsc', { clicks: p.gsc.clicks, impressions: p.gsc.impressions })));
  add('sitemap-non-indexable', 'warning', 'sitemap', 'medium', 'low', u(pages.filter((p) => p.inSitemap && !p.indexable && !p.rateLimited), (p) => D('idx.' + p.indexabilityReason)));
  add('not-in-sitemap', 'notice', 'sitemap', 'low', 'low', hasSitemap && !crawler.sitemapsTruncated ? u(indexableHtml.filter((p) => !p.inSitemap)) : []);
  // Changements de sitemap (3.23) : une décision par URL retirée / ajoutée ; voir src/sitemap-diff.mjs.
  let sitemapChanges = null;
  if (crawler.sitemapDiff) {
    sitemapChanges = buildSitemapChanges(crawler, pages);
    const smByUrl = new Map(pages.map((p) => [p.url, p]));
    const rowsOf = (...ds) => sitemapChanges.rows.filter((r) => ds.includes(r.decision));
    for (const r of sitemapChanges.rows) {
      const p = smByUrl.get(r.url);
      if (p) p.sitemapChange = r.change;
    }
    add('sitemap-removed-404', 'error', 'sitemap', 'high', 'low', rowsOf('redirect-suggested', 'gone-410').map((r) => ({ url: r.url, detail: r.suggest ? D('d.smRedirectTo', { url: r.suggest, score: r.score }) : D('d.smGone') })));
    add('sitemap-removed-redirect-broken', 'error', 'redirects', 'high', 'low', rowsOf('redirect-broken').map((r) => ({ url: r.url, detail: D('d.smFinal', { url: r.finalUrl, status: r.finalStatus ?? '—', hops: r.hops }) })));
    add('sitemap-removed-error', 'error', 'codes', 'high', 'medium', rowsOf('error').map((r) => ({ url: r.url, detail: D('d.smStatus', { status: r.status || '—' }) })));
    add('sitemap-removed-live', 'warning', 'sitemap', 'medium', 'low', rowsOf('live').map((r) => ({ url: r.url })));
    add('sitemap-added-not-indexable', 'error', 'sitemap', 'high', 'low', rowsOf('added-bad').map((r) => ({ url: r.url, detail: r.status >= 200 && r.status < 300 ? D('idx.' + r.indexabilityReason) : D('d.smStatus', { status: r.status || '—' }) })));
    add('sitemap-removed-redirect-chain', 'notice', 'redirects', 'low', 'low', rowsOf('redirect-chain').map((r) => ({ url: r.url, detail: D('d.smFinal', { url: r.finalUrl, status: r.finalStatus ?? '—', hops: r.hops }) })));
  }

  // Architecture
  add('deep', 'notice', 'architecture', 'medium', 'medium', spider ? u(indexableHtml.filter((p) => p.depth !== null && p.depth >= T.deepLevel), (p) => D('d.depth', { n: p.depth })) : [], { min: T.deepLevel });
  add('one-inlink', 'notice', 'architecture', 'medium', 'low', spider ? u(indexableHtml.filter((p) => p.uniqueInlinks === 1)) : []);
  add('no-content-inlinks', 'notice', 'architecture', 'medium', 'medium', spider ? u(indexableHtml.filter((p) => p.uniqueInlinks > 0 && !p.contentInlinks && !homes.has(p.url))) : []);
  add('unreachable', 'notice', 'architecture', 'medium', 'medium', spider ? u(indexableHtml.filter((p) => p.depth === null && !(p.inSitemap && p.uniqueInlinks === 0))) : []);

  // Performance
  add('slow', 'warning', 'performance', 'medium', 'high', u(html200.filter((p) => p.responseTime > T.slowMs), (p) => `${p.responseTime} ms`), { max: T.slowMs });
  add('large-html', 'notice', 'performance', 'low', 'medium', u(html200.filter((p) => p.size > T.largeHtmlBytes), (p) => `${Math.round(p.size / 1024)} KB`), { max: Math.round(T.largeHtmlBytes / 1024) });
  add('no-compression', 'warning', 'performance', 'medium', 'low', u(html200.filter((p) => p.headers && !p.headers.encoding && p.size > 10 * 1024), (p) => `${Math.round(p.size / 1024)} KB`));
  add('lcp-slow', 'warning', 'performance', 'high', 'high', u(html200.filter((p) => p.js?.lcp > T.lcpMs), (p) => `LCP ${(p.js.lcp / 1000).toFixed(1)} s`), { max: T.lcpMs / 1000 });
  add('cls-high', 'warning', 'performance', 'medium', 'medium', u(html200.filter((p) => p.js?.cls > T.cls), (p) => `CLS ${p.js.cls}`), { max: T.cls });
  // Core Web Vitals terrain (CrUX via PageSpeed Insights) : ce que vivent les vrais visiteurs, utilisé par Google.
  const cwvDetail = (p) => ['lcp', 'inp', 'cls'].filter((k) => p.psi.field[k]).map((k) => `${k.toUpperCase()} ${k === 'cls' ? p.psi.field[k].p75 : k === 'lcp' ? (p.psi.field[k].p75 / 1000).toFixed(1) + ' s' : p.psi.field[k].p75 + ' ms'} (${p.psi.field[k].cat})`).join(' · ');
  const withField = html200.filter((p) => p.psi?.field);
  add('cwv-poor', 'error', 'performance', 'high', 'high', u(withField.filter((p) => ['lcp', 'inp', 'cls'].some((k) => p.psi.field[k]?.cat === 'poor')), cwvDetail));
  add('cwv-needs-improvement', 'warning', 'performance', 'medium', 'high', u(withField.filter((p) => !['lcp', 'inp', 'cls'].some((k) => p.psi.field[k]?.cat === 'poor') && ['lcp', 'inp', 'cls'].some((k) => p.psi.field[k]?.cat === 'ni')), cwvDetail));
  add('psi-low-score', 'notice', 'performance', 'medium', 'high', u(html200.filter((p) => p.psi?.score != null && p.psi.score < 50), (p) => `${p.psi.score}/100`));

  // JavaScript (mode rendu)
  const rendered = html200.filter((p) => p.js?.rendered);
  add('js-noindex-changed', 'error', 'javascript', 'high', 'medium', u(rendered.filter((p) => robotsFlags(p.js.rawMetaRobots).noindex !== robotsFlags(p.metaRobots).noindex), (p) => `${p.js.rawMetaRobots || '—'} → ${p.metaRobots || '—'}`));
  add('js-canonical-changed', 'warning', 'javascript', 'high', 'medium', u(rendered.filter((p) => p.js.rawCanonical !== p.canonical), (p) => `${p.js.rawCanonical || '—'} → ${p.canonical || '—'}`));
  add('js-title-changed', 'notice', 'javascript', 'medium', 'medium', u(rendered.filter((p) => p.js.rawTitle !== p.title), (p) => `${p.js.rawTitle || '—'} → ${p.title || '—'}`));
  add('js-content', 'warning', 'javascript', 'high', 'high', u(rendered.filter((p) => p.wordCount - p.js.rawWordCount > 100 && p.wordCount > p.js.rawWordCount * 1.5), (p) => D('d.jsWords', { raw: p.js.rawWordCount, n: p.wordCount })));
  add('js-links', 'warning', 'javascript', 'medium', 'high', u(rendered.filter((p) => p.js.jsOnlyLinks > 5), (p) => D('d.links', { n: p.js.jsOnlyLinks })));
  add('js-h1-changed', 'notice', 'javascript', 'low', 'medium', u(rendered.filter((p) => (p.js.rawH1 || '') !== (p.h1?.[0] || '')), (p) => `${p.js.rawH1 || '—'} → ${p.h1?.[0] || '—'}`));
  add('js-errors', 'notice', 'javascript', 'low', 'medium', u(rendered.filter((p) => p.js.consoleErrors?.length), (p) => p.js.consoleErrors[0]));

  // URLs
  // Règles d'URL sur les pages indexables seulement (pas les images, PDF, redirections ni pages canonicalisées).
  const inside = indexableHtml;
  // Segments de langue-région (/en-US/, /pt-BR/) : convention normale, pas une majuscule fautive.
  const upperPath = (p) => new URL(p.url).pathname.split('/').some((seg) => /[A-Z]/.test(seg) && !/^[a-z]{2,3}[-_][A-Z]{2}$/.test(seg));
  add('url-uppercase', 'notice', 'url', 'low', 'medium', u(inside.filter(upperPath)));
  add('url-underscore', 'notice', 'url', 'low', 'medium', u(inside.filter((p) => new URL(p.url).pathname.includes('_'))));
  // Paramètres de pagination d'une série rel=next/prev : légitimes.
  add('url-params', 'notice', 'url', 'low', 'medium', u(inside.filter((p) => new URL(p.url).search && !((p.relNext || p.relPrev) && /^\?(page|p|paged|pg)=\d+$/i.test(new URL(p.url).search)))));
  add('url-long', 'notice', 'url', 'low', 'medium', u(inside.filter((p) => p.urlLength > T.urlMaxLength), (p) => D('d.chars', { n: p.urlLength, text: '' })), { max: T.urlMaxLength });
  add('url-non-ascii', 'notice', 'url', 'low', 'medium', u(inside.filter((p) => /%[0-9A-F]{2}/i.test(new URL(p.url).pathname))));

  // Balisage & données structurées
  add('lang-missing', 'notice', 'markup', 'low', 'low', u(html200.filter((p) => !p.lang)));
  add('viewport-missing', 'warning', 'markup', 'high', 'low', u(html200.filter((p) => !p.viewport)));
  add('og-missing', 'notice', 'markup', 'low', 'low', u(indexableHtml.filter((p) => !p.og?.title || !p.og?.image)));
  add('schema-missing', 'notice', 'schema', 'medium', 'medium', u(indexableHtml.filter((p) => !p.schemaTypes?.length)));
  add('schema-invalid', 'warning', 'schema', 'medium', 'low', u(html200.filter((p) => p.schemaErrors > 0), (p) => `JSON-LD ×${p.schemaErrors}`));
  add('schema-incomplete', 'warning', 'schema', 'medium', 'low', u(html200.filter((p) => p.schemaMissing?.length), (p) => p.schemaMissing.map((m) => `${m.type}: ${m.missing.join(', ')}`).join(' · ')));

  // Hreflang
  add('hreflang-invalid', 'error', 'hreflang', 'high', 'low', u(html200.filter((p) => p.hreflangInvalid?.length), (p) => p.hreflangInvalid.join(', ')));
  add('hreflang-target-error', 'error', 'hreflang', 'high', 'low', hreflangBadTarget);
  add('hreflang-target-non-indexable', 'warning', 'hreflang', 'high', 'low', hreflangNonIndexable);
  add('hreflang-return', 'warning', 'hreflang', 'high', 'medium', hreflangMissingReturn);
  // Google n'évalue les hreflang que sur les URL canoniques indexables : une page canonicalisée ou noindex n'est pas jugée.
  add('hreflang-self', 'warning', 'hreflang', 'medium', 'low', u(indexableHtml.filter((p) => p.hreflang?.length && !p.hreflang.some((h) => norm(h.href) === p.url))));
  add('hreflang-xdefault', 'notice', 'hreflang', 'low', 'low', u(indexableHtml.filter((p) => p.hreflang?.length && !p.hreflang.some((h) => h.lang.toLowerCase() === 'x-default'))));

  // IA & moteurs génératifs (GEO)
  const blockedBots = (crawler.botAccess || []).filter((b) => b.allowed === false);
  add('search-bots-blocked', 'error', 'ai', 'high', 'low', blockedBots.filter((b) => b.bot === 'Googlebot' || b.bot === 'Bingbot').map((b) => ({ url: crawler.origin + '/robots.txt', detail: b.bot })));
  add('ai-bots-blocked', 'notice', 'ai', 'medium', 'low', blockedBots.filter((b) => b.bot !== 'Googlebot' && b.bot !== 'Bingbot').map((b) => ({ url: crawler.origin + '/robots.txt', detail: b.bot })));
  add('llms-missing', 'notice', 'ai', 'low', 'low', spider && !crawler.llmsTxt && html200.length ? [{ url: crawler.origin + '/llms.txt', detail: '404' }] : []);

  // Problèmes de site (robots.txt, https, sitemap…) : leurs éléments ne sont pas des pages, ils touchent tout le site.
  const pageSet = new Set(pages.map((p) => p.url));
  for (const is of issues) is.scope = OUTSIDE_CRAWL.has(is.id) || is.items.some((it) => pageSet.has(it.url)) ? 'page' : 'site';
  const htmlN = Math.max(1, html200.length);
  for (const is of issues) {
    const n = is.scope === 'site' ? htmlN : is.count;
    const raw = (SEV_W[is.severity] * LVL_W[is.impact] * Math.log2(n + 1)) / LVL_W[is.effort];
    // Une erreur passe toujours avant un avertissement, un avertissement avant une remarque.
    is.priority = Math.round((raw + PRIO_FLOOR[is.severity]) * 10) / 10;
  }
  issues.sort((a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity] || b.count - a.count);

  // Score de santé : chaque problème retire des points selon sa gravité, son impact et la part de pages touchées,
  // plafonnés par problème. Un défaut de gabarit (un lien cassé dans le menu, présent sur toutes les pages) pèse donc
  // comme un défaut, pas comme autant de défauts que de pages ; un problème de site compte comme touchant tout le site.
  const scored = pages.filter((p) => p.isHtml || p.status >= 300 || !p.status);
  const N = Math.max(1, scored.length);
  const scoredSet = new Set(scored.map((p) => p.url));
  // Combinaison multiplicative : chaque problème retire un pourcentage de ce qui reste (pas de score négatif ni de
  // plancher à 0 dès que plusieurs problèmes s'additionnent).
  let keep = 1;
  const keepByCat = {};
  for (const is of issues) {
    if (is.severity === 'notice') continue;
    const share = issueShare(is, scoredSet, N);
    const pts = issuePoints(is, share);
    keep *= 1 - pts / 100;
    keepByCat[is.category] = (keepByCat[is.category] ?? 1) * (1 - pts / 40);
  }
  let score = scored.length ? Math.max(0, Math.round(100 * keep)) : 0;
  // Googlebot ou Bingbot bloqué dans robots.txt : le site ne peut pas être référencé, quelle que soit la qualité des pages.
  if (issues.some((i) => i.id === 'search-bots-blocked')) score = Math.min(score, 15);

  // Score par catégorie : une erreur majeure (30 points) laisse 25 % ; un avertissement plafonné (12 points) 70 %.
  const categories = [...new Set(issues.map((i) => i.category))];
  const categoryScores = {};
  for (const c of categories) categoryScores[c] = Math.max(0, Math.round(100 * (keepByCat[c] ?? 1)));

  const statusBuckets = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0, blocked: 0, none: 0 };
  for (const p of pages) {
    if (p.blockedByRobots) statusBuckets.blocked++;
    else if (!p.status) statusBuckets.none++;
    else statusBuckets[`${String(p.status)[0]}xx`] = (statusBuckets[`${String(p.status)[0]}xx`] || 0) + 1;
  }
  const depthBuckets = {};
  for (const p of pages) {
    const k = p.depth === null ? 'n/a' : p.depth >= 10 ? '10+' : String(p.depth);
    depthBuckets[k] = (depthBuckets[k] || 0) + 1;
  }
  const rt = html200.map((p) => p.responseTime).filter((x) => x != null).sort((a, b) => a - b);

  // Liens en colonnes, tels qu'ils sont en mémoire : rien à convertir (voir public/shared/links.js pour la lecture).
  const linksOut = linksBlock({ urls: urls.values, anchors: crawler.anchors.values, ...links.columns() });
  for (const p of pages) delete p.simhash;

  // Pages à élaguer : verdict par page indexable (garder, améliorer, rediriger, noindex) dès qu'une source d'audience
  // est connue. Rien n'est ajouté aux problèmes ni au score : ce sont des candidates à examiner.
  const pruneMeta = applyPrune({ pages: indexableHtml, gsc: gscMeta, ga4: ga4Meta, start: [start, crawler.finalStart], htmlPages: html200.length, nearDuplicates: nearDup, cannibalization: cannibal, thinWords: T.thinWords });
  const result = {
    version: 2,
    meta: {
      app: 'Arachnide SEO Spider',
      startUrl: crawler.startUrl,
      finalStart: crawler.finalStart,
      origin: crawler.origin,
      // Site local (src/local-site.mjs) : dossier servi sur 127.0.0.1, pour retrouver les fichiers derrière les URL.
      ...(crawler.opts.localRoot ? { localRoot: crawler.opts.localRoot, localStart: crawler.opts.localStart } : {}),
      mode: crawler.opts.mode,
      startedAt: crawler.startedAt,
      finishedAt: crawler.finishedAt,
      stopped: crawler.stopped,
      rendered: !!crawler.renderer,
      options: { ...crawler.opts, urls: crawler.listUrls ? crawler.listUrls.length : undefined, sitemapPrevious: crawler.opts.sitemapPrevious ? crawler.opts.sitemapPrevious.length : undefined, httpPass: crawler.opts.httpPass ? '••••' : '', customHeaders: crawler.opts.customHeaders ? '••••' : '', psiKey: crawler.opts.psiKey ? '••••' : '', gscCsv: crawler.opts.gscCsv ? true : undefined, ga4Csv: crawler.opts.ga4Csv ? true : undefined, googleFetch: undefined },
      gsc: gscMeta,
      ga4: ga4Meta,
      prune: pruneMeta || undefined,
      psi: psiMeta,
      robotsTxt: crawler.robotsTxt,
      llmsTxt: crawler.llmsTxt,
      botAccess: crawler.botAccess,
      sitemapFiles: crawler.sitemapFiles,
      sitemapUrlCount: crawler.sitemapUrls.size,
      sitemapDiff: crawler.sitemapDiff ? { ...crawler.sitemapDiff, counts: sitemapChanges?.counts || null } : undefined,
      warnings: crawler.warnings,
      uaFallback: !!crawler.uaFallback,
      skipped: crawler.skipped,
      thresholds: T,
    },
    summary: {
      score,
      grade: grade(score),
      categoryScores,
      // Piliers du tableau de bord (Technique, Contenu, Maillage, Performance) ; score null = non mesuré.
      pillars: computePillars({ pages, issues, meta: { mode: crawler.opts.mode, psi: psiMeta, rendered: !!crawler.renderer } }).map(({ issues: _i, ...pl }) => pl),
      totalUrls: pages.length,
      htmlPages: html200.length,
      indexable: indexableHtml.length,
      nonIndexable: pages.length - pages.filter((p) => p.indexable).length,
      avgResponseTime: rt.length ? Math.round(rt.reduce((a, b) => a + b, 0) / rt.length) : 0,
      medianResponseTime: rt.length ? rt[Math.floor(rt.length / 2)] : 0,
      avgWords: html200.length ? Math.round(html200.reduce((a, p) => a + p.wordCount, 0) / html200.length) : 0,
      internalLinks: links.count((f) => f & FLAG.internal),
      externalLinks: links.count((f) => !(f & FLAG.internal)),
      uniqueExternal: crawler.externals.size,
      images: crawler.images.size,
      errors: issues.filter((i) => i.severity === 'error').reduce((a, i) => a + i.count, 0),
      warnings: issues.filter((i) => i.severity === 'warning').reduce((a, i) => a + i.count, 0),
      notices: issues.filter((i) => i.severity === 'notice').reduce((a, i) => a + i.count, 0),
      statusBuckets,
      depthBuckets,
    },
    issues,
    pages,
    redirects,
    brokenLinks,
    nearDuplicates: nearDup.sort((a, b) => b.similarity - a.similarity).slice(0, 5000),
    cannibalization: cannibal.map(([keyword, arr]) => ({ keyword, urls: arr.map((p) => p.url) })),
    images: imgs.map((i) => ({ src: i.src, role: i.role, of: i.of || undefined, descriptor: i.descriptor || undefined, media: i.media || undefined, format: (i.type || i.contentType).replace(/^image\//, '').replace('jpeg', 'jpg').replace('svg+xml', 'svg') || imageFormat(i.src), responsive: i.responsive || undefined, picture: i.picture || undefined, variants: i.variantCount || undefined, alt: i.alts.join(' | '), missingAlt: i.missingAlt, emptyAlt: i.emptyAlt || undefined, pages: i.pages, firstPage: i.firstPage, status: i.status, size: i.size })),
    gscOnly,
    ga4Only,
    logOnly: [],
    sitemapChanges: sitemapChanges ? sitemapChanges.rows : [],
    // Les URL du sitemap actuel d'un crawl de changements : référence du prochain crawl (il ne contient pas tout le sitemap).
    sitemapUrls: crawler.sitemapDiff ? [...crawler.sitemapCurrent] : [],
    externals: [...crawler.externals.values()].map((e) => ({ url: e.url, status: e.status, statusText: e.statusText || '', inlinks: e.inlinks, pages: e.pages, firstPage: e.firstPage })),
    links: linksOut,
  };
  // Segments définis avant le crawl (CLI --segments, agent, crawl planifié) : appliqués au résultat enregistré.
  // Ils restent modifiables ensuite dans l'interface, sans recrawler.
  if (crawler.opts.segments?.length) applySegments(result, crawler.opts.segments);
  return result;
}

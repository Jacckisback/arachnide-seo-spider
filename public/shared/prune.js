// Pages à élaguer : un verdict par page indexable, calculé à partir de ce que le crawl sait déjà (contenu, liens,
// quasi-doublons, cannibalisation) et de ce que les visiteurs en font (Search Console, Google Analytics 4, et les
// visites envoyées par les assistants IA quand la source de la session est connue).
//
//   keep     : la page travaille (clics, sessions, visites venues des IA) ou sert à la navigation ;
//   improve  : la demande existe (impressions, quelques visites) mais la page convertit mal ;
//   redirect : aucune audience, et une page plus forte couvre le même sujet → 301 vers elle ;
//   noindex  : aucune audience, aucune page équivalente → noindex, fusion ou suppression.
//
// Ce sont des candidates à examiner, jamais des décisions : une page récente, saisonnière ou utile hors recherche
// (mentions légales, contact) peut n'avoir aucun trafic et rester nécessaire.

export const PRUNE = {
  deadImpressions: 50, // en dessous, Google ne montre pratiquement pas la page
  deadSessions: 5, // en dessous, personne n'y vient
  keepClicks: 10, // à partir de là, la page a une audience dans Google
  keepSessions: 30, // idem toutes sources confondues
  minEngagementSessions: 20, // assez de sessions pour juger le taux d'engagement
  lowEngagement: 0.3, // moins de 30 % de sessions engagées
  navShare: 0.5, // liée depuis au moins la moitié des pages : menu ou pied de page
  navMinPages: 10,
};

export const PRUNE_VERDICTS = ['noindex', 'redirect', 'improve', 'keep'];

// p : page ; ctx : { gsc, ga4, engagement, htmlPages, thinWords, target }
export function pruneVerdict(p, ctx, T = PRUNE) {
  const g = ctx.gsc ? p.gsc || {} : null;
  const a = ctx.ga4 ? p.ga4 || {} : null;
  const clicks = g?.clicks || 0;
  const impressions = g?.impressions || 0;
  const sessions = a?.sessions || 0;
  const ai = a?.ai || 0;
  const hasAudience = clicks >= T.keepClicks || sessions >= T.keepSessions;
  if (hasAudience) {
    if (ctx.engagement && sessions >= T.minEngagementSessions && (a.engaged || 0) / sessions < T.lowEngagement) return { verdict: 'improve', reason: 'engagement' };
    return { verdict: 'keep', reason: 'traffic' };
  }
  // Peu de trafic, mais des assistants IA citent la page et y envoient des lecteurs : on la garde.
  if (ai > 0) return { verdict: 'keep', reason: 'ai' };
  const dead = (!g || (clicks === 0 && impressions < T.deadImpressions)) && (!a || sessions < T.deadSessions);
  if (!dead) return { verdict: 'improve', reason: g && impressions >= T.deadImpressions ? 'impressions' : 'lowTraffic' };
  if (ctx.htmlPages >= T.navMinPages && (p.uniqueInlinks || 0) / ctx.htmlPages >= T.navShare) return { verdict: 'keep', reason: 'nav' };
  if (ctx.target) return { verdict: 'redirect', reason: ctx.target.kind, target: ctx.target.url };
  return { verdict: 'noindex', reason: (p.wordCount || 0) < (ctx.thinWords || 0) ? 'deadThin' : 'dead' };
}

const strength = (p) => (p.gsc?.clicks || 0) + (p.ga4?.sessions || 0);

// Pose p.prune sur chaque page indexable (hors page d'accueil) et renvoie le résumé, ou null sans donnée d'audience.
//   pages : pages indexables HTML 200 ; nearDuplicates : [{ a, b, similarity }] ; cannibalization : [[motClé, pages]]
export function applyPrune({ pages, gsc, ga4, start = [], htmlPages = pages.length, nearDuplicates = [], cannibalization = [], thinWords = 0 }, T = PRUNE) {
  if (!gsc && !ga4) return null;
  const skip = new Set(start);
  const byUrl = new Map(pages.map((p) => [p.url, p]));
  // Pages qui couvrent le même sujet : quasi-doublons d'abord (preuve la plus forte), puis même mot-clé principal.
  const partners = new Map();
  const link = (from, to, kind) => {
    if (from === to || !byUrl.has(from) || !byUrl.has(to) || skip.has(to)) return; // jamais de redirection en masse vers l'accueil
    if (!partners.has(from)) partners.set(from, new Map());
    if (!partners.get(from).has(to)) partners.get(from).set(to, kind);
  };
  for (const d of nearDuplicates) {
    link(d.a, d.b, 'duplicate');
    link(d.b, d.a, 'duplicate');
  }
  for (const [, group] of cannibalization) for (const x of group) for (const y of group) link(x.url, y.url, 'cannibal');
  const alive = (q) => (q.gsc?.clicks || 0) > 0 || (q.ga4?.sessions || 0) >= T.deadSessions;
  const targetOf = (p) => {
    let best = null;
    for (const [url, kind] of partners.get(p.url) || []) {
      const q = byUrl.get(url);
      if (!alive(q) || strength(q) <= strength(p)) continue;
      if (!best || (kind === 'duplicate' && best.kind !== 'duplicate') || (kind === best.kind && strength(q) > strength(byUrl.get(best.url)))) best = { url, kind };
    }
    return best;
  };
  const engagement = !!ga4 && pages.some((p) => p.ga4?.engaged > 0);
  const counts = { noindex: 0, redirect: 0, improve: 0, keep: 0 };
  for (const p of pages) {
    if (skip.has(p.url)) continue;
    p.prune = pruneVerdict(p, { gsc: !!gsc, ga4: !!ga4, engagement, htmlPages, thinWords, target: targetOf(p) }, T);
    counts[p.prune.verdict]++;
  }
  return { counts, pages: counts.noindex + counts.redirect + counts.improve + counts.keep, sources: { gsc: !!gsc, ga4: !!ga4, ai: !!ga4?.ai }, thresholds: T };
}

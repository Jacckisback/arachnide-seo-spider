// Visites venues des assistants IA (GA4) et vue « pages à élaguer » : classement des sources, import CSV ventilé par
// source, verdicts (garder, améliorer, rediriger, noindex) et rapprochement avec un vrai crawl.
import test from 'node:test';
import assert from 'node:assert/strict';
import { aiSourceOf, aiSourceName, AI_SOURCE_FILTER, AI_SOURCES } from '../public/shared/ai-sources.js';
import { pruneVerdict, applyPrune, PRUNE } from '../public/shared/prune.js';
import { parseGa4Csv } from '../src/google.mjs';
import { Crawler } from '../src/crawler.mjs';
import { toCrawlerOptions } from '../src/options.mjs';
import { startFixture } from './fixture-site.mjs';

test('sources IA : domaines référents, utm_source, « source / support », faux positifs écartés', () => {
  assert.equal(aiSourceOf('chatgpt.com'), 'chatgpt');
  assert.equal(aiSourceOf('chat.openai.com'), 'chatgpt');
  assert.equal(aiSourceOf('ChatGPT.com / referral'), 'chatgpt');
  assert.equal(aiSourceOf('openai'), 'chatgpt'); // utm_source=openai
  assert.equal(aiSourceOf('claude.ai'), 'claude');
  assert.equal(aiSourceOf('www.perplexity.ai'), 'perplexity');
  assert.equal(aiSourceOf('perplexity'), 'perplexity');
  assert.equal(aiSourceOf('gemini.google.com'), 'gemini');
  assert.equal(aiSourceOf('copilot.microsoft.com'), 'copilot');
  assert.equal(aiSourceOf('chat.mistral.ai'), 'mistral');
  assert.equal(aiSourceOf('chat.deepseek.com'), 'deepseek');
  assert.equal(aiSourceOf('grok.com'), 'grok');
  assert.equal(aiSourceOf('meta.ai'), 'meta');
  // Moteurs, accès direct et domaines qui ressemblent seulement à un assistant.
  for (const s of ['google', 'bing', '(direct)', '', null, 'notchatgpt.community', 'claude.ai.example.com', 'mygemini.shop', 'you.company', 'google.com']) assert.equal(aiSourceOf(s), null, String(s));
  assert.equal(aiSourceName('chatgpt'), 'ChatGPT');
  assert.equal(aiSourceName('inconnu'), 'inconnu');
  // Le filtre envoyé à Google laisse passer la source type de chaque assistant reconnu.
  const filter = new RegExp(AI_SOURCE_FILTER, 'i');
  for (const s of ['chatgpt.com', 'chat.openai.com', 'claude.ai', 'perplexity.ai', 'gemini.google.com', 'bard.google.com', 'copilot.microsoft.com', 'chat.mistral.ai', 'chat.deepseek.com', 'grok.com', 'meta.ai', 'you.com', 'phind.com', 'poe.com']) {
    assert.ok(filter.test(s), s);
    assert.ok(aiSourceOf(s), s);
  }
  assert.equal(new Set(AI_SOURCES.map((a) => a.id)).size, AI_SOURCES.length);
});

test('import CSV GA4 ventilé par source : visites IA par page, sans la colonne rien ne change', () => {
  const rows = parseGa4Csv('Page path and screen class,Session source,Sessions,Engaged sessions\n/a,google,40,30\n/a,chatgpt.com,6,5\n/a,perplexity.ai,2,2\n/b,(direct),3,1\n');
  assert.deepEqual(rows, [
    { host: '', path: '/a', sessions: 40, views: null, users: null, engaged: 30, ai: 0 },
    { host: '', path: '/a', sessions: 6, views: null, users: null, engaged: 5, ai: 6, aiBy: { chatgpt: 6 } },
    { host: '', path: '/a', sessions: 2, views: null, users: null, engaged: 2, ai: 2, aiBy: { perplexity: 2 } },
    { host: '', path: '/b', sessions: 3, views: null, users: null, engaged: 1, ai: 0 },
  ]);
  const fr = parseGa4Csv('Chemin de la page et classe de l\'écran;Source/Support de la session;Sessions\n/a;claude.ai / referral;4\n');
  assert.deepEqual(fr[0].aiBy, { claude: 4 });
  assert.equal(parseGa4Csv('Page path,Sessions\n/a,4\n')[0].ai, undefined);
});

test('verdict d’élagage : audience, engagement, visites IA, impressions, navigation, page morte', () => {
  const both = { gsc: true, ga4: true, engagement: true, htmlPages: 100, thinWords: 200 };
  const v = (p, ctx = both) => pruneVerdict({ wordCount: 800, uniqueInlinks: 3, ...p }, ctx);
  assert.deepEqual(v({ gsc: { clicks: 40, impressions: 900 }, ga4: { sessions: 60, engaged: 40 } }), { verdict: 'keep', reason: 'traffic' });
  assert.deepEqual(v({ gsc: { clicks: 0, impressions: 0 }, ga4: { sessions: 45, engaged: 5 } }), { verdict: 'improve', reason: 'engagement' });
  // Sans donnée d'engagement dans l'export, on ne juge pas l'engagement.
  assert.deepEqual(v({ gsc: { clicks: 0, impressions: 0 }, ga4: { sessions: 45, engaged: 0 } }, { ...both, engagement: false }), { verdict: 'keep', reason: 'traffic' });
  // Aucune audience dans Google, mais des assistants IA y envoient des lecteurs : gardée.
  assert.deepEqual(v({ gsc: { clicks: 0, impressions: 4 }, ga4: { sessions: 3, engaged: 3, ai: 3 } }), { verdict: 'keep', reason: 'ai' });
  assert.deepEqual(v({ gsc: { clicks: 1, impressions: 700 }, ga4: { sessions: 2 } }), { verdict: 'improve', reason: 'impressions' });
  assert.deepEqual(v({ gsc: { clicks: 0, impressions: 10 }, ga4: { sessions: 9 } }), { verdict: 'improve', reason: 'lowTraffic' });
  assert.deepEqual(v({ gsc: { clicks: 0, impressions: 10 }, ga4: { sessions: 2 } }), { verdict: 'noindex', reason: 'dead' });
  assert.deepEqual(v({ wordCount: 60, gsc: { clicks: 0, impressions: 0 }, ga4: { sessions: 0 } }), { verdict: 'noindex', reason: 'deadThin' });
  // Liée depuis la moitié du site (menu, pied de page) : mentions légales, contact… on n'y touche pas.
  assert.deepEqual(v({ uniqueInlinks: 80, gsc: { clicks: 0, impressions: 0 }, ga4: { sessions: 0 } }), { verdict: 'keep', reason: 'nav' });
  assert.deepEqual(v({ uniqueInlinks: 4, gsc: { clicks: 0, impressions: 0 } }, { ...both, htmlPages: 5 }).verdict, 'noindex'); // trop peu de pages pour parler de navigation
  // Une seule source connue : l'autre ne compte ni pour ni contre.
  assert.deepEqual(v({ gsc: { clicks: 0, impressions: 10 }, ga4: { sessions: 500 } }, { ...both, ga4: false }), { verdict: 'noindex', reason: 'dead' });
  assert.deepEqual(v({ ga4: { sessions: 2 } }, { ...both, gsc: false }), { verdict: 'noindex', reason: 'dead' });
  assert.deepEqual(v({ gsc: { clicks: 0, impressions: 0 }, ga4: { sessions: 0 } }, { ...both, target: { url: 'https://x.fr/forte', kind: 'duplicate' } }), { verdict: 'redirect', reason: 'duplicate', target: 'https://x.fr/forte' });
  assert.equal(PRUNE.keepClicks, 10);
});

test('pages à élaguer : cible de redirection (quasi-doublon avant cannibalisation, la plus forte), résumé', () => {
  const page = (path, clicks, sessions, extra = {}) => ({ url: 'https://x.fr' + path, wordCount: 600, uniqueInlinks: 2, gsc: { clicks, impressions: clicks * 20 }, ga4: { sessions, engaged: sessions }, ...extra });
  const pages = [page('/', 500, 900), page('/forte', 80, 200), page('/doublon-mort', 0, 1), page('/meme-sujet-mort', 0, 0), page('/moyenne', 12, 20), page('/seule-morte', 0, 0, { wordCount: 50 }), page('/doublon-de-morte', 0, 0), page('/citee-par-ia', 0, 2, { ga4: { sessions: 2, engaged: 2, ai: 2, aiBy: { chatgpt: 2 } } })];
  const by = (path) => pages.find((p) => p.url === 'https://x.fr' + path);
  const meta = applyPrune({
    pages,
    gsc: { clicks: 92 },
    ga4: { sessions: 225, ai: { sessions: 2 } },
    start: ['https://x.fr/'],
    thinWords: 200,
    nearDuplicates: [{ a: 'https://x.fr/seule-morte', b: 'https://x.fr/', similarity: 99 }, { a: 'https://x.fr/doublon-mort', b: 'https://x.fr/forte', similarity: 92 }, { a: 'https://x.fr/doublon-de-morte', b: 'https://x.fr/seule-morte', similarity: 95 }, { a: 'https://x.fr/absente', b: 'https://x.fr/forte', similarity: 90 }],
    cannibalization: [['cours de français', [by('/meme-sujet-mort'), by('/moyenne'), by('/forte'), by('/doublon-mort')]]],
  });
  assert.equal(by('/').prune, undefined); // la page d'accueil n'est jamais candidate
  assert.deepEqual(by('/forte').prune, { verdict: 'keep', reason: 'traffic' });
  assert.deepEqual(by('/doublon-mort').prune, { verdict: 'redirect', reason: 'duplicate', target: 'https://x.fr/forte' });
  assert.deepEqual(by('/meme-sujet-mort').prune, { verdict: 'redirect', reason: 'cannibal', target: 'https://x.fr/forte' }); // la plus forte du groupe
  assert.deepEqual(by('/seule-morte').prune, { verdict: 'noindex', reason: 'deadThin' });
  assert.deepEqual(by('/doublon-de-morte').prune, { verdict: 'noindex', reason: 'dead' }); // on ne redirige pas vers une page morte
  assert.deepEqual(by('/citee-par-ia').prune, { verdict: 'keep', reason: 'ai' });
  assert.deepEqual(meta.counts, { noindex: 2, redirect: 2, improve: 0, keep: 3 });
  assert.equal(meta.pages, 7);
  assert.deepEqual(meta.sources, { gsc: true, ga4: true, ai: true });
  // Sans Search Console ni Analytics : pas de vue, aucune page marquée.
  const bare = [page('/a', 0, 0)];
  assert.equal(applyPrune({ pages: bare, gsc: null, ga4: null }), null);
  assert.equal(bare[0].prune, undefined);
});

test('crawl + Search Console + GA4 par source : visites IA par page, verdicts, résumé, rien dans les problèmes', async () => {
  const server = await startFixture();
  const base = `http://127.0.0.1:${server.address().port}`;
  const ga4Csv = [
    '# Pages and screens',
    'Page path and screen class,Session source,Sessions,Engaged sessions',
    '/,google,500,300',
    '/,chatgpt.com,12,10',
    '/cours,google,3,2',
    '/cours,perplexity.ai,2,2', // presque pas de trafic, mais Perplexity y envoie des lecteurs
    '/contact,(direct),2,1',
    '/guide-delf,google,3,1',
    '/landing-ia,claude.ai,4,4', // absente du crawl
  ].join('\n');
  const gscCsv = ['Top pages,Clicks,Impressions,CTR,Position', `${base}/,300,9000,3.3%,4.2`, `${base}/guide-delf,2,400,0.5%,18.4`].join('\n');
  try {
    const R = await new Crawler(base + '/', toCrawlerOptions({ ga4Csv, gscCsv, concurrency: 3 })).start();
    const page = (p) => R.pages.find((x) => x.url === base + p);
    assert.deepEqual(R.meta.ga4.ai, { sessions: 18, pages: 3, by: { chatgpt: 12, claude: 4, perplexity: 2 } });
    assert.deepEqual(page('/').ga4, { sessions: 512, views: 0, users: 0, engaged: 310, ai: 12, aiBy: { chatgpt: 12 } });
    assert.deepEqual(page('/cours').ga4, { sessions: 5, views: 0, users: 0, engaged: 4, ai: 2, aiBy: { perplexity: 2 } });
    assert.equal(page('/contact').ga4.ai, 0);
    assert.deepEqual(R.ga4Only.find((r) => r.url === base + '/landing-ia').aiBy, { claude: 4 });
    // Verdicts : page d'accueil hors jeu, page citée par une IA gardée, impressions sans clics à améliorer, page morte.
    assert.equal(page('/').prune, undefined);
    assert.deepEqual(page('/cours').prune, { verdict: 'keep', reason: 'ai' });
    assert.deepEqual(page('/guide-delf').prune, { verdict: 'improve', reason: 'impressions' });
    assert.deepEqual(page('/contact').prune, { verdict: 'keep', reason: 'nav' }); // aucune audience, mais dans le menu de toutes les pages
    assert.deepEqual(page('/es/guia-delf').prune, { verdict: 'noindex', reason: 'dead' });
    assert.ok(R.pages.every((p) => p.prune?.target !== base + '/')); // jamais de redirection suggérée vers l'accueil
    for (const p of R.pages) assert.equal(!!p.prune, !!(p.isHtml && p.status === 200 && p.indexable) && p.url !== base + '/', p.url);
    const c = R.meta.prune.counts;
    assert.equal(c.noindex + c.redirect + c.improve + c.keep, R.pages.filter((p) => p.prune).length);
    assert.deepEqual(R.meta.prune.sources, { gsc: true, ga4: true, ai: true });
    assert.ok(!R.issues.some((i) => i.id.startsWith('prune'))); // des candidates, pas des problèmes : le score ne bouge pas
  } finally {
    server.close();
  }
});

test('sans source d’audience : pas de vue « pages à élaguer » ; GA4 sans la source : pas de visites IA', async () => {
  const server = await startFixture();
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const bare = await new Crawler(base + '/', { concurrency: 3 }).start();
    assert.equal(bare.meta.prune, undefined);
    assert.ok(bare.pages.every((p) => !p.prune));
    const R = await new Crawler(base + '/', toCrawlerOptions({ ga4Csv: 'Page path,Sessions\n/,50\n/cours,40\n', concurrency: 3 })).start();
    assert.equal(R.meta.ga4.ai, undefined);
    assert.deepEqual(R.pages.find((p) => p.url === base + '/cours').ga4, { sessions: 40, views: 0, users: 0, engaged: 0 });
    assert.deepEqual(R.meta.prune.sources, { gsc: false, ga4: true, ai: false });
    assert.deepEqual(R.pages.find((p) => p.url === base + '/cours').prune, { verdict: 'keep', reason: 'traffic' }); // pas de donnée d'engagement : non jugé
  } finally {
    server.close();
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Crawler } from '../src/crawler.mjs';

function serve(routes) {
  const server = http.createServer((req, res) => {
    const r = routes(new URL(req.url, 'http://x'), req, res);
    if (!r) return;
    const [status, type, body, headers = {}] = r;
    res.writeHead(status, { 'content-type': type, ...headers });
    res.end(body);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })));
}

const html = (head, body = '') =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Test page</title>${head}</head><body><h1>Test</h1><p>${'word '.repeat(60)}</p>${body}</body></html>`;

test('noindex-canonical-conflict: flags noindex combined with a cross-page canonical only', async () => {
  let baseUrl = '';
  const { server, base } = await serve((u) => {
    if (u.pathname === '/robots.txt') return [200, 'text/plain', 'User-agent: *\nAllow: /\n'];
    if (u.pathname === '/') {
      return [
        200,
        'text/html',
        html(
          `<link rel="canonical" href="${baseUrl}/">`,
          `<a href="/target">t</a> <a href="/conflict-meta">cm</a> <a href="/conflict-header">ch</a> <a href="/noindex-self">ns</a> <a href="/noindex-only">no</a> <a href="/canonical-only">co</a>`,
        ),
      ];
    }
    if (u.pathname === '/target') return [200, 'text/html', html(`<link rel="canonical" href="${baseUrl}/target">`)];
    if (u.pathname === '/conflict-meta') {
      return [200, 'text/html', html(`<meta name="robots" content="noindex, follow"><link rel="canonical" href="${baseUrl}/target">`)];
    }
    if (u.pathname === '/conflict-header') {
      return [200, 'text/html', html(`<link rel="canonical" href="${baseUrl}/target">`), { 'x-robots-tag': 'noindex, nofollow' }];
    }
    if (u.pathname === '/noindex-self') {
      return [200, 'text/html', html(`<meta name="robots" content="noindex"><link rel="canonical" href="${baseUrl}/noindex-self">`)];
    }
    if (u.pathname === '/noindex-only') {
      return [200, 'text/html', html('<meta name="robots" content="noindex">')];
    }
    if (u.pathname === '/canonical-only') {
      return [200, 'text/html', html(`<link rel="canonical" href="${baseUrl}/target">`)];
    }
    return [404, 'text/html', 'not found'];
  });
  baseUrl = base;
  try {
    const R = await new Crawler(base + '/', { maxPages: 20, concurrency: 2, useSitemaps: false }).start();
    const issue = R.issues.find((i) => i.id === 'noindex-canonical-conflict');
    assert.ok(issue, 'noindex-canonical-conflict issue should be reported');
    assert.equal(issue.severity, 'warning');
    assert.equal(issue.category, 'directives');
    assert.deepEqual(
      issue.items.map((it) => new URL(it.url).pathname).sort(),
      ['/conflict-header', '/conflict-meta'],
    );
    assert.ok(issue.items.every((it) => it.detail === `→ ${base}/target`));
  } finally {
    server.close();
  }
});

test('robots-blocked-noindex: flags pages disallowed in robots.txt that also serve noindex (report mode)', async () => {
  const { server, base } = await serve((u) => {
    if (u.pathname === '/robots.txt') return [200, 'text/plain', 'User-agent: *\nDisallow: /private/\n'];
    if (u.pathname === '/') {
      return [
        200,
        'text/html',
        html(
          '',
          '<a href="/private/meta">pm</a> <a href="/private/header">ph</a> <a href="/private/ok">po</a> <a href="/public-noindex">pn</a>',
        ),
      ];
    }
    if (u.pathname === '/private/meta') return [200, 'text/html', html('<meta name="robots" content="noindex, nofollow">')];
    if (u.pathname === '/private/header') return [200, 'text/html', html(''), { 'x-robots-tag': 'noindex' }];
    if (u.pathname === '/private/ok') return [200, 'text/html', html('')];
    if (u.pathname === '/public-noindex') return [200, 'text/html', html('<meta name="robots" content="noindex">')];
    return [404, 'text/html', 'not found'];
  });
  try {
    const R = await new Crawler(base + '/', { maxPages: 20, concurrency: 2, useSitemaps: false, robotsMode: 'report' }).start();
    const issue = R.issues.find((i) => i.id === 'robots-blocked-noindex');
    assert.ok(issue, 'robots-blocked-noindex issue should be reported');
    assert.equal(issue.severity, 'warning');
    assert.equal(issue.category, 'directives');
    assert.deepEqual(
      issue.items.map((it) => new URL(it.url).pathname).sort(),
      ['/private/header', '/private/meta'],
    );
  } finally {
    server.close();
  }
});

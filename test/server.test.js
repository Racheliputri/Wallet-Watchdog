import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createServer, renderMarkdown } from '../src/server.js';

test('renderMarkdown converts headings, tables, lists and links', () => {
  const html = renderMarkdown(
    '# Title\n\n## Section\n\n- **bold item** and `code`\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n[link](https://example.com)\n\n---\n\nplain text',
  );
  assert.ok(html.includes('<h1>Title</h1>'));
  assert.ok(html.includes('<h2>Section</h2>'));
  assert.ok(html.includes('<strong>bold item</strong>'));
  assert.ok(html.includes('<code>code</code>'));
  assert.ok(html.includes('<table>'));
  assert.ok(html.includes('<td>1</td>'));
  assert.ok(html.includes('<a href="https://example.com"'));
  assert.ok(html.includes('<hr>'));
});

test('renderMarkdown escapes raw HTML', () => {
  const html = renderMarkdown('<script>alert(1)</script>');
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
});

test('server serves dashboard and JSON APIs', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'watchdog-server-'));
  let server;
  t.after(async () => {
    if (server) await server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });
  const briefsDir = path.join(tmp, 'briefs');
  await fs.mkdir(briefsDir, { recursive: true });
  await fs.writeFile(
    path.join(briefsDir, '2026-12-08-Demo1111.md'),
    '# Wallet Watchdog Brief — Demo...1111\n\n- **Total Value (USD):** $1,685.99\n',
  );
  await fs.writeFile(
    path.join(briefsDir, 'index.json'),
    JSON.stringify([
      { id: '2026-12-08-Demo1111', filename: '2026-12-08-Demo1111.md', walletShort: 'Demo1111', date: '2026-12-08' },
    ]),
  );
  await fs.writeFile(path.join(tmp, 'alerts.json'), JSON.stringify([
    { type: 'holding_move', severity: 'warning', message: 'JUP moved -5.71%', at: '2026-12-08T09:23:54.000Z' },
  ]));

  server = createServer({ dataDir: tmp });
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  const home = await fetch(`${base}/`);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /Wallet Watchdog/);

  const briefsRes = await fetch(`${base}/api/briefs`);
  assert.equal(briefsRes.status, 200);
  const briefs = await briefsRes.json();
  assert.equal(briefs.briefs.length, 1);
  assert.equal(briefs.briefs[0].filename, '2026-12-08-Demo1111.md');

  const one = await fetch(`${base}/api/briefs/2026-12-08-Demo1111.md`);
  assert.equal(one.status, 200);
  const oneJson = await one.json();
  assert.ok(oneJson.html.includes('<h1>Wallet Watchdog Brief'));

  const missing = await fetch(`${base}/api/briefs/nope.md`);
  assert.equal(missing.status, 404);

  const traversal = await fetch(`${base}/api/briefs/..%2F..%2Fpackage.json`);
  assert.ok([400, 404].includes(traversal.status));

  const state = await fetch(`${base}/api/state`);
  assert.equal(state.status, 200);
  const stateJson = await state.json();
  assert.equal(stateJson.latestBrief.filename, '2026-12-08-Demo1111.md');
  assert.equal(stateJson.alerts.length, 1);

  const nope = await fetch(`${base}/no-such-page`);
  assert.equal(nope.status, 404);
});

import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadAlerts, loadBriefIndex, loadState } from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.md': 'text/markdown; charset=utf-8',
};

const BRIEF_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;

/** Escape raw HTML so brief Markdown cannot inject markup. */
export function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** Inline Markdown: code, links, bold. Input must already be HTML-escaped. */
function renderInline(escaped) {
  return escaped
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}

/**
 * Minimal Markdown -> HTML for brief files: headings, tables, lists,
 * paragraphs, bold, code, links, horizontal rules. No dependencies.
 */
export function renderMarkdown(markdown) {
  const lines = String(markdown ?? '').split('\n');
  const out = [];
  let i = 0;

  const flushParagraph = (buffer) => {
    if (buffer.length > 0) {
      out.push(`<p>${renderInline(escapeHtml(buffer.join(' ')))}</p>`);
      buffer.length = 0;
    }
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed === '') {
      i += 1;
      continue;
    }
    if (trimmed === '---') {
      out.push('<hr>');
      i += 1;
      continue;
    }
    const heading = trimmed.match(/^(#{1,3})\s+(.*)$/);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${renderInline(escapeHtml(heading[2]))}</h${level}>`);
      i += 1;
      continue;
    }
    // Table: header row + separator row + body rows.
    if (
      trimmed.startsWith('|') &&
      i + 1 < lines.length &&
      /^\|[\s:|-]+\|$/.test(lines[i + 1].trim())
    ) {
      const splitRow = (row) =>
        row.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const headerCells = splitRow(trimmed);
      out.push('<table><thead><tr>');
      for (const cell of headerCells) {
        out.push(`<th>${renderInline(escapeHtml(cell))}</th>`);
      }
      out.push('</tr></thead><tbody>');
      i += 2;
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        out.push('<tr>');
        for (const cell of splitRow(lines[i])) {
          out.push(`<td>${renderInline(escapeHtml(cell))}</td>`);
        }
        out.push('</tr>');
        i += 1;
      }
      out.push('</tbody></table>');
      continue;
    }
    if (trimmed.startsWith('- ')) {
      out.push('<ul>');
      while (i < lines.length && lines[i].trim().startsWith('- ')) {
        out.push(`<li>${renderInline(escapeHtml(lines[i].trim().slice(2)))}</li>`);
        i += 1;
      }
      out.push('</ul>');
      continue;
    }
    const buffer = [trimmed];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !lines[i].trim().startsWith('#') &&
      !lines[i].trim().startsWith('- ') &&
      !lines[i].trim().startsWith('|') &&
      lines[i].trim() !== '---'
    ) {
      buffer.push(lines[i].trim());
      i += 1;
    }
    flushParagraph(buffer);
  }

  return out.join('\n');
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

function sendText(res, status, body, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'content-type': contentType });
  res.end(body);
}

async function serveStaticFile(res, publicDir, requestPath) {
  const safePath = requestPath === '/' ? 'index.html' : requestPath.replace(/^\/+/, '');
  const resolved = path.resolve(publicDir, safePath);
  if (!resolved.startsWith(path.resolve(publicDir) + path.sep) && resolved !== path.resolve(publicDir, 'index.html')) {
    sendText(res, 403, 'Forbidden');
    return;
  }
  try {
    const body = await fs.readFile(resolved);
    const ext = path.extname(resolved).toLowerCase();
    sendText(res, 200, body, CONTENT_TYPES[ext] ?? 'application/octet-stream');
  } catch {
    sendText(res, 404, 'Not found');
  }
}

/**
 * Create the dashboard HTTP server (no framework, Node built-ins only).
 * @param {{ dataDir?: string, publicDir?: string }} [options]
 */
export function createServer(options = {}) {
  const dataDir = options.dataDir ?? './data';
  const publicDir = options.publicDir ?? PUBLIC_DIR;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const pathname = url.pathname;

      if (req.method !== 'GET') {
        sendText(res, 405, 'Method not allowed');
        return;
      }

      if (pathname === '/api/briefs') {
        const index = await loadBriefIndex(dataDir);
        sendJson(res, 200, { briefs: index });
        return;
      }

      if (pathname.startsWith('/api/briefs/')) {
        const name = decodeURIComponent(pathname.slice('/api/briefs/'.length));
        if (!BRIEF_NAME_RE.test(name)) {
          sendJson(res, 400, { error: 'Invalid brief name' });
          return;
        }
        const briefsDir = path.resolve(dataDir, 'briefs');
        const filePath = path.resolve(briefsDir, name);
        if (!filePath.startsWith(briefsDir + path.sep)) {
          sendJson(res, 400, { error: 'Invalid brief name' });
          return;
        }
        try {
          const markdown = await fs.readFile(filePath, 'utf8');
          sendJson(res, 200, { filename: name, markdown, html: renderMarkdown(markdown) });
        } catch {
          sendJson(res, 404, { error: 'Brief not found' });
        }
        return;
      }

      if (pathname === '/api/state') {
        const [state, alerts, briefs] = await Promise.all([
          loadState(dataDir),
          loadAlerts(dataDir),
          loadBriefIndex(dataDir),
        ]);
        sendJson(res, 200, {
          state,
          alerts: Array.isArray(alerts) ? alerts.slice(-20) : [],
          briefs,
          latestBrief: briefs[0] ?? null,
        });
        return;
      }

      if (pathname === '/' || pathname.startsWith('/public/')) {
        await serveStaticFile(res, publicDir, pathname === '/' ? '/' : pathname.slice('/public/'.length));
        return;
      }

      sendText(res, 404, 'Not found');
    } catch (err) {
      sendJson(res, 500, { error: err?.message ?? 'Internal error' });
    }
  });

  return server;
}

export async function main(argv = process.argv.slice(2)) {
  // Config is loaded lazily (and only here) so importing this module for
  // tests never throws on a missing WATCH_WALLETS. The dashboard itself
  // does not need watched wallets configured.
  let port = 3000;
  let dataDir = './data';
  try {
    const mod = await import('./config.js');
    port = Number(mod.default?.port ?? 3000);
    dataDir = mod.default?.dataDir ?? './data';
  } catch {
    // Fall back to defaults when no usable .env/config exists.
    // Still honour plain PORT / DATA_DIR env vars for the dashboard.
    const envPort = Number(process.env.PORT);
    if (Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535) {
      port = envPort;
    }
    if (process.env.DATA_DIR && process.env.DATA_DIR.trim() !== '') {
      dataDir = process.env.DATA_DIR;
    }
  }
  const server = createServer({ dataDir });
  await new Promise((resolve) => server.listen(port, resolve));
  // eslint-disable-next-line no-console
  console.log(`Wallet Watchdog dashboard: http://localhost:${port}`);
  return server;
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error(err);
    process.exit(1);
  });
}

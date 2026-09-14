import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeSession, fetchListings, Yad2Error } from './src/yad2-client.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4173);
const CITY_CODES = { 'קרית מוצקין': 8200, 'קרית ביאליק': 9500 };
let syncActive = false;
// A sync answers only when the whole run is over, minutes later, so the phase it has reached is
// held here in the meantime and polled for separately. Without it the status bar has nothing to
// show but the previous run's result, which by then describes nothing that is happening.
let syncProgress = null;
const IDLE_PROGRESS = { active: false };

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

const json = (response, status, payload) => {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(payload));
};

async function readBody(request) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 100_000) throw new Error('הבקשה גדולה מדי');
  }
  return body ? JSON.parse(body) : {};
}

function trackProgress(event) {
  const now = new Date().toISOString();
  const next = {
    phase: String(event.phase || ''),
    city: event.city ? String(event.city) : null,
    done: Number(event.done) || 0,
    total: Number(event.total) || 0,
  };
  // `changedAt` moves only when the run itself moved. That is what lets the app tell a phase that
  // is merely slow — a page load, the pause after a captcha — from one that stopped answering.
  const moved = !syncProgress || Object.keys(next).some((key) => next[key] !== syncProgress[key]);
  syncProgress = {
    active: true,
    ...next,
    startedAt: syncProgress?.startedAt || now,
    changedAt: moved ? now : syncProgress.changedAt,
  };
}

async function syncListings(filters, knownIds, hashedIds) {
  if (syncActive) throw new Yad2Error('סנכרון אחר עדיין מתבצע', 'sync_in_progress', 409);
  syncActive = true;
  syncProgress = null;
  // Marked active before anything has been reported, so a poll landing in that gap is answered
  // with "running, no phase yet" rather than with "no sync at all". No phase is named until the
  // run names one — the app shows the clock alone until then.
  trackProgress({ phase: '' });
  try {
    return await fetchListings(filters, CITY_CODES, knownIds, hashedIds, trackProgress);
  } finally {
    syncActive = false;
    syncProgress = null;
  }
}

function validFilters(value) {
  if (!value || !Array.isArray(value.cities) || value.cities.length < 1) return false;
  if (!value.cities.every((city) => CITY_CODES[city])) return false;
  const minPrice = Number(value.minPrice);
  const maxPrice = Number(value.maxPrice);
  const minRooms = Number(value.minRooms);
  return Number.isFinite(minPrice) && Number.isFinite(maxPrice) && minPrice < maxPrice
    && [3, 3.5, 4].includes(minRooms);
}

async function handleSync(request, response) {
  try {
    const body = await readBody(request);
    if (!validFilters(body.filters)) {
      json(response, 400, { error: 'הסינון שנשלח אינו תקין' });
      return;
    }
    const filters = {
      cities: body.filters.cities,
      minPrice: Number(body.filters.minPrice),
      maxPrice: Number(body.filters.maxPrice),
      minRooms: Number(body.filters.minRooms),
    };
    const knownIds = Array.isArray(body.knownIds) ? body.knownIds.slice(0, 5000).map(String) : [];
    const hashedIds = Array.isArray(body.hashedIds) ? body.hashedIds.slice(0, 5000).map(String) : [];
    const syncResult = await syncListings(filters, knownIds, hashedIds);
    json(response, 200, {
      syncedAt: new Date().toISOString(),
      listings: syncResult.listings,
      complete: syncResult.complete,
      total: syncResult.total,
      perCity: syncResult.perCity,
      detailsMissing: syncResult.detailsMissing,
      detailsFilled: syncResult.detailsFilled,
      detailsThrottled: syncResult.detailsThrottled,
      coversMissing: syncResult.coversMissing,
      coversHashed: syncResult.coversHashed,
    });
  } catch (error) {
    json(response, error instanceof Yad2Error ? error.status : 502, {
      error: error instanceof Error ? error.message : 'החיבור ל־yad2 נכשל',
      code: error instanceof Yad2Error ? error.code : 'sync_failed',
      syncedAt: new Date().toISOString(),
    });
  }
}

async function serveStatic(request, response, pathname) {
  let relativePath = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  let filePath = path.resolve(ROOT, relativePath);
  if (!filePath.startsWith(`${ROOT}${path.sep}`) && filePath !== ROOT) {
    response.writeHead(403);
    response.end('Forbidden');
    return;
  }
  try {
    if ((await stat(filePath)).isDirectory()) filePath = path.join(filePath, 'index.html');
    const content = await readFile(filePath);
    response.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': filePath.endsWith('index.html') ? 'no-cache' : 'public, max-age=300',
    });
    response.end(content);
  } catch {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('לא נמצא');
  }
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
  if (request.method === 'POST' && url.pathname === '/api/sync') {
    await handleSync(request, response);
    return;
  }
  if (request.method === 'GET' && url.pathname === '/api/sync/progress') {
    json(response, 200, syncProgress || IDLE_PROGRESS);
    return;
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD, POST' });
    response.end();
    return;
  }
  await serveStatic(request, response, url.pathname);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`yad2 watchlist running at http://127.0.0.1:${PORT}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await closeSession();
    server.close(() => process.exit(0));
  });
}

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INITIAL_LISTINGS } from './src/data.js';
import { closeSession, fetchListings, Yad2Error } from './src/yad2-client.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4173);
const LIVE_MODE = process.argv.includes('--live') || process.env.YAD2_SYNC_MODE === 'live';
const CITY_CODES = { 'קרית מוצקין': 8200, 'קרית ביאליק': 9500 };
let liveSyncActive = false;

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

const demoNewListing = {
  id: 'yad2-108041',
  address: 'קדיש לוז 12',
  city: 'קרית מוצקין',
  price: 1_185_000,
  rooms: 4,
  sqm: 96,
  floor: '3 מתוך 5',
  elevator: true,
  parking: 'חניה אחת',
  balcony: 'מרפסת שמש',
  houseCommittee: 185,
  description: 'דירה נעימה ומוארת, סלון רחב ומרפסת לכיוון מערב. בניין מסודר עם מעלית וחניה רשומה.',
  images: INITIAL_LISTINGS[0].images.slice().reverse(),
  publishedAt: '2026-08-13T08:40:00.000Z',
  link: 'https://www.yad2.co.il/realestate/item/yad2-108041',
};

const syncShape = (listing) => {
  const {
    status, firstSeenAt, lastUpdatedAt, lastSeenAt, priceHistory,
    priceChangePending, previousPrice, goneAt, ...remote
  } = listing;
  return remote;
};

function demoListings(cycle, filters) {
  const active = INITIAL_LISTINGS.filter((item) => item.status !== 'gone').map(syncShape);
  const phase = ((Number(cycle) || 1) - 1) % 3;
  let listings = [...active];

  if (phase === 0) {
    listings = listings.map((item) => item.id === 'yad2-103655' ? { ...item, price: 1_060_000 } : item);
    listings.push(demoNewListing);
  }
  if (phase === 1) {
    listings = listings
      .filter((item) => item.id !== 'yad2-101462')
      .map((item) => item.id === 'yad2-103655' ? { ...item, price: 1_060_000 } : item);
    listings.push(demoNewListing, syncShape(INITIAL_LISTINGS.find((item) => item.id === 'yad2-102193')));
  }
  if (phase === 2) {
    listings = listings.filter((item) => item.id !== 'yad2-105117');
    listings.push(demoNewListing, syncShape(INITIAL_LISTINGS.find((item) => item.id === 'yad2-102193')));
  }

  return listings.filter((item) =>
    filters.cities.includes(item.city)
    && item.price >= filters.minPrice
    && item.price <= filters.maxPrice
    && item.rooms >= filters.minRooms);
}

async function liveListings(filters, knownIds, hashedIds) {
  if (liveSyncActive) throw new Yad2Error('סנכרון אחר עדיין מתבצע', 'sync_in_progress', 409);
  liveSyncActive = true;
  try {
    return await fetchListings(filters, CITY_CODES, knownIds, hashedIds);
  } finally {
    liveSyncActive = false;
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
    const syncResult = LIVE_MODE
      ? await liveListings(filters, knownIds, hashedIds)
      : { listings: demoListings(body.demoCycle, filters), complete: true, total: 0 };
    json(response, 200, {
      source: LIVE_MODE ? 'live' : 'demo',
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
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD, POST' });
    response.end();
    return;
  }
  await serveStatic(request, response, url.pathname);
});

server.listen(PORT, '127.0.0.1', () => {
  const mode = LIVE_MODE ? 'live yad2' : 'demo';
  console.log(`yad2 watchlist running at http://127.0.0.1:${PORT} (${mode} mode)`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await closeSession();
    server.close(() => process.exit(0));
  });
}

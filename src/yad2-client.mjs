import path from 'node:path';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { DETAILS_VERSION } from './data.js';

// yad2 sits behind Radware Bot Manager. Plain Node fetch — even with a copied cookie jar —
// is answered with a JS challenge instead of JSON, so every live call is made from inside a
// real browser page: the challenge script hooks window.fetch and signs same-site requests.
// The search page itself stays on the Radware loader under automation, but the signed
// XHR path keeps working, which is all the feed needs.
const PRIME_URL = 'https://www.yad2.co.il/realestate/forsale';
const FEED_URL = 'https://gw.yad2.co.il/realestate-feed/forsale/feed';
const ITEM_URL = 'https://www.yad2.co.il/realestate/item';
// The feed carries no dates, description or amenities, so those come from each ad's own
// page, which embeds the full record as __NEXT_DATA__. That is one request per ad, but each
// ad is only ever looked up once: what is read is written to the cache below the moment it
// arrives. A sync therefore works through every ad still missing details, which is slow the
// first time over a long list and free on every run after it.
const DETAIL_CONCURRENCY = 2;
const MAX_CONSECUTIVE_DETAIL_FAILURES = 10;
// Cover photos come from the image CDN, which is not behind the bot manager: they are plain
// downloads that neither need pacing nor risk flagging the profile.
const COVER_HASH_CONCURRENCY = 4;
const LAUNCH_TIMEOUT_MS = 45_000;
const PROFILE_DIR = path.resolve('.runtime/yad2-profile');
// Buckets that hold real ads. kingOfTheHar/trio/booster/leadingBroker are agency promos.
const LISTING_BUCKETS = ['private', 'agency', 'yad1', 'platinum'];
const REGION_ID = 5;
const MAX_PAGES = 25;
const REQUEST_GAP_MS = 900;
const PRIME_SETTLE_MS = 4000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A sync runs for minutes and does all of it out of sight: the browser is parked offscreen and
// the ad pages are read one at a time behind a request gap. Which phase it has reached is
// reported through here, so the caller can say what is happening instead of leaving the previous
// run's result on screen with no way to tell a slow sync from a stuck one. Only one sync runs at
// a time — see `syncActive` in server.mjs — so a single handler covers the whole run.
let progressHandler = null;

function report(phase, detail) {
  if (!progressHandler) return;
  try {
    progressHandler({ phase, ...detail });
  } catch { /* progress is a courtesy; a listener that throws must not fail the sync */ }
}

// An ad's description, date, amenities and cover photo are fixed once it is posted — only the
// price moves, and that rides along with the feed. They are therefore a property of the ad and
// not of whoever is looking at it, so they are kept here rather than only in the caller's
// storage: a browser profile that was cleared, or a run cut short before the caller's single
// save at the end, would otherwise send the whole list back through yad2 for facts already
// read. Written as each one arrives, so an interrupted sync loses nothing.
//
// Entries are keyed by token and never expire. Ads that leave yad2 leave their entry behind,
// which costs about a kilobyte each and saves nothing to prune.
const CACHE_FILE = path.resolve('.runtime/yad2-details.json');
const CACHE_FLUSH_EVERY = 20;
let cache = null;
let cacheDirty = false;
let cacheWrites = 0;

async function loadCache() {
  if (cache) return cache;
  try {
    const parsed = JSON.parse(await readFile(CACHE_FILE, 'utf8'));
    cache = parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    // No cache yet, or one left unreadable by a kill mid-write. Either way the run just
    // refills it; a lost cache costs time, never correctness.
    cache = {};
  }
  return cache;
}

async function saveCache() {
  if (!cacheDirty || !cache) return;
  cacheDirty = false;
  cacheWrites = 0;
  try {
    await mkdir(path.dirname(CACHE_FILE), { recursive: true });
    await writeFile(CACHE_FILE, JSON.stringify(cache));
  } catch { /* the cache is an optimisation; a failed write only costs a later re-fetch */ }
}

// Flushed in batches rather than per ad: the file is rewritten whole, and at one write per ad
// page that would cost more than the request it is saving.
async function remember(id, patch) {
  const store = await loadCache();
  store[id] = { ...store[id], ...patch };
  cacheDirty = true;
  cacheWrites += 1;
  if (cacheWrites >= CACHE_FLUSH_EVERY) await saveCache();
}

export class Yad2Error extends Error {
  constructor(message, code = 'sync_failed', status = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const numberFrom = (value) => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/[^\d.]/g, '');
  return normalized ? Number(normalized) : null;
};

// The feed hands out the bare image path, which the CDN serves at 640x480, and that is what is
// stored: a size baked in here would be the wrong one on some other screen, and it is the app
// that knows how large it is drawing the photo. It asks the CDN for the size it needs at render
// time, from this same path.
const imageUrls = (value) => {
  const values = Array.isArray(value) ? value : value ? [value] : [];
  return values.filter((item) => typeof item === 'string' && /^https?:\/\//.test(item));
};

export function normalizeFeedItem(item) {
  const token = item?.token;
  const city = item?.address?.city?.text;
  const street = item?.address?.street?.text;
  const houseNumber = item?.address?.house?.number;
  const neighborhood = item?.address?.neighborhood?.text;
  const address = [street, houseNumber]
    .filter((value) => value !== undefined && value !== null && value !== '')
    .join(' ') || neighborhood || city;
  const price = numberFrom(item?.price);
  const rooms = numberFrom(item?.additionalDetails?.roomsCount);
  const sqm = numberFrom(item?.additionalDetails?.squareMeter ?? item?.metaData?.squareMeterBuild);
  if (!token || !city || !address || !price || !rooms || !sqm) return null;
  const floor = item?.address?.house?.floor;
  const images = imageUrls([item?.metaData?.coverImage, ...(item?.metaData?.images || [])]);
  // Highlights such as "3 כיווני אוויר" ride along with the feed, so they cost no extra call.
  const tags = (Array.isArray(item?.tags) ? item.tags : [])
    .map((tag) => tag?.name)
    .filter((name) => typeof name === 'string' && name);
  // Agency ads name their office here; private ads carry no customer block at all, which is
  // what marks them as sold directly by the owner.
  const agencyName = item?.customer?.agencyName;
  // yad2's own label for the kind of property — "דירה", "דירת גן", "בית פרטי/ קוטג'". It rides
  // along with the feed, and the row's middle line is built from it. The neighborhood is dropped
  // when the ad had no street to name and the address already fell back to it, so that the line
  // never says the same place twice.
  const propertyType = item?.additionalDetails?.property?.text;
  return {
    id: String(token),
    tags,
    adType: typeof item?.adType === 'string' ? item.adType : null,
    agency: typeof agencyName === 'string' && agencyName ? agencyName : null,
    propertyType: typeof propertyType === 'string' && propertyType ? propertyType : null,
    neighborhood: typeof neighborhood === 'string' && neighborhood && neighborhood !== address
      ? neighborhood
      : null,
    address: String(address),
    city: String(city),
    price,
    rooms,
    sqm,
    floor: floor === undefined || floor === null ? 'לא צוין' : String(floor),
    images: [...new Set(images)],
    link: `https://www.yad2.co.il/realestate/item/${encodeURIComponent(token)}`,
  };
}

let session = null;
let opening = null;
let fallbackProfileDir = null;

// The browser is a window on the user's desktop and can be closed by hand at any moment,
// including in the middle of a sync. Playwright then answers every later call with one of
// these, which has to be read as "open a new one" rather than reported as a failed sync: the
// user closed a window, and nothing about that says the sync cannot go on.
const CLOSED_BY_HAND = /has been closed|Target closed|Browser closed|Target crashed|Session closed/i;
const closedByHand = (error) => CLOSED_BY_HAND.test(String(error?.message || error));

// A crashed or force-killed server leaves the browser running and holding the profile lock,
// which would otherwise make every later sync fail. The leftovers are identifiable by the
// profile path, so only this project's browsers are ever touched.
async function clearStaleProfileLock() {
  await rm(path.join(PROFILE_DIR, 'lockfile'), { force: true }).catch(() => {});
  await rm(path.join(PROFILE_DIR, 'SingletonLock'), { force: true }).catch(() => {});
}

async function launchContext() {
  // Headless is served a captcha, so the browser must be a real headful one. It is parked
  // far offscreen instead of minimized, because minimized windows get timer-throttled and
  // the challenge script then takes too long to arm itself.
  const options = {
    headless: false,
    locale: 'he-IL',
    viewport: { width: 1440, height: 900 },
    // A profile still held by a browser that outlived an earlier run makes the launch block
    // rather than fail, which would hang the sync with nothing logged. The cap turns that
    // into an error the retries below can act on.
    timeout: LAUNCH_TIMEOUT_MS,
    args: ['--disable-blink-features=AutomationControlled', '--window-position=-2400,0'],
  };
  // Chrome and Edge are tried first; the bundled chromium is only a fallback and is usually
  // the one that is missing, so its failure must not be the error the user is shown.
  const attempts = [{ ...options, channel: 'chrome' }, { ...options, channel: 'msedge' }, options];
  let firstError = null;

  const tryAll = async (dir) => {
    for (const attempt of attempts) {
      try {
        return await chromium.launchPersistentContext(dir, attempt);
      } catch (error) {
        if (!firstError) firstError = error;
      }
    }
    return null;
  };

  const shared = await tryAll(PROFILE_DIR);
  if (shared) return shared;

  await clearStaleProfileLock();
  const retried = await tryAll(PROFILE_DIR);
  if (retried) return retried;

  // The shared profile is genuinely occupied, so this run gets one of its own instead of
  // failing. It costs a fresh bot-manager challenge and nothing else.
  const fallbackDir = `${PROFILE_DIR}-${process.pid}`;
  console.log(`[yad2] shared browser profile is in use — running with ${path.basename(fallbackDir)}`);
  const fallback = await tryAll(fallbackDir);
  if (fallback) {
    fallbackProfileDir = fallbackDir;
    return fallback;
  }

  throw new Yad2Error(
    `לא ניתן להפעיל דפדפן לסנכרון (Chrome/Edge). ${firstError?.message || ''}`.trim(),
    'browser_unavailable',
    500,
  );
}

// A per-run profile is disposable; leaving it behind would litter .runtime on every crash.
// Called on the way into a launch as well as on the way out of one, because a browser closed
// by hand takes its session away before anything gets the chance to tidy up after it.
async function clearFallbackProfile() {
  if (!fallbackProfileDir) return;
  const dir = fallbackProfileDir;
  fallbackProfileDir = null;
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}

// `expected` is what guards the concurrent case: several workers are usually in flight when the
// window goes away, and a worker still holding the error from the old browser must not tear down
// the replacement another worker has already opened.
async function dropSession(expected = session) {
  if (!session || session !== expected) return;
  const dead = session;
  session = null;
  await dead.context.close().catch(() => {});
  await clearFallbackProfile();
}

async function openSession() {
  if (session && !session.page.isClosed()) return session;
  // A closed window is noticed by every worker at once, and each of them arrives here. They
  // wait on one launch rather than opening a browser apiece.
  if (!opening) {
    opening = (async () => {
      report('browser');
      await dropSession();
      await clearFallbackProfile();
      const context = await launchContext();
      try {
        const page = context.pages()[0] || await context.newPage();
        // Being told the moment the window goes matters for the calls that are not themselves
        // in flight: without this the next one would be handed a context that answers nothing.
        context.on('close', () => { if (session?.context === context) session = null; });
        await primeSession(page);
        session = { context, page };
        return session;
      } catch (error) {
        // Closed while it was still loading yad2, so it never became the session and there is
        // nothing holding it. Left open it would keep the profile locked against the reopen.
        await context.close().catch(() => {});
        throw error;
      }
    })().finally(() => { opening = null; });
  }
  return opening;
}

async function primeSession(page) {
  report('prime');
  await page.goto(PRIME_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await sleep(PRIME_SETTLE_MS);
}

// Every call routed through here is a read, so re-running it against a fresh browser is safe.
// One reopen per call is enough: a second closure in the same call is a user closing the window
// repeatedly, and that is worth an error rather than a loop.
async function onPage(run) {
  for (let attempt = 0; ; attempt += 1) {
    let current = null;
    try {
      // Opening is inside the retry because the window can just as well be closed during the
      // priming load, which is the one moment a sync has a browser but no session yet.
      current = await openSession();
      return await run(current.page);
    } catch (error) {
      if (attempt || !closedByHand(error)) throw error;
      console.log('[yad2] the sync browser was closed — opening a new one');
      // Only ever the session this call was using: a failure in opening has already cleaned up
      // after itself, and dropping "whatever is there" would take a replacement with it.
      if (current) await dropSession(current);
    }
  }
}

// Pulling many ad pages gets the profile's bot-manager cookies flagged, after which every
// ad page answers with a captcha. Dropping those cookies and re-priming earns a clean set
// and the pages load again, so a flagged run recovers instead of degrading for good.
async function resetSession() {
  if (!session) return;
  report('recover');
  await session.context.clearCookies().catch(() => {});
  await onPage(primeSession);
}

export async function closeSession() {
  await dropSession();
}

// The challenge wrapper rejects (rather than resolves) once a request 404s, so a failed
// call is retried once against a freshly primed page before it is treated as an error.
async function fetchJson(url) {
  const read = () => onPage((page) => page.evaluate(async (target) => {
    try {
      const response = await fetch(target, { headers: { accept: 'application/json' }, credentials: 'include' });
      const text = await response.text();
      try {
        return { status: response.status, payload: JSON.parse(text) };
      } catch {
        return { status: response.status, body: text.slice(0, 200) };
      }
    } catch (error) {
      return { status: -1, body: String(error).slice(0, 200) };
    }
  }, url));

  let result = await read();
  if (result.status === -1) {
    await onPage(primeSession);
    result = await read();
  }
  if (result.status === -1) {
    throw new Yad2Error('הדפדפן לא הצליח לפנות ל־yad2. ייתכן שהחיבור נותק.', 'browser_fetch_failed');
  }
  if (result.status === 429 || /Captcha|SSJSConnectorObj/i.test(result.body || '')) {
    throw new Yad2Error('yad2 חסם זמנית את הבקשה. מומלץ להמתין מעט ולנסות שוב.', 'rate_limited', 429);
  }
  if (!result.payload) {
    throw new Yad2Error(`yad2 החזיר תגובה שאינה JSON (${result.status})`, 'invalid_feed');
  }
  if (result.status !== 200 || result.payload.message !== 'OK') {
    const detail = typeof result.payload.message === 'string' ? `: ${result.payload.message}` : '';
    throw new Yad2Error(`yad2 החזיר שגיאה ${result.status}${detail}`, 'feed_failed');
  }
  return result.payload.data || {};
}

// Only flags whose meaning is unambiguous are labelled. Keys such as includeTornado or
// isAssetExclusive are left out rather than guessed at and shown to the reader wrongly.
const FEATURE_LABELS = {
  includeAirconditioner: 'מיזוג',
  includeBoiler: 'דוד שמש',
  includeSecurityRoom: 'ממ״ד',
  includeBuildingShelter: 'מקלט בבניין',
  includeWarehouse: 'מחסן',
  includeFurniture: 'ריהוט',
  includeBars: 'סורגים',
  isRenovated: 'משופצת',
  isImmediateEntrance: 'כניסה מיידית',
  isHandicapped: 'גישה לנכים',
};

const countText = (count, singular, plural) => {
  if (!Number.isFinite(count) || count < 1) return null;
  if (count === 1) return singular;
  return `${count} ${plural}`;
};

// yad2 exposes no house-committee figure on for-sale ads, so that fact stays unset.
export function detailsFromItem(item) {
  if (!item) return null;
  const extras = item.inProperty || {};
  const more = item.additionalDetails || {};
  // Stamped even when the ad fills in almost nothing, so that an ad with no description or
  // amenities counts as done and is never looked up again.
  const details = { detailsSyncedAt: new Date().toISOString(), detailsVersion: DETAILS_VERSION };

  const created = item.dates?.createdAt;
  if (typeof created === 'string' && created) details.publishedAt = new Date(created).toISOString();

  const description = item.metaData?.description;
  if (typeof description === 'string' && description.trim()) details.description = description.trim();

  if (typeof extras.includeElevator === 'boolean') details.elevator = extras.includeElevator;

  const parkingSpaces = Number(more.parkingSpacesCount);
  if (parkingSpaces > 0) details.parking = countText(parkingSpaces, 'חניה אחת', 'חניות');
  else if (extras.includeParking === true) details.parking = 'יש';
  else if (extras.includeParking === false) details.parking = 'אין';

  const balconies = Number(more.balconiesCount);
  if (balconies > 0) details.balcony = countText(balconies, 'מרפסת אחת', 'מרפסות');
  else if (extras.includeBalcony === true) details.balcony = 'יש';
  else if (extras.includeBalcony === false) details.balcony = 'אין';

  // Kept as its own fact rather than folded into `floor`: the feed re-sends a plain floor
  // on every sync, so a combined string here would be overwritten each time the ad is seen.
  const topFloor = Number(more.buildingTopFloor);
  if (topFloor > 0) details.topFloor = topFloor;

  const condition = more.propertyCondition?.text;
  if (typeof condition === 'string' && condition) details.condition = condition;

  const entrance = more.entranceDate;
  if (typeof entrance === 'string' && entrance) {
    details.entranceDate = more.isEnterDateFlexible ? 'גמיש' : new Date(entrance).toISOString();
  }

  if (more.isPillarBuilding === true) details.pillarBuilding = true;

  const features = Object.entries(FEATURE_LABELS)
    .filter(([key]) => extras[key] === true)
    .map(([, label]) => label);
  if (features.length) details.features = features;

  return details;
}

function parseItemPage(html) {
  const match = String(html).match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!match) return null;
  try {
    const queries = JSON.parse(match[1]).props?.pageProps?.dehydratedState?.queries || [];
    return queries.find((query) => JSON.stringify(query.queryKey).includes('item'))?.state?.data || null;
  } catch {
    return null;
  }
}

async function fetchItemDetails(token) {
  const result = await onPage((page) => page.evaluate(async (url) => {
    try {
      const response = await fetch(url, { credentials: 'include' });
      return { status: response.status, html: await response.text() };
    } catch {
      return { status: -1, html: '' };
    }
  }, `${ITEM_URL}/${encodeURIComponent(token)}`));
  const html = result.html || '';
  const details = detailsFromItem(parseItemPage(html));
  return { status: result.status, details, captcha: !details && /Captcha|SSJSConnectorObj/i.test(html) };
}

// Details are a bonus on top of the feed record, so a sync must never fail over them.
// yad2 starts refusing ad pages after a few hundred in a row; when that happens the run
// stops early and leaves the rest for the next sync, which retries them because the client
// only reports ads it already has details for as known.
async function enrichListings(listings) {
  let cursor = 0;
  let enriched = 0;
  let processed = 0;
  let consecutiveFailures = 0;
  let throttled = false;
  let recovery = null;

  // One worker at a time refreshes the session; the others wait on the same attempt rather
  // than each clearing cookies and undoing the refresh that was just made. Refreshing is
  // allowed as often as needed while ads keep coming back, because a long run is expected to
  // be flagged more than once; only a stretch with no progress at all ends the run.
  const recover = async () => {
    if (!recovery) {
      console.log('[yad2] ad pages answered with a captcha — refreshing the session');
      recovery = resetSession().catch(() => {}).finally(() => { recovery = null; });
    }
    await recovery;
  };

  const workers = Array.from({ length: Math.min(DETAIL_CONCURRENCY, listings.length) }, async () => {
    while (cursor < listings.length && !throttled) {
      const listing = listings[cursor];
      cursor += 1;
      let filled = false;
      for (let attempt = 0; attempt < 3 && !filled && !throttled; attempt += 1) {
        if (attempt) await sleep(1200);
        try {
          const { details, captcha } = await fetchItemDetails(listing.id);
          if (details) {
            Object.assign(listing, details);
            await remember(listing.id, { details });
            filled = true;
          } else if (captcha) {
            await recover();
          }
        } catch { /* retry, then give up on this ad */ }
      }
      if (filled) {
        enriched += 1;
        consecutiveFailures = 0;
        if (enriched % 25 === 0) console.log(`[yad2] details ${enriched}/${listings.length}…`);
      } else {
        consecutiveFailures += 1;
        if (consecutiveFailures >= MAX_CONSECUTIVE_DETAIL_FAILURES) throttled = true;
      }
      // Counted as worked through rather than as filled: an ad yad2 refused took the same time
      // as one it answered, and the reader is watching for movement, not for a success rate.
      processed += 1;
      report('details', { done: processed, total: listings.length });
      await sleep(REQUEST_GAP_MS);
    }
  });

  await Promise.all(workers);
  await saveCache();
  return { enriched, throttled };
}

// The same apartment is often posted several times over, and nothing in the record says so:
// each upload gets its own token, its own CDN file and a re-encode of the photo, and the size
// and floor are varied between the copies. What repeats is the picture, so every ad is
// fingerprinted by a difference hash of its cover — see `duplicateGroups` in src/state.js for
// how the fingerprints are grouped and why the threshold there is as tight as it is.
//
// The bytes are pulled here in Node, where there is no CORS to satisfy, and decoded inside the
// browser page, which is the only JPEG decoder at hand. Handing the page a Blob rather than the
// image URL matters twice over: the CDN sends no Access-Control-Allow-Origin, so a canvas fed
// from its URL could not be read back, and a Blob is same-origin to any page.
async function fetchCoverHash(url) {
  const response = await fetch(url);
  if (!response.ok) return null;
  const base64 = Buffer.from(await response.arrayBuffer()).toString('base64');
  return onPage((page) => page.evaluate(async (data) => {
    const bytes = Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    // The image is squeezed to 9x8 greys and each pixel compared with the one to its right.
    // That describes the picture and not its encoding, which is what makes two uploads of one
    // photo match even though their files never do.
    const canvas = new OffscreenCanvas(9, 8);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(bitmap, 0, 0, 9, 8);
    bitmap.close();
    const { data: pixels } = context.getImageData(0, 0, 9, 8);
    const grey = (x, y) => {
      const offset = (y * 9 + x) * 4;
      return 0.299 * pixels[offset] + 0.587 * pixels[offset + 1] + 0.114 * pixels[offset + 2];
    };
    let bits = '';
    for (let y = 0; y < 8; y += 1) {
      for (let x = 0; x < 8; x += 1) bits += grey(x, y) < grey(x + 1, y) ? '1' : '0';
    }
    return bits.match(/.{8}/g).map((byte) => Number.parseInt(byte, 2).toString(16).padStart(2, '0')).join('');
  }, base64));
}

// Run before the ad pages are read: a hash costs one open CDN request and cannot be refused
// the way a protected page can, so it should not be lost when a long details run is cut short.
async function hashCovers(listings) {
  let cursor = 0;
  let hashed = 0;
  let processed = 0;
  const workers = Array.from({ length: Math.min(COVER_HASH_CONCURRENCY, listings.length) }, async () => {
    while (cursor < listings.length) {
      const listing = listings[cursor];
      cursor += 1;
      try {
        const hash = await fetchCoverHash(listing.images[0]);
        if (hash) {
          listing.coverHash = hash;
          await remember(listing.id, { coverHash: hash });
          hashed += 1;
        }
      } catch { /* the ad keeps its record; the next sync hashes it */ }
      processed += 1;
      report('covers', { done: processed, total: listings.length });
    }
  });
  await Promise.all(workers);
  await saveCache();
  return hashed;
}

function feedUrl({ cityId, filters, page }) {
  const query = new URLSearchParams({
    region: String(REGION_ID),
    city: String(cityId),
    minPrice: String(filters.minPrice),
    maxPrice: String(filters.maxPrice),
    minRooms: String(filters.minRooms),
    page: String(page),
  });
  return `${FEED_URL}?${query}`;
}

async function fetchCity({ cityName, cityId, filters }) {
  const collected = new Map();
  let totalPages = 1;
  let total = 0;
  let pagesRead = 0;
  let pagination = false;

  for (let page = 1; page <= totalPages && page <= MAX_PAGES; page += 1) {
    if (page > 1) await sleep(REQUEST_GAP_MS);
    // Reported before the page is read rather than after it, so the wait is attributed to the
    // page it is spent on. How many there are is unknown until the first answer comes back, and
    // a total of zero is what says so.
    report('feed', { city: cityName, done: page, total: pagination ? Math.min(totalPages, MAX_PAGES) : 0 });
    const data = await fetchJson(feedUrl({ cityId, filters, page }));
    const pageTotal = Number(data.pagination?.total);
    const pageCount = Number(data.pagination?.totalPages);
    // A response without a usable pagination block must not be read as "no pages left":
    // that would end the loop after page 1 and still look like a finished sync.
    if (Number.isFinite(pageTotal) && Number.isFinite(pageCount) && pageCount > 0) {
      pagination = true;
      total = pageTotal;
      totalPages = pageCount;
    }
    pagesRead = page;
    for (const bucket of LISTING_BUCKETS) {
      for (const item of Array.isArray(data[bucket]) ? data[bucket] : []) {
        if (item?.token) collected.set(String(item.token), item);
      }
    }
  }

  // Only a run that read every page and accounted for every ad the feed promised may be
  // called complete, because that is what lets the client mark absent listings as gone.
  const complete = pagination && collected.size >= total && totalPages <= MAX_PAGES;
  const listings = [...collected.values()]
    .map(normalizeFeedItem)
    .filter(Boolean)
    .filter((listing) => listing.city === cityName);
  return { listings, total, complete, pagesRead, totalPages, collected: collected.size };
}

// `onProgress` is handed every phase change of the run — see `report` above. It is optional: the
// sync itself neither waits on it nor fails over it.
export async function fetchListings(filters, cityCodes, knownIds = [], hashedIds = [], onProgress = null) {
  progressHandler = typeof onProgress === 'function' ? onProgress : null;
  try {
    return await runSync(filters, cityCodes, knownIds, hashedIds);
  } finally {
    progressHandler = null;
  }
}

async function runSync(filters, cityCodes, knownIds, hashedIds) {
  const byId = new Map();
  const perCity = [];
  const known = new Set(knownIds.map(String));
  let complete = true;
  let total = 0;

  for (const cityName of filters.cities) {
    const cityId = cityCodes[cityName];
    if (!cityId) continue;
    const result = await fetchCity({ cityName, cityId, filters });
    if (!result.complete) complete = false;
    total += result.total;
    for (const listing of result.listings) byId.set(listing.id, listing);
    // Logged per city so a short result can be traced to the city and page it came from
    // rather than looking like the whole search simply had few matches.
    perCity.push({ city: cityName, kept: result.listings.length, feedTotal: result.total, pagesRead: result.pagesRead, totalPages: result.totalPages, complete: result.complete });
    console.log(`[yad2] ${cityName}: ${result.listings.length} listings (feed total ${result.total}, pages ${result.pagesRead}/${result.totalPages}${result.complete ? '' : ', INCOMPLETE'})`);
    await sleep(REQUEST_GAP_MS);
  }

  const listings = [...byId.values()].filter((listing) =>
    listing.price >= filters.minPrice
    && listing.price <= filters.maxPrice
    && listing.rooms >= filters.minRooms);

  // Anything read on an earlier run is put back on the record before deciding what is left to
  // fetch. This is also what repairs a caller that lost its own copy: the facts are returned
  // to it from here instead of from yad2.
  const store = await loadCache();
  let restored = 0;
  for (const listing of listings) {
    const entry = store[listing.id];
    if (!entry) continue;
    if (entry.coverHash) listing.coverHash = entry.coverHash;
    // Stale-version entries are left alone rather than applied: a DETAILS_VERSION bump exists
    // precisely to have the ad read again, and the new answer overwrites the entry.
    if (entry.details?.detailsVersion === DETAILS_VERSION) {
      Object.assign(listing, entry.details);
      restored += 1;
    }
  }
  if (restored) console.log(`[yad2] ${restored} listings restored from the local cache`);

  // Cover hashes are tracked apart from details: they are cheap and safe, so an ad that has
  // one already is skipped without forcing its ad page to be read again.
  const hashed = new Set(hashedIds.map(String));
  const unhashed = listings.filter((listing) =>
    !hashed.has(listing.id) && !listing.coverHash && listing.images.length);
  let coversHashed = 0;
  if (unhashed.length) {
    console.log(`[yad2] hashing cover photos for ${unhashed.length} listings…`);
    report('covers', { done: 0, total: unhashed.length });
    coversHashed = await hashCovers(unhashed);
    console.log(`[yad2] cover hashes filled for ${coversHashed}/${unhashed.length}`);
  }

  // Details do not change once an ad is up, so an ad is read only when neither the caller nor
  // the cache already holds them. That keeps the first sync heavy and every later one free.
  const missing = listings.filter((listing) =>
    !known.has(listing.id) && listing.detailsVersion !== DETAILS_VERSION);
  let details = { enriched: 0, throttled: false };
  if (missing.length) {
    console.log(`[yad2] fetching details for ${missing.length} listings without them…`);
    report('details', { done: 0, total: missing.length });
    details = await enrichListings(missing);
    const rest = missing.length - details.enriched;
    console.log(`[yad2] details filled for ${details.enriched}/${missing.length}${details.throttled ? ' (yad2 kept refusing ad pages)' : ''}${rest > 0 ? `; ${rest} follow on the next sync` : ''}`);
  }

  return {
    listings,
    complete,
    total,
    perCity,
    detailsMissing: missing.length,
    detailsFilled: details.enriched,
    detailsThrottled: details.throttled,
    coversMissing: unhashed.length,
    coversHashed,
  };
}

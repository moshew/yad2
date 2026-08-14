import path from 'node:path';
import { rm } from 'node:fs/promises';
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
// ad is only ever looked up once: the record is stamped and the caller reports it as known
// from then on. A sync therefore works through every ad still missing details, which is slow
// the first time over a long list and free on every run after it.
const DETAIL_CONCURRENCY = 2;
const MAX_CONSECUTIVE_DETAIL_FAILURES = 10;
const LAUNCH_TIMEOUT_MS = 45_000;
const PROFILE_DIR = path.resolve('.runtime/yad2-profile');
// Buckets that hold real ads. kingOfTheHar/trio/booster/leadingBroker are agency promos.
const LISTING_BUCKETS = ['private', 'agency', 'yad1', 'platinum'];
const REGION_ID = 5;
const MAX_PAGES = 25;
const REQUEST_GAP_MS = 900;
const PRIME_SETTLE_MS = 4000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

// The feed hands out the bare image path, which the CDN serves at 640x480. Asking for the
// 1600px variant made every gallery image ~183KB and the load too slow, so the URLs are kept
// as they arrive.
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
  return {
    id: String(token),
    tags,
    adType: typeof item?.adType === 'string' ? item.adType : null,
    agency: typeof agencyName === 'string' && agencyName ? agencyName : null,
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
let fallbackProfileDir = null;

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

async function openSession() {
  if (session) return session;
  const context = await launchContext();
  const page = context.pages()[0] || await context.newPage();
  session = { context, page };
  await primeSession();
  return session;
}

async function primeSession() {
  const { page } = session;
  await page.goto(PRIME_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await sleep(PRIME_SETTLE_MS);
}

// Pulling many ad pages gets the profile's bot-manager cookies flagged, after which every
// ad page answers with a captcha. Dropping those cookies and re-priming earns a clean set
// and the pages load again, so a flagged run recovers instead of degrading for good.
async function resetSession() {
  if (!session) return;
  await session.context.clearCookies().catch(() => {});
  await primeSession();
}

export async function closeSession() {
  if (!session) return;
  const { context } = session;
  session = null;
  await context.close().catch(() => {});
  // A per-run profile is disposable; leaving it behind would litter .runtime on every crash.
  if (fallbackProfileDir) {
    await rm(fallbackProfileDir, { recursive: true, force: true }).catch(() => {});
    fallbackProfileDir = null;
  }
}

// The challenge wrapper rejects (rather than resolves) once a request 404s, so a failed
// call is retried once against a freshly primed page before it is treated as an error.
async function fetchJson(url) {
  const { page } = await openSession();
  const read = () => page.evaluate(async (target) => {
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
  }, url);

  let result = await read();
  if (result.status === -1) {
    await primeSession();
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
  const { page } = await openSession();
  const result = await page.evaluate(async (url) => {
    try {
      const response = await fetch(url, { credentials: 'include' });
      return { status: response.status, html: await response.text() };
    } catch {
      return { status: -1, html: '' };
    }
  }, `${ITEM_URL}/${encodeURIComponent(token)}`);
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
      await sleep(REQUEST_GAP_MS);
    }
  });

  await Promise.all(workers);
  return { enriched, throttled };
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

export async function fetchListings(filters, cityCodes, knownIds = []) {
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

  // Details do not change once an ad is up, so only ads the caller has never seen are
  // fetched. That keeps the first sync heavy and every later one nearly free.
  const missing = listings.filter((listing) => !known.has(listing.id));
  let details = { enriched: 0, throttled: false };
  if (missing.length) {
    console.log(`[yad2] fetching details for ${missing.length} listings without them…`);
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
  };
}

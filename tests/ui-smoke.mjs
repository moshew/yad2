import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';
import { STORAGE_KEY } from '../src/data.js';
import { FIXTURE_LISTINGS } from './fixtures.mjs';

const PORT = 4187;
const BASE_URL = `http://127.0.0.1:${PORT}`;

// The app holds nothing until it has synced, and a sync cannot be run from a test: it drives a
// real desktop browser against a bot-protected site and takes minutes. So the reader's stored
// state is planted before the page's own scripts run, and `/api/sync` is answered from here with
// the shape the server sends. Everything between the two — reconciling, sorting, the duplicate
// grouping, the gallery — is the real app.
const STORED_STATE = {
  listings: FIXTURE_LISTINGS,
  selectedId: 'yad2-100731',
  viewStatus: 'all',
  sort: 'date-desc',
  imageIndex: 0,
  tombstones: [],
  hiddenIds: [],
  // Opened after a sync that failed, which is the state whose message a new run has to replace:
  // it is the previous attempt's, and it says nothing about the one now running.
  sync: { lastAt: '2026-08-13T17:15:00.000Z', error: 'yad2 חסם זמנית את הבקשה' },
};

// The ad the stubbed sync introduces, in the shape the feed hands over: no status and no
// timestamps of the reader's own, since those are the app's to assign.
const INCOMING_LISTING = {
  id: 'kd8f31mz',
  address: 'קדיש לוז 12',
  city: 'קרית מוצקין',
  propertyType: 'דירה',
  price: 1_185_000,
  rooms: 4,
  sqm: 96,
  floor: '3 מתוך 5',
  elevator: true,
  parking: 'חניה אחת',
  balcony: 'מרפסת שמש',
  houseCommittee: null,
  description: 'דירה נעימה ומוארת, סלון רחב ומרפסת לכיוון מערב. בניין מסודר עם מעלית וחניה רשומה.',
  images: FIXTURE_LISTINGS[0].images.slice().reverse(),
  publishedAt: '2026-08-13T08:40:00.000Z',
  link: 'https://www.yad2.co.il/realestate/item/kd8f31mz',
};

const syncShape = (listing) => {
  const {
    status, firstSeenAt, lastUpdatedAt, lastSeenAt, priceHistory,
    priceChangePending, previousPrice, goneAt, ...remote
  } = listing;
  return remote;
};

// Only the first load plants the state; a reload has to find whatever the app itself saved,
// which is what the persistence assertions rest on.
const seedState = (context) => context.addInitScript(([key, value]) => {
  if (!localStorage.getItem(key)) localStorage.setItem(key, value);
}, [STORAGE_KEY, JSON.stringify(STORED_STATE)]);

const stubSync = (context, onRequest, { delayMs = 0 } = {}) => context.route('**/api/sync', async (route) => {
  onRequest(JSON.parse(route.request().postData() || '{}'));
  // The real sync runs for minutes; the delay here is only long enough for the status bar to be
  // read while the request is still open.
  if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
  await route.fulfill({
    status: 200,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify({
      syncedAt: new Date().toISOString(),
      complete: true,
      listings: [
        ...FIXTURE_LISTINGS.filter((listing) => listing.status !== 'gone').map(syncShape),
        INCOMING_LISTING,
      ],
    }),
  });
});

// The server reports whichever phase the run has reached; one fixed phase is enough to show that
// the status bar follows what it is told rather than what the last sync left behind.
const stubProgress = (context) => context.route('**/api/sync/progress', (route) => route.fulfill({
  status: 200,
  contentType: 'application/json; charset=utf-8',
  body: JSON.stringify({
    active: true,
    phase: 'details',
    city: null,
    done: 12,
    total: 40,
    startedAt: new Date().toISOString(),
    changedAt: new Date().toISOString(),
  }),
}));

const waitForServer = async () => {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const response = await fetch(BASE_URL);
      if (response.ok) return;
    } catch { /* Server is still starting. */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Local test server did not start');
};

test('desktop flow syncs and persists filters through Playwright', async () => {
  const server = spawn(process.execPath, ['server.mjs'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(PORT) },
    stdio: 'ignore',
  });
  let browser;
  try {
    await waitForServer();
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'he-IL' });
    let syncRequest = null;
    await seedState(context);
    await stubSync(context, (body) => { syncRequest = body; }, { delayMs: 3000 });
    await stubProgress(context);
    const page = await context.newPage();
    await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });

    assert.equal(await page.locator('.listing-row').count(), 9);
    // The failure of the previous sync is on the line until a new run starts.
    assert.equal(await page.locator('.statusbar.has-error').count(), 1);

    // The two ads that share a cover photo are marked on both rows, and opening one of them
    // lists the other as a copy that can be reached from the card.
    assert.equal(await page.locator('.status-badge.status-duplicate').count(), 2);
    await page.locator('.listing-row', { hasText: 'שדרות גושן 24' }).locator('.row-select').click();
    await page.locator('.apt-duplicates').waitFor({ state: 'visible' });
    assert.match(await page.locator('.apt-duplicates h2').innerText(), /2 מודעות/);
    await page.locator('.dup-open').click();
    assert.equal(await page.locator('.apt-card h1').innerText(), 'קרית מוצקין');

    // Discarding the copy drops it from the list for good, and the badge goes with it because
    // one ad is left holding the photo.
    await page.locator('.dup-delete').click();
    await page.locator('.apt-duplicates').waitFor({ state: 'detached' });
    assert.equal(await page.locator('.listing-row').count(), 8);
    assert.equal(await page.locator('.status-badge.status-duplicate').count(), 0);
    await page.reload({ waitUntil: 'domcontentloaded' });
    assert.equal(await page.locator('.listing-row').count(), 8);

    await page.getByRole('button', { name: 'סנכרן', exact: true }).click();

    // While the run is open the line describes the run: the previous failure and the hour of the
    // last sync are gone, and the phase the server reports is on screen in their place.
    await page.locator('.statusbar.is-syncing').waitFor();
    await page.waitForFunction(() => document.querySelector('.sync-phase')?.textContent?.includes('12 מתוך 40'));
    assert.equal(await page.locator('.error-detail').count(), 0);
    assert.ok(!(await page.locator('.statusbar').innerText()).includes('סנכרון אחרון'));
    // A clock that moves is what separates a slow sync from a stuck one, so it has to keep
    // ticking on its own while the request stays open.
    const elapsed = await page.locator('.sync-elapsed').innerText();
    await page.waitForFunction(
      (was) => document.querySelector('.sync-elapsed')?.textContent !== was,
      elapsed,
    );

    await page.getByText('קדיש לוז 12', { exact: true }).waitFor({ state: 'visible' });
    assert.equal(await page.getByText('קדיש לוז 12', { exact: true }).count(), 1);
    // The run that succeeded is what the line reports once it lands, error and all.
    assert.equal(await page.locator('.statusbar.is-syncing').count(), 0);
    assert.equal(await page.locator('.statusbar.has-error').count(), 0);
    // The ad arrives new, the discarded copy stays discarded even though the sync returned it,
    // and the eight ads already held are not asked for a second time.
    assert.equal(await page.locator('.listing-row').count(), 9);
    assert.deepEqual(syncRequest.filters.cities, ['קרית מוצקין', 'קרית ביאליק']);
    assert.equal(syncRequest.hashedIds.length, 2);

    // A server with no progress route at all — one started before the route existed — must not
    // leave the line standing on the phase the run opened with: a label that cannot move reads
    // exactly like the stuck sync this line exists to rule out. Routes registered later win, so
    // these two replace the pair above for the second run.
    await stubSync(context, () => {}, { delayMs: 4000 });
    await context.route('**/api/sync/progress', (route) => route.fulfill({ status: 404, body: 'לא נמצא' }));
    await page.getByRole('button', { name: 'סנכרן', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.sync-phase')?.textContent === 'אין דיווח התקדמות מהשרת');
    await page.locator('.statusbar:not(.is-syncing)').waitFor();

    const cityButton = page.getByRole('button', { name: 'קרית ביאליק', exact: true });
    await cityButton.click();
    assert.equal(await cityButton.getAttribute('aria-pressed'), 'false');
    await page.reload({ waitUntil: 'domcontentloaded' });
    assert.equal(await page.getByRole('button', { name: 'קרית ביאליק', exact: true }).getAttribute('aria-pressed'), 'false');
    await context.close();

    // The stage opens on the small copy and then trades up to one sized for the screen it is on.
    // A 1x display of this width needs nothing better than the small copy, so the upgrade is read
    // on a 2x one, where the same 548px stage is 1096 device pixels wide.
    const retina = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
      locale: 'he-IL',
    });
    await seedState(retina);
    const retinaPage = await retina.newPage();
    await retinaPage.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
    const stage = retinaPage.locator('.gallery-image:not(.leaving)');
    const shownWidth = () => stage.evaluate((image) => ({
      asked: Number(new URL(image.src).searchParams.get('w')),
      // The size the browser actually holds, which is the half of this the reader can see.
      loaded: image.naturalWidth,
    }));
    await stage.waitFor();
    assert.equal((await shownWidth()).asked, 640);
    await retinaPage.waitForFunction(() => {
      const image = document.querySelector('.gallery-image:not(.leaving)');
      return image && Number(new URL(image.src).searchParams.get('w')) > 640;
    }, null, { timeout: 15_000 });
    const sharpened = await shownWidth();
    // Asking is not showing: a swap made before the copy was decoded would pass the line above
    // and still blank the stage, so the bytes are what the assertion rests on.
    assert.ok(sharpened.asked > 640, `expected a larger copy, got ${sharpened.asked}`);
    assert.equal(sharpened.loaded, sharpened.asked);

    // Stepping onto the next photo and back finds the large copy waiting in the cache, so the
    // small one is never shown a second time.
    await retinaPage.getByRole('button', { name: 'התמונה הבאה' }).click();
    await retinaPage.getByRole('button', { name: 'התמונה הקודמת' }).click();
    assert.deepEqual(await shownWidth(), sharpened);
    await retina.close();
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

const PORT = 4187;
const BASE_URL = `http://127.0.0.1:${PORT}`;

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
    const page = await context.newPage();
    await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });

    assert.equal(await page.locator('.listing-row').count(), 9);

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
    await page.getByText('קדיש לוז 12', { exact: true }).waitFor({ state: 'visible' });
    assert.equal(await page.getByText('קדיש לוז 12', { exact: true }).count(), 1);

    const cityButton = page.getByRole('button', { name: 'קרית ביאליק', exact: true });
    await cityButton.click();
    assert.equal(await cityButton.getAttribute('aria-pressed'), 'false');
    await page.reload({ waitUntil: 'domcontentloaded' });
    assert.equal(await page.getByRole('button', { name: 'קרית ביאליק', exact: true }).getAttribute('aria-pressed'), 'false');
    await context.close();
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
});

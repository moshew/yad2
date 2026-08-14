import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acknowledgeAll,
  acknowledgeListing,
  reconcileListings,
} from '../src/state.js';

const filters = {
  cities: ['קרית מוצקין', 'קרית ביאליק'],
  minPrice: 900_000,
  maxPrice: 1_220_000,
  minRooms: 3,
};
const now = '2026-08-13T18:00:00.000Z';
const base = {
  id: '1', address: 'גושן 1', city: 'קרית מוצקין', price: 1_000_000,
  rooms: 3, sqm: 80, floor: '1', images: [], publishedAt: now,
  firstSeenAt: '2026-08-01T10:00:00.000Z', lastUpdatedAt: '2026-08-01T10:00:00.000Z',
  status: 'normal', priceHistory: [{ at: '2026-08-01T10:00:00.000Z', price: 1_000_000 }],
};

test('new ads receive a new status and first-seen timestamp', () => {
  const incoming = [{ ...base, id: '2' }];
  const [listing] = reconcileListings([], incoming, [], filters, now);
  assert.equal(listing.status, 'new');
  assert.equal(listing.firstSeenAt, now);
});

test('deleted ads return as returned, never as new', () => {
  const incoming = [{ ...base, id: 'removed-1' }];
  const [listing] = reconcileListings([], incoming, ['removed-1'], filters, now);
  assert.equal(listing.status, 'returned');
});

test('missing watched ads are marked gone', () => {
  const [listing] = reconcileListings([base], [], [], filters, now);
  assert.equal(listing.status, 'gone');
  assert.equal(listing.goneAt, now);
});

test('ads outside the active query are not marked gone', () => {
  const outside = { ...base, price: 1_500_000 };
  const [listing] = reconcileListings([outside], [], [], filters, now);
  assert.equal(listing.status, 'normal');
});

test('an incomplete feed never marks unseen ads as gone', () => {
  const [listing] = reconcileListings([base], [], [], filters, now, { complete: false });
  assert.equal(listing.status, 'normal');
});

test('sparse map updates preserve details absent from the marker', () => {
  const detailed = { ...base, description: 'תיאור מלא', elevator: true, parking: 'חניה אחת' };
  const sparse = {
    id: '1', address: 'גושן 1', city: 'קרית מוצקין', price: 990_000,
    rooms: 3, sqm: 80, floor: '1', images: [], link: 'https://www.yad2.co.il/realestate/item/1',
  };
  const [listing] = reconcileListings([detailed], [sparse], [], filters, now);
  assert.equal(listing.description, 'תיאור מלא');
  assert.equal(listing.elevator, true);
  assert.equal(listing.parking, 'חניה אחת');
  assert.equal(listing.price, 990_000);
});

test('price updates replace the price and retain history', () => {
  const incoming = [{ ...base, price: 950_000 }];
  const [listing] = reconcileListings([base], incoming, [], filters, now);
  assert.equal(listing.price, 950_000);
  assert.equal(listing.previousPrice, 1_000_000);
  assert.equal(listing.priceChangePending, true);
  assert.deepEqual(listing.priceHistory.map((entry) => entry.price), [950_000, 1_000_000]);
});

test('acknowledging gone deletes and returns a tombstone id', () => {
  const result = acknowledgeListing([{ ...base, status: 'gone' }], '1');
  assert.equal(result.listings.length, 0);
  assert.equal(result.removedId, '1');
});

test('acknowledge all removes gone and normalizes all other changes', () => {
  const result = acknowledgeAll([
    { ...base, id: '1', status: 'gone' },
    { ...base, id: '2', status: 'new' },
    { ...base, id: '3', status: 'normal', priceChangePending: true },
  ]);
  assert.deepEqual(result.removedIds, ['1']);
  assert.equal(result.listings.length, 2);
  assert.ok(result.listings.every((listing) => listing.status === 'normal' && !listing.priceChangePending));
});

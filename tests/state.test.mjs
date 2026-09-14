import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acknowledgeAll,
  acknowledgeListing,
  coverHashDistance,
  duplicateGroups,
  reconcileListings,
  setCoverImage,
  toggleStar,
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

// The hashes below are the ones measured on yad2 itself: the three copies of one קרית ביאליק
// ad all hashed to 657979acab94c595, while the covers of two unrelated ads came out as
// 6eb24cb434a9e361 and 6e8da5ae8db8b0a9.
const COVER = { shared: '657979acab94c595', other: '6eb24cb434a9e361', third: '6e8da5ae8db8b0a9' };

test('cover hash distance separates copies of one photo from unrelated covers', () => {
  assert.equal(coverHashDistance(COVER.shared, COVER.shared), 0);
  assert.ok(coverHashDistance(COVER.shared, COVER.other) > 20);
  assert.ok(coverHashDistance(COVER.other, COVER.third) > 20);
  // A single flipped bit is the resampling drift the threshold exists to absorb.
  assert.equal(coverHashDistance(COVER.shared, '657979acab94c594'), 1);
});

test('a malformed or missing hash never reads as a match', () => {
  assert.equal(coverHashDistance(COVER.shared, undefined), 64);
  assert.equal(coverHashDistance(COVER.shared, 'zzzzzzzzzzzzzzzz'), 64);
  assert.equal(coverHashDistance(COVER.shared, '6579'), 64);
});

// The three ארזים נכסים copies: one price, one city, contradictory sizes and floors, and only
// the first of them carries photos beyond the shared cover.
const copies = [
  { ...base, id: '1', sqm: 120, floor: '0', coverHash: COVER.shared, images: ['a', 'b', 'c'] },
  { ...base, id: '2', sqm: 130, floor: '0', coverHash: COVER.shared, images: ['a'] },
  { ...base, id: '3', sqm: 130, floor: '2', coverHash: '657979acab94c594', images: ['a'] },
];

test('ads sharing a cover photo are grouped even when their facts differ', () => {
  const groups = duplicateGroups([
    ...copies,
    { ...base, id: '4', coverHash: COVER.other, images: ['d', 'e'] },
    { ...base, id: '5' },
  ]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].listings.map((listing) => listing.id), ['1', '2', '3']);
});

test('ads without a cover hash are never grouped with each other', () => {
  assert.deepEqual(duplicateGroups([{ ...base, id: '1' }, { ...base, id: '2' }]), []);
});

test('an agency placeholder shared across prices or cities is not a duplicate', () => {
  // ברוק נכסים: one "photos coming soon" banner on three ads that agree on nothing else.
  assert.deepEqual(duplicateGroups([
    { ...base, id: '1', price: 1_080_000, city: 'קרית מוצקין', coverHash: COVER.shared, images: ['banner', 'a'] },
    { ...base, id: '2', price: 960_000, city: 'קרית ביאליק', coverHash: COVER.shared, images: ['banner'] },
    { ...base, id: '3', price: 1_170_000, city: 'קרית ביאליק', coverHash: COVER.shared, images: ['banner'] },
  ]), []);
});

test('ads that own nothing but the shared image are not a duplicate', () => {
  // קו הנדל"ן: two ads that do agree on city and price, each holding one banner and no photo.
  assert.deepEqual(duplicateGroups([
    { ...base, id: '1', sqm: 71, coverHash: COVER.shared, images: ['banner'] },
    { ...base, id: '2', sqm: 68, coverHash: COVER.shared, images: ['banner'] },
  ]), []);
});

test('a copy is still found when only one of the ads carries real photos', () => {
  const groups = duplicateGroups(copies.slice(0, 2));
  assert.equal(groups.length, 1);
  assert.equal(groups[0].listings.length, 2);
});

test('a cover hash survives a sync that does not resend it', () => {
  const [listing] = reconcileListings(
    [{ ...base, coverHash: COVER.shared }],
    [{ ...base, price: 940_000 }],
    [],
    filters,
    now,
  );
  assert.equal(listing.coverHash, COVER.shared);
});

test('starring marks one ad and starring it again clears it', () => {
  const listings = [base, { ...base, id: '2' }];
  const starred = toggleStar(listings, '1');
  assert.deepEqual(starred.map((listing) => Boolean(listing.starred)), [true, false]);
  assert.equal(toggleStar(starred, '1')[0].starred, false);
});

test('a star survives a sync that rewrites the ad', () => {
  const [listing] = reconcileListings(
    [{ ...base, starred: true }],
    [{ ...base, price: 940_000 }],
    [],
    filters,
    now,
  );
  assert.equal(listing.starred, true);
  assert.equal(listing.price, 940_000);
});

test('pinning a cover marks one ad and clearing it hands the choice back', () => {
  const listings = [base, { ...base, id: '2' }];
  const pinned = setCoverImage(listings, '1', 'https://img/b.jpg');
  assert.deepEqual(pinned.map((listing) => listing.coverImage || null), ['https://img/b.jpg', null]);
  assert.equal(setCoverImage(pinned, '1', null)[0].coverImage, null);
});

test('a pinned cover survives a sync that resends the photos', () => {
  const [listing] = reconcileListings(
    [{ ...base, coverImage: 'https://img/b.jpg' }],
    [{ ...base, images: ['https://img/a.jpg', 'https://img/b.jpg'] }],
    [],
    filters,
    now,
  );
  assert.equal(listing.coverImage, 'https://img/b.jpg');
});

test('acknowledging a change keeps the star', () => {
  const result = acknowledgeListing([{ ...base, starred: true, priceChangePending: true }], '1');
  assert.equal(result.listings[0].starred, true);
  assert.equal(result.listings[0].priceChangePending, false);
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

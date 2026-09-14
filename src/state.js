export const isPending = (listing) =>
  ['new', 'gone', 'returned'].includes(listing.status) || Boolean(listing.priceChangePending);

// Two postings of the same apartment share no identifier: yad2 stores a fresh CDN file per
// upload and re-encodes it, so neither the image URL nor its bytes repeat, and the agency
// varies the size and floor between the copies. The picture itself is what survives, so ads
// are matched on `coverHash` — a 64-bit difference hash of the cover photo, 16 hex characters.
// The threshold is deliberately tight: three copies of one קרית ביאליק ad measured 0 bits
// apart while unrelated covers sat 28-33 apart, and since agency covers are branded templates,
// a loose threshold would fold two different apartments into one group. The two bits of slack
// exist only for the browser's resampling drifting between Chrome versions.
const DUPLICATE_DISTANCE = 2;
const COVER_HASH_LENGTH = 16;

export function coverHashDistance(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return 64;
  if (a.length !== COVER_HASH_LENGTH || b.length !== COVER_HASH_LENGTH) return 64;
  let bits = 0;
  // Four hex characters at a time: 16-bit chunks keep the xor inside the range where bitwise
  // arithmetic is exact, without reaching for BigInt.
  for (let index = 0; index < COVER_HASH_LENGTH; index += 4) {
    const left = Number.parseInt(a.slice(index, index + 4), 16);
    const right = Number.parseInt(b.slice(index, index + 4), 16);
    if (!Number.isFinite(left) || !Number.isFinite(right)) return 64;
    let chunk = left ^ right;
    while (chunk) {
      bits += chunk & 1;
      chunk >>>= 1;
    }
  }
  return bits;
}

// A shared cover on its own is not enough, because agencies post "נכס חדש — תמונות בקרוב"
// banners as the cover of every ad they have not photographed yet. Measured over all 158 ads in
// both cities: six covers were shared, and only two of them were the same apartment. The four
// others were agency placeholders — one banner carried three ברוק נכסים ads priced 960,000 to
// 1,170,000 across both cities. Two facts separate them:
//
//   * A re-post repeats the price and the city; a placeholder travels across both. Every copy
//     found here repeated them exactly, while three of the four placeholders disagreed at once.
//   * A group whose ads own nothing but the shared image shows no apartment at all. That is
//     what caught the last placeholder — two קו הנדל"ן ads agreeing on city and price with one
//     banner each — without touching the real pair whose copies also carry a single photo, since
//     their third copy holds six.
//
// The size, the floor and even the street are left out of this on purpose: the copies contradict
// each other on all three. One pair states חרמון and כנען 2 and is still one apartment — all 13
// of its photos appear in the other ad's 15.
export function duplicateGroups(listings) {
  const byPhoto = [];
  for (const listing of listings) {
    if (typeof listing.coverHash !== 'string' || listing.coverHash.length !== COVER_HASH_LENGTH) continue;
    // Compared against the ad that opened the group rather than every member of it: at two
    // bits the relation is effectively transitive, so a chain of near misses is not a risk
    // worth the extra bookkeeping.
    const group = byPhoto.find((item) => coverHashDistance(item.hash, listing.coverHash) <= DUPLICATE_DISTANCE);
    if (group) group.listings.push(listing);
    else byPhoto.push({ hash: listing.coverHash, listings: [listing] });
  }

  const groups = [];
  for (const photo of byPhoto) {
    if (photo.listings.length < 2) continue;
    const byClaim = new Map();
    for (const listing of photo.listings) {
      const claim = `${listing.city}|${listing.price}`;
      if (!byClaim.has(claim)) byClaim.set(claim, []);
      byClaim.get(claim).push(listing);
    }
    for (const claimed of byClaim.values()) {
      if (claimed.length < 2) continue;
      if (!claimed.some((listing) => (listing.images?.length || 0) > 1)) continue;
      groups.push({ hash: photo.hash, listings: claimed });
    }
  }
  return groups;
}

export function listingMatches(listing, filters) {
  return filters.cities.includes(listing.city)
    && listing.price >= filters.minPrice
    && listing.price <= filters.maxPrice
    && listing.rooms >= filters.minRooms;
}

const watchedByQuery = (listing, filters) =>
  filters.cities.includes(listing.city)
  && listing.price >= filters.minPrice
  && listing.price <= filters.maxPrice
  && listing.rooms >= filters.minRooms;

const meaningfulChanged = (oldListing, nextListing) => [
  'address', 'city', 'price', 'rooms', 'sqm', 'floor', 'elevator', 'parking',
  'balcony', 'houseCommittee', 'description', 'publishedAt', 'link',
].some((key) => Object.hasOwn(nextListing, key)
  && JSON.stringify(oldListing[key]) !== JSON.stringify(nextListing[key]))
  || (Object.hasOwn(nextListing, 'images')
    && JSON.stringify(oldListing.images || []) !== JSON.stringify(nextListing.images || []));

export function reconcileListings(
  current,
  incoming,
  tombstones,
  filters,
  now = new Date().toISOString(),
  { complete = true } = {},
) {
  const byId = new Map(current.map((listing) => [String(listing.id), listing]));
  const seen = new Set();
  const merged = [];

  for (const raw of incoming) {
    const id = String(raw.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const oldListing = byId.get(id);

    if (!oldListing) {
      merged.push({
        ...raw,
        id,
        status: tombstones.includes(id) ? 'returned' : 'new',
        firstSeenAt: now,
        lastUpdatedAt: now,
        lastSeenAt: now,
        previousPrice: null,
        priceChangePending: false,
        priceHistory: [{ at: now, price: Number(raw.price) }],
      });
      continue;
    }

    const priceChanged = Number(oldListing.price) !== Number(raw.price);
    const changed = meaningfulChanged(oldListing, raw);
    const wasMissing = oldListing.status === 'gone';
    const status = wasMissing
      ? 'returned'
      : ['new', 'returned'].includes(oldListing.status) ? oldListing.status : 'normal';

    merged.push({
      ...oldListing,
      ...raw,
      id,
      status,
      firstSeenAt: oldListing.firstSeenAt || now,
      lastSeenAt: now,
      lastUpdatedAt: changed || wasMissing ? now : oldListing.lastUpdatedAt,
      previousPrice: priceChanged ? oldListing.price : oldListing.previousPrice,
      priceChangePending: priceChanged || Boolean(oldListing.priceChangePending),
      priceHistory: priceChanged
        ? [{ at: now, price: Number(raw.price) }, ...(oldListing.priceHistory || [])]
        : oldListing.priceHistory || [{ at: now, price: Number(raw.price) }],
    });
  }

  for (const oldListing of current) {
    const id = String(oldListing.id);
    if (seen.has(id)) continue;
    if (!complete || oldListing.status === 'gone' || !watchedByQuery(oldListing, filters)) {
      merged.push(oldListing);
      continue;
    }
    merged.push({
      ...oldListing,
      status: 'gone',
      goneAt: now,
      lastUpdatedAt: now,
    });
  }

  return merged;
}

// A star is a manual mark and belongs to the record, so a sync that rewrites an ad's fields
// leaves it in place and only acknowledging a gone ad — which deletes the record — clears it.
export function toggleStar(listings, id) {
  return listings.map((item) => (item.id === id ? { ...item, starred: !item.starred } : item));
}

// Which photo represents the ad in the list. yad2 leads with a cover that is often the stairwell
// or a branded banner, so the reader can pin any photo of the ad instead. Like the star this is a
// manual mark on the record, and it survives a sync for the same reason: the feed carries no
// `coverImage`, so the merge in `reconcileListings` writes over everything except it. Passing no
// source clears the mark and hands the choice back to yad2.
export function setCoverImage(listings, id, src) {
  return listings.map((item) => (item.id === id ? { ...item, coverImage: src || null } : item));
}

export function acknowledgeListing(listings, id) {
  const listing = listings.find((item) => item.id === id);
  if (!listing) return { listings, removedId: null };
  if (listing.status === 'gone') {
    return { listings: listings.filter((item) => item.id !== id), removedId: id };
  }
  return {
    listings: listings.map((item) => item.id === id
      ? { ...item, status: 'normal', priceChangePending: false }
      : item),
    removedId: null,
  };
}

export function acknowledgeAll(listings) {
  const removedIds = listings.filter((item) => item.status === 'gone').map((item) => item.id);
  return {
    listings: listings
      .filter((item) => item.status !== 'gone')
      .map((item) => ({ ...item, status: 'normal', priceChangePending: false })),
    removedIds,
  };
}

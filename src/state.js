export const isPending = (listing) =>
  ['new', 'gone', 'returned'].includes(listing.status) || Boolean(listing.priceChangePending);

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

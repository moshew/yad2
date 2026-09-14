export const DEFAULT_FILTERS = {
  cities: ['קרית מוצקין', 'קרית ביאליק'],
  minPrice: 900_000,
  maxPrice: 1_220_000,
  minRooms: 3,
};

export const CITY_OPTIONS = ['קרית מוצקין', 'קרית ביאליק'];
export const ROOM_OPTIONS = [3, 3.5, 4];
export const STORAGE_KEY = 'yad2-watchlist-v1';

// Bumping this re-fetches details for every ad once, so newly mapped fields reach records
// that were already stamped as done by an earlier version.
export const DETAILS_VERSION = 2;

import {
  CITY_OPTIONS,
  DEFAULT_FILTERS,
  DETAILS_VERSION,
  ROOM_OPTIONS,
  STORAGE_KEY,
} from './data.js';
import {
  acknowledgeAll,
  acknowledgeListing,
  duplicateGroups,
  isPending,
  listingMatches,
  reconcileListings,
  setCoverImage,
  toggleStar,
} from './state.js';

const app = document.querySelector('#app');

const ICONS = {
  refresh: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.34-5.66L20 8"/><path d="M20 3v5h-5"/></svg>',
  external: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>',
  check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m20 6-11 11-5-5"/></svg>',
  trash: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="m19 6-1 14H6L5 6"/><path d="M10 11v5M14 11v5"/></svg>',
  star: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 2.7 2.9 5.9 6.5.95-4.7 4.58 1.1 6.47L12 17.55l-5.8 3.05 1.1-6.47-4.7-4.58 6.5-.95Z"/></svg>',
  arrowLeft: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>',
  arrowRight: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>',
  image: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/></svg>',
  pin: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 17v5"/><path d="M9 10.8a2 2 0 0 1-1.1 1.8l-1.8.9A2 2 0 0 0 5 15.2v.8a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.8a2 2 0 0 0-1.1-1.7l-1.8-.9a2 2 0 0 1-1.1-1.8V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1Z"/></svg>',
  alert: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10.3 2.9 1.8 17a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 2.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4M12 17h.01"/></svg>',
  wifiOff: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m2 2 20 20"/><path d="M8.5 8.5A10.8 10.8 0 0 1 21 11"/><path d="M5 12.6A6.9 6.9 0 0 1 11 10"/><path d="M8.5 16.5A5 5 0 0 1 15 16"/><path d="M12 20h.01"/></svg>',
};

const clone = (value) => JSON.parse(JSON.stringify(value));
const escapeHtml = (value = '') => String(value)
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#039;');

// The sort menu, in the order it is shown. Both price sorts run low to high only, so the
// direction is left out of the labels.
const SORT_OPTIONS = [
  { value: 'date-desc', label: 'תאריך פרסום' },
  { value: 'price-asc', label: 'מחיר' },
  { value: 'per-meter-asc', label: 'מחיר למ״ר' },
];

function loadState() {
  const fallback = {
    // Nothing is held until the first sync: every ad shown comes from yad2.
    listings: [],
    filters: clone(DEFAULT_FILTERS),
    selectedId: null,
    viewStatus: 'all',
    sort: 'date-desc',
    imageIndex: 0,
    tombstones: [],
    // Copies the reader threw away. The ad itself is still live on yad2 and keeps arriving with
    // every sync, so unlike a tombstone this list is a standing instruction to never show it —
    // otherwise the discarded copy would come straight back on the next run.
    hiddenIds: [],
    sync: { lastAt: null, error: null },
  };
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (!stored || !Array.isArray(stored.listings)) return fallback;
    // A store written while the app still had a demo mode holds made-up apartments, which are
    // the ones carrying the `yad2-` prefix rather than a real yad2 token. They are dropped once,
    // together with the marker that identifies them, so the list holds only ads yad2 sent.
    if (stored.sync?.source === 'demo') {
      stored.listings = stored.listings.filter((listing) => !String(listing.id).startsWith('yad2-'));
      delete stored.demoCycle;
      delete stored.sync.source;
    }
    return {
      ...fallback,
      ...stored,
      // A reader who left the removed high-to-low sort selected has no matching entry in the
      // menu any more, so the stored value is dropped rather than left disagreeing with it.
      sort: SORT_OPTIONS.some((option) => option.value === stored.sort) ? stored.sort : fallback.sort,
      filters: { ...DEFAULT_FILTERS, ...(stored.filters || {}) },
      sync: { ...fallback.sync, ...(stored.sync || {}) },
    };
  } catch {
    return fallback;
  }
}

let state = loadState();
let toastTimer = null;

function persist() {
  const { syncing, toast, ...stored } = state;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
}

function setState(patch, { save = true } = {}) {
  state = typeof patch === 'function' ? { ...state, ...patch(state) } : { ...state, ...patch };
  if (save) persist();
  render();
}

function showToast(message, type = 'info') {
  clearTimeout(toastTimer);
  state = { ...state, toast: { message, type } };
  render();
  toastTimer = setTimeout(() => {
    state = { ...state, toast: null };
    render();
  }, 4200);
}

const formatPrice = (value) => `₪${Number(value || 0).toLocaleString('en-US')}`;
const formatNumber = (value) => Number(value || 0).toLocaleString('he-IL');
const formatDate = (value) => {
  if (!value) return 'לא ידוע';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return escapeHtml(value);
  return new Intl.DateTimeFormat('he-IL', { day: 'numeric', month: 'numeric', year: 'numeric' }).format(date);
};
const formatDateTime = (value) => {
  if (!value) return 'טרם בוצע';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'טרם בוצע';
  return new Intl.DateTimeFormat('he-IL', {
    day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit',
  }).format(date);
};

function priceChangeText(listing) {
  if (!listing.priceChangePending || !listing.previousPrice) return '';
  const delta = listing.price - listing.previousPrice;
  if (delta === 0) return '';
  return `${delta < 0 ? 'ירד' : 'עלה'} ב־${formatPrice(Math.abs(delta))}`;
}

function statusMeta(listing) {
  // A new listing is already marked by the row's blue tint and edge, so it carries no badge.
  if (listing.status === 'new') return { label: '', className: 'status-new' };
  if (listing.status === 'returned') return { label: 'חזרה ל־yad2', className: 'status-returned' };
  if (listing.status === 'gone') return { label: 'נעלמה', className: 'status-gone' };
  if (listing.priceChangePending) return { label: priceChangeText(listing), className: 'status-price' };
  return null;
}

// The tint a row carries, and — through its place in this list — where the row sorts. One
// order serves both, so the colours in the list always run top to bottom in the same sequence.
// A starred ad is placed under the ads awaiting a decision and above everything else.
const ROW_TONES = ['status-new', 'status-returned', 'status-gone', 'is-starred', 'status-price'];

// An ad with no size cannot be placed on a price-per-meter scale at all, so it is sent to the
// end of the list rather than to the head of it, where a division by zero would put it.
const perMeter = (listing) => (listing.sqm > 0 ? listing.price / listing.sqm : Number.MAX_VALUE);

function rowTone(listing) {
  if (['new', 'returned', 'gone'].includes(listing.status)) return `status-${listing.status}`;
  if (listing.starred) return 'is-starred';
  if (listing.priceChangePending) return 'status-price';
  return '';
}

function derived() {
  const filtersValid = Number.isFinite(Number(state.filters.minPrice))
    && Number.isFinite(Number(state.filters.maxPrice))
    && Number(state.filters.minPrice) < Number(state.filters.maxPrice);
  const hidden = new Set(state.hiddenIds || []);
  const matched = filtersValid
    ? state.listings.filter((listing) => !hidden.has(listing.id) && listingMatches(listing, state.filters))
    : [];
  const counts = {
    all: matched.length,
    new: matched.filter((item) => ['new', 'returned'].includes(item.status)).length,
    gone: matched.filter((item) => item.status === 'gone').length,
    pending: matched.filter(isPending).length,
  };
  let visible = matched;
  if (state.viewStatus === 'new') visible = matched.filter((item) => ['new', 'returned'].includes(item.status));
  if (state.viewStatus === 'gone') visible = matched.filter((item) => item.status === 'gone');

  const rank = (listing) => {
    const index = ROW_TONES.indexOf(rowTone(listing));
    return index === -1 ? ROW_TONES.length : index;
  };
  visible = [...visible].sort((a, b) => {
    const statusDiff = rank(a) - rank(b);
    if (statusDiff) return statusDiff;
    if (state.sort === 'price-asc') return a.price - b.price;
    if (state.sort === 'per-meter-asc') return perMeter(a) - perMeter(b);
    return new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime();
  });

  // Grouped over the ads the query matched rather than the whole store, so the count a row
  // shows is the count of copies the reader can actually reach in the list.
  const duplicates = new Map();
  for (const group of duplicateGroups(matched)) {
    for (const listing of group.listings) {
      duplicates.set(listing.id, group.listings.filter((item) => item.id !== listing.id));
    }
  }

  const selected = visible.find((item) => item.id === state.selectedId) || visible[0] || null;
  return { filtersValid, matched, counts, visible, selected, duplicates };
}

function cityChip(city) {
  const active = state.filters.cities.includes(city);
  return `<button class="city-chip ${active ? 'is-active' : ''}" type="button" data-action="toggle-city" data-city="${escapeHtml(city)}" aria-pressed="${active}">${escapeHtml(city)}</button>`;
}

function roomsButton(room, index) {
  const active = state.filters.minRooms === room;
  return `<button class="rooms-option ${active ? 'is-active' : ''}" type="button" data-action="set-rooms" data-rooms="${room}" aria-pressed="${active}">${room}+</button>`;
}

function headerTemplate(data) {
  const invalid = !data.filtersValid;
  return `
    <header class="topbar">
      <div class="brand" aria-label="yad2 מעקב דירות">
        <span class="brand-name">yad2</span>
        <span class="brand-subtitle">מעקב דירות</span>
      </div>
      <span class="topbar-rule" aria-hidden="true"></span>
      <div class="top-filter city-filter">
        <span class="filter-label">יישוב</span>
        <div class="city-options">${CITY_OPTIONS.map(cityChip).join('')}</div>
      </div>
      <span class="topbar-rule short" aria-hidden="true"></span>
      <div class="top-filter price-filter ${invalid ? 'is-invalid' : ''}">
        <span class="filter-label">מחיר</span>
        <div class="price-fields">
          <label class="visually-hidden" for="min-price">מחיר מינימום</label>
          <input id="min-price" data-filter="minPrice" type="number" min="0" step="10000" inputmode="numeric" value="${state.filters.minPrice}" aria-invalid="${invalid}" />
          <span aria-hidden="true">—</span>
          <label class="visually-hidden" for="max-price">מחיר מקסימום</label>
          <input id="max-price" data-filter="maxPrice" type="number" min="0" step="10000" inputmode="numeric" value="${state.filters.maxPrice}" aria-invalid="${invalid}" />
          <span class="currency">₪</span>
        </div>
        ${invalid ? '<span class="price-error" role="alert">המינימום חייב להיות קטן מהמקסימום</span>' : ''}
      </div>
      <span class="topbar-rule short" aria-hidden="true"></span>
      <div class="top-filter rooms-filter">
        <span class="filter-label">חדרים</span>
        <div class="rooms-options">${ROOM_OPTIONS.map(roomsButton).join('')}</div>
      </div>
      <div class="topbar-spacer"></div>
      <span class="results-summary"><strong>${data.visible.length}</strong> מתוך ${data.matched.length}</span>
      <button class="sync-button" type="button" data-action="sync" ${state.syncing || invalid ? 'disabled' : ''}>
        <span class="icon ${state.syncing ? 'is-spinning' : ''}">${ICONS.refresh}</span>
        <span>${state.syncing ? 'מסנכרן…' : 'סנכרן'}</span>
      </button>
    </header>`;
}

function tabsTemplate(counts) {
  const tabs = [
    ['all', 'הכל', counts.all],
    ['new', 'חדשות', counts.new],
    ['gone', 'נעלמו', counts.gone],
  ];
  return `<div class="status-tabs" role="tablist" aria-label="סינון לפי מצב">
    ${tabs.map(([value, label, count]) => `<button type="button" role="tab" data-action="view-status" data-status="${value}" aria-selected="${state.viewStatus === value}" class="status-tab ${state.viewStatus === value ? 'is-active' : ''}">${label} <span>${count}</span></button>`).join('')}
  </div>`;
}

// The feed states a floor and a top floor separately, and the row has width for neither spelled
// out: both are folded into "2/4". The card is where the long form belongs, and it still
// carries it.
const compactFloor = (listing) => {
  const floor = String(listing.floor ?? '').replace(/\s*מתוך\s*/, '/');
  return listing.topFloor ? `${floor}/${listing.topFloor}` : floor;
};

// The middle line places the ad: what kind of property it is, then where it stands, exactly as
// yad2 writes it above its own rows. The city carries the line on its own when the feed named no
// type — ads read before this field was collected keep working, and so do older stored records.
const placeLine = (listing) => [listing.propertyType, listing.neighborhood, listing.city]
  .filter(Boolean)
  .join(', ');

function listingRow(listing, effectiveSelectedId, twins = []) {
  const selected = effectiveSelectedId === listing.id;
  const status = statusMeta(listing);
  const ackTitle = listing.status === 'gone' ? 'אישור ומחיקה לצמיתות' : 'אישור השינוי';
  const starTitle = listing.starred ? 'ביטול הסימון בכוכב' : 'סימון בכוכב';
  const dupTitle = `אותה תמונה ראשית מופיעה ב־${twins.length + 1} מודעות — ככל הנראה אותה דירה`;
  // The same URL the gallery opens the ad with, so the photo costs nothing extra once the ad is
  // read. Rows out of sight stay unfetched — a long list would otherwise pull every cover on
  // first paint.
  const cover = coverImage(listing);
  return `<article class="listing-row ${selected ? 'is-selected' : ''} ${rowTone(listing)}" data-listing-id="${escapeHtml(listing.id)}">
    <button class="row-select" type="button" data-action="select-listing" data-id="${escapeHtml(listing.id)}" aria-label="הצגת התמונות של ${escapeHtml(listing.address)}"></button>
    <div class="row-thumb ${cover ? '' : 'is-empty'}">
      ${cover
        ? `<img src="${escapeHtml(thumbSrc(cover))}" alt="" loading="lazy" decoding="async" />`
        : ICONS.image}
    </div>
    <div class="row-body">
      <div class="listing-line">
        <div class="listing-title-wrap">
          <h3>${escapeHtml(listing.address)}</h3>
          ${status?.label ? `<span class="status-badge ${status.className}">${escapeHtml(status.label)}</span>` : ''}
          ${twins.length ? `<span class="status-badge status-duplicate" title="${dupTitle}">כפילות ×${twins.length + 1}</span>` : ''}
          ${isPending(listing) ? `<button class="ack-button" type="button" data-action="ack" data-id="${escapeHtml(listing.id)}" title="${ackTitle}" aria-label="${ackTitle}">${listing.status === 'gone' ? ICONS.trash : ICONS.check}</button>` : ''}
          <button class="star-button ${listing.starred ? 'is-on' : ''}" type="button" data-action="toggle-star" data-id="${escapeHtml(listing.id)}" title="${starTitle}" aria-label="${starTitle}" aria-pressed="${Boolean(listing.starred)}">${ICONS.star}</button>
        </div>
        <div class="row-price-block">
          <strong class="row-price">${formatPrice(listing.price)}</strong>
          ${listing.priceChangePending && listing.previousPrice ? `<span class="old-price">${formatPrice(listing.previousPrice)}</span>` : ''}
        </div>
      </div>
      <p class="listing-where">${escapeHtml(placeLine(listing))}</p>
      <div class="listing-facts">
        <span>${listing.rooms} חדרים</span><i>·</i>
        <span>${formatNumber(listing.sqm)} מ״ר</span><i>·</i>
        <span>קומה ${escapeHtml(compactFloor(listing))}</span><i>·</i>
        <span class="posted">${formatDate(listing.publishedAt)}</span>
      </div>
    </div>
  </article>`;
}

function listTemplate(data) {
  return `<aside class="list-pane" aria-label="רשימת מודעות">
    ${tabsTemplate(data.counts)}
    <div class="list-toolbar">
      ${data.counts.pending ? `<button type="button" class="confirm-all" data-action="ack-all">${ICONS.check}<span>אשר את כל השינויים</span></button>` : '<span></span>'}
      <label class="sort-control">
        <span>מיון</span>
        <select data-action="sort" aria-label="מיון המודעות">
          ${SORT_OPTIONS.map((option) => `<option value="${option.value}" ${state.sort === option.value ? 'selected' : ''}>${option.label}</option>`).join('')}
        </select>
      </label>
    </div>
    <div class="list-scroll" data-testid="listing-scroll">
      ${data.visible.length
        ? data.visible.map((listing) => listingRow(listing, data.selected?.id, data.duplicates.get(listing.id))).join('')
        : `<div class="empty-list">${ICONS.image}<h3>אין דירות מתאימות</h3><p>${data.filtersValid ? 'אפשר לשנות את הסינון ולראות תוצאות נוספות.' : 'יש לתקן את טווח המחיר כדי להציג תוצאות.'}</p></div>`}
    </div>
  </aside>`;
}

// One CDN path serves a photo at any size, so each place that draws it asks for the size it
// actually draws at. The bare URL is 640x480 (~41KB) and that is what the rows, the thumbnails
// and the stage's first paint all use — one download shared between them. The stage is far
// larger than 640 and takes a second, sharper copy, but only after the small one is already up:
// opening on the 1600px copy (~183KB) is what made the gallery slow to load before. The two ends
// of the ladder come from the CDN itself — a request under 640 is not shrunk, and one over 1600
// is answered with the original 640x480.
const BASE_IMAGE_WIDTH = 640;
const IMAGE_WIDTHS = [640, 1024, 1280, 1600];

// Records saved by the version that stored 1600px URLs still carry that size query, and the
// fixtures the UI test seeds carry unsplash's own. Stripping both leaves one address per photo,
// which is what everything else compares: the pinned cover, the outgoing photo of a slide, and
// the cache below.
// A photo's identity must not depend on the size it happens to be shown at.
const imageSrc = (src) => {
  if (typeof src !== 'string') return src;
  if (src.includes('img.yad2.co.il')) return src.replace(/\?w=\d+&h=\d+(&c=\d+)?$/, '');
  if (src.includes('images.unsplash.com')) return src.replace(/([?&])w=\d+&?/, '$1').replace(/[?&]$/, '');
  return src;
};

// yad2 takes a square bounding box and fits the ad's own aspect ratio inside it, which is what
// makes this safe under the gallery's `object-fit: contain`. The base width is left as the bare
// URL rather than spelled out, so a row and the stage keep asking for the very same address.
const sizedSrc = (src, width) => {
  if (typeof src !== 'string') return src;
  if (src.includes('img.yad2.co.il')) {
    return width > BASE_IMAGE_WIDTH ? `${src}?w=${width}&h=${width}&c=9` : src;
  }
  if (src.includes('images.unsplash.com')) return `${src}${src.includes('?') ? '&' : '?'}w=${width}`;
  return src;
};

// Nothing outside the stage is bigger than 94px, so nothing outside the stage ever upgrades.
const thumbSrc = (src) => sizedSrc(src, BASE_IMAGE_WIDTH);

const listingImages = (listing) => (
  Array.isArray(listing.images) ? listing.images.filter(Boolean).map(imageSrc) : []
);

// The pinned photo is held as its URL rather than its place in the list, so a sync that adds or
// reorders photos leaves the pin on the same picture. A pin pointing at a photo the ad no longer
// carries falls back to yad2's own cover instead of leaving the row blank.
const coverIndex = (listing) => {
  const index = listingImages(listing).indexOf(imageSrc(listing.coverImage));
  return index === -1 ? 0 : index;
};
const coverImage = (listing) => listingImages(listing)[coverIndex(listing)];

const currentImageIndex = (images) => (
  images.length ? ((state.imageIndex % images.length) + images.length) % images.length : 0
);

// Photos already pulled at stage size, held as decoded <img> objects rather than as bare URLs:
// the browser keeps what a live element points at, so stepping back onto a photo — or reopening
// the ad tomorrow morning, as long as the tab stayed open — paints the sharp copy at once instead
// of showing the small one again while the network is consulted. Insertion order is eviction
// order and a hit moves the photo back to the end, so the cap drops whatever has gone longest
// unseen. Sixty photos is four or five galleries held at roughly 11MB of image data.
const HIGH_RES_LIMIT = 60;
const highRes = new Map();
const inFlight = new Map();

// What the stage should draw right now: the largest copy already held, or the small one while
// nothing better has arrived. Every render goes through here, so a photo is never shown small
// twice.
const bestSrc = (src) => highRes.get(src)?.url || sizedSrc(src, BASE_IMAGE_WIDTH);

// What the visible photo needs to be drawn pixel for pixel, in device pixels and rounded up to a
// step on the ladder. Measured rather than assumed, twice over: the three panes are sized by the
// window, so the same app wants a different photo on a laptop and on a desk monitor; and under
// `object-fit: contain` it is the photo's own proportions that decide which side of the stage
// binds — this stage is tall and narrow, so a portrait photo fills its height while a landscape
// one is held well short of it. The proportions are read off the copy already on screen, and the
// stage's longest side stands in while there is nothing to read them from. Asking the CDN for a
// square box of that size is exactly enough whichever way the photo turns out to face.
function neededWidth(element) {
  const stage = app.querySelector('.gallery-pane');
  if (!stage?.clientWidth) return 0;
  const box = { width: stage.clientWidth, height: stage.clientHeight };
  const ratio = element?.naturalWidth && element?.naturalHeight
    ? element.naturalWidth / element.naturalHeight
    : 0;
  const longest = ratio
    ? Math.max(Math.min(box.width, box.height * ratio), Math.min(box.height, box.width / ratio))
    : Math.max(box.width, box.height);
  const needed = longest * (window.devicePixelRatio || 1);
  return IMAGE_WIDTHS.find((width) => width >= needed) || IMAGE_WIDTHS.at(-1);
}

// Pulls one photo at one width and answers with the URL once the browser holds it decoded and
// ready to paint. A photo already held at that width or better is answered from the cache without
// touching the network, and two callers asking for the same copy at once share the one request.
function cacheImage(src, width) {
  const held = highRes.get(src);
  if (held && held.width >= width) {
    highRes.delete(src);
    highRes.set(src, held);
    return Promise.resolve(held.url);
  }
  const url = sizedSrc(src, width);
  if (inFlight.has(url)) return inFlight.get(url);
  const request = (async () => {
    const image = new Image();
    image.src = url;
    try {
      // Decoding before the swap is what keeps the swap invisible: handing a live element a URL
      // it still has to decode blanks the stage for a frame.
      await image.decode();
    } catch {
      // A photo the CDN will not serve at this size leaves the copy already on the stage alone.
      return null;
    } finally {
      inFlight.delete(url);
    }
    highRes.set(src, { url, width, image });
    while (highRes.size > HIGH_RES_LIMIT) highRes.delete(highRes.keys().next().value);
    return url;
  })();
  inFlight.set(url, request);
  return request;
}

// The reader may have moved on while the bytes were in flight, so the swap is made only if the
// stage is still holding the photo that asked for it. It is made on the element rather than
// through a render: a render would restart the slide the reader has just triggered.
// A stage already showing this copy — the usual case for a photo answered from the cache — is
// left alone: assigning the same address again asks the element to load itself a second time.
function showOnStage(src, url) {
  const element = app.querySelector('.gallery-image:not(.leaving)');
  const shown = element?.getAttribute('src');
  if (element && shown !== url && imageSrc(shown) === src) element.src = url;
}

// Run after every render. The sharp copy of the visible photo is fetched and swapped in when it
// lands, and its two neighbours follow — first at the base size, which is what keeps a slide onto
// them from opening on an empty stage, and then at stage size, so stepping across an ad does not
// watch every photo sharpen a second time. The visible photo is awaited before either, since it
// is the one the reader is actually waiting on.
//
// Nothing starts until the copy on the stage is up: it is the picture being looked at, and a
// second fetch would only be taking the line away from it. That wait is also what puts the
// photo's proportions within reach, and with them the size actually worth asking for.
async function refineGallery(selected) {
  const images = listingImages(selected);
  if (!images.length) return;
  const index = currentImageIndex(images);
  const src = images[index];
  const element = app.querySelector('.gallery-image:not(.leaving)');
  if (element && !element.complete) {
    await new Promise((resolve) => {
      element.addEventListener('load', resolve, { once: true });
      element.addEventListener('error', resolve, { once: true });
    });
  }
  const width = neededWidth(element);
  if (!width) return;
  const url = await cacheImage(src, width);
  if (url) showOnStage(src, url);
  if (images.length < 2) return;
  for (const offset of [1, -1]) {
    const neighbour = images[(index + offset + images.length) % images.length];
    cacheImage(neighbour, BASE_IMAGE_WIDTH).then(() => cacheImage(neighbour, width));
  }
}

// A photo change is animated as a slide, so the render right after it has to draw the photo
// being left behind as well. This is a single transition rather than app data: it is set by
// the navigation handlers, read by the next render, and dropped there — keeping it out of
// state also keeps it out of localStorage, so a reload never replays it.
let galleryMotion = null;

function galleryTemplate(selected) {
  const images = listingImages(selected);
  const safeIndex = currentImageIndex(images);
  const image = images[safeIndex];
  const motion = galleryMotion?.from === image ? null : galleryMotion;
  const enter = motion ? ` enter-${motion.forward ? 'forward' : 'back'}` : '';
  return `<main class="gallery-pane ${image ? '' : 'no-image'}" aria-label="תמונות הדירה">
    ${motion?.from
      ? `<img class="gallery-image leaving exit-${motion.forward ? 'forward' : 'back'}" src="${escapeHtml(bestSrc(motion.from))}" alt="" aria-hidden="true" />`
      : ''}
    ${image
      ? `<img class="gallery-image${enter}" src="${escapeHtml(bestSrc(image))}" alt="תמונה ${safeIndex + 1} של ${escapeHtml(selected.address)}" />`
      : `<div class="image-placeholder">${ICONS.image}<span>אין תמונות למודעה זו</span></div>`}
    ${images.length > 1 ? `
      <button type="button" class="gallery-arrow previous" data-action="prev-image" aria-label="התמונה הקודמת">${ICONS.arrowRight}</button>
      <button type="button" class="gallery-arrow next" data-action="next-image" aria-label="התמונה הבאה">${ICONS.arrowLeft}</button>` : ''}
    ${images.length ? `<div class="image-counter"><b>${safeIndex + 1}</b><span>/</span>${images.length}</div>` : ''}
  </main>`;
}

// yad2 publishes no house-committee figure on for-sale ads, so that fact is not offered.
// A fact is only listed when the ad actually carries it, which keeps the card from being
// a grid of "לא צוין".
function cardFacts(listing) {
  const entrance = listing.entranceDate === 'גמיש'
    ? 'גמיש'
    : listing.entranceDate ? formatDate(listing.entranceDate) : null;
  return [
    ['סוג', listing.propertyType],
    ['חדרים', listing.rooms ? String(listing.rooms) : null],
    ['שטח', listing.sqm ? `${formatNumber(listing.sqm)} מ״ר` : null],
    ['קומה', listing.floor
      ? `${listing.floor}${listing.topFloor ? ` מתוך ${listing.topFloor}` : ''}`
      : null],
    ['מעלית', listing.elevator === true ? 'יש' : listing.elevator === false ? 'אין' : null],
    ['חניה', listing.parking],
    ['מרפסת', listing.balcony],
    ['מצב הנכס', listing.condition],
    ['כניסה', entrance],
    ['מתווך', listing.agency || (listing.adType === 'private' ? 'ללא תיווך' : null)],
  ].filter(([, value]) => value);
}

// The copies are listed with the facts that differ between them — size, floor and price — since
// that is the whole question the reader has once two ads turn out to share a photo: whether the
// second one is telling a different story about the same apartment. Nothing else shares the row:
// the office that posted the copy says nothing about that question, and naming it only pushed
// the facts off the edge they line up on. The row ends with the button that drops the copy.
function duplicatesTemplate(twins) {
  if (!twins?.length) return '';
  const removeTitle = 'מחיקת העותק מהמעקב';
  return `<div class="apt-duplicates">
    <h2>אותה תמונה ראשית ב־${twins.length + 1} מודעות</h2>
    <p>ככל הנראה אותה דירה שפורסמה יותר מפעם אחת.</p>
    <ul>
      ${twins.map((twin) => `<li>
        <button type="button" class="dup-open" data-action="select-listing" data-id="${escapeHtml(twin.id)}">
          <span class="dup-facts">${formatNumber(twin.sqm)} מ״ר · קומה ${escapeHtml(twin.floor)}${twin.topFloor ? ` מתוך ${escapeHtml(String(twin.topFloor))}` : ''} · ${formatPrice(twin.price)}</span>
        </button>
        <button type="button" class="dup-delete" data-action="hide-listing" data-id="${escapeHtml(twin.id)}" title="${removeTitle}" aria-label="${removeTitle}">${ICONS.trash}</button>
      </li>`).join('')}
    </ul>
  </div>`;
}

// Two controls share one thumbnail: the picture opens the photo, and the pin in its corner makes
// that photo the one the ad shows in the list. The pin is revealed by the pointer like the row's
// own buttons rather than hidden behind a right-click, which nothing else here uses and no one
// would think to try; the pinned photo behaves the same, so no thumbnail carries a permanent
// badge. Hovering it comes up lit, and a click there drops the choice and hands the cover back
// to yad2.
function thumbnailTemplate(listing, src, index, safeIndex, cover) {
  const isCover = src === cover;
  const pinTitle = isCover ? 'ביטול התמונה הראשית' : 'קביעה כתמונה ראשית';
  return `<div class="thumbnail ${index === safeIndex ? 'is-active' : ''}">
    <button type="button" class="thumb-pick" data-action="pick-image" data-index="${index}" aria-label="תמונה ${index + 1}" aria-current="${index === safeIndex}">
      <img src="${escapeHtml(thumbSrc(src))}" alt="" loading="lazy" />
    </button>
    <button type="button" class="thumb-cover ${isCover ? 'is-on' : ''}" data-action="set-cover" data-id="${escapeHtml(listing.id)}" data-src="${escapeHtml(src)}" data-cover="${isCover ? 'on' : 'off'}" title="${pinTitle}" aria-label="${pinTitle}" aria-pressed="${isCover}">${ICONS.pin}</button>
  </div>`;
}

// The full record of the selected ad, replacing the per-row "פרטים נוספים" drawer: everything
// the sync collected lives in one card next to the photo instead of pushing the list around.
function cardTemplate(selected, twins) {
  const images = listingImages(selected);
  const safeIndex = currentImageIndex(images);
  const cover = coverImage(selected);
  const facts = cardFacts(selected);
  const chips = [
    ...(Array.isArray(selected.features) ? selected.features : []),
    ...(Array.isArray(selected.tags) ? selected.tags : []),
    ...(selected.pillarBuilding ? ['בניין על עמודים'] : []),
  ];
  const status = statusMeta(selected);
  const pendingDetails = !selected.detailsSyncedAt;
  return `<section class="apt-card" aria-label="כרטסת הדירה">
    <div class="apt-head">
      <div class="apt-title">
        <h1>${escapeHtml(selected.address)}</h1>
        <span class="apt-city">${escapeHtml(selected.city)}</span>
      </div>
      <a class="apt-link" href="${escapeHtml(selected.link)}" target="_blank" rel="noreferrer" title="פתיחת המודעה ב־yad2" aria-label="פתיחת המודעה ב־yad2">${ICONS.external}</a>
    </div>
    <div class="apt-price-line">
      <strong>${formatPrice(selected.price)}</strong>
      ${selected.sqm ? `<span class="apt-per-meter">${formatPrice(Math.round(selected.price / selected.sqm))} למ״ר</span>` : ''}
      ${selected.priceChangePending && selected.previousPrice ? `<span class="apt-old-price">${formatPrice(selected.previousPrice)}</span>` : ''}
    </div>
    ${status?.label ? `<div class="apt-status"><span class="status-badge ${status.className}">${escapeHtml(status.label)}</span></div>` : ''}
    <div class="apt-rule"></div>
    <dl class="apt-facts">
      ${facts.map(([key, value]) => `<div><dt>${key}</dt><dd>${escapeHtml(value)}</dd></div>`).join('')}
    </dl>
    ${chips.length ? `<ul class="feature-chips">
      ${chips.map((chip) => `<li>${escapeHtml(chip)}</li>`).join('')}
    </ul>` : ''}
    <div class="apt-rule"></div>
    <p class="apt-desc">${escapeHtml(selected.description
      || (pendingDetails ? 'הפרטים המלאים יימשכו בסנכרון הבא.' : 'למודעה זו לא צורף תיאור.'))}</p>
    ${duplicatesTemplate(twins)}
    <div class="apt-dates">
      <span>פורסמה ${formatDate(selected.publishedAt)}</span>
      <span>זוהתה לראשונה ${formatDate(selected.firstSeenAt)}</span>
      <span>עודכנה לאחרונה ${formatDate(selected.lastUpdatedAt)}</span>
    </div>
    ${images.length ? `
      <div class="apt-rule"></div>
      <div class="thumbnails" aria-label="בחירה ישירה של תמונה">
        ${images.map((src, index) => thumbnailTemplate(selected, src, index, safeIndex, cover)).join('')}
      </div>` : ''}
  </section>`;
}

function emptyWorkspaceTemplate() {
  return `<main class="gallery-pane empty-gallery">
    <div>${ICONS.image}<h2>לא נבחרה דירה</h2><p>בחרו דירה מהרשימה כדי להציג את התמונות והפרטים.</p></div>
  </main>`;
}

// What the run is doing now, in the order a sync goes through them. `total: 0` means the size of
// the phase is not known yet — the first feed page is read before the ad count comes back with it.
// A run whose first phase has not arrived yet is named by nothing at all: the clock alone says it
// has started, which is all that is known, and a filler in its place would only have to be read.
const SYNC_PHASE_TEXT = {
  browser: () => 'פותח דפדפן…',
  prime: () => 'מתחבר ל־yad2…',
  recover: () => 'yad2 ביקש אימות — מחדש את החיבור…',
  feed: (progress) => `קורא מודעות${progress.city ? ` · ${progress.city}` : ''}${progress.total ? ` · עמוד ${progress.done} מתוך ${progress.total}` : ''}`,
  covers: (progress) => `משווה תמונות · ${progress.done} מתוך ${progress.total}`,
  details: (progress) => `מושך פרטי מודעות · ${progress.done} מתוך ${progress.total}`,
};

const elapsedText = (ms) => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

// While a sync is running the line describes that run and nothing else. The previous result —
// "מחובר"/"נכשל" and the hour it landed — answers a question nobody is asking mid-sync, and a
// failure left over from the last attempt reads as though this one had already failed.
function syncFooterTemplate(data) {
  const progress = syncRun
    || { phase: '', done: 0, total: 0, startedAt: Date.now(), changedAt: Date.now(), reported: false, silent: 0 };
  // Three polls answered by nothing at all, and no reading ever received, means no phase is ever
  // going to arrive. The usual reason is a server process started before the progress route
  // existed, and a line that only ever says "מסנכרן…" would read exactly like the stuck sync this
  // line exists to rule out.
  const unreported = !progress.reported && progress.silent >= 3;
  const phaseText = unreported
    ? 'אין דיווח התקדמות מהשרת'
    : SYNC_PHASE_TEXT[progress.phase]?.(progress) || '';
  const share = progress.total > 0 ? Math.min(100, Math.round((progress.done / progress.total) * 100)) : 0;
  // Nothing reported for a while means the run is waiting on yad2 rather than working through it.
  // Saying so is the difference between a sync that is slow and one worth giving up on — but only
  // where there are readings to go by; a silent server says nothing about what yad2 is doing.
  const idle = unreported ? 0 : Date.now() - progress.changedAt;
  // The line is repainted every second, and an announcement every second is noise — so this one
  // subtree is taken out of the app's live region. The outcome is still announced, by the toast.
  return `<footer class="statusbar is-syncing" aria-live="off">
    <span class="sync-bar ${share ? 'is-measured' : ''}" style="--sync-share: ${share}%"></span>
    <span class="connection-state"><i></i>מסנכרן…</span>
    ${phaseText ? `<span class="sync-phase">${escapeHtml(phaseText)}</span>` : ''}
    <span class="sync-elapsed">${elapsedText(Date.now() - progress.startedAt)}</span>
    ${idle > SYNC_STALL_MS ? `<span class="sync-stall">ממתין לתשובה מ־yad2 כבר ${Math.round(idle / 1000)} שניות</span>` : ''}
    <span class="statusbar-spacer"></span>
    <span>${data.counts.new} חדשות · ${data.counts.gone} נעלמו · ${data.counts.all} במעקב</span>
  </footer>`;
}

function footerTemplate(data) {
  if (state.syncing) return syncFooterTemplate(data);
  const failure = Boolean(state.sync.error);
  // Until the first sync there is nothing to be connected to, and the line says so rather than
  // claiming a link to yad2 that has never been made.
  const sourceText = failure
    ? 'החיבור ל־yad2 נכשל'
    : state.sync.lastAt ? 'מחובר ל־yad2' : 'טרם סונכרן';
  return `<footer class="statusbar ${failure ? 'has-error' : ''}">
    <span class="connection-state"><i></i>${failure ? ICONS.wifiOff : ''}${sourceText}</span>
    <span>סנכרון אחרון ${formatDateTime(state.sync.lastAt)}</span>
    ${failure ? `<button type="button" class="error-detail" data-action="show-sync-error">פרטים</button>` : ''}
    <span class="statusbar-spacer"></span>
    <span>${data.counts.new} חדשות · ${data.counts.gone} נעלמו · ${data.counts.all} במעקב</span>
  </footer>`;
}

function toastTemplate() {
  if (!state.toast) return '';
  return `<div class="toast toast-${state.toast.type}" role="status">${state.toast.type === 'error' ? ICONS.alert : ''}<span>${escapeHtml(state.toast.message)}</span></div>`;
}

let renderedSelectionId = null;

function render() {
  const previousListScroll = app.querySelector('.list-scroll')?.scrollTop || 0;
  const previousCardScroll = app.querySelector('.apt-card')?.scrollTop || 0;
  const data = derived();
  app.innerHTML = `<div class="app-shell">
    ${headerTemplate(data)}
    <div class="workspace">
      ${data.selected ? `${galleryTemplate(data.selected)}${cardTemplate(data.selected, data.duplicates.get(data.selected.id))}` : emptyWorkspaceTemplate()}
      ${listTemplate(data)}
    </div>
    ${footerTemplate(data)}
    ${toastTemplate()}
  </div>`;
  const listScroll = app.querySelector('.list-scroll');
  if (listScroll) listScroll.scrollTop = previousListScroll;
  // The card keeps its place while the same ad stays selected, and starts from the top
  // whenever a different ad is opened.
  const card = app.querySelector('.apt-card');
  if (card && data.selected?.id === renderedSelectionId) card.scrollTop = previousCardScroll;
  renderedSelectionId = data.selected?.id || null;
  // The slide belongs to the render that followed the navigation, and to no render after it.
  galleryMotion = null;
  // The photo that slid away is dropped once it is off the stage, rather than being left
  // parked outside the clip until some later render happens to replace it.
  const leaving = app.querySelector('.gallery-image.leaving');
  if (leaving) leaving.addEventListener('animationend', () => leaving.remove(), { once: true });
  if (data.selected) refineGallery(data.selected);
}

// A window that has grown leaves the stage asking for more pixels than the copy on it carries.
// The upgrade is run again once the dragging stops, and costs nothing when the copy already held
// is large enough — which is every resize that stays inside one step of the ladder.
let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    const { selected } = derived();
    if (selected) refineGallery(selected);
  }, 300);
});

function updateFilter(key, value) {
  setState((current) => ({ filters: { ...current.filters, [key]: value } }));
}

// Progress belongs to the run and not to the reader: it is never stored, and it is gone the
// moment the sync ends, so it lives here rather than in `state`.
const SYNC_POLL_MS = 1000;
const SYNC_STALL_MS = 25_000;
let syncRun = null;
let syncTimer = null;

function beginSyncRun() {
  const now = Date.now();
  syncRun = { phase: '', city: null, done: 0, total: 0, startedAt: now, changedAt: now, reported: false, silent: 0 };
  clearInterval(syncTimer);
  syncTimer = setInterval(followSyncRun, SYNC_POLL_MS);
  // Asked for at once as well as on the interval: the first phase is the browser launch, which is
  // the longest wait of the run and the one most easily read as a freeze.
  followSyncRun();
}

function endSyncRun() {
  clearInterval(syncTimer);
  syncTimer = null;
  syncRun = null;
}

// Repainting the whole page every second would fight the reader — a price field being typed into
// would lose its focus and the photo on the stage would be rebuilt — so the second belongs to the
// status bar alone.
function paintStatusbar() {
  const footer = app.querySelector('.statusbar');
  if (footer) footer.outerHTML = footerTemplate(derived());
}

async function followSyncRun() {
  let reading = null;
  try {
    const response = await fetch('/api/sync/progress', { cache: 'no-store' });
    // An answer that is not a reading — a 404 from a server started before this route existed, a
    // connection that failed — is not "no progress" but "no way to know", and is counted as such.
    reading = response.ok ? await response.json() : null;
  } catch { /* the poll is a courtesy; the sync request itself carries the result */ }
  // A poll that crossed the end of the run leaves the last phase on screen rather than resetting
  // the line: the sync request itself is what reports how the run ended.
  if (syncRun && reading?.active) {
    const changedAt = new Date(reading.changedAt).getTime();
    syncRun = {
      ...syncRun,
      phase: reading.phase || syncRun.phase,
      city: reading.city || null,
      done: Number(reading.done) || 0,
      total: Number(reading.total) || 0,
      changedAt: Number.isFinite(changedAt) ? changedAt : syncRun.changedAt,
      reported: true,
      silent: 0,
    };
  } else if (syncRun && !reading) {
    syncRun = { ...syncRun, silent: syncRun.silent + 1 };
  }
  if (state.syncing) paintStatusbar();
}

async function syncListings() {
  const data = derived();
  if (!data.filtersValid || state.syncing) return;
  setState({ syncing: true }, { save: false });
  beginSyncRun();
  try {
    const response = await fetch('/api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // Ads already held keep their details, so the server only has to look up the new ones.
      // Cover hashes are reported separately: they are cheap to fill and never expire, so an
      // ad missing only its hash should not drag its whole ad page through the sync again.
      body: JSON.stringify({
        filters: state.filters,
        knownIds: state.listings
          .filter((listing) => listing.detailsVersion === DETAILS_VERSION)
          .map((listing) => listing.id),
        hashedIds: state.listings
          .filter((listing) => listing.coverHash)
          .map((listing) => listing.id),
      }),
    });
    const payload = await response.json();
    if (!response.ok) {
      const syncError = new Error(payload.error || 'הסנכרון נכשל');
      syncError.code = payload.code;
      throw syncError;
    }
    const now = payload.syncedAt || new Date().toISOString();
    const listings = reconcileListings(
      state.listings,
      Array.isArray(payload.listings) ? payload.listings : [],
      state.tombstones,
      state.filters,
      now,
      { complete: payload.complete !== false },
    );
    state = {
      ...state,
      listings,
      syncing: false,
      sync: { lastAt: now, error: null },
    };
    persist();
    const hidden = new Set(state.hiddenIds || []);
    const duplicates = duplicateGroups(listings
      .filter((listing) => !hidden.has(listing.id) && listingMatches(listing, state.filters)));
    const duplicateNote = duplicates.length ? ` · ${duplicates.length} קבוצות של מודעות משוכפלות` : '';
    showToast(`${payload.complete === false
      ? `התקבלו ${payload.listings.length} מודעות חלקיות; לא סומנו נעלמות כי לא נקראו כל התוצאות`
      : `הסנכרון הושלם — התקבלו ${payload.listings.length} מודעות`}${duplicateNote}`, 'success');
  } catch (error) {
    state = {
      ...state,
      syncing: false,
      sync: { ...state.sync, error: error.message || 'החיבור נכשל' },
    };
    persist();
    showToast(error.code === 'rate_limited'
      ? 'yad2 חסם זמנית את בקשת הנתונים. מומלץ להמתין מעט ולנסות שוב.'
      : 'לא ניתן להשלים את הסנכרון. הנתונים המקומיים נשמרו ללא שינוי.', 'error');
  } finally {
    endSyncRun();
  }
}

// The index is wrapped here rather than left to grow, so the photo being left behind can be
// identified before the move. `forward` says which way the slide runs; a thumbnail decides it
// by which side of the current photo it sits on, while the arrows and keys already know.
function navigateImage(index, forward) {
  const images = listingImages(derived().selected || {});
  if (!images.length) return;
  const current = currentImageIndex(images);
  const target = ((index % images.length) + images.length) % images.length;
  if (target === current) return;
  galleryMotion = { from: images[current], forward: forward ?? target > current };
  setState({ imageIndex: target });
}

app.addEventListener('click', (event) => {
  const control = event.target.closest('[data-action]');
  if (!control) return;
  const action = control.dataset.action;

  if (action === 'toggle-city') {
    const city = control.dataset.city;
    const active = state.filters.cities.includes(city);
    if (active && state.filters.cities.length === 1) {
      showToast('יש לבחור לפחות יישוב אחד', 'error');
      return;
    }
    updateFilter('cities', active
      ? state.filters.cities.filter((item) => item !== city)
      : [...state.filters.cities, city]);
  }
  if (action === 'set-rooms') updateFilter('minRooms', Number(control.dataset.rooms));
  if (action === 'view-status') setState({ viewStatus: control.dataset.status, imageIndex: 0 });
  // An ad opens on the photo its row is showing, so the picture the reader clicked is the one
  // that greets them — for an ad with no pin that is yad2's cover, exactly as before.
  if (action === 'select-listing') {
    const id = control.dataset.id;
    const listing = state.listings.find((item) => item.id === id);
    setState({ selectedId: id, imageIndex: listing ? coverIndex(listing) : 0 });
  }
  if (action === 'toggle-star') setState({ listings: toggleStar(state.listings, control.dataset.id) });
  if (action === 'ack') {
    const id = control.dataset.id;
    const result = acknowledgeListing(state.listings, id);
    const tombstones = result.removedId && !state.tombstones.includes(result.removedId)
      ? [...state.tombstones, result.removedId]
      : state.tombstones;
    const selectedId = result.removedId === state.selectedId ? null : state.selectedId;
    setState({ listings: result.listings, tombstones, selectedId });
  }
  // The record itself is left in place rather than deleted: the ad is still live, so the next
  // sync would only put it back, and keeping it means its price history is still there if the
  // copy that was kept disappears instead.
  if (action === 'hide-listing') {
    const id = control.dataset.id;
    setState({
      hiddenIds: [...new Set([...(state.hiddenIds || []), id])],
      selectedId: state.selectedId === id ? null : state.selectedId,
    });
    showToast('העותק הוסר מהמעקב', 'success');
  }
  if (action === 'ack-all') {
    const result = acknowledgeAll(state.listings);
    const tombstones = [...new Set([...state.tombstones, ...result.removedIds])];
    const selectedId = result.removedIds.includes(state.selectedId) ? null : state.selectedId;
    setState({ listings: result.listings, tombstones, selectedId });
  }
  if (action === 'set-cover') {
    setState({
      listings: setCoverImage(
        state.listings,
        control.dataset.id,
        control.dataset.cover === 'on' ? null : control.dataset.src,
      ),
    });
  }
  if (action === 'prev-image') navigateImage(state.imageIndex - 1, false);
  if (action === 'next-image') navigateImage(state.imageIndex + 1, true);
  if (action === 'pick-image') navigateImage(Number(control.dataset.index));
  if (action === 'sync') syncListings();
  if (action === 'show-sync-error') showToast(state.sync.error, 'error');
});

app.addEventListener('change', (event) => {
  const filterKey = event.target.dataset.filter;
  if (filterKey) updateFilter(filterKey, Number(event.target.value));
  if (event.target.dataset.action === 'sort') setState({ sort: event.target.value });
});

document.addEventListener('keydown', (event) => {
  if (!derived().selected || ['INPUT', 'SELECT'].includes(document.activeElement?.tagName)) return;
  if (event.key === 'ArrowLeft') navigateImage(state.imageIndex + 1, true);
  if (event.key === 'ArrowRight') navigateImage(state.imageIndex - 1, false);
});

render();

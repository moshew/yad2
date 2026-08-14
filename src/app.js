import {
  CITY_OPTIONS,
  DEFAULT_FILTERS,
  DETAILS_VERSION,
  INITIAL_LISTINGS,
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

function loadState() {
  const fallback = {
    listings: clone(INITIAL_LISTINGS),
    filters: clone(DEFAULT_FILTERS),
    selectedId: INITIAL_LISTINGS[0].id,
    viewStatus: 'all',
    sort: 'date-desc',
    imageIndex: 0,
    tombstones: [],
    // Copies the reader threw away. The ad itself is still live on yad2 and keeps arriving with
    // every sync, so unlike a tombstone this list is a standing instruction to never show it —
    // otherwise the discarded copy would come straight back on the next run.
    hiddenIds: [],
    demoCycle: 0,
    sync: { lastAt: '2026-08-13T17:15:00.000Z', error: null, source: 'demo' },
  };
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (!stored || !Array.isArray(stored.listings)) return fallback;
    return {
      ...fallback,
      ...stored,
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
    if (state.sort === 'price-desc') return b.price - a.price;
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

function listingRow(listing, effectiveSelectedId, twins = []) {
  const selected = effectiveSelectedId === listing.id;
  const status = statusMeta(listing);
  const ackTitle = listing.status === 'gone' ? 'אישור ומחיקה לצמיתות' : 'אישור השינוי';
  const starTitle = listing.starred ? 'ביטול הסימון בכוכב' : 'סימון בכוכב';
  const dupTitle = `אותה תמונה ראשית מופיעה ב־${twins.length + 1} מודעות — ככל הנראה אותה דירה`;
  return `<article class="listing-row ${selected ? 'is-selected' : ''} ${rowTone(listing)}" data-listing-id="${escapeHtml(listing.id)}">
    <button class="row-select" type="button" data-action="select-listing" data-id="${escapeHtml(listing.id)}" aria-label="הצגת התמונות של ${escapeHtml(listing.address)}"></button>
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
    <div class="listing-facts">
      <span>${escapeHtml(listing.city)}</span><i>·</i>
      <span>${listing.rooms} חדרים</span><i>·</i>
      <span>${formatNumber(listing.sqm)} מ״ר</span><i>·</i>
      <span>קומה ${escapeHtml(listing.floor)}${listing.topFloor ? ` מתוך ${escapeHtml(String(listing.topFloor))}` : ''}</span><i>·</i>
      <span class="posted">${formatDate(listing.publishedAt)}</span>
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
          <option value="date-desc" ${state.sort === 'date-desc' ? 'selected' : ''}>תאריך פרסום</option>
          <option value="price-asc" ${state.sort === 'price-asc' ? 'selected' : ''}>מחיר: מהנמוך</option>
          <option value="price-desc" ${state.sort === 'price-desc' ? 'selected' : ''}>מחיר: מהגבוה</option>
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

// Images are used at the CDN default of 640x480 (~41KB). The 1600px variant (~183KB each) made
// the gallery too slow to load. Records saved by that version keep the size query in their URL,
// so it is stripped on render instead of waiting for the next sync to rewrite them.
const imageSrc = (src) => (
  typeof src === 'string' && src.includes('img.yad2.co.il')
    ? src.replace(/\?w=\d+&h=\d+(&c=\d+)?$/, '')
    : src
);

const listingImages = (listing) => (
  Array.isArray(listing.images) ? listing.images.filter(Boolean).map(imageSrc) : []
);
const currentImageIndex = (images) => (
  images.length ? ((state.imageIndex % images.length) + images.length) % images.length : 0
);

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
      ? `<img class="gallery-image leaving exit-${motion.forward ? 'forward' : 'back'}" src="${escapeHtml(motion.from)}" alt="" aria-hidden="true" />`
      : ''}
    ${image
      ? `<img class="gallery-image${enter}" src="${escapeHtml(image)}" alt="תמונה ${safeIndex + 1} של ${escapeHtml(selected.address)}" />`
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

// The full record of the selected ad, replacing the per-row "פרטים נוספים" drawer: everything
// the sync collected lives in one card next to the photo instead of pushing the list around.
function cardTemplate(selected, twins) {
  const images = listingImages(selected);
  const safeIndex = currentImageIndex(images);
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
        ${images.map((src, index) => `<button type="button" data-action="pick-image" data-index="${index}" class="thumbnail ${index === safeIndex ? 'is-active' : ''}" aria-label="תמונה ${index + 1}" aria-current="${index === safeIndex}"><img src="${escapeHtml(src)}" alt="" loading="lazy" /></button>`).join('')}
      </div>` : ''}
  </section>`;
}

function emptyWorkspaceTemplate() {
  return `<main class="gallery-pane empty-gallery">
    <div>${ICONS.image}<h2>לא נבחרה דירה</h2><p>בחרו דירה מהרשימה כדי להציג את התמונות והפרטים.</p></div>
  </main>`;
}

function footerTemplate(data) {
  const failure = Boolean(state.sync.error);
  const sourceText = failure
    ? 'החיבור ל־yad2 נכשל'
    : state.sync.source === 'live' ? 'מחובר ל־yad2' : 'מצב הדגמה מקומי';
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
  if (data.selected) preloadNeighbours(data.selected);
}

// A slide onto a photo the browser has not decoded yet shows an empty stage sliding in, so
// the two photos on either side of the visible one are fetched into cache while it is read.
function preloadNeighbours(selected) {
  const images = listingImages(selected);
  if (images.length < 2) return;
  const index = currentImageIndex(images);
  for (const offset of [1, -1]) {
    const image = new Image();
    image.src = images[(index + offset + images.length) % images.length];
  }
}

function updateFilter(key, value) {
  setState((current) => ({ filters: { ...current.filters, [key]: value } }));
}

async function syncListings() {
  const data = derived();
  if (!data.filtersValid || state.syncing) return;
  setState({ syncing: true }, { save: false });
  try {
    const response = await fetch('/api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // Ads already held keep their details, so the server only has to look up the new ones.
      // Cover hashes are reported separately: they are cheap to fill and never expire, so an
      // ad missing only its hash should not drag its whole ad page through the sync again.
      body: JSON.stringify({
        filters: state.filters,
        demoCycle: state.demoCycle + 1,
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
    const currentListings = payload.source === 'live' && state.sync.source === 'demo'
      ? state.listings.filter((listing) => !String(listing.id).startsWith('yad2-'))
      : state.listings;
    const listings = reconcileListings(
      currentListings,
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
      demoCycle: state.demoCycle + 1,
      sync: { lastAt: now, error: null, source: payload.source || 'demo' },
    };
    persist();
    const hidden = new Set(state.hiddenIds || []);
    const duplicates = duplicateGroups(listings
      .filter((listing) => !hidden.has(listing.id) && listingMatches(listing, state.filters)));
    const duplicateNote = duplicates.length ? ` · ${duplicates.length} קבוצות של מודעות משוכפלות` : '';
    showToast(`${payload.source === 'live'
      ? payload.complete === false
        ? `התקבלו ${payload.listings.length} מודעות חלקיות; לא סומנו נעלמות כי לא נקראו כל התוצאות`
        : `הסנכרון הושלם — התקבלו ${payload.listings.length} מודעות`
      : 'סנכרון ההדגמה הושלם וזוהו השינויים'}${duplicateNote}`, 'success');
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
  if (action === 'select-listing') setState({ selectedId: control.dataset.id, imageIndex: 0 });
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
